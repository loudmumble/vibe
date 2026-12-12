/**
 * workflow-tools.ts — Built-in orchestrator tools backing AgentsInTheCloud workflows:
 *   1. `run_fresh_review` — invokes a zero-history fresh reviewer round returning
 *      structured findings (`blocker`, `major`, `minor`, `serializedState`,
 *      `upgradeRisk`, `fixChecks`).
 *   2. `write_handoff_doc` — writes a secret-redacted session handoff document to
 *      the OS temp directory with `0o600` permissions (for `/handoff`).
 */

import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import type { ProviderRegistry } from '../providers/registry';
import { runFreshReview, type FreshReviewFixRef } from '../fresh-review-runner';
import { redactSecrets } from '../secret-redactor';

const execFileAsync = promisify(execFile);

/** Protected branches that `/land` may NEVER push to. */
const PROTECTED_LAND_BRANCH_RE = /^(main|master|HEAD|production|prod|release\/.*)$/i;

/** AbortSignals belonging to runs explicitly started by the user typing `/land`. */
const authorizedLandSignals = new WeakSet<AbortSignal>();

export function beginLandAuthorization(signal: AbortSignal): void {
  if (signal) authorizedLandSignals.add(signal);
}

export function endLandAuthorization(signal: AbortSignal): void {
  if (signal) authorizedLandSignals.delete(signal);
}

export function isLandAuthorized(signal: AbortSignal | undefined): boolean {
  return Boolean(signal && authorizedLandSignals.has(signal));
}

export function isProtectedLandBranch(branch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed) return true;
  return PROTECTED_LAND_BRANCH_RE.test(trimmed);
}

let providerRegistryGetter: (() => ProviderRegistry | null) | null = null;

export function setFreshReviewProviderRegistry(getter: (() => ProviderRegistry | null) | null): void {
  providerRegistryGetter = getter;
}

