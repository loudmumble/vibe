import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import type { PathAccess } from '../permission-store';
import {
  resolveEffectiveUnifiedBackend,
  runUnifiedCommand,
} from '../../sandbox/unified-bash-runner';

/**
 * Helper: resolve and path-jail cwd from args or context.
 */
function resolveCwd(args: Record<string, unknown>, ctx: ToolContext, access: PathAccess = 'read'): string {
  const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
  if (!rawCwd) return ctx.cwd;
  if (!isPathAllowed(rawCwd, ctx, access)) {
    throw new Error(pathDeniedMessage(rawCwd, ctx, 'directory'));
  }
  const resolved = path.isAbsolute(rawCwd) ? path.resolve(rawCwd) : path.resolve(ctx.cwd, rawCwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolve host git user.name / user.email (non-secret identity) so `git commit`
 * succeeds inside `bwrap` where HOME=/tmp does not mount ~/.gitconfig.
 */
function resolveCommitIdentityArgs(cwd: string): string[] {
  const extra: string[] = [];
  for (const key of ['user.name', 'user.email'] as const) {
    try {
      const val = execFileSync('git', ['-C', cwd, 'config', '--get', key], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      }).trim();
      if (val) {
        extra.push('-c', `${key}=${val}`);
      }
    } catch {
      // ignore unset identity key
    }
  }
  return extra;
}

/**
 * Check whether host git configuration requires GPG-signed commits (`commit.gpgSign=true`).
 */
function isHostCommitGpgSignEnabled(cwd: string): boolean {
  try {
    const val = execFileSync('git', ['-C', cwd, 'config', '--type=bool', '--get', 'commit.gpgSign'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
      .trim()
      .toLowerCase();
    return val === 'true';
  } catch {
    return false;
  }
}

/**
 * Helper: run a git command asynchronously through the unified sandboxed bash
 * runner (`bwrap` + `systemd-run --user --scope` + audit log), passing all
 * arguments via argv (`exec "$@"`) with zero shell interpolation.
 */
async function runGit(
  gitArgs: string[],
  cwd: string,
  ctx: ToolContext,
  toolId: string,
  extra?: { timeoutMs?: number; includeIdentity?: boolean },
): Promise<{ success: boolean; output: string; rawStdout: string; exitCode: number | null; rawStderr: string }> {
  let safeDir = path.resolve(cwd);
  try {
    safeDir = fs.realpathSync(safeDir);
  } catch {
    // Directory may not exist yet; use lexical resolved path
  }
  const identityArgs = extra?.includeIdentity ? resolveCommitIdentityArgs(cwd) : [];
  if (extra?.includeIdentity && isHostCommitGpgSignEnabled(cwd)) {
    const { resolvedBackend } = resolveEffectiveUnifiedBackend({ preferHostToolchain: true });
    if (resolvedBackend !== 'host') {
      return {
        success: false,
        output:
          `Git commit blocked: host git config has commit.gpgSign=true, which cannot access signing keys inside the "${resolvedBackend}" sandbox. ` +
          `Run git commit from your terminal or select the "host" backend in Settings to create signed commits.`,
        rawStdout: '',
        exitCode: -1,
        rawStderr: '',
      };
    }
    identityArgs.push('-c', 'commit.gpgSign=true');
  }
  const res = await runUnifiedCommand(
    'git',
    ['-c', `safe.directory=${safeDir}`, ...identityArgs, ...gitArgs],
    {
      toolId,
      cwd,
      sessionId: ctx.sessionId,
      agentId: ctx.agentId,
      timeoutMs: extra?.timeoutMs ?? 15_000,
      maxBuffer: 5 * 1024 * 1024,
      signal: ctx.abort,
      env: ctx.env,
    },
  );

  if (res.aborted) {
    return {
      success: false,
      output: 'Git command aborted (partial local changes may remain).',
      rawStdout: res.stdout,
      exitCode: res.exitCode,
      rawStderr: res.stderr.trim(),
    };
  }
  if (res.timedOut) {
    return {
      success: false,
      output: 'Git command timed out (partial local changes may remain).',
      rawStdout: res.stdout,
      exitCode: res.exitCode,
      rawStderr: res.stderr.trim(),
    };
  }
  if (res.exitCode === 0) {
    return {
      success: true,
      output: res.stdout.trim(),
      rawStdout: res.stdout,
      exitCode: 0,
      rawStderr: res.stderr.trim(),
    };
  }
  const combined = (res.stderr || res.stdout || res.error?.message || `exit code ${res.exitCode ?? 1}`).trim();
  if (combined.includes('not a git repository')) {
    return {
      success: false,
      output: `Not a git repository: ${cwd}`,
      rawStdout: res.stdout,
      exitCode: res.exitCode,
      rawStderr: res.stderr.trim(),
    };
  }
  return {
    success: false,
    output: `Git command failed: ${combined.slice(0, 500)}`,
    rawStdout: res.stdout,
    exitCode: res.exitCode,
    rawStderr: res.stderr.trim(),
  };
}

/**
 * Detect current branch with fallback chain (no shell piping).
 */
async function detectBranch(cwd: string, ctx: ToolContext): Promise<string> {
  const attempt1 = await runGit(['branch', '--show-current'], cwd, ctx, 'git_status');
  if (attempt1.success && attempt1.output) return attempt1.output;

  const attempt2 = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, ctx, 'git_status');
  if (attempt2.success && attempt2.output) return attempt2.output;

  return '(detached)';
}

// ─── git_status ──────────────────────────────────────────────────────────────

export const gitStatusTool: ToolDefinition = {
  id: 'git_status',
  description:
    'Show the git status of a repository. Returns current branch name and porcelain status output.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx);

    const branch = await detectBranch(cwd, ctx);
    const status = await runGit(['status', '--porcelain'], cwd, ctx, 'git_status');

    if (!status.success) {
      return { success: false, output: status.output };
    }

    const statusOutput = status.output || '(working tree clean)';
    return {
      success: true,
      output: `Branch: ${branch}\n\n${statusOutput}`,
      metadata: { branch },
    };
  },
};

// ─── git_diff ────────────────────────────────────────────────────────────────

export const gitDiffTool: ToolDefinition = {
  id: 'git_diff',
  description:
    'Show git diff output. By default shows unstaged changes. Set staged=true to show staged (cached) changes.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
    { name: 'staged', type: 'boolean', description: 'Show staged changes instead of unstaged (default: false)', required: false, default: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx);
    const staged = args.staged === true || args.staged === 'true';
    const gitArgs = staged ? ['diff', '--staged'] : ['diff'];

    const result = await runGit(gitArgs, cwd, ctx, 'git_diff');
    if (!result.success) {
      return { success: false, output: result.output };
    }

    return {
      success: true,
      output: result.output || '(no changes)',
    };
  },
};

