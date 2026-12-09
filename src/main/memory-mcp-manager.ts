/**
 * MemoryMcpManager — Vibe-owned lifecycle for the standalone OpenBrain MCP
 * server (FIX_PLAN E2). The server itself (memory-mcp-server.ts) is a normal
 * stdio MCP entry point external clients can spawn directly; this manager lets
 * Vibe launch a managed instance, register it in the shared ProcessRegistry so
 * it is killed on app quit (no orphan), and stop it on demand.
 *
 * The manager is intentionally generic over the launch spec so it is testable
 * under plain node (the lifecycle/teardown proof) while production resolves the
 * real entry via resolveMemoryMcpLaunch().
 */
import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import log from 'electron-log';
import { processRegistry } from './process-registry';

export interface McpLaunchSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/**
 * Resolve how to launch the OpenBrain MCP server: run the compiled JS bundle
 * (`dist/main/memory-mcp-server.js`) through Electron-as-node (or plain Node).
 * Electron is required lazily so this module stays importable under plain node.
 */
export function resolveMemoryMcpLaunch(): McpLaunchSpec {
  let packaged = false;
  if (process.versions?.electron) {
    try {
      const electron = require('electron') as { app?: { isPackaged?: boolean } };
      packaged = !!electron.app?.isPackaged;
    } catch { /* not running inside Electron — treat as dev */ }
  }

  const sameDirJs = join(__dirname, 'memory-mcp-server.js');
  if (packaged) {
    return {
      command: process.execPath,
      args: [sameDirJs],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  const entryJs = existsSync(sameDirJs)
    ? sameDirJs
    : join(process.cwd(), 'dist', 'main', 'memory-mcp-server.js');
  return {
    command: process.execPath,
    args: [entryJs],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

class MemoryMcpManager {
  private child: ChildProcess | null = null;

  /** Start the managed MCP server (idempotent). Returns the child PID. */
  start(spec: McpLaunchSpec): number | undefined {
    if (this.child && !this.child.killed) return this.child.pid;

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(spec.env ?? {}) },
    });
    this.child = child;
    processRegistry.register(child);

    child.on('exit', (code) => {
      processRegistry.unregister(child);
      if (this.child === child) this.child = null;
      log.info(`[MemoryMcp] server exited (code=${code ?? 'signal'})`);
    });
    child.on('error', (err) => log.error('[MemoryMcp] spawn error:', err));

    log.info(`[MemoryMcp] started OpenBrain MCP server pid=${child.pid}`);
    return child.pid;
  }

  /** Stop the managed server if running. */
  stop(): void {
    const child = this.child;
    if (!child) return;
    try { child.kill('SIGTERM'); } catch { /* already exited */ }
    processRegistry.unregister(child);
    this.child = null;
  }

  isRunning(): boolean {
    return !!this.child && !this.child.killed;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
}

export const memoryMcpManager = new MemoryMcpManager();