export const runFreshReviewTool: ToolDefinition = {
  id: 'run_fresh_review',
  description:
    'Run a fresh, zero-history structured code review round against git changes (returns JSON with blocker, major, minor findings, serializedState, upgradeRisk, and fixChecks). Reuses the configured Auto-Auditor reviewer model when set.',
  parameters: [
    {
      name: 'scope',
      type: 'string',
      description: 'Optional git diff range (e.g. "origin/main...HEAD" or "HEAD~1..HEAD"). Omit to review commits ahead of upstream plus uncommitted changes.',
      required: false,
    },
    {
      name: 'pushbacks',
      type: 'string[]',
      description: 'Optional list of earlier findings decided not to fix ("<finding>: <rationale>").',
      required: false,
    },
    {
      name: 'fixes_json',
      type: 'string',
      description: 'Optional JSON array of prior-round fix commits to re-verify: [{"commit":"<sha>","finding":"<summary>"}].',
      required: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    const pr = providerRegistryGetter ? providerRegistryGetter() : null;
    if (!pr) {
      return {
        success: false,
        output: 'Provider registry is not initialized — cannot run fresh review.',
        error: 'Provider registry not initialized',
      };
    }

    const scope = typeof args.scope === 'string' ? args.scope.trim() : undefined;
    const pushbacks = Array.isArray(args.pushbacks)
      ? args.pushbacks.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];

    let fixes: FreshReviewFixRef[] = [];
    if (typeof args.fixes_json === 'string' && args.fixes_json.trim()) {
      try {
        const parsed = JSON.parse(args.fixes_json);
        if (Array.isArray(parsed)) {
          fixes = parsed.filter(
            (item): item is FreshReviewFixRef =>
              Boolean(item && typeof item.commit === 'string' && typeof item.finding === 'string'),
          );
        }
      } catch (err: unknown) {
        return {
          success: false,
          output: `Invalid fixes_json parameter: ${err instanceof Error ? err.message : String(err)}`,
          error: 'Invalid fixes_json',
        };
      }
    }

    try {
      const res = await runFreshReview(
        {
          cwd: ctx.cwd,
          scope,
          pushbacks,
          fixes,
          signal: ctx.abort,
        },
        { providerRegistry: pr },
      );

      const summaryHeader = [
        `Fresh review complete (${res.reviewerProvider}/${res.reviewerModel}) on ${res.scopeDescription}:`,
        `- Blockers: ${res.report.blocker.length}, Majors: ${res.report.major.length}, Minors: ${res.report.minor.length}`,
        res.diffTruncated ? '- Note: diff was truncated to fit context budget.' : '',
        res.diffRedacted ? '- Note: sensitive values in diff were automatically redacted before review.' : '',
      ]
        .filter(Boolean)
        .join('\n');

      return {
        success: true,
        output: `${summaryHeader}\n\n\`\`\`json\n${JSON.stringify(res.report, null, 2)}\n\`\`\``,
        metadata: {
          reviewerProvider: res.reviewerProvider,
          reviewerModel: res.reviewerModel,
          blockerCount: res.report.blocker.length,
          majorCount: res.report.major.length,
          minorCount: res.report.minor.length,
        },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Fresh review failed: ${msg}`,
        error: msg,
      };
    }
  },
};

export const writeHandoffDocTool: ToolDefinition = {
  id: 'write_handoff_doc',
  description:
    'Write a secret-redacted session handoff markdown document to the OS temp directory (mode 0600) so a fresh agent session can pick up the work cleanly.',
  parameters: [
    {
      name: 'content',
      type: 'string',
      description: 'Full Markdown content of the handoff document (secrets/API keys/tokens will be automatically redacted before writing).',
      required: true,
    },
    {
      name: 'title',
      type: 'string',
      description: 'Optional short slug for the filename (alphanumeric and hyphens only).',
      required: false,
    },
  ],
  execute: async (args): Promise<ToolResult> => {
    const rawContent = typeof args.content === 'string' ? args.content : '';
    if (!rawContent.trim()) {
      return {
        success: false,
        output: 'Missing required parameter "content".',
        error: 'Missing content',
      };
    }

    const rawTitle = typeof args.title === 'string' ? args.title : 'session';
    const safeSlug = rawTitle
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'session';

    const redactedText = redactSecrets(rawContent, { force: true });
    const wasRedacted = redactedText !== rawContent;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const suffix = crypto.randomBytes(3).toString('hex');
    const filePath = path.join(os.tmpdir(), `vibe-handoff-${safeSlug}-${stamp}-${suffix}.md`);

    try {
      fs.writeFileSync(filePath, redactedText, { encoding: 'utf-8', mode: 0o600 });
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      return {
        success: true,
        output: [
          `Handoff document saved to: ${filePath} (mode 0600)`,
          wasRedacted ? 'Sensitive tokens/credentials were automatically redacted before writing.' : 'Secret scan complete (no credentials detected).',
        ].join('\n'),
        metadata: { filePath, redacted: wasRedacted },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to write handoff document: ${msg}`,
        error: msg,
      };
    }
  },
};

