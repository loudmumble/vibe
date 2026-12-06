/**
 * verify-gate.ts — Deterministic Build / Typecheck / Test Verification Gate.
 *
 * Zero Electron imports so main process, CLI, orchestrator engines, tests, and
 * evals can all run the verification gate directly.
 */

import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { VerifyGateResult } from './auditor-types';
import {
  permissionStore as defaultPermissionStore,
  type PermissionStore,
} from './permission-store';
import {
  toolRunnerClient as defaultToolRunnerClient,
  type ToolRunnerClient,
} from './tool-runner-client';
import type { ToolContext, ToolDefinition } from './types';

export type VerifyCommandExecutor = (
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{ exitCode: number; output: string }>;

export interface RunVerifyGateOptions {
  cwd: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  execute?: VerifyCommandExecutor;
  /** Optional dependency overrides (primarily for unit testing). */
  permissionStore?: Pick<PermissionStore, 'getRunnerMode'>;
  toolRunnerClient?: Pick<ToolRunnerClient, 'isInstalled' | 'route' | 'execute'>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_CAPTURED_OUTPUT_BYTES = 256 * 1024;

/** Minimal ToolDefinition stub used solely to route `bash` through `toolRunnerClient`. */
const VERIFY_BASH_TOOL_DEF: ToolDefinition = {
  id: 'bash',
  description: 'Execute a deterministic verification gate command',
  parameters: [],
  execute: async () => ({ success: false, output: 'Direct execute stub should not be called' }),
};

/**
 * Auto-detect a deterministic verification command for the given workspace.
 *
 * Priority:
 * 1. `package.json` with `scripts.typecheck` -> `npm run typecheck`
 * 2. `tsconfig.json` -> `npx tsc --noEmit`
 * 3. `Cargo.toml` -> `cargo check`
 * 4. `pyproject.toml` or `pytest.ini` -> `pytest -q`
 * 5. Otherwise `null`
 */
export function detectVerifyCommand(cwd: string): string | null {
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const raw = fs.readFileSync(pkgPath, 'utf-8');
      const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
      const typecheck = parsed?.scripts?.typecheck;
      if (typeof typecheck === 'string' && typecheck.trim().length > 0) {
        return 'npm run typecheck';
      }
    } catch {
      // Malformed package.json — fall through to other detectors
    }
  }

  if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) {
    return 'npx tsc --noEmit';
  }

  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
    return 'cargo check';
  }

  if (
    fs.existsSync(path.join(cwd, 'pyproject.toml')) ||
    fs.existsSync(path.join(cwd, 'pytest.ini'))
  ) {
    return 'pytest -q';
  }

  return null;
}

/** Truncate verification output cleanly to at most `maxChars` characters. */
function summarizeOutput(output: string, maxChars = MAX_SUMMARY_CHARS): string {
  const trimmed = output.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const marker = '\n... [output truncated] ...\n';
  const budget = maxChars - marker.length;
  const headLen = Math.floor(budget * 0.45);
  const tailLen = budget - headLen;
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

/** Execute a command locally via `bash -lc` with timeout and AbortSignal handling. */
function spawnLocalCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: -1, output: 'Verification gate aborted' });
      return;
    }

    const child = childProcess.spawn('bash', ['-lc', command], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;

    const killChild = (): void => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited
        }
      }, 1000).unref();
    };

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output });
    };

    const onAbort = (): void => {
      aborted = true;
      killChild();
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const appendChunk = (chunk: Buffer): void => {
      if (output.length < MAX_CAPTURED_OUTPUT_BYTES) {
        output += chunk.toString('utf-8').slice(0, MAX_CAPTURED_OUTPUT_BYTES - output.length);
      }
    };

    child.stdout?.on('data', appendChunk);
    child.stderr?.on('data', appendChunk);

    child.on('error', (err) => {
      output = output ? `${output}\n${err.message}` : err.message;
      finish(1);
    });

    child.on('close', (code) => {
      if (aborted) {
        output = output ? `${output}\nVerification gate aborted` : 'Verification gate aborted';
        finish(-1);
        return;
      }
      if (timedOut) {
        output = output
          ? `${output}\nVerification command timed out after ${timeoutMs}ms`
          : `Verification command timed out after ${timeoutMs}ms`;
        finish(-1);
        return;
      }
      finish(code ?? 1);
    });
  });
}

