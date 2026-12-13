/**
 * comfyui-embed-view.ts — Sandboxed Electron WebContentsView controller for embedding
 * ComfyUI's live native visual node-graph editor inside a Vibe center tab.
 *
 * Security invariants:
 * - Uses a dedicated in-memory Electron session partition (`comfyui-embed`), isolated
 *   from the main app session and disk cookie jars.
 * - Re-validates the configured ComfyUI endpoint URL via `validateComfyEndpointUrl`
 *   before loading and locks navigation/redirects to that exact origin.
 * - Injects `Authorization` / configured ComfyUI auth headers via
 *   `session.webRequest.onBeforeSendHeaders` ONLY when the request origin matches
 *   the active validated ComfyUI origin (never leaking keys to third-party scripts
 *   or cross-origin redirects).
 * - Denies popups (`setWindowOpenHandler -> deny`) and all browser permission prompts.
 * - Clears session state whenever the configured ComfyUI origin changes.
 */

import { session, WebContentsView, type BrowserWindow } from 'electron';
import log from 'electron-log';
import {
  buildComfyAuthHeaders,
  loadComfyUIConfig,
  validateComfyEndpointUrl,
  type ComfyUIConfig,
} from './comfyui-config';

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
}

const EMBED_PARTITION = 'comfyui-embed';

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

  attachWindow(win: BrowserWindow): void {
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

      // Inject ComfyUI auth headers ONLY for requests targeting the exact active origin
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        if (this.activeConfig && this.activeOrigin && isComfyEmbedOriginMatch(details.url, this.activeOrigin)) {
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
      if (!isComfyEmbedOriginMatch(url, this.activeOrigin)) {
        log.warn('[ComfyUIEmbed] Blocked cross-origin navigation:', url);
        event.preventDefault();
      }
    });

    wc.on('will-redirect', (event, url) => {
      if (!isComfyEmbedOriginMatch(url, this.activeOrigin)) {
        log.warn('[ComfyUIEmbed] Blocked cross-origin redirect:', url);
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

  async show(bounds: ComfyEmbedBounds): Promise<{ success: boolean; status: ComfyEmbedStatus; error?: string }> {
    if (!this.hostWindow || this.hostWindow.isDestroyed()) {
      return { success: false, status: this.getStatus(), error: 'Desktop window unavailable' };
    }

    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      this.lastError = check.error;
      this.detachFromHost();
      return { success: false, status: this.getStatus(), error: check.error };
    }

    const targetUrl = check.url;
    const nextOrigin = new URL(targetUrl).origin;
    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;

    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
    this.lastError = null;

    if (originChanged) {
      const ses = this.ensureSessionHooks();
      await ses.clearStorageData().catch(() => { /* ignore */ });
      this.loadedUrl = null;
    }

    const view = this.ensureView();
    if (!this.attachToHost(view)) {
      return { success: false, status: this.getStatus(), error: 'Failed to attach ComfyUI view' };
    }

    const [cw, ch] = this.hostWindow.getContentSize();
    const clamped = clampEmbedBounds(bounds, { width: cw, height: ch });
    if (clamped.width < 10 || clamped.height < 10) {
      this.detachFromHost();
      return { success: true, status: this.getStatus() };
    }

    view.setBounds(clamped);
    this.visible = true;

    if (this.loadedUrl !== targetUrl) {
      this.loadedUrl = targetUrl;
      this.loading = true;
      try {
        await view.webContents.loadURL(targetUrl);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // ERR_ABORTED (-3) can happen on fast reloads; surface real errors
        if (!msg.includes('ERR_ABORTED')) {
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
    this.detachFromHost();
    return { success: true, status: this.getStatus() };
  }

  async reload(): Promise<{ success: boolean; status: ComfyEmbedStatus; error?: string }> {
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
    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;
    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
    this.lastError = null;

    if (originChanged) {
      const ses = this.ensureSessionHooks();
      await ses.clearStorageData().catch(() => { /* ignore */ });
    }

    if (!this.view || this.view.webContents.isDestroyed()) {
      return { success: true, status: this.getStatus() };
    }

    this.loadedUrl = check.url;
    this.loading = true;
    try {
      await this.view.webContents.loadURL(check.url);
      return { success: true, status: this.getStatus() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('ERR_ABORTED')) {
        this.lastError = msg;
        this.loading = false;
        return { success: false, status: this.getStatus(), error: msg };
      }
      return { success: true, status: this.getStatus() };
    }
  }

  /** Called when ComfyUI config changes so auth headers & origin isolation update immediately. */
  notifyConfigChanged(): void {
    const cfg = loadComfyUIConfig();
    const check = validateComfyEndpointUrl(cfg.baseUrl, {
      allowLanHttp: cfg.allowLanHttp,
      hasApiKey: Boolean(cfg.apiKey),
    });
    if (!check.ok) {
      this.activeConfig = null;
      this.activeOrigin = null;
      this.loadedUrl = null;
      this.detachFromHost();
      return;
    }
    const nextOrigin = new URL(check.url).origin;
    const originChanged = this.activeOrigin !== null && this.activeOrigin !== nextOrigin;
    this.activeConfig = cfg;
    this.activeOrigin = nextOrigin;
    if (originChanged) {
      this.loadedUrl = null;
      const ses = session.fromPartition(EMBED_PARTITION);
      void ses.clearStorageData().catch(() => { /* ignore */ });
    }
  }

  getStatus(): ComfyEmbedStatus {
    return {
      visible: this.visible,
      loadedUrl: this.loadedUrl,
      origin: this.activeOrigin,
      loading: this.loading,
      lastError: this.lastError,
    };
  }

  destroy(): void {
    this.detachFromHost();
    if (this.view && !this.view.webContents.isDestroyed()) {
      try {
        this.view.webContents.close();
      } catch {
        // ignore close errors on shutdown
      }
    }
    this.view = null;
    this.loadedUrl = null;
    this.loading = false;
  }
}

export const comfyUIEmbedController = new ComfyUIEmbedController();
