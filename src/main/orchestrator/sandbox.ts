/**
 * Isolated Code Execution Sandbox for Vibe.
 *
 * Provides a safe subprocess-based environment for agents to run code snippets
 * for self-verification (testing regexes, validating JSON, running quick scripts)
 * without affecting the user's project.
 *
 * Supports JavaScript/TypeScript (Node.js) and Python execution with strict
 * safety controls: timeout, max output size, memory limits, and optional
 * network restriction.
 *
 * Used by benchmark code execution scoring (T10) and agent self-verification.
 */

import { spawn } from 'child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import log from 'electron-log';

// ─── Interfaces ──────────────────────────────────────────────────────────────

export interface SandboxConfig {
  /** Max execution time in ms (default: 10000) */
  timeoutMs: number;
  /** Max stdout/stderr combined output in bytes (default: 1MB) */
  maxOutputBytes: number;
  /** Working directory for execution (defaults to os.tmpdir()) */
  workDir: string;
  /** Whether to allow network access (default: false) */
  allowNetwork: boolean;
  /** Max memory in MB (default: 256) */
  maxMemoryMB: number;
}

export interface SandboxResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  executionTimeMs: number;
  truncated: boolean;
}

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: SandboxConfig = {
  timeoutMs: 10000,
  maxOutputBytes: 1024 * 1024, // 1 MB
  workDir: tmpdir(),
  allowNetwork: false,
  maxMemoryMB: 256,
};

// ─── Sandbox Class ───────────────────────────────────────────────────────────

export class Sandbox {
  private config: SandboxConfig;
  private tempDirs: string[] = [];

