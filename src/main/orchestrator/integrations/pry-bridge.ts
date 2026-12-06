/**
 * PryBridge — MCP client that connects Vibe to Pry's security testing tools.
 * Spawns `pry mcp` as a child process and communicates via MCP stdio protocol.
 */

import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as readline from 'readline';
import log from 'electron-log';
import { processRegistry } from '../../process-registry';

export interface PryTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message: string };
}

export class PryBridge extends EventEmitter {
  private process: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private requestId = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private tools: PryTool[] = [];
  private _connected = false;

  /** Timeout for individual JSON-RPC requests (ms) */
  private readonly REQUEST_TIMEOUT = 30_000;

  get connected(): boolean { return this._connected; }

  async connect(pryBinaryPath?: string): Promise<void> {
    if (this._connected) {
      log.warn('[PryBridge] Already connected');
      return;
    }

    const bin = pryBinaryPath || 'pry';
    log.info(`[PryBridge] Spawning: ${bin} mcp`);

    this.process = spawn(bin, ['mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    processRegistry.register(this.process);

    if (!this.process.stdout || !this.process.stdin) {
      throw new Error('Failed to open stdio pipes for pry mcp');
    }

    this.rl = readline.createInterface({ input: this.process.stdout });
    this.rl.on('line', (line) => this.handleLine(line));

    this.process.stderr?.on('data', (data: Buffer) => {
      log.warn('[PryBridge] stderr:', data.toString().trim());
    });

    this.process.on('error', (err) => {
      log.error('[PryBridge] Process error:', err.message);
      this.cleanup();
      this.emit('error', err);
    });

    this.process.on('exit', (code) => {
      log.info(`[PryBridge] Process exited with code ${code}`);
      this.cleanup();
      this.emit('disconnected', code);
    });

    // Initialize MCP handshake
    await this.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'vibe', version: '1.0.0' },
    });

    // Send initialized notification (no response expected)
    this.notify('notifications/initialized', {});

    // Fetch tool list
    const toolsResult = await this.send('tools/list', {}) as { tools: PryTool[] };
    this.tools = toolsResult.tools || [];

    this._connected = true;
    this.emit('connected', this.tools);
    log.info(`[PryBridge] Connected with ${this.tools.length} tools`);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this._connected) {
      throw new Error('Not connected to Pry');
    }
    return this.send('tools/call', { name, arguments: args });
  }

  getTools(): PryTool[] {
    return this.tools;
  }

  disconnect(): void {
    if (this.process) {
      log.info('[PryBridge] Disconnecting');
      this.process.kill();
    }
    this.cleanup();
  }

  private cleanup(): void {
    this._connected = false;
    if (this.process) processRegistry.unregister(this.process);

    // Reject all pending requests
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('PryBridge disconnected'));
      this.pending.delete(id);
    }

    this.rl?.close();
    this.rl = null;
    this.process = null;
    this.tools = [];
  }

  private send(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.process?.stdin?.writable) {
        reject(new Error('PryBridge stdin not writable'));
        return;
      }

      const id = ++this.requestId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`PryBridge request ${method} (id=${id}) timed out after ${this.REQUEST_TIMEOUT}ms`));
      }, this.REQUEST_TIMEOUT);

      this.pending.set(id, { resolve, reject, timer });

      const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      this.process.stdin.write(msg + '\n');
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.process?.stdin?.writable) {
      log.warn('[PryBridge] Cannot send notification, stdin not writable');
      return;
    }
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.process.stdin.write(msg + '\n');
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;

    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch (_e: unknown) {
      log.warn('[PryBridge] Failed to parse JSON-RPC line:', line.slice(0, 200));
      return;
    }

    if (msg.id !== undefined) {
      const pending = this.pending.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message));
        } else {
          pending.resolve(msg.result);
        }
      }
    }
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

let bridge: PryBridge | null = null;

export function getPryBridge(): PryBridge {
  if (!bridge) {
    bridge = new PryBridge();
  }
  return bridge;
}
