/**
 * local-comfy-process.ts — Optional Start/Stop process manager for a user-installed
 * local ComfyUI directory (`main.py`). Never auto-downloads PyTorch or models.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadComfyUIConfig } from './comfyui-config';

const MAX_LOG_LINES = 200;

export interface LocalComfyProcessStatus {
  running: boolean;
  pid?: number;
  dir?: string;
  startedAt?: number;
  lastExitCode?: number | null;
  logs: string[];
}

class LocalComfyProcessManager {
  private child: ChildProcess | null = null;
  private startedAt: number | undefined;
  private dir: string | undefined;
  private lastExitCode: number | null | undefined;
  private readonly logRing: string[] = [];

  private pushLog(line: string): void {
    const clean = line.replace(/\r/g, '').trimEnd();
    if (!clean) return;
    this.logRing.push(clean);
    if (this.logRing.length > MAX_LOG_LINES) {
      this.logRing.splice(0, this.logRing.length - MAX_LOG_LINES);
    }
  }

  public getStatus(): LocalComfyProcessStatus {
    return {
      running: Boolean(this.child && !this.child.killed && this.child.exitCode === null),
      pid: this.child?.pid,
      dir: this.dir,
      startedAt: this.startedAt,
      lastExitCode: this.lastExitCode,
      logs: [...this.logRing],
    };
  }

  public start(customDir?: string, customPython?: string): { ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string } {
    if (this.child && this.child.exitCode === null) {
      return { ok: true, status: this.getStatus() };
    }

    const cfg = loadComfyUIConfig();
    const targetDir = (customDir ?? cfg.localComfyDir ?? '').trim();
    if (!targetDir) {
      return { ok: false, error: 'Set a Local ComfyUI Directory in Settings first (folder containing main.py)' };
    }

    const resolvedDir = path.resolve(targetDir);
    const mainPy = path.join(resolvedDir, 'main.py');
    if (!fs.existsSync(mainPy) || !fs.statSync(mainPy).isFile()) {
      return { ok: false, error: `main.py not found inside ${resolvedDir}` };
    }

    const pythonCandidates = [
      (customPython ?? cfg.localPythonPath ?? '').trim(),
      path.join(resolvedDir, 'venv', 'bin', 'python'),
      path.join(resolvedDir, '.venv', 'bin', 'python'),
      path.join(resolvedDir, 'venv', 'Scripts', 'python.exe'),
      'python3',
    ].filter(Boolean);

    const pythonBin = pythonCandidates.find((c) => c === 'python3' || fs.existsSync(c)) || 'python3';

    let listenPort = '8188';
    try {
      const parsed = new URL(cfg.baseUrl);
      if (parsed.port) listenPort = parsed.port;
    } catch {
      // default 8188
    }

    this.logRing.length = 0;
    this.lastExitCode = undefined;
    this.dir = resolvedDir;
    this.startedAt = Date.now();
    this.pushLog(`[vibe] Starting local ComfyUI: ${pythonBin} main.py --listen 127.0.0.1 --port ${listenPort}`);

    const proc = spawn(pythonBin, ['main.py', '--listen', '127.0.0.1', '--port', listenPort], {
      cwd: resolvedDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = proc;

    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) this.pushLog(line);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) this.pushLog(line);
    });
    proc.on('error', (err) => {
      this.pushLog(`[vibe] ComfyUI process error: ${err.message}`);
    });
    proc.on('exit', (code) => {
      this.lastExitCode = code;
      this.pushLog(`[vibe] ComfyUI exited with code ${String(code)}`);
      if (this.child === proc) {
        this.child = null;
      }
    });

    return { ok: true, status: this.getStatus() };
  }

  public stop(): LocalComfyProcessStatus {
    const proc = this.child;
    if (proc && proc.exitCode === null) {
      this.pushLog('[vibe] Stopping local ComfyUI process...');
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 4_000);
    }
    this.child = null;
    return this.getStatus();
  }
}

export const localComfyProcess = new LocalComfyProcessManager();