  constructor(config?: Partial<SandboxConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Execute JavaScript/TypeScript code in an isolated Node.js subprocess.
   * Code is written to a temp `.mjs` file and run with `node`.
   */
  async executeJS(code: string): Promise<SandboxResult> {
    const { dir, filePath } = this.createTempFile(code, '.mjs');
    const args = [
      '--experimental-vm-modules',
      `--max-old-space-size=${this.config.maxMemoryMB}`,
      filePath,
    ];

    const env = this.buildEnv();

    try {
      return await this.spawnProcess('node', args, dir, env);
    } finally {
      this.removeTempDir(dir);
    }
  }

  /**
   * Execute Python code in an isolated subprocess.
   * Tries `python3` first, falls back to `python`.
   */
  async executePython(code: string): Promise<SandboxResult> {
    const { dir, filePath } = this.createTempFile(code, '.py');

    const env = this.buildEnv();
    const pythonBin = await this.resolvePythonBin();

    try {
      return await this.spawnProcess(pythonBin, ['-u', filePath], dir, env);
    } finally {
      this.removeTempDir(dir);
    }
  }

  /**
   * Execute an arbitrary command with the given arguments in a sandbox temp dir.
   */
  async executeCommand(command: string, args: string[]): Promise<SandboxResult> {
    const id = randomUUID();
    const dir = join(this.config.workDir, `vibe-sandbox-${id}`);
    mkdirSync(dir, { recursive: true });
    this.tempDirs.push(dir);

    const env = this.buildEnv();

    try {
      return await this.spawnProcess(command, args, dir, env);
    } finally {
      this.removeTempDir(dir);
    }
  }

  /**
   * Clean up all temp directories created by this Sandbox instance.
   */
  cleanup(): void {
    for (const dir of this.tempDirs) {
      try {
        if (existsSync(dir)) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn('[sandbox] Failed to clean up temp dir:', dir, msg);
      }
    }
    this.tempDirs = [];
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────

  /**
   * Create a unique temp directory and write the code to a file inside it.
   * Returns the directory path and the full file path.
   */
  private createTempFile(code: string, extension: string): { dir: string; filePath: string } {
    const id = randomUUID();
    const dir = join(this.config.workDir, `vibe-sandbox-${id}`);
    mkdirSync(dir, { recursive: true });
    this.tempDirs.push(dir);

    const fileName = `sandbox-${id}${extension}`;
    const filePath = join(dir, fileName);
    writeFileSync(filePath, code, 'utf-8');

    return { dir, filePath };
  }

  /**
   * Build the environment variables for the subprocess.
   * When network access is disallowed, applies best-effort restrictions.
   */
  private buildEnv(): Record<string, string> {
    const env: Record<string, string> = {
      PATH: process.env['PATH'] || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env['HOME'] || tmpdir(),
      LANG: process.env['LANG'] || 'en_US.UTF-8',
    };

    if (!this.config.allowNetwork) {
      // Best-effort network restriction for Node.js processes
      const existingNodeOptions = process.env['NODE_OPTIONS'] || '';
      env['NODE_OPTIONS'] = existingNodeOptions
        ? `${existingNodeOptions} --dns-result-order=verbatim`
        : '--dns-result-order=verbatim';
    }

    return env;
  }

  /**
   * Resolve the Python binary to use. Tries `python3` first, then `python`.
   * Result is cached once per Sandbox instance to avoid spawning `--version` on every execution.
   */
  private cachedPythonBin: string | null = null;

  private async resolvePythonBin(): Promise<string> {
    if (this.cachedPythonBin) return this.cachedPythonBin;

    const check = (bin: string): Promise<boolean> => {
      return new Promise((resolve) => {
        const proc = spawn(bin, ['--version'], {
          stdio: 'ignore',
          timeout: 5000,
        });
        proc.on('error', () => resolve(false));
        proc.on('close', (code) => resolve(code === 0));
      });
    };

    if (await check('python3')) {
      this.cachedPythonBin = 'python3';
      return 'python3';
    }
    if (await check('python')) {
      this.cachedPythonBin = 'python';
      return 'python';
    }

    log.warn('[sandbox] Neither python3 nor python found, defaulting to python3');
    this.cachedPythonBin = 'python3';
    return 'python3';
  }

  /**
   * Spawn a subprocess and collect stdout/stderr with size limits.
   * Handles timeout via SIGKILL, tracks execution time, and enforces output caps.
   */
  private spawnProcess(
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ): Promise<SandboxResult> {
    return new Promise((resolve) => {
      const startTime = Date.now();
      let stdoutChunks: Buffer[] = [];
      let stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let killed = false;

      log.info('[sandbox] Executing:', command, args.join(' '));

      const { buildSandboxCommand } = require('../sandbox/execution-backend') as typeof import('../sandbox/execution-backend');
      const wrapped = buildSandboxCommand(command, args, {
        profile: 'agent-workspace',
        cwd,
        allowNetwork: this.config.allowNetwork,
        env,
      });

      const proc = spawn(wrapped.executable, wrapped.args, {
        cwd,
        env: wrapped.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: this.config.timeoutMs,
      });

      const maxBytes = this.config.maxOutputBytes;

      proc.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes + stderrBytes >= maxBytes) {
          if (!truncated) {
            truncated = true;
            log.warn('[sandbox] Output size limit reached, truncating');
          }
          return;
        }
        const remaining = maxBytes - stdoutBytes - stderrBytes;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          truncated = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        if (stdoutBytes + stderrBytes >= maxBytes) {
          if (!truncated) {
            truncated = true;
            log.warn('[sandbox] Output size limit reached, truncating');
          }
          return;
        }
        const remaining = maxBytes - stdoutBytes - stderrBytes;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
          truncated = true;
        } else {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      // Handle timeout — spawn's `timeout` option sends SIGTERM, we escalate to SIGKILL
      const timeoutHandle = setTimeout(() => {
        if (!killed) {
          timedOut = true;
          killed = true;
          proc.kill('SIGKILL');
          log.warn('[sandbox] Process timed out after', this.config.timeoutMs, 'ms, sent SIGKILL');
        }
      }, this.config.timeoutMs);

      proc.on('error', (err: Error) => {
        clearTimeout(timeoutHandle);
        const executionTimeMs = Date.now() - startTime;
        log.error('[sandbox] Process error:', err.message);
        resolve({
          stdout: '',
          stderr: err.message,
          exitCode: 1,
          timedOut: false,
          executionTimeMs,
          truncated: false,
        });
      });

      proc.on('close', (code: number | null, signal: string | null) => {
        clearTimeout(timeoutHandle);
        const executionTimeMs = Date.now() - startTime;

        // If killed by signal without our timeout flag, check if it was the spawn timeout
        if (signal === 'SIGTERM' && !timedOut) {
          timedOut = true;
        }

        const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
        const stderr = Buffer.concat(stderrChunks).toString('utf-8');
        const exitCode = code ?? (signal ? 137 : 1);

        log.info(
          '[sandbox] Process exited: code=%d signal=%s time=%dms truncated=%s',
          exitCode,
          signal || 'none',
          executionTimeMs,
          truncated,
        );

        resolve({
          stdout,
          stderr,
          exitCode,
          timedOut,
          executionTimeMs,
          truncated,
        });

        // Clear references to allow GC
        stdoutChunks = [];
        stderrChunks = [];
      });
    });
  }

  /**
   * Remove a specific temp directory and untrack it.
   */
  private removeTempDir(dir: string): void {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[sandbox] Failed to remove temp dir:', dir, msg);
    }
    this.tempDirs = this.tempDirs.filter((d) => d !== dir);
  }
}
