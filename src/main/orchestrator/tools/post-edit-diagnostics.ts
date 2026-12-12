/**
 * post-edit-diagnostics.ts — fast (~20–400ms) post-edit type/lint diagnostics
 * appended automatically to `edit_file` / `write_file` tool outputs.
 *
 * Strategy (ordered fastest-first, fail-open on timeout or missing binary):
 *  1. Warm LSP server via `lspManager.syncAndCollectDiagnostics()` (covers TS/JS,
 *     Python, Go, Rust, C/C++, Java, HTML, CSS in ~15–50ms when already running).
 *  2. Fast CLI checker for Python (`ty check` → `ruff check`) or TypeScript
 *     (`tsrs` if installed, else Vibe's existing `runQuickFileDiagnostics`).
 *  3. Per-(session, file) delta tracking so newly introduced errors are clearly
 *     flagged without endlessly re-spamming unchanged pre-existing noise.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { lspManager, type LspDiagnosticItem } from '../../lsp-manager';
import { getSandboxConfig } from '../../sandbox/sandbox-config';
import { resolveSandboxBackend } from '../../sandbox/execution-backend';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import { runQuickFileDiagnostics } from './code-intelligence';

export interface PostEditDiagnosticsOptions {
  sessionId?: string;
  maxErrors?: number;
  timeoutMs?: number;
}

const EXT_TO_LANG: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
};

const binCache = new Map<string, boolean>();
const lastDiagnosticKeys = new Map<string, Set<string>>();
const SENSITIVE_ENV_KEY_RE =
  /(key|secret|token|password|passwd|auth|credential|cookie|private|aws_|anthropic_|openai_|google_|github_|gh_|slack_|stripe_|azure_|gcp_)/i;

function buildSafeDiagEnv(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEY_RE.test(k)) continue;
    safe[k] = v;
  }
  return safe;
}

function hasBinary(cmd: string): Promise<boolean> {
  const cached = binCache.get(cmd);
  if (cached !== undefined) return Promise.resolve(cached);
  return new Promise((resolve) => {
    const which = process.platform === 'win32' ? 'where' : 'which';
    execFile(which, [cmd], { timeout: 1000, env: buildSafeDiagEnv() }, (err) => {
      const ok = !err;
      binCache.set(cmd, ok);
      resolve(ok);
    });
  });
}

function runFastCli(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 256 * 1024, env: buildSafeDiagEnv() },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed) {
          resolve(null);
          return;
        }
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
        resolve(combined || null);
      },
    );
  });
}

export function formatLspDiagnostics(
  diagnostics: LspDiagnosticItem[],
  filePath: string,
  cwd: string,
  maxErrors: number,
  previousKeys?: Set<string>,
): { formatted: string | null; keys: Set<string> } {
  // LSP severity 1 = Error, 2 = Warning. Focus on errors to avoid noisy style warnings.
  const errors = diagnostics.filter((d) => (d.severity ?? 1) === 1);
  const keys = new Set<string>(
    errors.map((d) => `${d.range?.start?.line ?? 0}:${d.range?.start?.character ?? 0}:${d.code ?? ''}:${d.message}`),
  );
  if (errors.length === 0) return { formatted: null, keys };

  const newErrors = previousKeys
    ? errors.filter((d) => !previousKeys.has(`${d.range?.start?.line ?? 0}:${d.range?.start?.character ?? 0}:${d.code ?? ''}:${d.message}`))
    : errors;
  if (previousKeys && newErrors.length === 0) {
    return { formatted: null, keys };
  }
  const display = newErrors;
  const shown = display.slice(0, maxErrors);
  const rel = path.relative(cwd, filePath) || filePath;
  const newLabel = previousKeys && newErrors.length > 0 && newErrors.length < errors.length
    ? ` (${newErrors.length} newly introduced)`
    : '';
  const extra = display.length > shown.length ? ` (+${display.length - shown.length} more)` : '';
  const lines = shown.map((d) => {
    const line = (d.range?.start?.line ?? 0) + 1;
    const col = (d.range?.start?.character ?? 0) + 1;
    const code = d.code !== undefined && d.code !== '' ? ` [${String(d.code)}]` : '';
    const src = d.source ? `${d.source}: ` : '';
    return `  - ${rel}:${line}:${col}${code} ${src}${d.message.split('\n')[0]}`;
  });
  return {
    formatted: `\n\n[Auto-Diagnostics] ${errors.length} error(s) in ${rel}${newLabel}${extra}:\n${lines.join('\n')}`,
    keys,
  };
}

/**
 * Run fast post-edit diagnostics on `filePath` and return a compact suffix to
 * append to `edit_file` / `write_file` output (or `null` when clean/unavailable).
 */