// ─── git_log ─────────────────────────────────────────────────────────────────

export const gitLogTool: ToolDefinition = {
  id: 'git_log',
  description:
    'Show git commit log. Returns one-line format with commit hash, decorations, and message. ' +
    'Default limit is 30 commits.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
    { name: 'limit', type: 'number', description: 'Maximum number of commits to show (default: 30)', required: false, default: 30 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx);
    const limit = Math.max(1, Math.min(Number(args.limit) || 30, 200));

    const result = await runGit(['log', '--oneline', `-${limit}`, '--decorate'], cwd, ctx, 'git_log');
    if (!result.success) {
      return { success: false, output: result.output };
    }

    return {
      success: true,
      output: result.output || '(no commits)',
      metadata: { limit },
    };
  },
};

// ─── git_stage ───────────────────────────────────────────────────────────────

export const gitStageTool: ToolDefinition = {
  id: 'git_stage',
  description:
    'Stage files for the next git commit. Accepts an array of file paths relative to the repo root. ' +
    'Use ["."] to stage all changes.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
    { name: 'files', type: 'string[]', description: 'Array of file paths to stage (e.g. ["src/main.ts", "README.md"])', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx, 'write');

    let files: string[];
    if (Array.isArray(args.files)) {
      files = args.files.map(String);
    } else if (typeof args.files === 'string') {
      files = [args.files];
    } else {
      return { success: false, output: 'Missing required parameter: files (string array)' };
    }

    if (files.length === 0) {
      return { success: false, output: 'files array is empty — provide at least one file path' };
    }

    // Pass file paths as array args — no shell interpolation
    const result = await runGit(['add', '--', ...files], cwd, ctx, 'git_stage');

    if (!result.success) {
      return { success: false, output: result.output };
    }

    // Show what was staged
    const statusAfter = await runGit(['status', '--porcelain'], cwd, ctx, 'git_stage');
    return {
      success: true,
      output: `Staged ${files.length} file(s): ${files.join(', ')}\n\nCurrent status:\n${statusAfter.output || '(clean)'}`,
      metadata: { fileCount: files.length },
    };
  },
};

