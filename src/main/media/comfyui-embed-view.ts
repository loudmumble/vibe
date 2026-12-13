/**
 * comfyui-embed-view.ts — Sandboxed Electron WebContentsView controller for embedding
 * ComfyUI's live native visual node-graph editor inside a Vibe center tab.
 *
 * Security invariants:
 * - Uses a dedicated in-memory Electron session partition (`comfyui-embed`), isolated
 *   from the main app session and disk cookie jars.
 * - Re-validates the configured ComfyUI endpoint URL via `validateComfyEndpointUrl`
 *   before loading and locks navigation/redirects to that exact origin.
 * - Enforces desktop-only approval of trusted origins: origins changed remotely over
 *   HTTP RPC require explicit desktop confirmation (`approveOrigin`) before the embed
 *   controller will navigate or send credentials to the replacement origin.
 * - Retires the previous document (`WebContentsView`), revokes active credentials, and
 *   awaits `clearStorageData()` BEFORE enabling replacement credentials or navigation.
 * - Serializes/guards `show()` and `reload()` with a monotonic `attachGen` counter
 *   incremented on `hide()`, `destroy()`, host-window switch, and config retirement so
 *   a pending attach never reappears over desktop UI after suspension.
 * - Coordinates local loopback `POST /prompt` submissions through `localInferenceScheduler`
 *   so Live ComfyUI honors Vibe's shared local GPU admission policy.
 * - Injects `Authorization` / configured ComfyUI auth headers via
 *   `session.webRequest.onBeforeSendHeaders` ONLY when the request origin matches
 *   the active validated and desktop-approved ComfyUI origin.
 * - Denies popups (`setWindowOpenHandler -> deny`) and all browser permission prompts.
 */

import { session, WebContentsView, type BrowserWindow } from 'electron';
import log from 'electron-log';
import {
  buildComfyAuthHeaders,
  loadComfyUIConfig,
  validateComfyEndpointUrl,
  type ComfyUIConfig,
} from './comfyui-config';
import {
  localInferenceScheduler,
  type InferencePermit,
} from '../orchestrator/local-inference-scheduler';

export interface ComfyEmbedBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComfyEmbedStatus {
  visible: boolean;
  loadedUrl: string | null;
  origin: string | null;
  loading: boolean;
  lastError: string | null;
  needsOriginApproval?: boolean;
  pendingOrigin?: string | null;
}

const EMBED_PARTITION = 'comfyui-embed';
const EMBED_GPU_POLL_INTERVAL_MS = 1500;
const EMBED_GPU_PERMIT_MAX_MS = 30 * 60 * 1000;

/**
 * Pure helper exported for unit testing: determines whether an outbound request URL
 * is eligible to receive the embedded ComfyUI session's auth headers.
 */
export function isComfyEmbedOriginMatch(requestUrl: string, allowedOrigin: string | null): boolean {
  if (!allowedOrigin) return false;
  try {
    const parsed = new URL(requestUrl);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return false;
    }
    const allowed = new URL(allowedOrigin);
    const sameHostPort = parsed.hostname === allowed.hostname && parsed.port === allowed.port;
    const compatibleScheme =
      (allowed.protocol === 'https:' && (parsed.protocol === 'https:' || parsed.protocol === 'wss:')) ||
      (allowed.protocol === 'http:' && (parsed.protocol === 'http:' || parsed.protocol === 'ws:'));
    return sameHostPort && compatibleScheme;
  } catch {
    return false;
  }
}

/**
 * Pure helper exported for unit testing: clamps renderer-reported bounds to safe integer
 * coordinates inside the parent window's content area.
 */
export function clampEmbedBounds(
  bounds: ComfyEmbedBounds,
  contentSize: { width: number; height: number },
): ComfyEmbedBounds {
  const maxW = Math.max(0, Math.floor(contentSize.width));
  const maxH = Math.max(0, Math.floor(contentSize.height));
  const x = Math.max(0, Math.min(maxW, Math.round(Number(bounds.x) || 0)));
  const y = Math.max(0, Math.min(maxH, Math.round(Number(bounds.y) || 0)));
  const width = Math.max(0, Math.min(maxW - x, Math.round(Number(bounds.width) || 0)));
  const height = Math.max(0, Math.min(maxH - y, Math.round(Number(bounds.height) || 0)));
  return { x, y, width, height };
}

