import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import type { PathAccess } from '../permission-store';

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
 * Helper: run a git command using execFileSync (no shell interpolation),
 * scoping safe.directory strictly to the validated working directory rather than '*'.
 */
function runGit(gitArgs: string[], cwd: string): { success: boolean; output: string } {
  let safeDir = path.resolve(cwd);
  try {
    safeDir = fs.realpathSync(safeDir);
  } catch {
    // Directory may not exist yet; use lexical resolved path
  }
  try {
    const result = execFileSync('git', ['-c', `safe.directory=${safeDir}`, ...gitArgs], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 5 * 1024 * 1024,
      timeout: 15000,
    });
    return { success: true, output: (result || '').trim() };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('not a git repository')) {
      return { success: false, output: `Not a git repository: ${cwd}` };
    }
    return { success: false, output: `Git command failed: ${msg.slice(0, 500)}` };
  }
}

/**
 * Detect current branch with fallback chain (no shell piping).
 */
function detectBranch(cwd: string): string {
  const attempt1 = runGit(['branch', '--show-current'], cwd);
  if (attempt1.success && attempt1.output) return attempt1.output;

  const attempt2 = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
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

    const branch = detectBranch(cwd);
    const status = runGit(['status', '--porcelain'], cwd);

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

    const result = runGit(gitArgs, cwd);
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

    const result = runGit(['log', '--oneline', `-${limit}`, '--decorate'], cwd);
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
    const result = runGit(['add', '--', ...files], cwd);

    if (!result.success) {
      return { success: false, output: result.output };
    }

    // Show what was staged
    const statusAfter = runGit(['status', '--porcelain'], cwd);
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
    const result = runGit(['commit', '-m', message], cwd);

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

/** Deterministic precondition: the current branch must track an upstream. */
function hasUpstream(cwd: string): boolean {
  return runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd).success;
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
    const result = runGit(['fetch', '--all', '--prune'], cwd);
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
    if (!hasUpstream(cwd)) {
      return { success: false, output: 'No upstream configured for the current branch. Set one with: git branch --set-upstream-to=<remote>/<branch>.' };
    }
    const result = runGit(['pull', '--ff-only'], cwd);
    return result.success
      ? { success: true, output: result.output || 'Already up to date.' }
      : { success: false, output: result.output };
  },
};

/** True when the current branch's upstream remote resolves to a github.com URL. */
function upstreamTargetsGitHub(cwd: string): boolean {
  const up = runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
  const remote = up.success && up.output ? up.output.split('/')[0] || 'origin' : 'origin';
  const url = runGit(['remote', 'get-url', remote], cwd);
  return url.success && /github\.com/i.test(url.output);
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
    if (!hasUpstream(cwd)) {
      return { success: false, output: 'No upstream configured for the current branch. Push explicitly first with: git push -u <remote> <branch>.' };
    }
    if (upstreamTargetsGitHub(cwd)) {
      return {
        success: false,
        output: 'Command blocked: this push targets a GitHub remote. Use the sanitized publish pipeline (Git ▸ Publish) for public releases.',
      };
    }
    const result = runGit(['push'], cwd);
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
