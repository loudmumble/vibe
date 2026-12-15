import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import * as fs from 'fs';
import type * as pty from 'node-pty';
import { processRegistry } from './process-registry';
import log from 'electron-log';

export interface VibeMuxRequest {
  method: string;
  params: Record<string, unknown>;
}

export interface MuxRequestOptions {
  timeoutMs?: number;
}

export interface MuxConnectOptions {
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface CreateOrchestratorParams {
  workspaceId?: string;
  workspace_id?: string;
  tabId?: string;
  tab_id?: string;
  splitPaneId?: string;
  split_pane_id?: string;
  splitDirection?: 'right' | 'down' | string;
  split_direction?: 'right' | 'down' | string;
  focus?: boolean;
  agentId?: string;
  agent_id?: string;
  cwd?: string;
}

/**
 * Resolve the vibe-mux Unix domain socket path, mirroring Rust's
 * `config::config_dir()` (`XDG_CONFIG_HOME` fallback to `~/.config`)
 * and `session::api_socket_path_for()`.
 */
export function resolveMuxSocketPath(
  sessionName = 'vibe',
  xdgConfigHome: string | undefined = process.env.XDG_CONFIG_HOME,
  homeDir: string = os.homedir(),
): string {
  const xdg = xdgConfigHome?.trim();
  const configDir = xdg
    ? path.join(xdg, 'vibe-mux')
    : path.join(homeDir, '.config', 'vibe-mux');
  return sessionName === 'default'
    ? path.join(configDir, 'vibe-mux.sock')
    : path.join(configDir, 'sessions', sessionName, 'vibe-mux.sock');
}

/** Split a shell-like command string into an argv array (handling quotes). */
export function splitCommandArgv(command: string): string[] {
  const argv: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        argv.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) argv.push(current);
  return argv;
}

/**
 * Normalize RPC params to match Rust `vibe-mux` schema.rs expectations.
 * Handles legacy/camelCase field names sent by IPC callers.
 */
export function normalizeMuxParams(
  method: string,
  params: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) out[k] = v;
  }

  if (method === 'pane.split') {
    if (out.target_pane_id === undefined && typeof out.pane_id === 'string') {
      out.target_pane_id = out.pane_id;
    }
    delete out.pane_id;
    if (out.direction === undefined) {
      out.direction = 'right';
    }
  } else if (method === 'agent.start') {
    if (out.argv === undefined && out.command !== undefined) {
      if (Array.isArray(out.command)) {
        out.argv = out.command.map((s) => String(s));
      } else if (typeof out.command === 'string') {
        out.argv = splitCommandArgv(out.command);
      }
    }
    delete out.command;
  } else if (method === 'agent.send') {
    if (out.target === undefined) {
      if (typeof out.name === 'string') out.target = out.name;
      else if (typeof out.agent_name === 'string') out.target = out.agent_name;
    }
    delete out.name;
    delete out.agent_name;
  } else if (method === 'orchestrator.create') {
    const normalized: Record<string, unknown> = {
      workspace_id: out.workspace_id ?? out.workspaceId,
      tab_id: out.tab_id ?? out.tabId,
      split_pane_id: out.split_pane_id ?? out.splitPaneId,
      split_direction: out.split_direction ?? out.splitDirection,
      focus: out.focus ?? true,
      agent_id: out.agent_id ?? out.agentId,
      cwd: out.cwd,
    };
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(normalized)) {
      if (v !== undefined) cleaned[k] = v;
    }
    return cleaned;
  }

  return out;
}

/** Normalize Rust `EventKind` snake_case names (e.g. `orchestrator_status_changed`) to dotted names (`orchestrator.status_changed`). */
export function normalizeMuxEventName(eventName: string): string {
  return eventName.replace(/^(workspace|tab|pane|orchestrator)_/, '$1.');
}

function normalizeOrchestratorRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if ('messages' in obj && Array.isArray(obj.messages)) return obj;
  if ('orchestrator_id' in obj) {
    return { ...obj, messages: Array.isArray(obj.messages) ? obj.messages : [] };
  }
  return obj;
}