/**
 * Run the deterministic verification gate for a workspace.
 *
 * Routes execution through `toolRunnerClient` (`vibe-agent`) when enabled/installed
 * and fails closed when `runnerMode === 'required'` and the runner is unavailable.
 */
export async function runVerifyGate(options: RunVerifyGateOptions): Promise<VerifyGateResult> {
  const cmd = options.command?.trim() || detectVerifyCommand(options.cwd);
  if (!cmd) {
    return {
      passed: true,
      skipped: true,
      command: '',
      exitCode: 0,
      summary: 'No verification command detected',
      durationMs: 0,
    };
  }

  const startedAt = Date.now();
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;

  if (options.signal?.aborted) {
    return {
      passed: false,
      command: cmd,
      exitCode: -1,
      summary: 'Verification gate aborted',
      durationMs: Date.now() - startedAt,
    };
  }

  if (options.execute) {
    try {
      const res = await options.execute(cmd, options.cwd, timeoutMs, options.signal);
      return {
        passed: res.exitCode === 0,
        command: cmd,
        exitCode: res.exitCode,
        summary: summarizeOutput(res.output ?? ''),
        durationMs: Date.now() - startedAt,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        passed: false,
        command: cmd,
        exitCode: -1,
        summary: summarizeOutput(msg),
        durationMs: Date.now() - startedAt,
      };
    }
  }

  const store = options.permissionStore ?? defaultPermissionStore;
  const runner = options.toolRunnerClient ?? defaultToolRunnerClient;
  const runnerMode = store.getRunnerMode();

  if (runnerMode !== 'off') {
    const route = await runner.route('bash', runnerMode);
    if (typeof route === 'string') {
      if (runnerMode === 'required') {
        return {
          passed: false,
          command: cmd,
          exitCode: -1,
          summary:
            'Verification gate refused: tool runner (vibe-agent) is required but unavailable.',
          durationMs: Date.now() - startedAt,
        };
      }
      return {
        passed: false,
        command: cmd,
        exitCode: -1,
        summary: summarizeOutput(`Verification gate refused: ${route}`),
        durationMs: Date.now() - startedAt,
      };
    }

    if (route === true) {
      const ac = new AbortController();
      const onParentAbort = (): void => ac.abort();
      options.signal?.addEventListener('abort', onParentAbort, { once: true });
      const abortTimer = setTimeout(() => ac.abort(), timeoutMs + 2_000);
      const ctx: ToolContext = {
        sessionId: '',
        messageId: '',
        agentId: 'build',
        cwd: options.cwd,
        abort: ac.signal,
      };

      try {
        const res = await runner.execute(
          VERIFY_BASH_TOOL_DEF,
          { command: cmd, cwd: options.cwd, timeout: timeoutMs },
          ctx,
        );
        const metaExit =
          typeof res.metadata?.exitCode === 'number' ? res.metadata.exitCode : undefined;
        if (
          !res.success &&
          (res.output.startsWith('Not run: the vibe-agent tool runner failed:') ||
            res.output.startsWith('The tool runner refused'))
        ) {
          return {
            passed: false,
            command: cmd,
            exitCode: -1,
            summary: summarizeOutput(res.output),
            durationMs: Date.now() - startedAt,
          };
        }
        const exitCode = metaExit ?? (res.success ? 0 : 1);
        const rawOutput = res.output === '(no output)' ? '' : res.output;
        return {
          passed: exitCode === 0,
          command: cmd,
          exitCode,
          summary: summarizeOutput(rawOutput),
          durationMs: Date.now() - startedAt,
        };
      } finally {
        clearTimeout(abortTimer);
        options.signal?.removeEventListener('abort', onParentAbort);
      }
    }
  }

  const localResult = await spawnLocalCommand(cmd, options.cwd, timeoutMs, options.signal);
  return {
    passed: localResult.exitCode === 0,
    command: cmd,
    exitCode: localResult.exitCode,
    summary: summarizeOutput(localResult.output),
    durationMs: Date.now() - startedAt,
  };
}
