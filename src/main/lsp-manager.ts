/**
 * Real LSP integration (roadmap L1). Spawns language servers as child processes and
 * speaks LSP/JSON-RPC over stdio (Content-Length framing). Lazy per (language, root),
 * graceful when a server binary is absent (the editor's heuristic providers remain).
 *
 * Supported servers (must be installed by the user / install.sh):
 *   ts/js → typescript-language-server --stdio · python → pyright-langserver --stdio
 *   go → gopls · rust → rust-analyzer · c/cpp → clangd
 *   java → jdtls · html → vscode-html-language-server --stdio
 *   css/scss/less → vscode-css-language-server --stdio
 */

import { spawn, ChildProcess, execFileSync } from 'child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import { processRegistry } from './process-registry';

interface ServerDef { cmd: string; args: string[] }

const SERVERS: Record<string, ServerDef> = {
  typescript: { cmd: 'typescript-language-server', args: ['--stdio'] },
  javascript: { cmd: 'typescript-language-server', args: ['--stdio'] },
  python: { cmd: 'pyright-langserver', args: ['--stdio'] },
  go: { cmd: 'gopls', args: [] },
  rust: { cmd: 'rust-analyzer', args: [] },
  c: { cmd: 'clangd', args: [] },
  cpp: { cmd: 'clangd', args: [] },
  java: { cmd: 'jdtls', args: [] },
  html: { cmd: 'vscode-html-language-server', args: ['--stdio'] },
  css: { cmd: 'vscode-css-language-server', args: ['--stdio'] },
  scss: { cmd: 'vscode-css-language-server', args: ['--stdio'] },
  less: { cmd: 'vscode-css-language-server', args: ['--stdio'] },
};

/** Start-up can be slow (jdtls indexes the workspace on first launch), so `initialize` gets longer than ordinary requests. */
const INIT_TIMEOUT_MS = 60_000;

const LSP_CACHE_TTL_MS = 60_000;
const MAX_ROOT_CACHE_ENTRIES = 256;
const binExistsCache = new Map<string, { value: boolean; expiresAt: number }>();
const resolveRootCache = new Map<string, { root: string; expiresAt: number }>();

/** Clear cached binary/root lookups (called on LspManager.disposeAll and in tests). */
export function clearLspCaches(): void {
  binExistsCache.clear();
  resolveRootCache.clear();
}

function binExists(cmd: string): boolean {
  const now = Date.now();
  const cached = binExistsCache.get(cmd);
  if (cached && cached.expiresAt > now) return cached.value;
  let found = false;
  try { execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }); found = true; }
  catch { found = false; }
  binExistsCache.set(cmd, { value: found, expiresAt: now + LSP_CACHE_TTL_MS });
  return found;
}

/** Workspace root for a file: its git toplevel, else the containing directory. */
export function resolveRoot(absPath: string): string {
  const dir = path.dirname(absPath);
  const now = Date.now();
  const cached = resolveRootCache.get(dir);
  if (cached && cached.expiresAt > now) return cached.root;
  let root = dir;
  try { root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim() || dir; }
  catch { root = dir; }
  if (resolveRootCache.size >= MAX_ROOT_CACHE_ENTRIES) {
    const oldest = resolveRootCache.keys().next().value;
    if (oldest !== undefined) resolveRootCache.delete(oldest);
  }
  resolveRootCache.set(dir, { root, expiresAt: now + LSP_CACHE_TTL_MS });
  return root;
}