/** Unwrap Rust `ResponseResult::OrchestratorCreated` / `OrchestratorInfo` envelopes (`{ type, orchestrator }`). */
export function unwrapMuxOrchestrator(result: unknown): unknown {
  if (result && typeof result === 'object' && 'orchestrator' in result) {
    return normalizeOrchestratorRecord((result as { orchestrator: unknown }).orchestrator);
  }
  return normalizeOrchestratorRecord(result);
}

/** Unwrap Rust `ResponseResult::OrchestratorList` envelopes (`{ type, orchestrators }`). */
export function unwrapMuxOrchestratorList(result: unknown): unknown[] {
  if (Array.isArray(result)) {
    return result.map(normalizeOrchestratorRecord);
  }
  if (result && typeof result === 'object' && Array.isArray((result as { orchestrators?: unknown }).orchestrators)) {
    return ((result as { orchestrators: unknown[] }).orchestrators).map(normalizeOrchestratorRecord);
  }
  return [];
}

const DEFAULT_EVENT_SUBSCRIPTIONS = [
  { type: 'orchestrator.status_changed' },
  { type: 'orchestrator.message' },
  { type: 'workspace.created' },
  { type: 'workspace.closed' },
  { type: 'pane.created' },
  { type: 'pane.closed' },
  { type: 'pane.exited' },
];

// ─────────────────────────────────────────────────────────────────────────────
// MuxSocketClient
// JSON-RPC client over a Unix domain socket connecting to the vibe-mux daemon.
// Resolves the socket path using the same logic as the vibe-mux binary:
//   named session → ${XDG_CONFIG_HOME:-~/.config}/vibe-mux/sessions/<name>/vibe-mux.sock
//   default        → ${XDG_CONFIG_HOME:-~/.config}/vibe-mux/vibe-mux.sock
//
// Rust `vibe-mux` handles one request per Unix socket connection (closing the
// stream after replying), except for `events.subscribe` which keeps the socket
// open to stream `{ event, data }` lines. Accordingly:
//   - `request()` opens a clean per-request socket and rejects on error/close/timeout.
//   - `connect()` opens a dedicated streaming `events.subscribe` connection.
// ─────────────────────────────────────────────────────────────────────────────
export class MuxSocketClient {
  private socketPath: string;
  private eventSocket: net.Socket | null = null;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private explicitDisconnect = false;
  private startupGraceUntil = 0;
  private reqId = 1;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private buffer = '';
  private eventListeners = new Map<string, Array<(data: unknown) => void>>();
  private activeRequestSockets = new Set<net.Socket>();

  constructor(private readonly sessionName = 'vibe', socketPathOverride?: string) {
    // Named session socket path (mirrors vibe-mux config/io.rs + session.rs: api_socket_path_for)
    this.socketPath = socketPathOverride ?? resolveMuxSocketPath(sessionName);
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  /** Set a grace deadline (epoch ms) during which `connect()` retries transient ENOENT/ECONNREFUSED while vibe-mux starts up. */
  public setStartupGraceUntil(epochMs: number): void {
    this.startupGraceUntil = epochMs;
  }

  public connect(options: MuxConnectOptions = {}): Promise<void> {
    if (this.connected && this.eventSocket && !this.eventSocket.destroyed) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.explicitDisconnect = false;
    const pollIntervalMs = options.pollIntervalMs ?? 150;
    const deadline = options.waitTimeoutMs !== undefined
      ? Date.now() + options.waitTimeoutMs
      : this.startupGraceUntil;

    const attempt = async (): Promise<void> => {
      while (true) {
        try {
          await this.openSubscriptionStream();
          return;
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          const retryable = code === 'ENOENT' || code === 'ECONNREFUSED';
          if (!this.explicitDisconnect && retryable && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, pollIntervalMs));
            continue;
          }
          if (!this.explicitDisconnect) {
            this.scheduleReconnect();
          }
          throw err;
        }
      }
    };