// ─── git_commit ──────────────────────────────────────────────────────────────

export const gitCommitTool: ToolDefinition = {
  id: 'git_commit',
  description:
    'Create a git commit with the given message. Only commits staged changes. ' +
    'Returns the commit output (hash, files changed, etc.).',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
    { name: 'message', type: 'string', description: 'Commit message', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx, 'write');
    const message = args.message as string | undefined;

    if (!message) {
      return { success: false, output: 'Missing required parameter: message' };
    }

    // Pass message directly as arg — no shell escaping needed
    const result = await runGit(['commit', '-m', message], cwd, ctx, 'git_commit', { includeIdentity: true });

    if (!result.success) {
      if (result.output.includes('nothing to commit') || result.output.includes('no changes added')) {
        return { success: false, output: 'Nothing to commit. Stage files first with git_stage.' };
      }
      return { success: false, output: result.output };
    }

    return {
      success: true,
      output: result.output,
    };
  },
};

// ─── git_fetch / git_pull / git_push ──────────────────────────────────────────

type UpstreamLookupResult =
  | { status: 'ok'; upstream: string }
  | { status: 'missing' }
  | { status: 'error'; error: string };

const MISSING_UPSTREAM_RE =
  /no upstream configured|does not have a commit checked out|no such branch|unknown revision|fatal: HEAD does not point to a branch/i;

/** Deterministic precondition: distinguish confirmed missing upstream from general Git failures. */
async function checkUpstream(cwd: string, ctx: ToolContext, toolId: string): Promise<UpstreamLookupResult> {
  const res = await runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd, ctx, toolId);
  if (res.success && res.output.trim()) {
    return { status: 'ok', upstream: res.output.trim() };
  }
  if (MISSING_UPSTREAM_RE.test(res.output)) {
    return { status: 'missing' };
  }
  return { status: 'error', error: res.output || 'Failed to inspect upstream branch.' };
}

export const gitFetchTool: ToolDefinition = {
  id: 'git_fetch',
  description:
    'Fetch updates from all remotes (git fetch --all --prune). Does not modify the working tree or current branch.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx, 'read');
    const result = await runGit(['fetch', '--all', '--prune'], cwd, ctx, 'git_fetch', { timeoutMs: 30_000 });
    return result.success
      ? { success: true, output: result.output || 'Fetched.' }
      : { success: false, output: result.output };
  },
};

export const gitPullTool: ToolDefinition = {
  id: 'git_pull',
  description:
    'Fast-forward the current branch from its upstream (git pull --ff-only). Never auto-merges; fails if a fast-forward is not possible. Requires a configured upstream.',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx, 'write');
    const up = await checkUpstream(cwd, ctx, 'git_pull');
    if (up.status === 'missing') {
      return { success: false, output: 'No upstream configured for the current branch. Set one with: git branch --set-upstream-to=<remote>/<branch>.' };
    }
    if (up.status === 'error') {
      return { success: false, output: up.error };
    }
    const result = await runGit(['pull', '--ff-only'], cwd, ctx, 'git_pull', { timeoutMs: 30_000 });
    return result.success
      ? { success: true, output: result.output || 'Already up to date.' }
      : { success: false, output: result.output };
  },
};

type RemoteCheckResult =
  | { status: 'github'; remote: string }
  | { status: 'allowed'; remote: string }
  | { status: 'error'; error: string };

/**
 * Resolve Git's effective push remote for the current branch:
 *   1. `branch.<branch>.pushRemote`
 *   2. `remote.pushDefault`
 *   3. `branch.<branch>.remote` (or the remote prefix of `upstream`)
 *   4. `'origin'`
 *
 * Fails closed if querying the push-remote configuration returns an unexpected
 * Git error (exit code other than 0 or 1 "key not set").
 */
