/**
 * workflow-tools.ts — Built-in orchestrator tools backing AgentsInTheCloud workflows:
 *   1. `run_fresh_review` — invokes a zero-history fresh reviewer round returning
 *      structured findings (`blocker`, `major`, `minor`, `serializedState`,
 *      `upgradeRisk`, `fixChecks`).
 *   2. `write_handoff_doc` — writes a secret-redacted session handoff document to
 *      the OS temp directory with `0o600` permissions (for `/handoff`).
 *   3. `land_side_branch_pr` — pushes a non-protected side branch after pre-push
 *      secret scanning and opens/reconciles a PR. Strictly gated to explicit
 *      user-invoked `/land` runs and an unwaivable interactive confirmation card.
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
import {
  MAX_SCAN_FILE_BYTES,
  isKeepOutExemptRelPath,
  isPublishableKeepOutFile,
  loadKeepOutTerms,
  scanTextForKeepOut,
} from '../icm-keepout';

const execFileAsync = promisify(execFile);

/** Protected branches that `/land` may NEVER push to. */
const PROTECTED_LAND_BRANCH_RE = /^(main|master|HEAD|production|prod|release\/.*)$/i;
const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;

/**
 * Authorized `/land` run registry.
 * Keyed by BOTH AbortSignal (for direct-signal engines) AND run requestId
 * (`ctx.messageId`, which survives derived AbortControllers such as AgentLoop's
 * child AbortController). Always revoked in `ipc.ts`'s `finally` block.
 */
const authorizedLandSignals = new WeakSet<AbortSignal>();
const authorizedLandRequestIds = new Set<string>();

export function beginLandAuthorization(signal: AbortSignal, requestId?: string): void {
  if (signal) authorizedLandSignals.add(signal);
  if (requestId) authorizedLandRequestIds.add(requestId);
}

export function endLandAuthorization(signal: AbortSignal, requestId?: string): void {
  if (signal) authorizedLandSignals.delete(signal);
  if (requestId) authorizedLandRequestIds.delete(requestId);
}