    this.connectPromise = attempt().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private openSubscriptionStream(): Promise<void> {
    return new Promise((resolve, reject) => {
      log.info(`[MuxSocketClient] Connecting event stream to socket: ${this.socketPath}`);

      const dir = path.dirname(this.socketPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const subId = `sub_${this.reqId++}`;
      const sock = net.createConnection(this.socketPath);
      this.eventSocket = sock;
      this.buffer = '';
      let settled = false;

      const failConnect = (err: Error) => {
        if (this.eventSocket === sock) {
          this.eventSocket = null;
          this.connected = false;
        }
        if (!settled) {
          settled = true;
          clearTimeout(handshakeTimer);
          reject(err);
        }
      };

      const handshakeTimer = setTimeout(() => {
        sock.destroy();
        failConnect(new Error('vibe-mux events.subscribe handshake timed out'));
      }, 5000);
      handshakeTimer.unref();

      sock.on('connect', () => {
        const subPayload = JSON.stringify({
          id: subId,
          method: 'events.subscribe',
          params: { subscriptions: DEFAULT_EVENT_SUBSCRIPTIONS },
        }) + '\n';
        sock.write(subPayload, (err) => {
          if (err) {
            sock.destroy();
            failConnect(err);
          }
        });
      });

      sock.on('data', (data) => {
        this.buffer += data.toString();
        let newlineIdx: number;
        while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
          const line = this.buffer.slice(0, newlineIdx).trim();
          this.buffer = this.buffer.slice(newlineIdx + 1);
          if (!line) continue;

          try {
            const payload = JSON.parse(line) as Record<string, unknown>;

            // Initial events.subscribe acknowledgement
            if (!settled && payload.id === subId) {
              settled = true;
              clearTimeout(handshakeTimer);
              if (payload.error) {
                const errObj = payload.error as { message?: string };
                sock.destroy();
                if (this.eventSocket === sock) {
                  this.eventSocket = null;
                  this.connected = false;
                }
                reject(new Error(errObj.message || JSON.stringify(payload.error)));
                return;
              }
              this.connected = true;
              if (this.reconnectTimer) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
              }
              log.info('[MuxSocketClient] Subscribed to vibe-mux event stream');
              resolve();
              continue;
            }

            // Server-push event envelope from Rust: { event, data }
            if (typeof payload.event === 'string') {
              const rawEvent = payload.event;
              const normalizedEvent = normalizeMuxEventName(rawEvent);
              const eventData = payload.data ?? {};
              this.dispatchEvent(normalizedEvent, eventData);
              if (rawEvent !== normalizedEvent) {
                this.dispatchEvent(rawEvent, eventData);
              }
              continue;
            }

            // Legacy JSON-RPC notification fallback: { method, params }
            if (!payload.id && typeof payload.method === 'string') {
              const rawMethod = payload.method;
              const normalizedMethod = normalizeMuxEventName(rawMethod);
              const eventData = payload.params ?? {};
              this.dispatchEvent(normalizedMethod, eventData);
              if (rawMethod !== normalizedMethod) {
                this.dispatchEvent(rawMethod, eventData);
              }
            }
          } catch {
            log.warn('[MuxSocketClient] Failed to parse JSON event line:', line);
          }
        }
      });

      sock.on('error', (err) => {
        log.warn('[MuxSocketClient] Event socket error:', err.message);
        failConnect(err);
      });

      sock.on('close', () => {
        const wasConnected = this.connected && this.eventSocket === sock;
        if (this.eventSocket === sock) {
          this.eventSocket = null;
          this.connected = false;
        }
        if (!settled) {
          failConnect(new Error('vibe-mux event stream closed before subscription started'));
        } else if (wasConnected && !this.explicitDisconnect) {
          log.warn('[MuxSocketClient] Event stream closed — will attempt reconnect');
          this.scheduleReconnect();
        }
      });
    });
  }

  /** Schedule a background reconnect attempt without throwing. */
  private scheduleReconnect(delayMs = 5000) {
    if (this.explicitDisconnect || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.explicitDisconnect && !this.connected) {
        this.connect().catch(() => { /* silent — will retry on next close */ });
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  public disconnect() {
    this.explicitDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSocket) {
      this.eventSocket.destroy();
      this.eventSocket = null;
    }
    this.connected = false;
    for (const sock of this.activeRequestSockets) {
      sock.destroy(new Error('vibe-mux client disconnected'));
    }
    this.activeRequestSockets.clear();
  }

  public isConnected(): boolean {
    return this.connected && this.eventSocket !== null && !this.eventSocket.destroyed;
  }

  // ─── Event subscriptions (for server-push notifications) ──────────────────

  public on(event: string, listener: (data: unknown) => void): () => void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event)!.push(listener);
    return () => this.off(event, listener);
  }

  public off(event: string, listener: (data: unknown) => void) {
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      const idx = listeners.indexOf(listener);
      if (idx !== -1) listeners.splice(idx, 1);
    }
  }

  private dispatchEvent(event: string, data: unknown) {
    const listeners = this.eventListeners.get(event) ?? [];
    for (const fn of [...listeners]) {
      try { fn(data); } catch { /* ignore listener errors */ }
    }
  }

  /**
   * Execute a single JSON-RPC request over a fresh per-request Unix socket
   * connection, matching Rust `vibe-mux`'s one-request-per-connection protocol.
   */
  public request<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    options: MuxRequestOptions = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const normalizedParams = normalizeMuxParams(method, params);
    const id = `req_${this.reqId++}`;

    return new Promise((resolve, reject) => {
      let settled = false;
      let buf = '';
      const sock = net.createConnection(this.socketPath);
      this.activeRequestSockets.add(sock);

      const cleanup = () => {
        clearTimeout(timer);
        this.activeRequestSockets.delete(sock);
        if (!sock.destroyed) sock.destroy();
      };

      const finishResolve = (val: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        finishReject(new Error(`Request ${method} timed out`));
      }, timeoutMs);
      timer.unref();

      sock.on('connect', () => {
        const payload = JSON.stringify({ id, method, params: normalizedParams }) + '\n';
        sock.write(payload, (err) => {
          if (err) finishReject(err);
        });
      });

      sock.on('data', (chunk) => {
        buf += chunk.toString();
        const newlineIdx = buf.indexOf('\n');
        if (newlineIdx === -1) return;

        const line = buf.slice(0, newlineIdx).trim();
        if (!line) return;

        try {
          const payload = JSON.parse(line) as { id?: string; result?: T; error?: { message?: string; code?: string } };
          if (payload.error) {
            finishReject(new Error(payload.error.message || JSON.stringify(payload.error)));
          } else {
            finishResolve(payload.result as T);
          }
        } catch {
          finishReject(new Error(`Failed to parse vibe-mux JSON response for ${method}`));
        }
      });

      sock.on('error', (err) => {
        finishReject(err);
      });

      sock.on('close', () => {
        if (!settled) {
          finishReject(new Error(`vibe-mux socket closed before responding to ${method}`));
        }
      });
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MuxManager
// Owns the PTY process (master TUI) and the socket client.
// ─────────────────────────────────────────────────────────────────────────────
export class MuxManager {
  private ptyProcess: pty.IPty | null = null;
  public readonly socketClient: MuxSocketClient;

  /** Callbacks registered to receive pane input events (Phase 4) */
  private paneInputListeners = new Map<string, (data: string) => void>();

  constructor(private readonly sessionName = 'vibe', socketPathOverride?: string) {
    this.socketClient = new MuxSocketClient(sessionName, socketPathOverride);

    // Subscribe to pane input events if pushed by vibe-mux daemon (Phase 4)
    this.socketClient.on('pane.input', (payload: any) => {
      const paneId: string = payload?.pane_id ?? '';
      const text: string   = payload?.text      ?? '';
      const listener = this.paneInputListeners.get(paneId);
      if (listener) listener(text);
    });
  }

  // ─── Binary resolution ────────────────────────────────────────────────────

  public getBinaryPath(): string {
    // 0. Packaged app: binary bundled via electron-builder extraResources.
    //    (In dev, process.resourcesPath points at electron's own resources where
    //     vibe-mux is absent, so this falls through harmlessly.)
    if (process.resourcesPath) {
      const packaged = path.join(process.resourcesPath, 'vibe-mux');
      if (fs.existsSync(packaged)) return packaged;
    }

    // 1. Prefer the locally compiled release build (src/mux)
    const localRelease = path.join(__dirname, '..', '..', 'src', 'mux', 'target', 'release', 'vibe-mux');
    if (fs.existsSync(localRelease)) return localRelease;

    // 2. ~/.local/bin/vibe-mux (installed by cargo install / install.sh)
    const localBin = path.join(os.homedir(), '.local', 'bin', 'vibe-mux');
    if (fs.existsSync(localBin)) return localBin;

    // 3. ~/.cargo/bin/vibe-mux (cargo install default location)
    const cargoBin = path.join(os.homedir(), '.cargo', 'bin', 'vibe-mux');
    if (fs.existsSync(cargoBin)) return cargoBin;

    // 4. PATH lookup
    return 'vibe-mux';
  }

  // ─── PTY / TUI management ─────────────────────────────────────────────────

  public spawnMasterTUI(cols = 220, rows = 50, cwd?: string): pty.IPty {
    if (this.ptyProcess) {
      return this.ptyProcess;
    }

    const binPath = this.getBinaryPath();
    log.info(`[MuxManager] Spawning vibe-mux TUI: ${binPath} --session ${this.sessionName}`);

    const sanitizedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k)) continue;
      sanitizedEnv[k] = v;
    }
    sanitizedEnv.COLORTERM = 'truecolor';
    sanitizedEnv.VIBE_MUX_SESSION = this.sessionName;
    // Expose the socket path so integrations can connect immediately
    sanitizedEnv.VIBE_MUX_SOCKET_PATH = this.socketClient.getSocketPath();

    // Lazy-load node-pty so standalone CLI/headless consumers that never spawn
    // a PTY do not crash on startup when pty.node is built for Electron's ABI.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodePty = require('node-pty') as typeof import('node-pty');
    this.ptyProcess = nodePty.spawn(binPath, ['--session', this.sessionName], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: cwd || process.cwd(),
      env: sanitizedEnv,
    });

    // Give vibe-mux up to 5 s to bind its Unix socket before connect() fails
    this.socketClient.setStartupGraceUntil(Date.now() + 5000);

    processRegistry.register(this.ptyProcess);
    this.ptyProcess.onExit(({ exitCode }) => {
      log.info(`[MuxManager] vibe-mux TUI exited (code ${exitCode})`);
      if (this.ptyProcess) processRegistry.unregister(this.ptyProcess);
      this.ptyProcess = null;
      this.socketClient.setStartupGraceUntil(0);
    });

    return this.ptyProcess;
  }

  public getPty(): pty.IPty | null {
    return this.ptyProcess;
  }

  // ─── Phase 4: Bi-directional pane input ──────────────────────────────────

  /**
   * Register a callback to receive text that the user types inside a specific
   * vibe-mux pane.  Used by the tool-approval queue to receive Y/N answers
   * typed directly in the TUI.
   *
   * Returns an unsubscribe function.
   */
  public onPaneInput(paneId: string, listener: (data: string) => void): () => void {
    this.paneInputListeners.set(paneId, listener);
    return () => { this.paneInputListeners.delete(paneId); };
  }

  /**
   * Write an approval prompt to a pane and wait for the user to type 'y' or 'n'.
   * Uses `pane.wait_for_output` (supported by Rust vibe-mux) alongside direct
   * `onPaneInput` callbacks so approvals do not time out waiting for an
   * unimplemented `pane.input` event.
   * Resolves true if approved within timeoutMs, false otherwise.
   */
  public async waitForPaneApproval(paneId: string, prompt: string, timeoutMs = 60_000): Promise<boolean> {
    // Print the prompt into the pane
    try {
      await this.socketClient.request('pane.send_text', {
        pane_id: paneId,
        text: `\r\n\x1b[33m${prompt}\x1b[0m [y/N]: `,
      });
    } catch {
      return false;
    }

    return new Promise((resolve) => {
      let settled = false;

      const settle = (approved: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(approved);
      };

      const timer = setTimeout(() => settle(false), timeoutMs);
      timer.unref();

      const unsubscribe = this.onPaneInput(paneId, (text) => {
        const answer = text.trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          settle(true);
        } else if (answer !== '') {
          settle(false);
        }
      });

      // Also wait for output match via Rust vibe-mux's supported `pane.wait_for_output`
      this.socketClient
        .request<{ matched_line?: string }>('pane.wait_for_output', {
          pane_id: paneId,
          source: 'recent',
          lines: 20,
          match: { type: 'regex', value: '\\[y/N\\]:\\s*(y|yes|n|no)\\b' },
          timeout_ms: timeoutMs,
          strip_ansi: true,
        }, { timeoutMs: timeoutMs + 2000 })
        .then((res) => {
          const line = res?.matched_line ?? '';
          const m = line.match(/\[y\/N\]:\s*(y|yes|n|no)\b/i);
          if (m) {
            const ans = m[1].toLowerCase();
            settle(ans === 'y' || ans === 'yes');
          }
        })
        .catch(() => {
          // If pane.wait_for_output fails or times out, rely on timeout/onPaneInput
        });
    });
  }

  // ─── Orchestrator pane operations ──────────────────────────────────────────

  /** Create an orchestrator pane in a workspace/tab (accepts camelCase or snake_case params). */
  public async createOrchestrator(params: CreateOrchestratorParams = {}): Promise<unknown> {
    const result = await this.socketClient.request('orchestrator.create', {
      workspace_id: params.workspaceId ?? params.workspace_id,
      tab_id: params.tabId ?? params.tab_id,
      split_pane_id: params.splitPaneId ?? params.split_pane_id,
      split_direction: params.splitDirection ?? params.split_direction,
      focus: params.focus ?? true,
      agent_id: params.agentId ?? params.agent_id,
      cwd: params.cwd,
    });
    return unwrapMuxOrchestrator(result);
  }

  /** Send a prompt to an orchestrator pane. */
  public async orchestratorPrompt(orchestratorId: string, text: string): Promise<unknown> {
    return this.socketClient.request('orchestrator.prompt', {
      orchestrator_id: orchestratorId,
      text,
    });
  }

  /** Approve or deny a tool call in an orchestrator pane. */
  public async orchestratorApprove(orchestratorId: string, toolCallId: string, approved: boolean): Promise<unknown> {
    return this.socketClient.request('orchestrator.approve', {
      orchestrator_id: orchestratorId,
      tool_call_id: toolCallId,
      approved,
    });
  }

  /** Compact context in an orchestrator pane. */
  public async orchestratorCompact(orchestratorId: string): Promise<unknown> {
    return this.socketClient.request('orchestrator.compact', {
      orchestrator_id: orchestratorId,
    });
  }

  /** Abort current operation in an orchestrator pane. */
  public async orchestratorAbort(orchestratorId: string): Promise<unknown> {
    return this.socketClient.request('orchestrator.abort', {
      orchestrator_id: orchestratorId,
    });
  }

  /** List all orchestrator panes (unwrapped to OrchestratorInfo[]). */
  public async orchestratorList(): Promise<unknown[]> {
    const result = await this.socketClient.request('orchestrator.list', {});
    return unwrapMuxOrchestratorList(result);
  }

  /** Get info about a specific orchestrator pane (unwrapped to OrchestratorInfo). */
  public async orchestratorGet(orchestratorId: string): Promise<unknown> {
    const result = await this.socketClient.request('orchestrator.get', {
      orchestrator_id: orchestratorId,
    });
    return unwrapMuxOrchestrator(result);
  }

  /** Send text input to an orchestrator pane (like typing in the input bar). */
  public async orchestratorSend(orchestratorId: string, text: string): Promise<unknown> {
    return this.socketClient.request('orchestrator.send', {
      orchestrator_id: orchestratorId,
      text,
    });
  }

  /** Subscribe to orchestrator status change events. */
  public onOrchestratorStatusChange(listener: (data: unknown) => void): () => void {
    return this.socketClient.on('orchestrator.status_changed', listener);
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────
export const muxManager = new MuxManager('vibe');
