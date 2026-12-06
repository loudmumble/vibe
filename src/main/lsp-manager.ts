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

function binExists(cmd: string): boolean {
  try { execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

/** Workspace root for a file: its git toplevel, else the containing directory. */
export function resolveRoot(absPath: string): string {
  const dir = path.dirname(absPath);
  try { return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim() || dir; }
  catch { return dir; }
}

export function fileUri(absPath: string): string { return pathToFileURL(absPath).href; }

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

class LspServer {
  private proc: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private opened = new Map<string, number>(); // uri → version
  private initialized = false;

  constructor(private language: string, def: ServerDef, private root: string, private window: BrowserWindow) {
    this.proc = spawn(def.cmd, def.args, { cwd: root });
    processRegistry.register(this.proc);
    this.proc.stdout?.on('data', (d: Buffer) => this.onData(d));
    this.proc.stderr?.on('data', () => { /* server logs — ignore */ });
    this.proc.on('exit', () => { processRegistry.unregister(this.proc); for (const p of this.pending.values()) p.reject(new Error('lsp server exited')); this.pending.clear(); });
    this.proc.on('error', (e) => log.warn(`[lsp:${this.language}] spawn error`, e.message));
  }

  private write(obj: unknown): void {
    const body = JSON.stringify(obj);
    try { this.proc.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`); }
    catch { /* stdin closed */ }
  }

  request(method: string, params: unknown, timeoutMs = 8000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('lsp request timeout')); } }, timeoutMs);
    });
  }

  notify(method: string, params: unknown): void { this.write({ jsonrpc: '2.0', method, params }); }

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

  private handle(msg: { id?: number; method?: string; result?: unknown; error?: unknown; params?: { uri: string; diagnostics: unknown[] } }): void {
    // Response to one of our requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); if (msg.error) p.reject(msg.error); else p.resolve(msg.result); }
      return;
    }
    // Server → client notification.
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('lsp:diagnostics', { language: this.language, uri: msg.params.uri, diagnostics: msg.params.diagnostics });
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
          definition: {}, rename: { prepareSupport: false }, publishDiagnostics: {},
        },
        workspace: { workspaceFolders: true, configuration: true },
      },
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
    }, INIT_TIMEOUT_MS);
    this.notify('initialized', {});
    this.initialized = true;
  }

  didOpenOrChange(uri: string, languageId: string, text: string): void {
    if (!this.opened.has(uri)) {
      this.opened.set(uri, 1);
      this.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } });
    } else {
      const v = (this.opened.get(uri) ?? 1) + 1;
      this.opened.set(uri, v);
      this.notify('textDocument/didChange', { textDocument: { uri, version: v }, contentChanges: [{ text }] });
    }
  }

  dispose(): void { processRegistry.unregister(this.proc); try { this.notify('exit', null); this.proc.kill(); } catch { /* already gone */ } }
}

class LspManager {
  private servers = new Map<string, LspServer>();
  private window: BrowserWindow | null = null;

  setWindow(w: BrowserWindow): void { this.window = w; }
  available(language: string): boolean { const d = SERVERS[language]; return !!d && binExists(d.cmd); }

  async ensure(language: string, absPath: string): Promise<boolean> {
    const def = SERVERS[language];
    if (!def || !this.window || !absPath) return false;
    const root = resolveRoot(absPath);
    const key = `${language}:${root}`;
    if (this.servers.has(key)) return true;
    if (!binExists(def.cmd)) return false;
    try {
      const srv = new LspServer(language, def, root, this.window);
      await srv.initialize();
      this.servers.set(key, srv);
      log.info(`[lsp] started ${def.cmd} for ${language} @ ${root}`);
      return true;
    } catch (e) {
      log.warn(`[lsp] failed to start ${def.cmd}:`, e);
      return false;
    }
  }

  get(language: string, absPath: string): LspServer | undefined { return this.servers.get(`${language}:${resolveRoot(absPath)}`); }
  disposeAll(): void { for (const s of this.servers.values()) s.dispose(); this.servers.clear(); }
}

export const lspManager = new LspManager();