export function isLandAuthorized(signal: AbortSignal | undefined, requestId?: string): boolean {
  if (signal && authorizedLandSignals.has(signal)) return true;
  if (requestId && authorizedLandRequestIds.has(requestId)) return true;
  return false;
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

/**
 * Verify a branch name using Git's authoritative `git check-ref-format --branch`
 * so invalid ref names (such as components ending in `.lock`, `..`, `@{`, etc.)
 * are rejected before any remote write.
 */
async function isValidGitBranchName(cwd: string, name: string, signal?: AbortSignal): Promise<boolean> {
  if (!name || !SAFE_BRANCH_RE.test(name) || name.startsWith('-') || name.includes('..')) {
    return false;
  }
  try {
    await execFileAsync('git', ['check-ref-format', '--branch', name], {
      cwd,
      timeout: 5_000,
      signal,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan EVERY outgoing commit reachable from the exact resolved `commitOid`
 * (including merge commits diffed against each parent via `-m`) for secrets
 * before pushing. Fails closed whenever complete scan coverage cannot be
 * established.
 */
async function scanBranchCommitsForSecrets(
  cwd: string,
  commitOid: string,
  baseBranch: string,
  signal?: AbortSignal,
): Promise<{ clean: boolean; reason?: string }> {
  const baseRef = `refs/remotes/origin/${baseBranch}`;
  let baseExists = false;

  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
      cwd,
      timeout: 10_000,
      signal,
    });
    baseExists = true;
  } catch (err: unknown) {
    const e = err as { code?: number | string; killed?: boolean; stderr?: string };
    // Exit code 1 with empty stderr from `rev-parse --verify --quiet` means the ref is genuinely absent
    if (signal?.aborted || e.killed || e.code !== 1 || (typeof e.stderr === 'string' && e.stderr.trim().length > 0)) {
      return {
        clean: false,
        reason: `Pre-push secret scan could not verify base ref "${baseRef}" (${err instanceof Error ? err.message : String(err)}). Push aborted.`,
      };
    }
    baseExists = false;
  }

  let logRangeArgs: string[];
  if (baseExists) {
    try {
      const { stdout } = await execFileAsync('git', ['merge-base', commitOid, baseRef], {
        cwd,
        timeout: 10_000,
        signal,
      });
      const mb = stdout.trim();
      if (!mb) {
        return {
          clean: false,
          reason: `Pre-push secret scan could not determine merge-base between ${commitOid.slice(0, 12)} and ${baseRef}. Push aborted.`,
        };
      }
      logRangeArgs = [`${mb}..${commitOid}`];
    } catch (err: unknown) {
      const e = err as { code?: number | string; killed?: boolean; stderr?: string };
      // Exit code 1 with empty stderr from merge-base means unrelated histories: scan all commits not already on origin
      if (!signal?.aborted && !e.killed && e.code === 1 && !(typeof e.stderr === 'string' && e.stderr.trim().length > 0)) {
        logRangeArgs = [commitOid, '--not', '--remotes=origin'];
      } else {
        return {
          clean: false,
          reason: `Pre-push secret scan failed while computing merge-base against "${baseRef}" (${err instanceof Error ? err.message : String(err)}). Push aborted.`,
        };
      }
    }
  } else {
    // Base ref is genuinely absent locally: scan EVERY outgoing commit not already on origin (no 20-commit cap)
    logRangeArgs = [commitOid, '--not', '--remotes=origin'];
  }

  let patchText = '';
  try {
    // `-m` diffs every outgoing merge commit against each parent so merge-resolution credentials are scanned
    const gitArgs = ['-c', 'core.quotePath=false', 'log', '-p', '-m', '--no-color', ...logRangeArgs];
    const { stdout } = await execFileAsync('git', gitArgs, {
      cwd,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    patchText = stdout;
  } catch (err: unknown) {
    return {
      clean: false,
      reason: `Pre-push secret scan failed to inspect all outgoing commits (${err instanceof Error ? err.message : String(err)}). Use Git ▸ Publish after verifying history.`,
    };
  }

  // Only inspect added lines (+...) and commit messages so removed secrets don't false-positive
  const inspectable = patchText
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('-') && !line.startsWith('diff --git '))
    .join('\n');

  if (redactSecrets(inspectable, { force: true }) !== inspectable) {
    return {
      clean: false,
      reason:
        'Blocked: pre-push secret scan detected potential credentials, tokens, or private keys in commits on this branch. Scrub them from git history or use Vibe’s sanitized Git ▸ Publish pipeline.',
    };
  }

  // Automatic ICM _meta/keep-out.txt guard across outgoing commits (fail-closed)
  const keepOut = loadKeepOutTerms(cwd);
  if (keepOut.exists) {
    if (keepOut.error) {
      return {
        clean: false,
        reason: `Blocked: _meta/keep-out.txt exists but could not be safely loaded (${keepOut.error}). Push aborted.`,
      };
    }
    if (keepOut.terms.length > 0) {
      let currentFile: string | null = null;
      const violatedFiles = new Set<string>();
      for (const line of patchText.split(/\r?\n/)) {
        if (line.startsWith('+++ b/')) {
          currentFile = line.slice('+++ b/'.length).trim();
          continue;
        }
        if (line.startsWith('+++ /dev/null') || line.startsWith('diff --git ')) {
          if (line.startsWith('+++ /dev/null')) currentFile = null;
          continue;
        }
        if (
          currentFile &&
          line.startsWith('+') &&
          !line.startsWith('+++ ') &&
          !isKeepOutExemptRelPath(currentFile) &&
          isPublishableKeepOutFile(currentFile)
        ) {
          const addedText = line.slice(1);
          if (scanTextForKeepOut(addedText, keepOut.terms, 1).length > 0) {
            violatedFiles.add(currentFile);
          }
        }
      }

      // Also enumerate EVERY path touched in outgoing commits (including pure Git renames
      // with zero added patch lines, e.g. `git mv sources/raw/a.txt 02_draft/a.txt`) and
      // scan each non-exempt publishable destination blob at the exact scanned commitOid.
      let touchedPaths: string[] = [];
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['-c', 'core.quotePath=false', 'log', '-m', '--name-only', '-z', '--pretty=format:', ...logRangeArgs],
          { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, signal },
        );
        touchedPaths = Array.from(
          new Set(
            stdout
              .split('\0')
              .map((p) => p.replace(/^\n+|\n+$/g, '').trim())
              .filter(Boolean),
          ),
        );
      } catch (err: unknown) {
        return {
          clean: false,
          reason: `Blocked by _meta/keep-out.txt guard (fail-closed): failed to enumerate outgoing paths (${err instanceof Error ? err.message : String(err)}).`,
        };
      }

      for (const relPath of touchedPaths) {
        if (violatedFiles.has(relPath)) continue;
        if (isKeepOutExemptRelPath(relPath) || !isPublishableKeepOutFile(relPath)) continue;

        let blobSize = -1;
        try {
          const { stdout: treeOut } = await execFileAsync(
            'git',
            ['-c', 'core.quotePath=false', 'ls-tree', '-l', commitOid, '--', relPath],
            { cwd, timeout: 10_000, signal },
          );
          const trimmed = treeOut.trim();
          if (!trimmed) {
            // File was deleted by commitOid; not present in published tree
            continue;
          }
          // Format: "<mode> <type> <oid> <size>\t<path>"
          const metaPart = trimmed.split('\t')[0] ?? '';
          const cols = metaPart.trim().split(/\s+/);
          if (cols[1] !== 'blob') continue;
          blobSize = Number.parseInt(cols[3] ?? '', 10);
          if (!Number.isFinite(blobSize) || blobSize < 0) {
            return {
              clean: false,
              reason: `Blocked by _meta/keep-out.txt guard (fail-closed): could not determine blob size for "${relPath}" at ${commitOid.slice(0, 12)}.`,
            };
          }
          if (blobSize > MAX_SCAN_FILE_BYTES) {
            return {
              clean: false,
              reason: `Blocked by _meta/keep-out.txt guard (fail-closed): "${relPath}" (${blobSize} bytes) exceeds ${MAX_SCAN_FILE_BYTES}-byte scan limit.`,
            };
          }
        } catch (err: unknown) {
          return {
            clean: false,
            reason: `Blocked by _meta/keep-out.txt guard (fail-closed): failed to inspect "${relPath}" at ${commitOid.slice(0, 12)} (${err instanceof Error ? err.message : String(err)}).`,
          };
        }

        try {
          const { stdout: blobText } = await execFileAsync(
            'git',
            ['show', `${commitOid}:${relPath}`],
            { cwd, timeout: 15_000, maxBuffer: MAX_SCAN_FILE_BYTES + 64 * 1024, signal },
          );
          if (scanTextForKeepOut(blobText, keepOut.terms, 1).length > 0) {
            violatedFiles.add(relPath);
          }
        } catch (err: unknown) {
          return {
            clean: false,
            reason: `Blocked by _meta/keep-out.txt guard (fail-closed): failed to read "${relPath}" at ${commitOid.slice(0, 12)} (${err instanceof Error ? err.message : String(err)}).`,
          };
        }
      }

      if (violatedFiles.size > 0) {
        const list = Array.from(violatedFiles).sort().slice(0, 5).join(', ');
        return {
          clean: false,
          reason: `Blocked by _meta/keep-out.txt guard: outgoing commits expose forbidden keep-out phrase(s) in publishable file(s): ${list}. Scrub them from branch history before pushing.`,
        };
      }
    }
  }

  return { clean: true };
}

/**
 * Look up an existing PR for `branch` and confirm it is OPEN and targets `baseBranch`.
 */
async function findMatchingOpenPr(
  cwd: string,
  branch: string,
  baseBranch: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const res = await execFileAsync('gh', ['pr', 'view', branch, '--json', 'url,state,baseRefName'], {
      cwd,
      timeout: 15_000,
      signal,
    });
    const parsed = JSON.parse(res.stdout) as { url?: string; state?: string; baseRefName?: string };
    if (parsed.url && parsed.state === 'OPEN' && parsed.baseRefName === baseBranch) {
      return parsed.url;
    }
    return null;
  } catch {
    return null;
  }
}