async function resolveEffectivePushRemote(
  upstream: string,
  cwd: string,
  ctx: ToolContext,
): Promise<{ ok: true; remote: string } | { ok: false; error: string }> {
  const branchRes = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd, ctx, 'git_push');
  if (!branchRes.success && branchRes.exitCode !== 1) {
    return {
      ok: false,
      error: branchRes.output || 'Failed to resolve current branch for push remote check.',
    };
  }
  const branch = branchRes.success ? branchRes.output.trim() : '';

  const readConfigKey = async (
    key: string,
  ): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> => {
    const res = await runGit(['config', '--get', key], cwd, ctx, 'git_push');
    if (res.success) {
      const val = res.output.trim();
      return { ok: true, value: val || null };
    }
    // `git config --get` exits with code 1 and empty stderr when the key is unset.
    if (res.exitCode === 1 && !res.rawStderr) {
      return { ok: true, value: null };
    }
    return {
      ok: false,
      error: res.output || `Failed to inspect git config key "${key}".`,
    };
  };

  if (branch) {
    const branchPushRemote = await readConfigKey(`branch.${branch}.pushRemote`);
    if (!branchPushRemote.ok) return branchPushRemote;
    if (branchPushRemote.value) return { ok: true, remote: branchPushRemote.value };
  }

  const pushDefault = await readConfigKey('remote.pushDefault');
  if (!pushDefault.ok) return pushDefault;
  if (pushDefault.value) return { ok: true, remote: pushDefault.value };

  if (branch) {
    const branchRemote = await readConfigKey(`branch.${branch}.remote`);
    if (!branchRemote.ok) return branchRemote;
    if (branchRemote.value) return { ok: true, remote: branchRemote.value };
  }

  const upstreamRemote = upstream.split('/')[0] || 'origin';
  return { ok: true, remote: upstreamRemote };
}

export function isGitPushUrlSpec(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  // Scheme URLs (https://, ssh://, git://, file://, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return true;
  // Local repository paths (/, ./, ../, ~/)
  if (/^(?:\/|\.\.?\/|~\/)/.test(trimmed)) return true;
  // Exclude single-letter Windows drive paths (e.g. C:\repo or C:/repo)
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  // SCP-like SSH syntax: both `host:path` and `user@host:path` (including IPv6 `[host]:path`)
  if (/^(?:[^/:\s]+@)?(?:\[[^\]\s]+\]|[^/:\s]+):[^\s]+$/.test(trimmed)) return true;
  return false;
}

/**
 * Resolve Git's effective push URL for a direct URL-valued push override by
 * applying `url.<base>.pushInsteadOf` (highest precedence, longest prefix) and
 * `url.<base>.insteadOf` (fallback, longest prefix) from the same Git config
 * environment that `git push` executes under. Fails closed on config lookup errors.
 */
async function resolveEffectiveDirectPushUrl(
  rawUrl: string,
  cwd: string,
  ctx: ToolContext,
): Promise<{ ok: true; effectiveUrl: string } | { ok: false; error: string }> {
  const res = await runGit(
    ['config', '--null', '--get-regexp', '^url\\..*\\.(pushInsteadOf|insteadOf)$'],
    cwd,
    ctx,
    'git_push',
  );
  if (!res.success) {
    // Exit code 1 with empty stderr means no `url.*.insteadOf` / `pushInsteadOf` rules exist.
    if (res.exitCode === 1 && !res.rawStderr) {
      return { ok: true, effectiveUrl: rawUrl };
    }
    return {
      ok: false,
      error: res.output || 'Failed to inspect Git URL rewrite rules (url.*.insteadOf / pushInsteadOf).',
    };
  }

  let bestPushPrefix = '';
  let bestPushBase = '';
  let bestInsteadPrefix = '';
  let bestInsteadBase = '';

  const entries = res.rawStdout.split('\0').filter((entry) => entry.length > 0);
  for (const entry of entries) {
    const nl = entry.indexOf('\n');
    if (nl <= 0) continue;
    const key = entry.slice(0, nl);
    const prefix = entry.slice(nl + 1);
    if (!prefix) continue;
    const match = /^url\.(.+)\.(pushinsteadof|insteadof)$/i.exec(key);
    if (!match) continue;
    const base = match[1];
    const kind = match[2].toLowerCase();
    if (!rawUrl.startsWith(prefix)) continue;

    if (kind === 'pushinsteadof') {
      if (prefix.length > bestPushPrefix.length) {
        bestPushPrefix = prefix;
        bestPushBase = base;
      }
    } else if (kind === 'insteadof') {
      if (prefix.length > bestInsteadPrefix.length) {
        bestInsteadPrefix = prefix;
        bestInsteadBase = base;
      }
    }
  }

  if (bestPushPrefix) {
    return { ok: true, effectiveUrl: bestPushBase + rawUrl.slice(bestPushPrefix.length) };
  }
  if (bestInsteadPrefix) {
    return { ok: true, effectiveUrl: bestInsteadBase + rawUrl.slice(bestInsteadPrefix.length) };
  }
  return { ok: true, effectiveUrl: rawUrl };
}