export function fileUri(absPath: string): string { return pathToFileURL(absPath).href; }

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface LspDiagnosticItem {
  range?: {
    start?: { line?: number; character?: number };
    end?: { line?: number; character?: number };
  };
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

class LspServer {
  private proc: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private opened = new Map<string, number>(); // uri → current open version
  private lastVersionByUri = new Map<string, number>(); // uri → monotonic version surviving didClose
  private openedTextByUri = new Map<string, string>(); // uri → last synced text
  private diagnosticsByUri = new Map<string, { version: number; diagnostics: LspDiagnosticItem[] }>();
  private diagWaiters = new Map<string, Array<{ targetVersion: number; acceptUnversioned: boolean; resolve: (diags: LspDiagnosticItem[] | null) => void }>>();
  private tempSyncUris = new Set<string>(); // URIs temporarily opened only for post-edit checks
  private unversionedTaintedUris = new Set<string>(); // URIs with a prior timed-out unversioned temp open
  private serverEmitsVersions = false;
  private initialized = false;
  private disposed = false;

  constructor(
    private language: string,
    def: ServerDef,
    private root: string,
    private getWindow: () => BrowserWindow | null,
    private onExit?: () => void,
  ) {
    this.proc = spawn(def.cmd, def.args, { cwd: root });
    processRegistry.register(this.proc);
    this.proc.stdout?.on('data', (d: Buffer) => this.onData(d));
    this.proc.stderr?.on('data', () => { /* server logs — ignore */ });
    this.proc.on('exit', () => {
      this.disposed = true;
      processRegistry.unregister(this.proc);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('lsp server exited'));
      }
      this.pending.clear();
      this.flushDiagWaiters();
      this.onExit?.();
    });
    this.proc.on('error', (e) => {
      log.warn(`[lsp:${this.language}] spawn error`, e.message);
      this.disposed = true;
      processRegistry.unregister(this.proc);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(e);
      }
      this.pending.clear();
      this.flushDiagWaiters();
      this.onExit?.();
    });
  }

  private flushDiagWaiters(): void {
    for (const waiters of this.diagWaiters.values()) {
      for (const w of waiters) w.resolve(null);
    }
    this.diagWaiters.clear();
  }

  get isAlive(): boolean {
    return !this.disposed && !this.proc.killed && this.proc.exitCode === null;
  }

  private write(obj: unknown): void {
    const body = JSON.stringify(obj);
    try { this.proc.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`); }
    catch { /* stdin closed */ }
  }

  request(method: string, params: unknown, timeoutMs = 8000): Promise<unknown> {
    if (!this.isAlive) {
      return Promise.reject(new Error('lsp server is not running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('lsp request timeout'));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (method === 'textDocument/didClose' && params && typeof params === 'object') {
      const uri = (params as { textDocument?: { uri?: string } }).textDocument?.uri;
      if (uri) {
        this.opened.delete(uri);
        this.openedTextByUri.delete(uri);
        this.diagnosticsByUri.delete(uri);
        this.tempSyncUris.delete(uri);
      }
    }
    this.write({ jsonrpc: '2.0', method, params });
  }

  private onData(d: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, d]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const m = this.buffer.slice(0, headerEnd).toString('utf-8').match(/Content-Length:\s*(\d+)/i);
      if (!m) { this.buffer = this.buffer.slice(headerEnd + 4); continue; }
      const len = parseInt(m[1], 10);
      const start = headerEnd + 4;
      if (this.buffer.length < start + len) return;
      const body = this.buffer.slice(start, start + len).toString('utf-8');
      this.buffer = this.buffer.slice(start + len);
      try { this.handle(JSON.parse(body)); } catch { /* malformed */ }
    }
  }

  private handle(msg: { id?: number; method?: string; result?: unknown; error?: unknown; params?: { uri: string; version?: number; diagnostics: unknown[] } }): void {
    // Response to one of our requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(msg.error);
        else p.resolve(msg.result);
      }
      return;
    }
    // Server → client notification.
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
      const uri = msg.params.uri;
      const diags = Array.isArray(msg.params.diagnostics)
        ? (msg.params.diagnostics as LspDiagnosticItem[])
        : [];
      const isOpen = this.opened.has(uri);
      const openVersion = this.opened.get(uri);
      // Capture temp-open ownership BEFORE resolving waiters, because w.resolve()
      // synchronously invokes didClose and deletes `uri` from `tempSyncUris`.
      const isTempSyncUri = this.tempSyncUris.has(uri);
      const reportedVersion = typeof msg.params.version === 'number' ? msg.params.version : undefined;
      if (reportedVersion !== undefined) {
        this.serverEmitsVersions = true;
        this.unversionedTaintedUris.delete(uri);
      }

      if (isOpen && reportedVersion !== undefined) {
        this.diagnosticsByUri.set(uri, { version: reportedVersion, diagnostics: diags });
        const waiters = this.diagWaiters.get(uri);
        if (waiters && waiters.length > 0) {
          const remaining: typeof waiters = [];
          for (const w of waiters) {
            if (reportedVersion === w.targetVersion) {
              w.resolve(diags);
            } else if (reportedVersion > w.targetVersion) {
              // Document moved on to a newer revision — do not attribute newer
              // editor diagnostics to the older disk snapshot.
              w.resolve(null);
            } else {
              remaining.push(w);
            }
          }
          if (remaining.length > 0) this.diagWaiters.set(uri, remaining);
          else this.diagWaiters.delete(uri);
        }
      } else if (isOpen && reportedVersion === undefined && !this.serverEmitsVersions && !this.unversionedTaintedUris.has(uri)) {
        // Revision-safe path for LSP servers that omit `params.version`:
        // never fabricate or cache a version, never accept after a prior
        // unversioned timeout on this URI, and only satisfy fresh temp-open
        // waiters whose document revision has not changed since open.
        const waiters = this.diagWaiters.get(uri);
        if (waiters && waiters.length > 0) {
          const remaining: typeof waiters = [];
          for (const w of waiters) {
            if (w.acceptUnversioned && openVersion === w.targetVersion) {
              w.resolve(diags);
            } else {
              remaining.push(w);
            }
          }
          if (remaining.length > 0) this.diagWaiters.set(uri, remaining);
          else this.diagWaiters.delete(uri);
        }
      }

      // Do not broadcast diagnostics for temporary post-edit disk snapshots
      // onto the human editor's unversioned `lsp:diagnostics` marker channel.
      if (!isTempSyncUri) {
        const win = this.getWindow();
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('lsp:diagnostics', { language: this.language, uri, diagnostics: msg.params.diagnostics });
        }
      }
      return;
    }
    // Server → client request (e.g. workspace/configuration) — answer null so servers proceed.
    if (msg.id !== undefined && msg.method) {
      this.write({ jsonrpc: '2.0', id: msg.id, result: null });
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const rootUri = pathToFileURL(this.root).href;
    await this.request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          completion: { completionItem: { snippetSupport: true } },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: {}, rename: { prepareSupport: false }, publishDiagnostics: { versionSupport: true },
        },
        workspace: { workspaceFolders: true, configuration: true },
      },
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
    }, INIT_TIMEOUT_MS);
    this.notify('initialized', {});
    this.initialized = true;
  }

  didOpenOrChange(uri: string, languageId: string, text: string, isTempSync = false): number {
    if (!isTempSync) {
      // Editor took ownership of this URI
      this.tempSyncUris.delete(uri);
    }
    this.openedTextByUri.set(uri, text);
    const v = (this.lastVersionByUri.get(uri) ?? 0) + 1;
    this.lastVersionByUri.set(uri, v);
    if (!this.opened.has(uri)) {
      this.opened.set(uri, v);
      if (isTempSync) this.tempSyncUris.add(uri);
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: v, text } });
      return v;
    } else {
      this.opened.set(uri, v);
      this.notify('textDocument/didChange', { textDocument: { uri, version: v }, contentChanges: [{ text }] });
      return v;
    }
  }

  /**
   * Sync updated document text to a warm LSP server and await the next
   * `publishDiagnostics` notification matching the synced document revision.
   *
   * Preserves editor buffer ownership: if the editor already owns an open buffer
   * for `uri` whose text differs from the disk snapshot, returns `null` rather
   * than overwriting the editor's unsaved view in the shared LSP server.
   * Also returns `null` on timeout when no diagnostics for the current revision
   * are available (preserving `[]` strictly for confirmed clean results).
   */
  syncAndWaitDiagnostics(uri: string, languageId: string, text: string, timeoutMs = 400): Promise<LspDiagnosticItem[] | null> {
    if (!this.isAlive || !this.initialized) {
      return Promise.resolve(null);
    }

    // Do not clobber an open editor buffer that has unsaved changes differing from disk.
    const existingText = this.openedTextByUri.get(uri);
    const wasAlreadyOpen = this.opened.has(uri);
    if (wasAlreadyOpen && existingText !== undefined && existingText !== text) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let settled = false;
      const targetVersion = wasAlreadyOpen
        ? (this.opened.get(uri) ?? 1)
        : this.didOpenOrChange(uri, languageId, text, true);

      // If the exact text was already open and we already have diagnostics for that revision, return them.
      if (wasAlreadyOpen) {
        const cached = this.diagnosticsByUri.get(uri);
        if (this.opened.has(uri) && cached && cached.version === targetVersion) {
          resolve(cached.diagnostics);
          return;
        }
      }

      const waiter = {
        targetVersion,
        acceptUnversioned: !wasAlreadyOpen && !this.unversionedTaintedUris.has(uri),
        resolve: (diags: LspDiagnosticItem[] | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!wasAlreadyOpen && this.opened.get(uri) === targetVersion) {
            this.notify('textDocument/didClose', { textDocument: { uri } });
          }
          resolve(diags);
        },
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const list = this.diagWaiters.get(uri);
        if (list) {
          const next = list.filter((entry) => entry !== waiter);
          if (next.length > 0) this.diagWaiters.set(uri, next);
          else this.diagWaiters.delete(uri);
        }
        const cached = this.diagnosticsByUri.get(uri);
        const result = this.opened.has(uri) && cached && cached.version === targetVersion ? cached.diagnostics : null;
        if (!wasAlreadyOpen && !this.serverEmitsVersions && result === null) {
          // A late unversioned publication from this timed-out temporary open
          // could arrive during a subsequent reopen — taint this URI so later
          // unversioned publications cannot be misattributed to a newer snapshot.
          this.unversionedTaintedUris.add(uri);
        }
        if (!wasAlreadyOpen && this.opened.get(uri) === targetVersion) {
          this.notify('textDocument/didClose', { textDocument: { uri } });
        }
        resolve(result);
      }, timeoutMs);

      const list = this.diagWaiters.get(uri) ?? [];
      list.push(waiter);
      this.diagWaiters.set(uri, list);
      this.notify('textDocument/didSave', { textDocument: { uri }, text });
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('lsp server disposed'));
    }
    this.pending.clear();
    this.flushDiagWaiters();
    processRegistry.unregister(this.proc);
    try { this.notify('exit', null); this.proc.kill(); } catch { /* already gone */ }
  }
}

export class LspManager {
  private servers = new Map<string, LspServer>();
  private starting = new Map<string, Promise<boolean>>();
  private window: BrowserWindow | null = null;

  setWindow(w: BrowserWindow): void { this.window = w; }
  available(language: string): boolean { const d = SERVERS[language]; return !!d && binExists(d.cmd); }

  async ensure(language: string, absPath: string): Promise<boolean> {
    const def = SERVERS[language];
    if (!def || !this.window || !absPath) return false;
    const root = resolveRoot(absPath);
    const key = `${language}:${root}`;
    const existing = this.servers.get(key);
    if (existing) {
      if (existing.isAlive) return true;
      this.servers.delete(key);
    }
    const inflight = this.starting.get(key);
    if (inflight) return inflight;
    if (!binExists(def.cmd)) return false;

    const startPromise = (async (): Promise<boolean> => {
      let srv: LspServer | null = null;
      try {
        srv = new LspServer(language, def, root, () => this.window, () => {
          if (this.servers.get(key) === srv) {
            this.servers.delete(key);
          }
        });
        await srv.initialize();
        if (!srv.isAlive) {
          srv.dispose();
          return false;
        }
        this.servers.set(key, srv);
        log.info(`[lsp] started ${def.cmd} for ${language} @ ${root}`);
        return true;
      } catch (e) {
        log.warn(`[lsp] failed to start ${def.cmd}:`, e);
        srv?.dispose();
        if (this.servers.get(key) === srv) {
          this.servers.delete(key);
        }
        return false;
      } finally {
        this.starting.delete(key);
      }
    })();

    this.starting.set(key, startPromise);
    return startPromise;
  }

  get(language: string, absPath: string): LspServer | undefined {
    if (this.servers.size === 0) return undefined;
    const key = `${language}:${resolveRoot(absPath)}`;
    const srv = this.servers.get(key);
    if (srv && !srv.isAlive) {
      this.servers.delete(key);
      return undefined;
    }
    return srv;
  }

  /**
   * Collect diagnostics from an already-warm LSP server for `language` and `absPath`.
   * Returns `null` if no warm server is currently running (never triggers a slow cold boot).
   */
  async syncAndCollectDiagnostics(
    language: string,
    absPath: string,
    content: string,
    timeoutMs = 400,
  ): Promise<LspDiagnosticItem[] | null> {
    const srv = this.get(language, absPath);
    if (!srv) return null;
    return srv.syncAndWaitDiagnostics(fileUri(absPath), language, content, timeoutMs);
  }

  disposeAll(): void {
    for (const s of this.servers.values()) s.dispose();
    this.servers.clear();
    this.starting.clear();
    clearLspCaches();
  }
}

export const lspManager = new LspManager();