export const landSideBranchPrTool: ToolDefinition = {
  id: 'land_side_branch_pr',
  description:
    'Push the current NON-PROTECTED side branch to origin (with pre-push secret scanning, --no-follow-tags, explicit commit-OID refs/heads/ refspec) and optionally open/reconcile a Pull Request via gh CLI. Only authorized during an explicit user-invoked `/land` command with explicit interactive confirmation.',
  parameters: [
    {
      name: 'base_branch',
      type: 'string',
      description: 'Target PR base branch (defaults to "main" only when omitted).',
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
      description: 'Pull Request title (used when create_pr is true).',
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

    if (!isLandAuthorized(ctx.abort, ctx.messageId)) {
      return {
        success: false,
        output:
          'Blocked: Vibe GitHub containment only allows side-branch push/PR via an explicit user-invoked `/land` command. Ask the user to run `/land` or use Git ▸ Publish.',
        error: 'Not authorized outside /land',
      };
    }

    const cwd = ctx.cwd;
    const shouldCreatePr = args.create_pr !== false;

    // Validate base_branch via `git check-ref-format --branch` BEFORE any remote write; default to "main" only when omitted/undefined.
    let baseBranch = 'main';
    if (args.base_branch !== undefined && args.base_branch !== null) {
      const supplied = typeof args.base_branch === 'string' ? args.base_branch.trim() : '';
      if (!(await isValidGitBranchName(cwd, supplied, ctx.abort))) {
        return {
          success: false,
          output: `Blocked: invalid base_branch "${String(args.base_branch)}". Provide a valid Git branch name or omit base_branch to target "main".`,
          error: 'Invalid base_branch',
        };
      }
      baseBranch = supplied;
    }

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

    if (!(await isValidGitBranchName(cwd, branch, ctx.abort))) {
      return {
        success: false,
        output: `Blocked: unsafe branch name "${branch}".`,
        error: 'Unsafe branch name',
      };
    }

    // Verify origin remote push URL(s) exist before scanning/pushing
    try {
      const { stdout } = await execFileAsync('git', ['remote', 'get-url', '--push', '--all', 'origin'], {
        cwd,
        timeout: 5_000,
        signal: ctx.abort,
      });
      if (!stdout.trim()) {
        return { success: false, output: 'Blocked: git remote "origin" is not configured.', error: 'Missing origin remote' };
      }
    } catch {
      return { success: false, output: 'Blocked: git remote "origin" is not configured.', error: 'Missing origin remote' };
    }

    // Resolve the exact commit OID of refs/heads/<branch> ONCE so the commit scanned
    // is guaranteed to be the exact commit pushed (no TOCTOU branch advance between scan & push).
    let commitOid = '';
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], {
        cwd,
        timeout: 10_000,
        signal: ctx.abort,
      });
      commitOid = stdout.trim();
      if (!/^[0-9a-f]{40,64}$/i.test(commitOid)) {
        return {
          success: false,
          output: `Failed to resolve commit object ID for branch "${branch}".`,
          error: 'Invalid commit OID',
        };
      }
    } catch (err: unknown) {
      return {
        success: false,
        output: `Failed to resolve commit for branch "${branch}": ${err instanceof Error ? err.message : String(err)}`,
        error: 'Commit lookup failed',
      };
    }

    // Pre-push secret scan on ALL outgoing commits (including merges) reachable from exact commitOid
    const secretScan = await scanBranchCommitsForSecrets(cwd, commitOid, baseBranch, ctx.abort);
    if (!secretScan.clean) {
      return {
        success: false,
        output: secretScan.reason ?? 'Blocked by pre-push secret scan.',
        error: 'Secret scan failed',
      };
    }

    // Push the exact scanned commit OID to refs/heads/<branch> with --no-follow-tags (never --force)
    let pushLog = '';
    try {
      const refspec = `${commitOid}:refs/heads/${branch}`;
      const pushRes = await execFileAsync('git', ['push', '--no-follow-tags', 'origin', refspec], {
        cwd,
        timeout: 60_000,
        signal: ctx.abort,
      });
      pushLog = [pushRes.stdout.trim(), pushRes.stderr.trim()].filter(Boolean).join('\n');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to push side branch "${branch}" (${commitOid.slice(0, 12)}): ${msg}`,
        error: msg,
        metadata: { branch, commitOid, baseBranch, pushed: false, prCreated: false },
      };
    }

    // Configure upstream tracking separately (non-fatal since the exact OID push already succeeded)
    try {
      await execFileAsync('git', ['branch', '--set-upstream-to', `origin/${branch}`, branch], {
        cwd,
        timeout: 10_000,
        signal: ctx.abort,
      });
    } catch {
      // Upstream tracking is optional; remote branch is already updated
    }

    if (!shouldCreatePr) {
      return {
        success: true,
        output: `Pushed side branch "${branch}" (${commitOid.slice(0, 12)}) to origin.\n${pushLog}`.trim(),
        metadata: { branch, commitOid, pushed: true, prCreated: false },
      };
    }

    // Check if an OPEN PR already exists for this branch targeting the exact requested baseBranch
    const existingPrUrl = await findMatchingOpenPr(cwd, branch, baseBranch, ctx.abort);
    if (existingPrUrl) {
      return {
        success: true,
        output: `Pushed side branch "${branch}" (${commitOid.slice(0, 12)}) to origin. Existing open PR targeting "${baseBranch}" updated:\n${existingPrUrl}`,
        metadata: { branch, commitOid, baseBranch, prUrl: existingPrUrl, pushed: true, prCreated: true, prReconciled: true },
      };
    }

    const rawTitle = typeof args.pr_title === 'string' && args.pr_title.trim() ? args.pr_title.trim() : `feat: ${branch}`;
    const safeTitle = redactSecrets(rawTitle, { force: true });
    const rawBody = typeof args.pr_body === 'string' ? args.pr_body : '';
    const safeBody = redactSecrets(rawBody, { force: true });
    const ghArgs = ['pr', 'create', '--base', baseBranch, '--head', branch, '--title', safeTitle, '--body', safeBody];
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
        output: `Pushed side branch "${branch}" (${commitOid.slice(0, 12)}) and created PR targeting "${baseBranch}":\n${prUrl}`,
        metadata: { branch, commitOid, baseBranch, prUrl, pushed: true, prCreated: true },
      };
    } catch (prErr: unknown) {
      const prMsg = prErr instanceof Error ? prErr.message : String(prErr);
      // Reconcile once in case gh created the PR before timing out / losing ack — require OPEN + matching baseRefName
      const confirmedUrl = await findMatchingOpenPr(cwd, branch, baseBranch, ctx.abort);
      if (confirmedUrl) {
        return {
          success: true,
          output: `Pushed side branch "${branch}" (${commitOid.slice(0, 12)}) and confirmed open PR targeting "${baseBranch}":\n${confirmedUrl}`,
          metadata: { branch, commitOid, baseBranch, prUrl: confirmedUrl, pushed: true, prCreated: true, prReconciled: true },
        };
      }

      return {
        success: false,
        output: `Partial outcome: side branch "${branch}" (${commitOid.slice(0, 12)}) WAS pushed to origin, but PR creation targeting "${baseBranch}" failed (${prMsg}). Re-run \`land_side_branch_pr\` or open the PR manually on GitHub.`,
        error: `PR creation failed after push: ${prMsg}`,
        metadata: { branch, commitOid, baseBranch, pushed: true, prCreated: false, prError: prMsg },
      };
    }
  },
};

export const workflowTools: ToolDefinition[] = [runFreshReviewTool, writeHandoffDocTool, landSideBranchPrTool];