export async function runPostEditDiagnostics(
  filePath: string,
  cwd: string,
  options: PostEditDiagnosticsOptions = {},
): Promise<string | null> {
  const maxErrors = options.maxErrors ?? 8;
  const timeoutMs = options.timeoutMs ?? 450;
  const abs = path.resolve(cwd, filePath);
  const ext = path.extname(abs).toLowerCase();
  const lang = EXT_TO_LANG[ext];
  if (!lang || !fs.existsSync(abs)) return null;

  const cacheKey = `${options.sessionId ?? 'default'}::${abs}`;
  const prevKeys = lastDiagnosticKeys.get(cacheKey);

  // 1. Prefer a warm, already-running LSP server (typically 15–50ms).
  try {
    const content = fs.readFileSync(abs, 'utf-8');
    const lspDiags = await lspManager.syncAndCollectDiagnostics(lang, abs, content, timeoutMs);
    if (lspDiags !== null) {
      const { formatted, keys } = formatLspDiagnostics(lspDiags, abs, cwd, maxErrors, prevKeys);
      lastDiagnosticKeys.set(cacheKey, keys);
      return formatted;
    }
  } catch {
    // Fall through to CLI / TS fallback
  }

  // Respect Tool Runner routing (both Required mode and Auto mode when the
  // vibe-agent service is installed/available) and offline ephemeral sandbox
  // policies: never spawn host CLI checkers under the desktop Electron account
  // when workspace edits are isolated to the service account or offline sandbox.
  const runnerRoute = await toolRunnerClient.route('edit_file', permissionStore.getRunnerMode());
  const sandboxCfg = getSandboxConfig();
  const sandboxBackend = resolveSandboxBackend(sandboxCfg.backend);
  const sandboxBlocksHostNet =
    (sandboxBackend === 'bwrap' || sandboxBackend === 'podman' || sandboxBackend === 'docker') &&
    !sandboxCfg.allowNetworkInAgent;
  const allowHostCli = runnerRoute === false && !sandboxBlocksHostNet;

  // 2. Python fast CLI fallback: ty -> ruff
  if (lang === 'python' && allowHostCli) {
    const rel = path.relative(cwd, abs) || abs;
    if (await hasBinary('ty')) {
      const out = await runFastCli('ty', ['check', '--output-format', 'concise', abs], cwd, timeoutMs);
      if (out && /\berror\b/i.test(out)) {
        const lines = out.split('\n').filter((l) => l.trim().length > 0).slice(0, maxErrors);
        return `\n\n[Auto-Diagnostics] Python (ty) issues in ${rel}:\n${lines.map((l) => `  - ${l}`).join('\n')}`;
      }
      return null;
    }
    if (await hasBinary('ruff')) {
      const out = await runFastCli('ruff', ['check', '--output-format', 'concise', '--select', 'E,F', abs], cwd, timeoutMs);
      if (out && !out.startsWith('All checks passed')) {
        const lines = out.split('\n').filter((l) => l.includes(':') && !l.startsWith('Found ')).slice(0, maxErrors);
        if (lines.length > 0) {
          return `\n\n[Auto-Diagnostics] Python (ruff) issues in ${rel}:\n${lines.map((l) => `  - ${l}`).join('\n')}`;
        }
      }
      return null;
    }
    return null;
  }

  // 3. TypeScript fast fallback: tsrs (when host CLI allowed) -> existing in-process TS language service
  if (lang === 'typescript') {
    if (allowHostCli && await hasBinary('tsrs')) {
      const rel = path.relative(cwd, abs) || abs;
      const out = await runFastCli('tsrs', ['--noEmit', abs], cwd, timeoutMs);
      if (out && /error\s+TS\d+/i.test(out)) {
        const lines = out.split('\n').filter((l) => /error\s+TS\d+/i.test(l)).slice(0, maxErrors);
        if (lines.length > 0) {
          return `\n\n[Auto-Diagnostics] TypeScript (tsrs) error(s) in ${rel}:\n${lines.map((l) => `  - ${l.trim()}`).join('\n')}`;
        }
      }
      return null;
    }
    return runQuickFileDiagnostics(abs, cwd, maxErrors);
  }

  return null;
}

/** Clear cached per-session diagnostic delta state (e.g. on session close). */
export function clearPostEditDiagnosticCache(sessionId?: string): void {
  if (!sessionId) {
    lastDiagnosticKeys.clear();
    binCache.clear();
    return;
  }
  const prefix = `${sessionId}::`;
  for (const k of lastDiagnosticKeys.keys()) {
    if (k.startsWith(prefix)) lastDiagnosticKeys.delete(k);
  }
}
