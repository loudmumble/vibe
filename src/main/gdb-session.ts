/**
 * gdb-session — a single long-lived gdb subprocess (PTY) so the debugger keeps
 * state across commands (breakpoints, run/continue, inspect all share ONE gdb).
 *
 * Replaces the previous per-command `printf '<cmd>' | gdb …` one-shots, which
 * spawned a fresh gdb for every command and therefore could not hold a
 * breakpoint or program state between commands.
 */

import * as pty from 'node-pty';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import type { BrowserWindow } from 'electron';
import { processRegistry } from './process-registry';
import { buildSandboxCommand, resolveSandboxBackend } from './sandbox/execution-backend';
import { getSandboxConfig } from './sandbox/sandbox-config';

let gdbProc: pty.IPty | null = null;

export function isGdbRunning(): boolean {
  return gdbProc !== null;
}

export function startGdbSession(
  window: BrowserWindow,
  binaryPath: string,
  args: string,
  cwd?: string,
): { success: boolean; error?: string } {
  stopGdbSession();

  if (!binaryPath || !binaryPath.trim()) {
    return { success: false, error: 'No binary specified.' };
  }

  // Build argv without a shell — no string interpolation, no injection surface.
  const gdbArgs = ['-q', '--nx'];
  const extra = args && args.trim() ? args.trim().split(/\s+/) : [];
  if (extra.length > 0) gdbArgs.push('--args', binaryPath, ...extra);
  else gdbArgs.push(binaryPath);

  const sanitizedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k)) continue;
    sanitizedEnv[k] = v;
  }
  sanitizedEnv.TERM = 'xterm-256color';

  let spawnExecutable = 'gdb';
  let spawnArgs = gdbArgs;
  let spawnEnv: Record<string, string> = sanitizedEnv;

  const backend = resolveSandboxBackend(getSandboxConfig().backend);
  if (backend === 'bwrap') {
    const sandboxed = buildSandboxCommand('gdb', gdbArgs, {
      profile: 'exploit-lab',
      cwd: path.dirname(binaryPath),
      backend: 'bwrap',
      allowNetwork: false,
    });
    spawnExecutable = sandboxed.executable;
    spawnArgs = sandboxed.args;
    const scrubbedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(sandboxed.env)) {
      if (v !== undefined) scrubbedEnv[k] = v;
    }
    scrubbedEnv.TERM = 'xterm-256color';
    spawnEnv = scrubbedEnv;
    log.info('[gdb-session] starting gdb inside bwrap exploit-lab sandbox (offline)');
  }

  let proc: pty.IPty;
  try {
    proc = pty.spawn(spawnExecutable, spawnArgs, {
      name: 'xterm-256color',
      cols: 200,
      rows: 50,
      cwd: cwd || os.tmpdir(),
      env: spawnEnv,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('[gdb-session] spawn failed:', msg);
    gdbProc = null;
    return {
      success: false,
      error: msg.includes('ENOENT')
        ? spawnExecutable === 'bwrap'
          ? 'bwrap not found — install bubblewrap or switch sandbox backend.'
          : 'gdb not found — install gdb to use the debugger.'
        : msg,
    };
  }

  gdbProc = proc;
  processRegistry.register(proc);
  proc.onData((d: string) => {
    if (gdbProc === proc && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('gdb:data', d);
    }
  });
  proc.onExit(({ exitCode }) => {
    processRegistry.unregister(proc);
    if (gdbProc === proc) {
      gdbProc = null;
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('gdb:exit', exitCode);
      }
    }
  });

  return { success: true };
}

export function sendGdbCommand(cmd: string): { success: boolean; error?: string } {
  if (!gdbProc) return { success: false, error: 'No active gdb session — load a binary first.' };
  gdbProc.write(cmd + '\r');
  return { success: true };
}

export function stopGdbSession(): void {
  if (gdbProc) {
    processRegistry.unregister(gdbProc);
    try { gdbProc.kill(); } catch { /* already exited */ }
    gdbProc = null;
  }
}
