import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import * as fs from 'fs';
import * as pty from 'node-pty';
import { processRegistry } from './process-registry';
import log from 'electron-log';

export interface VibeMuxRequest {
  method: string;
  params: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// MuxSocketClient
// JSON-RPC client over a Unix domain socket connecting to the vibe-mux daemon.
// Resolves the socket path using the same logic as the vibe-mux binary:
//   named session → ~/.config/vibe-mux/sessions/<name>/vibe-mux.sock
//   default        → ~/.config/vibe-mux/vibe-mux.sock
// ─────────────────────────────────────────────────────────────────────────────
export class MuxSocketClient {
  private socketPath: string;
  private client: net.Socket | null = null;
  private reqId = 1;
  private pendingRequests = new Map<string, { resolve: (val: any) => void; reject: (err: any) => void }>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private buffer = '';
  private eventListeners = new Map<string, Array<(data: unknown) => void>>();

  constructor(private readonly sessionName = 'vibe') {
    // Named session socket path (mirrors vibe-mux session.rs: api_socket_path_for)
    const configDir = path.join(os.homedir(), '.config', 'vibe-mux');
    this.socketPath = sessionName === 'default'
      ? path.join(configDir, 'vibe-mux.sock')
      : path.join(configDir, 'sessions', sessionName, 'vibe-mux.sock');
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.client) {
        return resolve();
      }

      log.info(`[MuxSocketClient] Connecting to socket: ${this.socketPath}`);

      const dir = path.dirname(this.socketPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      this.client = net.createConnection(this.socketPath);

      this.client.on('connect', () => {
        log.info('[MuxSocketClient] Connected to vibe-mux socket');
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        resolve();
      });

      this.client.on('data', (data) => {
        this.buffer += data.toString();
        this.processBuffer();
      });

      this.client.on('error', (err) => {
        log.warn('[MuxSocketClient] Socket error:', err.message);
        this.client = null;
        reject(err);
        this.scheduleReconnect();
      });

      this.client.on('close', () => {
        log.warn('[MuxSocketClient] Socket closed — will attempt reconnect');
        this.client = null;
        this.pendingRequests.clear();
        this.scheduleReconnect();
      });
    });
  }

  /** Schedule a background reconnect attempt without throwing. */
  private scheduleReconnect(delayMs = 5000) {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.client) {
        this.connect().catch(() => { /* silent — will retry on next close */ });
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  public disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.client) {
      this.client.destroy();
      this.client = null;
    }
  }

  public isConnected(): boolean {
    return this.client !== null && !this.client.destroyed;
  }

  private processBuffer() {
    let newlineIdx;
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);

      if (!line) continue;

      try {
        const payload = JSON.parse(line);

        // JSON-RPC response for a pending request
        if (payload.id && this.pendingRequests.has(payload.id)) {
          const { resolve, reject } = this.pendingRequests.get(payload.id)!;
          this.pendingRequests.delete(payload.id);
          if (payload.error) {
            reject(new Error(payload.error.message || JSON.stringify(payload.error)));
          } else {
            resolve(payload.result);
          }
          continue;
        }

        // JSON-RPC notification (server-push events, no id)
        if (!payload.id && payload.method) {
          this.dispatchEvent(payload.method, payload.params ?? {});
        }
      } catch (err) {
        log.warn('[MuxSocketClient] Failed to parse JSON response:', line);
      }
    }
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
    for (const fn of listeners) {
      try { fn(data); } catch { /* ignore listener errors */ }
    }
  }

  public request<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.client || this.client.destroyed) {
        return reject(new Error('vibe-mux socket not connected'));
      }

      const id = `req_${this.reqId++}`;
      this.pendingRequests.set(id, { resolve, reject });

      // Timeout pending requests after 10 s to avoid accumulation
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`Request ${method} timed out`));
        }
      }, 10000);

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.client.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRequests.delete(id);
          reject(err);
        }
      });

      // Store cleanup ref so we can clear timer on resolve/reject
      const origResolve = resolve;
      const origReject = reject;
      this.pendingRequests.set(id, {
        resolve: (val) => { clearTimeout(timer); origResolve(val); },
        reject:  (err) => { clearTimeout(timer); origReject(err); },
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

  constructor(private readonly sessionName = 'vibe') {
    this.socketClient = new MuxSocketClient(sessionName);

    // Subscribe to pane input events pushed by vibe-mux daemon (Phase 4)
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

    // 2. ~/.local/bin/vibe-mux (installed by cargo install)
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

    this.ptyProcess = pty.spawn(binPath, ['--session', this.sessionName], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: cwd || process.cwd(),
      env: sanitizedEnv,
    });

    processRegistry.register(this.ptyProcess);
    this.ptyProcess.onExit(({ exitCode }) => {
      log.info(`[MuxManager] vibe-mux TUI exited (code ${exitCode})`);
      if (this.ptyProcess) processRegistry.unregister(this.ptyProcess);
      this.ptyProcess = null;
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
   * Resolves true if approved within timeoutMs, false otherwise.
   */
  public async waitForPaneApproval(paneId: string, prompt: string, timeoutMs = 60_000): Promise<boolean> {
    if (!this.socketClient.isConnected()) return false;

    // Print the prompt into the pane
    await this.socketClient.request('pane.send_text', {
      pane_id: paneId,
      text: `\r\n\x1b[33m${prompt}\x1b[0m [y/N]: `,
    }).catch(() => {});

    return new Promise((resolve) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          unsubscribe();
          resolve(false);
        }
      }, timeoutMs);

      const unsubscribe = this.onPaneInput(paneId, (text) => {
        if (settled) return;
        const answer = text.trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          settled = true;
          clearTimeout(timer);
          unsubscribe();
          resolve(true);
        } else if (answer !== '') {
          settled = true;
          clearTimeout(timer);
          unsubscribe();
          resolve(false);
        }
      });
    });
  }

  // ─── Orchestrator pane operations ──────────────────────────────────────────

  /** Create an orchestrator pane in a workspace/tab. */
  public async createOrchestrator(params: {
    workspaceId?: string;
    tabId?: string;
    splitPaneId?: string;
    splitDirection?: 'right' | 'down';
    focus?: boolean;
    agentId?: string;
    cwd?: string;
  }): Promise<unknown> {
    return this.socketClient.request('orchestrator.create', {
      workspace_id: params.workspaceId,
      tab_id: params.tabId,
      split_pane_id: params.splitPaneId,
      split_direction: params.splitDirection,
      focus: params.focus ?? true,
      agent_id: params.agentId,
      cwd: params.cwd,
    });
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

  /** List all orchestrator panes. */
  public async orchestratorList(): Promise<unknown> {
    return this.socketClient.request('orchestrator.list', {});
  }

  /** Get info about a specific orchestrator pane. */
  public async orchestratorGet(orchestratorId: string): Promise<unknown> {
    return this.socketClient.request('orchestrator.get', {
      orchestrator_id: orchestratorId,
    });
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