function isLoopbackOrigin(origin: string | null): boolean {
  if (!origin) return false;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isComfyPromptSubmitUrl(requestUrl: string, activeOrigin: string | null): boolean {
  if (!isComfyEmbedOriginMatch(requestUrl, activeOrigin)) return false;
  try {
    const pathname = new URL(requestUrl).pathname.replace(/\/+$/, '');
    return pathname === '/prompt' || pathname === '/api/prompt';
  } catch {
    return false;
  }
}

class ComfyUIEmbedController {
  private hostWindow: BrowserWindow | null = null;
  private view: WebContentsView | null = null;
  private attached = false;
  private visible = false;
  private loading = false;
  private loadedUrl: string | null = null;
  private activeOrigin: string | null = null;
  private activeConfig: ComfyUIConfig | null = null;
  private lastError: string | null = null;
  private sessionHooksInstalled = false;

  /** Monotonic generation incremented on hide(), destroy(), host switch, and origin retirement. */
  private attachGen = 0;
  /** Origins explicitly approved by the desktop user (initial local config + desktop saves + approveOrigin). */
  private approvedOrigins = new Set<string>();
  private initializedDesktopApproval = false;
  private pendingOrigin: string | null = null;

  /** Local GPU admission permit held while a live-embedded local ComfyUI queue runs. */
  private liveGpuPermit: InferencePermit | null = null;
  private liveGpuPermitRequestId: number | null = null;
  private liveGpuPollTimer: ReturnType<typeof setInterval> | null = null;
  private liveGpuMaxTimer: ReturnType<typeof setTimeout> | null = null;

  private seedInitialDesktopApproval(): void {
    if (this.initializedDesktopApproval) return;
    this.initializedDesktopApproval = true;
    try {
      const cfg = loadComfyUIConfig();
      const check = validateComfyEndpointUrl(cfg.baseUrl, {
        allowLanHttp: cfg.allowLanHttp,
        hasApiKey: Boolean(cfg.apiKey),
      });
      if (check.ok) {
        this.approvedOrigins.add(new URL(check.url).origin);
      }
    } catch {
      // ignore invalid startup config
    }
  }

  private releaseLiveGpuPermit(): void {
    if (this.liveGpuPollTimer) {
      clearInterval(this.liveGpuPollTimer);
      this.liveGpuPollTimer = null;
    }
    if (this.liveGpuMaxTimer) {
      clearTimeout(this.liveGpuMaxTimer);
      this.liveGpuMaxTimer = null;
    }
    this.liveGpuPermitRequestId = null;
    if (this.liveGpuPermit) {
      const permit = this.liveGpuPermit;
      this.liveGpuPermit = null;
      try {
        permit.release();
      } catch {
        // already released
      }
    }
  }

  private startLiveGpuQueueWatch(origin: string, cfg: ComfyUIConfig): void {
    if (this.liveGpuPollTimer) clearInterval(this.liveGpuPollTimer);
    if (this.liveGpuMaxTimer) clearTimeout(this.liveGpuMaxTimer);

    this.liveGpuMaxTimer = setTimeout(() => {
      this.releaseLiveGpuPermit();
    }, EMBED_GPU_PERMIT_MAX_MS);
    if (typeof this.liveGpuMaxTimer.unref === 'function') this.liveGpuMaxTimer.unref();

    const poll = async () => {
      if (!this.liveGpuPermit) return;
      try {
        const headers: Record<string, string> = {};
        try {
          Object.assign(headers, buildComfyAuthHeaders(cfg));
        } catch {
          // ignore
        }
        const res = await fetch(`${origin}/queue`, {
          headers,
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          queue_running?: unknown[];
          queue_pending?: unknown[];
        };
        const runningCount = Array.isArray(data.queue_running) ? data.queue_running.length : 0;
        const pendingCount = Array.isArray(data.queue_pending) ? data.queue_pending.length : 0;
        if (runningCount === 0 && pendingCount === 0) {
          this.releaseLiveGpuPermit();
        }
      } catch {
        // Transient fetch error — release on next idle poll or max timer
      }
    };

    this.liveGpuPollTimer = setInterval(() => {
      void poll();
    }, EMBED_GPU_POLL_INTERVAL_MS);
    if (typeof this.liveGpuPollTimer.unref === 'function') this.liveGpuPollTimer.unref();
  }

  attachWindow(win: BrowserWindow): void {
    this.seedInitialDesktopApproval();
    if (this.hostWindow && this.hostWindow !== win) {
      this.destroy();
    }
    this.hostWindow = win;
    win.once('closed', () => {
      if (this.hostWindow === win) {
        this.destroy();
        this.hostWindow = null;
      }
    });
  }

  private ensureSessionHooks(): Electron.Session {
    const ses = session.fromPartition(EMBED_PARTITION);
    if (!this.sessionHooksInstalled) {
      this.sessionHooksInstalled = true;

      // Deny all browser permission prompts (camera/mic/notifications/geolocation/etc.)
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);

      // Gate local loopback POST /prompt submissions through Vibe's shared localInferenceScheduler
      // so Live ComfyUI cannot bypass local GPU admission control.
      ses.webRequest.onBeforeRequest((details, callback) => {
        if (
          details.method === 'POST' &&
          this.activeConfig &&
          this.activeOrigin &&
          isLoopbackOrigin(this.activeOrigin) &&
          isComfyPromptSubmitUrl(details.url, this.activeOrigin)
        ) {
          if (!this.liveGpuPermit) {
            const permit = localInferenceScheduler.tryAcquire({
              slotId: `comfy-embed-${details.id}`,
              provider: 'comfyui',
              model: 'comfyui-embed-live',
            });
            if (!permit) {
              this.lastError =
                'Local GPU is busy with an active Vibe inference or media job. Wait for it to finish or stop it before queueing in Live ComfyUI.';
              log.warn('[ComfyUIEmbed] Refused local /prompt submission because localInferenceScheduler slot is busy');
              callback({ cancel: true });
              return;
            }
            this.liveGpuPermit = permit;
            this.liveGpuPermitRequestId = details.id;
            this.startLiveGpuQueueWatch(this.activeOrigin, this.activeConfig);
          }
        }
        callback({});
      });

      ses.webRequest.onErrorOccurred((details) => {
        if (this.liveGpuPermitRequestId === details.id) {
          this.releaseLiveGpuPermit();
        }
      });

      ses.webRequest.onCompleted((details) => {
        if (this.liveGpuPermitRequestId === details.id && details.statusCode >= 400) {
          this.releaseLiveGpuPermit();
        }
      });

      // Inject ComfyUI auth headers ONLY for requests targeting the exact active approved origin
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        if (
          this.activeConfig &&
          this.activeOrigin &&
          this.approvedOrigins.has(this.activeOrigin) &&
          isComfyEmbedOriginMatch(details.url, this.activeOrigin)
        ) {
          try {
            const authHeaders = buildComfyAuthHeaders(this.activeConfig);
            for (const [k, v] of Object.entries(authHeaders)) {
              headers[k] = v;
            }
          } catch {
            // Refused (e.g. insecure non-loopback HTTP with key) — omit auth headers
          }
        }
        callback({ requestHeaders: headers });
      });
    }
    return ses;
  }

  private ensureView(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) {
      return this.view;
    }
    const ses = this.ensureSessionHooks();
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        spellcheck: false,
      },
    });
    view.setBackgroundColor('#1e1e2e');

    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));

    wc.on('will-navigate', (event, url) => {
      if (!this.activeOrigin || !this.approvedOrigins.has(this.activeOrigin) || !isComfyEmbedOriginMatch(url, this.activeOrigin)) {
        log.warn('[ComfyUIEmbed] Blocked cross-origin or unapproved navigation:', url);
        event.preventDefault();
      }
    });

    wc.on('will-redirect', (event, url) => {
      if (!this.activeOrigin || !this.approvedOrigins.has(this.activeOrigin) || !isComfyEmbedOriginMatch(url, this.activeOrigin)) {
        log.warn('[ComfyUIEmbed] Blocked cross-origin or unapproved redirect:', url);
        event.preventDefault();
      }
    });

    wc.on('did-start-loading', () => {
      this.loading = true;
    });

    wc.on('did-stop-loading', () => {
      this.loading = false;
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // ignore subframe or aborted navigation
      this.loading = false;
      this.loadedUrl = null;
      this.lastError = `Failed to load ${validatedURL}: ${errorDescription} (${errorCode})`;
    });

    this.view = view;
    this.attached = false;
    return view;
  }

  private attachToHost(view: WebContentsView): boolean {
    if (!this.hostWindow || this.hostWindow.isDestroyed()) return false;
    if (!this.attached) {
      this.hostWindow.contentView.addChildView(view);
      this.attached = true;
    }
    return true;
  }

  private detachFromHost(): void {
    if (this.view && this.attached && this.hostWindow && !this.hostWindow.isDestroyed()) {
      try {
        this.hostWindow.contentView.removeChildView(this.view);
      } catch {
        // ignore if already removed
      }
    }
    this.attached = false;
    this.visible = false;
  }

  private destroyViewOnly(): void {
    this.detachFromHost();
    if (this.view && !this.view.webContents.isDestroyed()) {
      try {
        this.view.webContents.close();
      } catch {
        // ignore close errors
      }
    }
    this.view = null;
    this.loadedUrl = null;
    this.loading = false;
  }

  /**
   * Retire the currently running embedded document, revoke active credentials, and
   * clear partition storage BEFORE enabling any replacement origin or credentials.
   */
  private async retireSessionAndDocument(): Promise<void> {
    this.activeConfig = null;
    this.activeOrigin = null;
    this.loadedUrl = null;
    this.releaseLiveGpuPermit();
    this.destroyViewOnly();
    const ses = this.ensureSessionHooks();
    try {
      await ses.clearStorageData();
    } catch (err) {
      log.warn('[ComfyUIEmbed] Failed to clear partition storage during origin retirement:', err);
    }
  }

  /** Desktop-only explicit approval for a newly configured ComfyUI origin (e.g. changed via RPC). */
  approveOrigin(origin: string): { success: boolean; status: ComfyEmbedStatus; error?: string } {
    const trimmed = String(origin || '').trim();
    if (!trimmed) {
      return { success: false, status: this.getStatus(), error: 'Origin is required' };
    }
    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      return { success: false, status: this.getStatus(), error: check.error };
    }
    const currentOrigin = new URL(check.url).origin;
    if (trimmed !== currentOrigin) {
      return {
        success: false,
        status: this.getStatus(),
        error: `Requested origin (${trimmed}) does not match configured ComfyUI origin (${currentOrigin}).`,
      };
    }
    this.approvedOrigins.add(currentOrigin);
    if (this.pendingOrigin === currentOrigin) {
      this.pendingOrigin = null;
    }
    this.lastError = null;
    return { success: true, status: this.getStatus() };
  }

  async show(
    bounds: ComfyEmbedBounds,
  ): Promise<{ success: boolean; status: ComfyEmbedStatus; error?: string; needsOriginApproval?: boolean; pendingOrigin?: string }> {
    this.seedInitialDesktopApproval();
    if (!this.hostWindow || this.hostWindow.isDestroyed()) {
      return { success: false, status: this.getStatus(), error: 'Desktop window unavailable' };
    }

    const myGen = this.attachGen;

    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      this.lastError = check.error;
      this.pendingOrigin = null;
      this.detachFromHost();
      return { success: false, status: this.getStatus(), error: check.error };
    }

    const targetUrl = check.url;
    const nextOrigin = new URL(targetUrl).origin;

    // Enforce desktop-only origin approval before attaching or loading a remotely-changed endpoint
    if (!this.approvedOrigins.has(nextOrigin)) {
      this.pendingOrigin = nextOrigin;
      this.lastError = `ComfyUI endpoint (${nextOrigin}) was changed externally and requires desktop approval before loading in the embedded browser.`;
      await this.retireSessionAndDocument();
      return {
        success: false,
        needsOriginApproval: true,
        pendingOrigin: nextOrigin,
        status: this.getStatus(),
        error: this.lastError,
      };
    }
    this.pendingOrigin = null;

    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;
    if (originChanged) {
      await this.retireSessionAndDocument();
      if (myGen !== this.attachGen || !this.hostWindow || this.hostWindow.isDestroyed()) {
        return { success: true, status: this.getStatus() };
      }
    }

    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
    this.lastError = null;

    const [cw, ch] = this.hostWindow.getContentSize();
    const clamped = clampEmbedBounds(bounds, { width: cw, height: ch });
    if (clamped.width < 10 || clamped.height < 10) {
      this.detachFromHost();
      return { success: true, status: this.getStatus() };
    }

    const view = this.ensureView();
    if (myGen !== this.attachGen) {
      return { success: true, status: this.getStatus() };
    }
    if (!this.attachToHost(view)) {
      return { success: false, status: this.getStatus(), error: 'Failed to attach ComfyUI view' };
    }

    view.setBounds(clamped);
    this.visible = true;

    if (this.loadedUrl !== targetUrl) {
      this.loading = true;
      try {
        await view.webContents.loadURL(targetUrl);
        if (myGen === this.attachGen && this.view === view && this.activeOrigin === nextOrigin) {
          this.loadedUrl = targetUrl;
          this.loading = false;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // ERR_ABORTED (-3) can happen on fast reloads; surface real errors and clear loadedUrl so retry works
        if (!msg.includes('ERR_ABORTED')) {
          this.loadedUrl = null;
          this.lastError = msg;
          this.loading = false;
          return { success: false, status: this.getStatus(), error: msg };
        }
      }
    }

    return { success: true, status: this.getStatus() };
  }

  setBounds(bounds: ComfyEmbedBounds): { success: boolean; status: ComfyEmbedStatus } {
    if (!this.hostWindow || this.hostWindow.isDestroyed() || !this.view || this.view.webContents.isDestroyed()) {
      return { success: false, status: this.getStatus() };
    }
    const [cw, ch] = this.hostWindow.getContentSize();
    const clamped = clampEmbedBounds(bounds, { width: cw, height: ch });
    if (clamped.width < 10 || clamped.height < 10) {
      this.detachFromHost();
      return { success: true, status: this.getStatus() };
    }
    if (this.visible) {
      this.attachToHost(this.view);
      this.view.setBounds(clamped);
    }
    return { success: true, status: this.getStatus() };
  }

  hide(): { success: boolean; status: ComfyEmbedStatus } {
    this.attachGen++;
    this.detachFromHost();
    return { success: true, status: this.getStatus() };
  }

  async reload(): Promise<{ success: boolean; status: ComfyEmbedStatus; error?: string; needsOriginApproval?: boolean; pendingOrigin?: string }> {
    this.seedInitialDesktopApproval();
    const myGen = this.attachGen;
    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      this.lastError = check.error;
      return { success: false, status: this.getStatus(), error: check.error };
    }

    const nextOrigin = new URL(check.url).origin;
    if (!this.approvedOrigins.has(nextOrigin)) {
      this.pendingOrigin = nextOrigin;
      this.lastError = `ComfyUI endpoint (${nextOrigin}) requires desktop approval before loading in the embedded browser.`;
      await this.retireSessionAndDocument();
      return {
        success: false,
        needsOriginApproval: true,
        pendingOrigin: nextOrigin,
        status: this.getStatus(),
        error: this.lastError,
      };
    }
    this.pendingOrigin = null;

    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;
    if (originChanged) {
      await this.retireSessionAndDocument();
      if (myGen !== this.attachGen) {
        return { success: true, status: this.getStatus() };
      }
    }

    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
    this.lastError = null;

    if (!this.view || this.view.webContents.isDestroyed()) {
      return { success: true, status: this.getStatus() };
    }

    const view = this.view;
    this.loadedUrl = null;
    this.loading = true;
    try {
      await view.webContents.loadURL(check.url);
      if (myGen === this.attachGen && this.view === view && this.activeOrigin === nextOrigin) {
        this.loadedUrl = check.url;
        this.loading = false;
      }
      return { success: true, status: this.getStatus() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('ERR_ABORTED')) {
        this.loadedUrl = null;
        this.lastError = msg;
        this.loading = false;
        return { success: false, status: this.getStatus(), error: msg };
      }
      return { success: true, status: this.getStatus() };
    }
  }

  /**
   * Called when ComfyUI config changes. Retires any previous document & storage
   * BEFORE enabling replacement credentials. Only desktop-originated saves auto-approve
   * a new origin; HTTP RPC saves require explicit desktop approval in ComfyUIEmbedTab.
   */
  async notifyConfigChanged(options?: { fromRpc?: boolean }): Promise<void> {
    this.seedInitialDesktopApproval();
    this.attachGen++;

    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      this.pendingOrigin = null;
      await this.retireSessionAndDocument();
      return;
    }

    const nextOrigin = new URL(check.url).origin;
    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;

    if (!options?.fromRpc) {
      this.approvedOrigins.add(nextOrigin);
      if (this.pendingOrigin === nextOrigin) {
        this.pendingOrigin = null;
      }
    }

    if (originChanged || !this.approvedOrigins.has(nextOrigin)) {
      await this.retireSessionAndDocument();
      if (!this.approvedOrigins.has(nextOrigin)) {
        this.pendingOrigin = nextOrigin;
        return;
      }
    }

    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
  }

  getStatus(): ComfyEmbedStatus {
    return {
      visible: this.visible,
      loadedUrl: this.loadedUrl,
      origin: this.activeOrigin,
      loading: this.loading,
      lastError: this.lastError,
      needsOriginApproval: Boolean(this.pendingOrigin),
      pendingOrigin: this.pendingOrigin,
    };
  }

  destroy(): void {
    this.attachGen++;
    this.releaseLiveGpuPermit();
    this.destroyViewOnly();
    this.activeConfig = null;
    this.activeOrigin = null;
  }
}

export const comfyUIEmbedController = new ComfyUIEmbedController();
