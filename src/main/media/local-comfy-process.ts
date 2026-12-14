/**
 * local-comfy-process.ts — Optional Start/Stop process manager for a user-installed
 * local ComfyUI directory (`main.py`). Never auto-downloads PyTorch or models.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { processRegistry } from '../process-registry';
import { loadComfyUIConfig } from './comfyui-config';

const MAX_LOG_LINES = 200;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 500;

export interface LocalComfyProcessStatus {
  running: boolean;
  stopping?: boolean;
  pid?: number;
  dir?: string;
  startedAt?: number;
  lastExitCode?: number | null;
  logs: string[];
}

class LocalComfyProcessManager {
  private child: ChildProcess | null = null;
  private stopping = false;
  private killTimer: NodeJS.Timeout | null = null;
  private startedAt: number | undefined;
  private dir: string | undefined;
  private lastExitCode: number | null | undefined;
  private readonly logRing: string[] = [];
  private readyInFlight: Promise<{ ok: true; startedNow: boolean } | { ok: false; error: string }> | null = null;

  private pushLog(line: string): void {
    const clean = line.replace(/\r/g, '').trimEnd();
    if (!clean) return;
    this.logRing.push(clean);
    if (this.logRing.length > MAX_LOG_LINES) {
      this.logRing.splice(0, this.logRing.length - MAX_LOG_LINES);
    }
  }

  private clearKillTimer(): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
  }

  /**
   * Detect whether the ComfyUI Python environment has PyTorch compiled/available
   * without CUDA/ROCm/MPS GPU support so we automatically pass `--cpu` instead
   * of letting ComfyUI crash with `Torch not compiled with CUDA enabled`.
   */
  private needsCpuFlag(pythonBin: string): boolean {
    try {
      const res = spawnSync(
        pythonBin,
        [
          '-c',
          'import torch; has_gpu = bool(torch.cuda.is_available() or (getattr(getattr(torch, "backends", None), "mps", None) and torch.backends.mps.is_available())); raise SystemExit(0 if has_gpu else 2)',
        ],
        { timeout: 5_000, stdio: 'ignore' },
      );
      return res.status === 2;
    } catch {
      return false;
    }
  }

  public getStatus(): LocalComfyProcessStatus {
    const alive = Boolean(this.child && this.child.exitCode === null);
    return {
      running: alive && !this.stopping,
      stopping: alive && this.stopping,
      pid: this.child?.pid,
      dir: this.dir,
      startedAt: this.startedAt,
      lastExitCode: this.lastExitCode,
      logs: [...this.logRing],
    };
  }

  public async start(
    customDir?: string,
    customPython?: string,
  ): Promise<{ ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string }> {
    if (this.stopping && this.child && this.child.exitCode === null) {
      return { ok: false, error: 'Local ComfyUI is currently stopping; wait for it to exit before restarting' };
    }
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

    const args = ['main.py', '--listen', '127.0.0.1', '--port', listenPort];
    if (this.needsCpuFlag(pythonBin)) {
      args.push('--cpu');
    }

    this.clearKillTimer();
    this.stopping = false;
    this.logRing.length = 0;
    this.lastExitCode = undefined;
    this.dir = resolvedDir;
    this.startedAt = Date.now();
    this.pushLog(`[vibe] Starting local ComfyUI: ${pythonBin} ${args.join(' ')}`);

    const proc = spawn(pythonBin, args, {
      cwd: resolvedDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = proc;
    processRegistry.register(proc);

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      for (const line of chunk.toString('utf8').split('\n')) this.pushLog(line);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (this.child !== proc) return;
      for (const line of chunk.toString('utf8').split('\n')) this.pushLog(line);
    });
    proc.on('exit', (code) => {
      processRegistry.unregister(proc);
      if (this.child !== proc) return;
      this.clearKillTimer();
      this.stopping = false;
      this.lastExitCode = code;
      this.pushLog(`[vibe] ComfyUI exited with code ${String(code)}`);
      this.child = null;
    });

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (res: { ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      proc.once('spawn', () => {
        finish({ ok: true, status: this.getStatus() });
      });

      proc.on('error', (err: NodeJS.ErrnoException) => {
        processRegistry.unregister(proc);
        if (this.child === proc) {
          this.clearKillTimer();
          this.stopping = false;
          this.child = null;
        }
        const detail = err.code === 'ENOENT'
          ? `Python executable not found: ${pythonBin}`
          : `Failed to start local ComfyUI: ${err.message}`;
        this.pushLog(`[vibe] ${detail}`);
        finish({ ok: false, error: detail });
      });
    });
  }

  /**
   * Ensure local ComfyUI is online, launching it on demand if configured and
   * waiting until `checkOnline()` returns true. Deduplicates concurrent callers
   * so multiple uploads/requests never race to spawn duplicate instances.
   */
  public async ensureReady(
    checkOnline: () => Promise<boolean>,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
      customDir?: string;
      customPython?: string;
    } = {},
  ): Promise<{ ok: true; startedNow: boolean } | { ok: false; error: string }> {
    if (opts.signal?.aborted) {
      return { ok: false, error: 'Cancelled while starting local ComfyUI' };
    }
    try {
      if (await checkOnline()) {
        return { ok: true, startedNow: false };
      }
    } catch {
      // Offline — proceed to on-demand launch
    }

    if (this.readyInFlight) {
      opts.onStatus?.('Waiting for local ComfyUI to finish starting…');
      return this.readyInFlight;
    }

    const run = (async (): Promise<{ ok: true; startedNow: boolean } | { ok: false; error: string }> => {
      opts.onStatus?.('Starting local ComfyUI on demand…');
      const startRes = await this.start(opts.customDir, opts.customPython);
      if (!startRes.ok) {
        return { ok: false, error: startRes.error };
      }

      const timeoutMs = Math.max(2_000, opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        if (opts.signal?.aborted) {
          return { ok: false, error: 'Cancelled while waiting for local ComfyUI to start' };
        }
        try {
          if (await checkOnline()) {
            return { ok: true, startedNow: true };
          }
        } catch {
          // keep polling
        }
        // If our managed child already exited before coming online, fail fast with recent logs.
        if (!this.child || this.child.exitCode !== null) {
          const tail = this.logRing.slice(-6).join(' | ');
          return {
            ok: false,
            error: `Local ComfyUI exited during startup (code ${String(this.lastExitCode ?? 'unknown')})${tail ? `: ${tail}` : ''}`,
          };
        }
        await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS));
      }

      const tail = this.logRing.slice(-4).join(' | ');
      return {
        ok: false,
        error: `Timed out waiting ${Math.round(timeoutMs / 1000)}s for local ComfyUI to respond${tail ? ` (${tail})` : ''}`,
      };
    })();

    this.readyInFlight = run;
    try {
      return await run;
    } finally {
      if (this.readyInFlight === run) {
        this.readyInFlight = null;
      }
    }
  }

  public stop(): LocalComfyProcessStatus {
    const proc = this.child;
    if (proc && proc.exitCode === null) {
      this.stopping = true;
      this.pushLog('[vibe] Stopping local ComfyUI process...');
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.clearKillTimer();
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (this.child !== proc) return;
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 4_000);
    } else {
      this.stopping = false;
      this.child = null;
      this.clearKillTimer();
    }
    return this.getStatus();
  }
}

export const localComfyProcess = new LocalComfyProcessManager();