/** Inspect whether the resolved push destination (remote name OR URL-valued override) targets github.com (fails closed on lookup error). */
async function checkPushRemote(
  upstream: string,
  cwd: string,
  ctx: ToolContext,
): Promise<RemoteCheckResult> {
  const resolved = await resolveEffectivePushRemote(upstream, cwd, ctx);
  if (!resolved.ok) {
    return { status: 'error', error: resolved.error };
  }
  const target = resolved.remote;

  // Git allows `branch.<name>.pushRemote` / `remote.pushDefault` to be either a
  // configured remote name OR a direct URL/path override. Check configured remotes
  // first; if it is not a configured remote name and looks like a URL/path, resolve
  // its effective push URL using Git's URL rewrite config before validating.
  const url = await runGit(['remote', 'get-url', '--push', '--all', target], cwd, ctx, 'git_push');
  if (url.success && url.output.trim()) {
    const pushUrls = url.output
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (pushUrls.length === 0) {
      return {
        status: 'error',
        error: `Could not resolve push URL for remote "${target}".`,
      };
    }
    if (pushUrls.some((u) => /github\.com/i.test(u))) {
      return { status: 'github', remote: target };
    }
    return { status: 'allowed', remote: target };
  }

  // Only treat as a direct URL-valued pushRemote when `git remote get-url` confirmed
  // no such remote exists (not an unrelated sandbox/git failure) AND target is a URL/path.
  const isMissingRemote = /no such remote/i.test(url.rawStderr || url.output);
  if (isMissingRemote && isGitPushUrlSpec(target)) {
    const effective = await resolveEffectiveDirectPushUrl(target, cwd, ctx);
    if (!effective.ok) {
      return { status: 'error', error: effective.error };
    }
    if (/github\.com/i.test(effective.effectiveUrl)) {
      return { status: 'github', remote: effective.effectiveUrl };
    }
    return { status: 'allowed', remote: target };
  }

  return {
    status: 'error',
    error: url.output || `Could not resolve push URL for remote "${target}".`,
  };
}

export const gitPushTool: ToolDefinition = {
  id: 'git_push',
  description:
    'Push the current branch to its configured upstream (git push). Requires an upstream to be set (will not auto-create remote branches).',
  parameters: [
    { name: 'cwd', type: 'string', description: 'Repository directory (default: session cwd)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const cwd = resolveCwd(args, ctx, 'write');
    const up = await checkUpstream(cwd, ctx, 'git_push');
    if (up.status === 'missing') {
      return { success: false, output: 'No upstream configured for the current branch. Push explicitly first with: git push -u <remote> <branch>.' };
    }
    if (up.status === 'error') {
      return { success: false, output: up.error };
    }
    const remoteCheck = await checkPushRemote(up.upstream, cwd, ctx);
    if (remoteCheck.status === 'github') {
      return {
        success: false,
        output: `Command blocked: this push targets a GitHub remote (${remoteCheck.remote}). Use the sanitized publish pipeline (Git ▸ Publish) for public releases.`,
      };
    }
    if (remoteCheck.status === 'error') {
      return {
        success: false,
        output: `Command blocked: could not verify the push destination remote URL (${remoteCheck.error}).`,
      };
    }
    const result = await runGit(['push', remoteCheck.remote], cwd, ctx, 'git_push', { timeoutMs: 30_000 });
    return result.success
      ? { success: true, output: result.output || 'Pushed.' }
      : { success: false, output: result.output };
  },
};

/** All git tools as an array for easy registration */
export const gitTools: ToolDefinition[] = [
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitStageTool,
  gitCommitTool,
  gitFetchTool,
  gitPullTool,
  gitPushTool,
];