export const landSideBranchPrTool: ToolDefinition = {
  id: 'land_side_branch_pr',
  description:
    'Push the current NON-PROTECTED side branch to origin and optionally open a Pull Request via gh CLI. Only authorized during an explicit user-invoked `/land` command; strictly blocks pushes to main/master and unattended runs.',
  parameters: [
    {
      name: 'base_branch',
      type: 'string',
      description: 'Target PR base branch (default: "main").',
      required: false,
      default: 'main',
    },
    {
      name: 'create_pr',
      type: 'boolean',
      description: 'If true, open a Pull Request with gh pr create after pushing the side branch (default: true).',
      required: false,
      default: true,
    },
    {
      name: 'pr_title',
      type: 'string',
      description: 'Pull Request title (required when create_pr is true and no existing PR exists).',
      required: false,
    },
    {
      name: 'pr_body',
      type: 'string',
      description: 'Pull Request description markdown body.',
      required: false,
    },
    {
      name: 'draft',
      type: 'boolean',
      description: 'Open PR as draft (default: false).',
      required: false,
      default: false,
    },
  ],
  execute: async (args, ctx: ToolContext): Promise<ToolResult> => {
    if (ctx.unattended) {
      return {
        success: false,
        output: 'Blocked: land_side_branch_pr is never permitted during unattended or autonomous runs.',
        error: 'Unattended run blocked',
      };
    }

    if (!isLandAuthorized(ctx.abort)) {
      return {
        success: false,
        output:
          'Blocked: Vibe GitHub containment only allows side-branch push/PR via an explicit user-invoked `/land` command. Ask the user to run `/land` or use Git ▸ Publish.',
        error: 'Not authorized outside /land',
      };
    }

    const cwd = ctx.cwd;
    let branch = '';
    try {
      const { stdout } = await execFileAsync('git', ['branch', '--show-current'], {
        cwd,
        timeout: 10_000,
        signal: ctx.abort,
      });
      branch = stdout.trim();
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to determine current git branch: ${err instanceof Error ? err.message : String(err)}`,
        error: 'Git branch lookup failed',
      };
    }

    if (!branch || isProtectedLandBranch(branch)) {
      return {
        success: false,
        output: `Blocked: refusing to push protected or detached branch "${branch || '(detached HEAD)'}". Create and switch to a feature side branch first (e.g. git checkout -b feat/<topic>).`,
        error: 'Protected branch blocked',
      };
    }

    if (!/^[a-zA-Z0-9._/-]+$/.test(branch) || branch.startsWith('-')) {
      return {
        success: false,
        output: `Blocked: unsafe branch name "${branch}".`,
        error: 'Unsafe branch name',
      };
    }

    const baseBranch =
      typeof args.base_branch === 'string' && /^[a-zA-Z0-9._/-]+$/.test(args.base_branch.trim()) && !args.base_branch.trim().startsWith('-')
        ? args.base_branch.trim()
        : 'main';

    // Push side branch to origin (never --force)
    try {
      const pushRes = await execFileAsync('git', ['push', '-u', 'origin', branch], {
        cwd,
        timeout: 60_000,
        signal: ctx.abort,
      });
      const pushLog = [pushRes.stdout.trim(), pushRes.stderr.trim()].filter(Boolean).join('\n');

      const shouldCreatePr = args.create_pr !== false;
      if (!shouldCreatePr) {
        return {
          success: true,
          output: `Pushed side branch "${branch}" to origin.\n${pushLog}`.trim(),
          metadata: { branch, pushed: true },
        };
      }

      const prTitle = typeof args.pr_title === 'string' && args.pr_title.trim() ? args.pr_title.trim() : `feat: ${branch}`;
      const rawBody = typeof args.pr_body === 'string' ? args.pr_body : '';
      const safeBody = redactSecrets(rawBody, { force: true });
      const ghArgs = ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', prTitle, '--body', safeBody];
      if (args.draft === true) ghArgs.push('--draft');

      try {
        const prRes = await execFileAsync('gh', ghArgs, {
          cwd,
          timeout: 30_000,
          signal: ctx.abort,
        });
        const prUrl = prRes.stdout.trim();
        return {
          success: true,
          output: `Pushed side branch "${branch}" and created PR targeting "${baseBranch}":\n${prUrl}`,
          metadata: { branch, baseBranch, prUrl, pushed: true },
        };
      } catch (prErr: unknown) {
        const prMsg = prErr instanceof Error ? prErr.message : String(prErr);
        return {
          success: true,
          output: `Pushed side branch "${branch}" to origin, but \`gh pr create\` did not complete (${prMsg}). You can open the PR manually on GitHub.`,
          metadata: { branch, pushed: true, prError: prMsg },
        };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to push side branch "${branch}": ${msg}`,
        error: msg,
      };
    }
  },
};

export const workflowTools: ToolDefinition[] = [runFreshReviewTool, writeHandoffDocTool, landSideBranchPrTool];
