/**
 * local-comfy-process.ts — Optional Start/Stop process manager for a user-installed
 * local ComfyUI directory (`main.py`). Never auto-downloads PyTorch or models.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { processRegistry } from '../process-registry';
import { loadComfyUIConfig } from './comfyui-config';

const MAX_LOG_LINES = 200;
const DEFAULT_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 500;
const CPU_PROBE_TIMEOUT_MS = 15_000;

export interface LocalComfyProcessStatus {
  running: boolean;
  starting?: boolean;
  stopping?: boolean;
  pid?: number;
  dir?: string;
  port?: string;
  startedAt?: number;
  lastExitCode?: number | null;
  logs: string[];
}

function buildPythonEnv(pythonBin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
  };
  if (path.isAbsolute(pythonBin)) {
    const binDir = path.dirname(pythonBin);
    const currentPath = env.PATH ?? '';
    const pathParts = currentPath.split(path.delimiter).filter(Boolean);
    if (!pathParts.includes(binDir)) {
      env.PATH = currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir;
    }
    const venvRoot = path.dirname(binDir);
    if (fs.existsSync(path.join(venvRoot, 'pyvenv.cfg'))) {
      env.VIRTUAL_ENV = venvRoot;
    }
  }
  return env;
}

function parsePortFromUrl(rawUrl?: string): string {
  if (!rawUrl) return '8188';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) return parsed.port;
    return parsed.protocol === 'https:' ? '443' : '80';
  } catch {
    return '8188';
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbortValue: () => T,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(onAbortValue());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => resolve(onAbortValue());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

class LocalComfyProcessManager {
  private child: ChildProcess | null = null;
  private stopping = false;
  private killTimer: NodeJS.Timeout | null = null;
  private startedAt: number | undefined;
  private dir: string | undefined;
  private port: string | undefined;
  private lastExitCode: number | null | undefined;
  private startGeneration = 0;
  private logRunId = 0;
  private readonly logRing: string[] = [];
  private startInFlight: {
    key: string;
    generation: number;
    promise: Promise<{ ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string }>;
  } | null = null;
  private readyInFlight = new Map<
    string,
    Promise<{ ok: true; startedNow: boolean } | { ok: false; error: string }>
  >();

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
   * Asynchronously detect whether the ComfyUI Python environment has PyTorch
   * without CUDA/ROCm/MPS GPU support (status 2) so we automatically pass `--cpu`
   * without blocking Electron's main-process event loop.
   */
  private needsCpuFlagAsync(pythonBin: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };

      let probe: ChildProcess;
      try {
        probe = spawn(
          pythonBin,
          [
            '-c',
            'import torch; has_gpu = bool(torch.cuda.is_available() or (getattr(getattr(torch, "backends", None), "mps", None) and torch.backends.mps.is_available())); raise SystemExit(0 if has_gpu else 2)',
          ],
          { stdio: 'ignore', shell: false, env: buildPythonEnv(pythonBin) },
        );
      } catch {
        resolve(false);
        return;
      }

      const timer = setTimeout(() => {
        try {
          probe.kill('SIGKILL');
        } catch {
          // ignore
        }
        done(false);
      }, CPU_PROBE_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();

      probe.on('error', () => done(false));
      probe.on('exit', (code) => done(code === 2));
    });
  }

  public getStatus(): LocalComfyProcessStatus {
    const alive = Boolean(this.child && this.child.exitCode === null);
    const starting = Boolean(this.startInFlight && !alive && !this.stopping);
    return {
      running: (alive || starting) && !this.stopping,
      starting,
      stopping: alive && this.stopping,
      pid: this.child?.pid,
      dir: this.dir,
      port: this.port,
      startedAt: this.startedAt,
      lastExitCode: this.lastExitCode,
      logs: [...this.logRing],
    };
  }

  public async start(
    customDir?: string,
    customPython?: string,
    baseUrlOverride?: string,
  ): Promise<{ ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string }> {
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
    const listenPort = parsePortFromUrl(baseUrlOverride ?? cfg.baseUrl);
    const targetKey = `${resolvedDir}\0${pythonBin}\0${listenPort}`;

    if (this.stopping && this.child && this.child.exitCode === null) {
      return { ok: false, error: 'Local ComfyUI is currently stopping; wait for it to exit before restarting' };
    }

    if (this.child && this.child.exitCode === null) {
      if (this.dir === resolvedDir && this.port === listenPort) {
        return { ok: true, status: this.getStatus() };
      }
      return {
        ok: false,
        error: `Local ComfyUI is already running for ${this.dir ?? 'another directory'} on port ${this.port ?? 'unknown'}; stop it first before launching ${resolvedDir} on port ${listenPort}`,
      };
    }

    // Deduplicate concurrent start() calls for the current generation while the async probe/spawn is in flight.
    if (this.startInFlight && this.startInFlight.generation === this.startGeneration) {
      if (this.startInFlight.key === targetKey) {
        return this.startInFlight.promise;
      }
      return {
        ok: false,
        error: 'Local ComfyUI is already starting for a different directory or port; wait for startup to complete or stop it first',
      };
    }

    const myGeneration = this.startGeneration;
    const myRunId = ++this.logRunId;
    this.logRing.length = 0;
    this.lastExitCode = undefined;
    this.dir = resolvedDir;
    this.port = listenPort;
    this.startedAt = Date.now();
    this.pushLog(`[vibe] Checking PyTorch GPU availability via ${pythonBin}…`);

    const runStart = (async (): Promise<
      { ok: true; status: LocalComfyProcessStatus } | { ok: false; error: string }
    > => {
      const args = ['main.py', '--listen', '127.0.0.1', '--port', listenPort];
      const useCpu = await this.needsCpuFlagAsync(pythonBin);
      if (useCpu) {
        args.push('--cpu');
      }

      // If stop() was called while the async CPU probe was running, cancel startup cleanly
      // without spawning a child; new starts initiated after stop() have a newer generation.
      if (this.startGeneration !== myGeneration) {
        return { ok: false, error: 'Local ComfyUI startup was cancelled' };
      }

      if (this.stopping && this.child && this.child.exitCode === null) {
        return { ok: false, error: 'Local ComfyUI is currently stopping; wait for it to exit before restarting' };
      }
      if (this.child && this.child.exitCode === null) {
        if (this.dir === resolvedDir && this.port === listenPort) {
          return { ok: true, status: this.getStatus() };
        }
        return {
          ok: false,
          error: `Local ComfyUI is already running for ${this.dir ?? 'another directory'} on port ${this.port ?? 'unknown'}`,
        };
      }

      this.clearKillTimer();
      this.stopping = false;
      this.lastExitCode = undefined;
      this.dir = resolvedDir;
      this.port = listenPort;
      this.startedAt = Date.now();
      this.pushLog(
        `[vibe] Starting local ComfyUI (${useCpu ? 'CPU mode' : 'GPU mode'}): ${pythonBin} ${args.join(' ')}`,
      );

      const proc = spawn(pythonBin, args, {
        cwd: resolvedDir,
        env: buildPythonEnv(pythonBin),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
      this.child = proc;
      processRegistry.register(proc);

      const attachLogStream = (stream: NodeJS.ReadableStream | null) => {
        if (!stream) return;
        let remainder = '';
        stream.on('data', (chunk: Buffer) => {
          if (this.logRunId !== myRunId) return;
          const text = remainder + chunk.toString('utf8');
          const lines = text.split('\n');
          remainder = lines.pop() ?? '';
          for (const line of lines) this.pushLog(line);
        });
        stream.on('end', () => {
          if (this.logRunId !== myRunId) return;
          if (remainder) {
            this.pushLog(remainder);
            remainder = '';
          }
        });
      };

      attachLogStream(proc.stdout);
      attachLogStream(proc.stderr);

      proc.on('exit', (code) => {
        processRegistry.unregister(proc);
        if (this.child !== proc) return;
        this.clearKillTimer();
        this.stopping = false;
        this.lastExitCode = code;
        this.child = null;
      });
      proc.on('close', (code) => {
        if (this.logRunId !== myRunId) return;
        this.pushLog(`[vibe] ComfyUI exited with code ${String(code ?? this.lastExitCode ?? 'unknown')}`);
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
    })();

    this.startInFlight = { key: targetKey, generation: myGeneration, promise: runStart };
    try {
      return await runStart;
    } finally {
      if (this.startInFlight?.promise === runStart) {
        this.startInFlight = null;
      }
    }
  }

  /**
   * Ensure local ComfyUI is online for the caller's exact endpoint & launch target,
   * launching it on demand if offline and waiting until `checkOnline()` returns true.
   *
   * Keyed by `(baseUrl, dir, python)` so callers targeting different endpoints never
   * inherit another target's readiness. Each caller's `AbortSignal` cancels only that
   * caller's wait without aborting the shared launch/polling loop for other callers,
   * and `stop()` invalidates the active generation so pre-stop waits never accept a
   * replacement process.
   */
  public async ensureReady(
    checkOnline: () => Promise<boolean>,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
      customDir?: string;
      customPython?: string;
      baseUrl?: string;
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
    if (opts.signal?.aborted) {
      return { ok: false, error: 'Cancelled while starting local ComfyUI' };
    }

    const cfg = loadComfyUIConfig();
    const resolvedBaseUrl = (opts.baseUrl ?? cfg.baseUrl).trim().replace(/\/+$/, '');
    const resolvedDir = path.resolve((opts.customDir ?? cfg.localComfyDir ?? '').trim() || '.');
    const resolvedPy = (opts.customPython ?? cfg.localPythonPath ?? '').trim();
    const readyKey = `${resolvedBaseUrl}\0${resolvedDir}\0${resolvedPy}`;

    let shared = this.readyInFlight.get(readyKey);
    if (shared) {
      opts.onStatus?.('Waiting for local ComfyUI to finish starting…');
    } else {
      opts.onStatus?.('Starting local ComfyUI on demand…');
      const timeoutMs = Math.max(2_000, opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
      const myGeneration = this.startGeneration;

      const run = (async (): Promise<{ ok: true; startedNow: boolean } | { ok: false; error: string }> => {
        const startRes = await this.start(opts.customDir, opts.customPython, resolvedBaseUrl);
        if (!startRes.ok) {
          return { ok: false, error: startRes.error };
        }
        if (this.startGeneration !== myGeneration) {
          return { ok: false, error: 'Local ComfyUI startup was cancelled' };
        }
        const launchedChild = this.child;

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (this.startGeneration !== myGeneration) {
            return { ok: false, error: 'Local ComfyUI startup was cancelled' };
          }
          // Scope readiness strictly to the child started for this generation so a
          // pre-stop wait never accepts a replacement process started later.
          if (!launchedChild || this.child !== launchedChild || launchedChild.exitCode !== null) {
            await new Promise((r) => setTimeout(r, 40));
            const tail = this.logRing.slice(-6).join(' | ');
            return {
              ok: false,
              error: `Local ComfyUI exited during startup (code ${String(this.lastExitCode ?? 'unknown')})${tail ? `: ${tail}` : ''}`,
            };
          }
          try {
            if (await checkOnline()) {
              if (this.startGeneration !== myGeneration || this.child !== launchedChild) {
                return { ok: false, error: 'Local ComfyUI startup was cancelled' };
              }
              return { ok: true, startedNow: true };
            }
          } catch {
            // keep polling
          }
          await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS));
        }

        const tail = this.logRing.slice(-4).join(' | ');
        return {
          ok: false,
          error: `Timed out waiting ${Math.round(timeoutMs / 1000)}s for local ComfyUI to respond${tail ? ` (${tail})` : ''}`,
        };
      })();

      shared = run;
      this.readyInFlight.set(readyKey, shared);
      const cleanup = () => {
        if (this.readyInFlight.get(readyKey) === shared) {
          this.readyInFlight.delete(readyKey);
        }
      };
      shared.then(cleanup, cleanup);
    }

    return raceWithAbort(shared, opts.signal, () => ({
      ok: false as const,
      error: 'Cancelled while waiting for local ComfyUI to start',
    }));
  }

  public stop(): LocalComfyProcessStatus {
    // Advance generation and detach any in-flight start/readiness waits so an
    // ongoing async CPU probe or pre-stop readiness poll cannot spawn or settle
    // after stop(), while subsequent start() calls proceed cleanly.
    this.startGeneration += 1;
    this.startInFlight = null;
    this.readyInFlight.clear();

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
