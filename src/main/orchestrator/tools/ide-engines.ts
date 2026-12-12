/**
 * ide-engines.ts — Orchestrator tools exposing Vibe's built-in IDE engines:
 *   1. MojoDojo (remaining HTTP client endpoints: KB search/stats, evaluate, models, specialize)
 *   2. AutoResearch (propose -> eval -> commit/revert autonomous experiment loop in isolated worktree)
 *   3. Library (read/search + approval-gated fd-bound raw source ingestion; never exposes human-only approve/review)
 *   4. Meta-Harness (self-improvement outer loop status, history, variants, start/stop)
 *   5. Benchmarks (model benchmark status, history, run/stop, self-play task generation)
 *
 * All engine-launching tools enforce:
 *   - Nested-session recursion guards (inner AgentLoops spawned by AutoResearch/MetaHarness cannot recurse)
 *   - Single-active-run & run-scoped stop ownership guards
 *   - Tool Runner policy enforcement for AutoResearch eval execution
 *   - Caller approval policy inheritance for child loops
 *   - Anchored fd-bound file reads/writes (no check-to-use path races)
 */

import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { AgentId, ToolContext, ToolDefinition, ToolResult } from '../types';
import { ALL_PROVIDER_IDS, type ApprovalMode, type ProviderId } from '../providers/types';
import type { ProviderRegistry } from '../providers/registry';
import { isPathAllowed, pathDeniedMessage, realpathOfTarget } from './path-jail';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import type { MojoDojoClient } from '../mojodojo-client';
import {
  DEFAULT_PROGRAM_MD,
  type AutoResearchConfig,
  type AutoResearchProgress,
} from '../autoresearch-types';
import type { AutoResearchDeps, AutoResearchEngine } from '../autoresearch-engine';
import type { Library } from '../../library/library-manager';
import type { MetaHarnessRunner } from '../meta-harness';
import { DEFAULT_META_HARNESS_CONFIG, type MetaHarnessConfig } from '../meta-harness-types';
import type { BenchmarkRunner, SelfPlayCategory } from '../benchmark';

const MAX_LIBRARY_FILE_BYTES = 3_000_000;
const VALID_PROVIDER_SET: ReadonlySet<string> = new Set(ALL_PROVIDER_IDS);

// ─── Recursion Guard for Nested Engine Runs ──────────────────────────────────

const activeNestedEngineSessions = new Set<string>();

/** Mark an ephemeral inner session (AutoResearch / MetaHarness) so it cannot recursively launch IDE engines. */
export function enterNestedEngineSession(sessionId: string): void {
  if (sessionId) activeNestedEngineSessions.add(sessionId);
}

/** Unmark an inner session when its inner AgentLoop finishes. */
export function leaveNestedEngineSession(sessionId: string): void {
  if (sessionId) activeNestedEngineSessions.delete(sessionId);
}

/** True when the current ToolContext belongs to an inner AgentLoop spawned by an IDE engine. */
export function isNestedEngineSession(sessionId: string | undefined): boolean {
  return Boolean(sessionId && activeNestedEngineSessions.has(sessionId));
}

export interface CallerApprovalPolicy {
  approvalMode: ApprovalMode;
  approvalFollowsToggle: boolean;
}

function formatErr(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return String(err);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function isWithinDir(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function execFileAsync(cmd: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, encoding: 'utf-8', timeout: 10_000 }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

async function checkCleanGitRepoAsync(realWorkspace: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let topLevelRaw: string;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], realWorkspace);
    topLevelRaw = stdout.trim();
  } catch {
    return {
      ok: false,
      reason: `Workspace is not a git repository: ${realWorkspace}. AutoResearch requires git to isolate/keep/revert experiments.`,
    };
  }
  let realTop: string;
  try {
    realTop = await fs.promises.realpath(topLevelRaw);
  } catch {
    realTop = path.resolve(topLevelRaw);
  }
  if (realTop !== realWorkspace) {
    return {
      ok: false,
      reason:
        `Workspace (${realWorkspace}) is a subdirectory of git repository ${realTop}. ` +
        'AutoResearch must be pointed at the repository root so git operations cannot affect sibling paths.',
    };
  }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], realWorkspace);
    if (stdout.trim()) {
      return {
        ok: false,
        reason: 'Workspace has uncommitted changes. Commit or stash them before starting AutoResearch — it needs a clean tree to isolate experiments.',
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `Could not check git status in ${realWorkspace}: ${formatErr(err)}`,
    };
  }
}

/**
 * Anchored, fd-bound read of `<workspaceDir>/program.md`.
 * Resolves the workspace directory, checks authorization, opens `program.md` with
 * `O_NOFOLLOW | O_NONBLOCK`, re-verifies parent directory identity + opened handle
 * identity (`dev`/`ino`, `isFile()`), and reads directly from that same handle.
 */
async function readJailedProgramMd(
  rawDir: string | undefined,
  ctx: ToolContext,
): Promise<{ ok: true; content: string; programPath: string } | { ok: false; missing?: boolean; programPath?: string; result: ToolResult }> {
  const dirArg = typeof rawDir === 'string' && rawDir.trim() ? rawDir.trim() : ctx.cwd;
  const absDir = path.isAbsolute(dirArg) ? dirArg : path.resolve(ctx.cwd, dirArg);
  if (!isPathAllowed(absDir, ctx, 'read')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(absDir, ctx, 'directory') } };
  }

  let realDir: string;
  let dirStat: fs.Stats;
  try {
    realDir = await fs.promises.realpath(absDir);
    dirStat = await fs.promises.stat(realDir);
  } catch (err: unknown) {
    return { ok: false, result: { success: false, output: `Workspace directory unavailable (${absDir}): ${formatErr(err)}` } };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, result: { success: false, output: `Not a directory: ${realDir}` } };
  }
  if (!isPathAllowed(realDir, ctx, 'read')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(realDir, ctx, 'directory') } };
  }

  const programPath = path.join(realDir, 'program.md');
  if (!isPathAllowed(programPath, ctx, 'read')) {
    return { ok: false, programPath, result: { success: false, output: pathDeniedMessage(programPath, ctx, 'path') } };
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(programPath, openFlags);
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      return { ok: false, programPath, result: { success: false, output: `Refusing to read non-regular file: ${programPath}` } };
    }
    // Re-verify parent directory identity and final entry identity to defeat parent-rename / swap races.
    const postDirReal = await fs.promises.realpath(realDir);
    const postDirStat = await fs.promises.stat(postDirReal);
    const postEntryLstat = await fs.promises.lstat(programPath);
    if (
      postDirReal !== realDir ||
      postDirStat.dev !== dirStat.dev ||
      postDirStat.ino !== dirStat.ino ||
      postEntryLstat.dev !== fdStat.dev ||
      postEntryLstat.ino !== fdStat.ino ||
      !isPathAllowed(programPath, ctx, 'read')
    ) {
      return { ok: false, programPath, result: { success: false, output: `Refused: ${programPath} changed during validation.` } };
    }
    const content = await fh.readFile({ encoding: 'utf-8' });
    return { ok: true, content, programPath };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: false, missing: true, programPath, result: { success: false, output: `program.md not found at ${programPath}` } };
    }
    if (code === 'ELOOP') {
      return { ok: false, programPath, result: { success: false, output: `Refusing to follow symlink at ${programPath}.` } };
    }
    return { ok: false, programPath, result: { success: false, output: `Failed to read program.md: ${formatErr(err)}` } };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* already closed */ }
    }
  }
}

/**
 * Anchored, fd-bound write of `<workspaceDir>/program.md`.
 * Opens without O_TRUNC using `O_NOFOLLOW | O_NONBLOCK`, verifies regular file + parent dir
 * identity + handle identity on the open descriptor, and only then truncates and writes.
 */
async function writeJailedProgramMd(
  rawDir: string | undefined,
  content: string,
  ctx: ToolContext,
): Promise<{ ok: true; programPath: string } | { ok: false; result: ToolResult }> {
  const dirArg = typeof rawDir === 'string' && rawDir.trim() ? rawDir.trim() : ctx.cwd;
  const absDir = path.isAbsolute(dirArg) ? dirArg : path.resolve(ctx.cwd, dirArg);
  if (!isPathAllowed(absDir, ctx, 'write')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(absDir, ctx, 'directory') } };
  }

  let realDir: string;
  let dirStat: fs.Stats;
  try {
    realDir = await fs.promises.realpath(absDir);
    dirStat = await fs.promises.stat(realDir);
  } catch (err: unknown) {
    return { ok: false, result: { success: false, output: `Workspace directory unavailable (${absDir}): ${formatErr(err)}` } };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, result: { success: false, output: `Not a directory: ${realDir}` } };
  }
  if (!isPathAllowed(realDir, ctx, 'write')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(realDir, ctx, 'directory') } };
  }

  const programPath = path.join(realDir, 'program.md');
  if (!isPathAllowed(programPath, ctx, 'write')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(programPath, ctx, 'path') } };
  }

  // Open WITHOUT O_TRUNC so we never truncate an unauthorized target before verifying the handle.
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(programPath, openFlags, 0o644);
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      return { ok: false, result: { success: false, output: `Refusing to write non-regular file: ${programPath}` } };
    }
    const postDirReal = await fs.promises.realpath(realDir);
    const postDirStat = await fs.promises.stat(postDirReal);
    const postEntryLstat = await fs.promises.lstat(programPath);
    if (
      postDirReal !== realDir ||
      postDirStat.dev !== dirStat.dev ||
      postDirStat.ino !== dirStat.ino ||
      postEntryLstat.dev !== fdStat.dev ||
      postEntryLstat.ino !== fdStat.ino ||
      !isPathAllowed(programPath, ctx, 'write')
    ) {
      return { ok: false, result: { success: false, output: `Refused: ${programPath} changed before write.` } };
    }
    await fh.truncate(0);
    await fh.writeFile(content, { encoding: 'utf-8' });
    return { ok: true, programPath };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, result: { success: false, output: `Refusing to write through symlink at ${programPath}.` } };
    }
    return { ok: false, result: { success: false, output: `Failed to write program.md: ${formatErr(err)}` } };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* already closed */ }
    }
  }
}

/**
 * Resolve, validate, open with `O_NOFOLLOW | O_NONBLOCK`, verify identity on the open handle,
 * and read exact bounded bytes from that same descriptor so the caller never reopens by pathname.
 */
async function readJailedRegularFileBuffer(
  rawPath: string | undefined,
  ctx: ToolContext,
  maxBytes: number = MAX_LIBRARY_FILE_BYTES,
): Promise<{ ok: true; realPath: string; buffer: Buffer } | { ok: false; result: ToolResult }> {
  if (!rawPath || !rawPath.trim()) {
    return { ok: false, result: { success: false, output: 'Missing required parameter: path' } };
  }
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
  if (!isPathAllowed(absPath, ctx, 'read')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(String(rawPath), ctx, 'path') } };
  }

  let realPath: string;
  try {
    realPath = await fs.promises.realpath(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, result: { success: false, output: `File not found: ${absPath}` } };
    return { ok: false, result: { success: false, output: `Cannot access file ${absPath}: ${formatErr(err)}` } };
  }
  if (!isPathAllowed(realPath, ctx, 'read')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(realPath, ctx, 'path') } };
  }

  const parentDir = path.dirname(realPath);
  let parentStat: fs.Stats;
  try {
    parentStat = await fs.promises.stat(parentDir);
  } catch (err: unknown) {
    return { ok: false, result: { success: false, output: `Cannot stat parent directory of ${realPath}: ${formatErr(err)}` } };
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(realPath, openFlags);
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      return { ok: false, result: { success: false, output: `Refusing to ingest non-regular file: ${realPath}` } };
    }
    if (fdStat.size > maxBytes) {
      return { ok: false, result: { success: false, output: `That file is too large to keep as a source (limit: ${maxBytes} bytes).` } };
    }
    const postParentReal = await fs.promises.realpath(parentDir);
    const postParentStat = await fs.promises.stat(postParentReal);
    const postEntryLstat = await fs.promises.lstat(realPath);
    if (
      postParentReal !== parentDir ||
      postParentStat.dev !== parentStat.dev ||
      postParentStat.ino !== parentStat.ino ||
      postEntryLstat.dev !== fdStat.dev ||
      postEntryLstat.ino !== fdStat.ino ||
      !isPathAllowed(realPath, ctx, 'read')
    ) {
      return { ok: false, result: { success: false, output: `Refused: ${realPath} changed during validation.` } };
    }
    // Read at most maxBytes + 1 from this exact descriptor to enforce bound even if file grew concurrently.
    const cap = Math.min(fdStat.size, maxBytes) + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.alloc(Math.min(65536, cap));
    while (total <= maxBytes) {
      const { bytesRead } = await fh.read(chunkBuf, 0, Math.min(chunkBuf.length, maxBytes + 1 - total), total);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      total += bytesRead;
    }
    if (total > maxBytes) {
      return { ok: false, result: { success: false, output: `That file is too large to keep as a source (limit: ${maxBytes} bytes).` } };
    }
    return { ok: true, realPath, buffer: Buffer.concat(chunks, total) };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { ok: false, result: { success: false, output: `Refused: ${realPath} was swapped to a symlink.` } };
    }
    return { ok: false, result: { success: false, output: `Cannot read ${realPath}: ${formatErr(err)}` } };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* already closed */ }
    }
  }
}

// ─── 1. MojoDojo Extended Tools ──────────────────────────────────────────────

export function createMojoDojoExtraTools(getClient: () => MojoDojoClient | null): ToolDefinition[] {
  const ensureConnected = async (): Promise<{ ok: true; client: MojoDojoClient } | { ok: false; result: ToolResult }> => {
    const client = getClient();
    if (!client) return { ok: false, result: { success: false, output: 'MojoDojo client not initialized.' } };
    if (!(await client.probe())) {
      return {
        ok: false,
        result: {
          success: false,
          output: `MojoDojo is not running at ${client.getStatus().baseUrl}. It is optional: carry on without it.`,
        },
      };
    }
    return { ok: true, client };
  };

  return [
    {
      id: 'mojodojo_kb_search',
      description: 'Search the MojoDojo knowledge base (RAG documents/chunks) for relevant context. Requires MojoDojo server.',
      parameters: [
        { name: 'query', type: 'string', description: 'Search query string', required: true },
        { name: 'collection', type: 'string', description: 'Optional KB collection name to restrict search', required: false },
        { name: 'limit', type: 'number', description: 'Max results to return (default: 10, max: 50)', required: false, default: 10 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { success: false, output: 'Missing required parameter: query' };
        const conn = await ensureConnected();
        if (!conn.ok) return conn.result;
        try {
          const collection = typeof args.collection === 'string' && args.collection.trim() ? args.collection.trim() : undefined;
          const limit = clampInt(args.limit, 10, 1, 50);
          const res = await conn.client.kbSearch({ query, collection, limit });
          return { success: true, output: JSON.stringify(res, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `MojoDojo KB search failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'mojodojo_kb_stats',
      description: 'Get statistics and collections in the MojoDojo knowledge base. Requires MojoDojo server.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const conn = await ensureConnected();
        if (!conn.ok) return conn.result;
        try {
          const res = await conn.client.kbStats();
          return { success: true, output: JSON.stringify(res, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `MojoDojo KB stats failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'mojodojo_list_models',
      description: 'List models known to the MojoDojo server (size, family, quantization). Requires MojoDojo server.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const conn = await ensureConnected();
        if (!conn.ok) return conn.result;
        try {
          const models = await conn.client.listModels();
          return { success: true, output: JSON.stringify(models, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `MojoDojo listModels failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'mojodojo_specialize_check',
      description: 'Check the fine-tuning / specialization status of a model in MojoDojo. Requires MojoDojo server.',
      parameters: [
        { name: 'model', type: 'string', description: 'Model name to check specialization status for', required: true },
      ],
      execute: async (args): Promise<ToolResult> => {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        if (!model) return { success: false, output: 'Missing required parameter: model' };
        const conn = await ensureConnected();
        if (!conn.ok) return conn.result;
        try {
          const res = await conn.client.specializeCheck(model);
          return { success: true, output: JSON.stringify(res, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `MojoDojo specializeCheck failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'mojodojo_evaluate',
      description:
        'Evaluate a model on custom prompt/expected-keyword test cases via MojoDojo. Requires MojoDojo server.',
      parameters: [
        { name: 'model', type: 'string', description: 'Model name to evaluate', required: true },
        {
          name: 'prompts',
          type: 'string',
          description: 'JSON array of { prompt: string, expectedKeywords?: string[] } test items (or array)',
          required: true,
        },
      ],
      execute: async (args): Promise<ToolResult> => {
        const model = typeof args.model === 'string' ? args.model.trim() : '';
        if (!model) return { success: false, output: 'Missing required parameter: model' };
        let parsedPrompts: unknown = args.prompts;
        if (typeof parsedPrompts === 'string') {
          try {
            parsedPrompts = JSON.parse(parsedPrompts);
          } catch {
            return { success: false, output: 'Invalid prompts parameter: expected a JSON array of { prompt, expectedKeywords? }.' };
          }
        }
        if (!Array.isArray(parsedPrompts) || parsedPrompts.length === 0) {
          return { success: false, output: 'prompts must be a non-empty array of { prompt, expectedKeywords? } objects.' };
        }
        const prompts = parsedPrompts
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            prompt: String(item.prompt ?? '').trim(),
            ...(Array.isArray(item.expectedKeywords)
              ? { expectedKeywords: item.expectedKeywords.map((k) => String(k)) }
              : {}),
          }))
          .filter((p) => p.prompt.length > 0);
        if (prompts.length === 0) {
          return { success: false, output: 'No valid prompt entries found in prompts.' };
        }
        const conn = await ensureConnected();
        if (!conn.ok) return conn.result;
        try {
          const res = await conn.client.evaluate({ model, prompts });
          return { success: true, output: JSON.stringify(res, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `MojoDojo evaluate failed: ${formatErr(err)}` };
        }
      },
    },
  ];
}

// ─── 2. AutoResearch Tools ───────────────────────────────────────────────────

export interface AutoResearchToolBridge {
  getEngine: () => AutoResearchEngine;
  getDeps: () => AutoResearchDeps | null;
  getWindow: () => BrowserWindow | null;
  getCallerApprovalPolicy?: () => CallerApprovalPolicy;
}

export function createAutoResearchTools(bridge: AutoResearchToolBridge): ToolDefinition[] {
  let ownedRun: { runId: string; ownerSessionId: string } | null = null;

  return [
    {
      id: 'autoresearch_status',
      description: 'Inspect the current AutoResearch experiment loop state (runId, status, iteration, baseline/best metric, resultBranch, recent experiments).',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const st = bridge.getEngine().getState();
        const summary = {
          runId: st.runId ?? ownedRun?.runId ?? null,
          resultBranch: st.resultBranch ?? null,
          status: st.status,
          iteration: st.iteration,
          maxIterations: st.config?.maxIterations ?? 0,
          metricName: st.config?.metricName ?? null,
          metricDirection: st.config?.metricDirection ?? null,
          baselineMetric: st.baselineMetric,
          bestMetric: st.bestMetric,
          experimentCount: st.experiments.length,
          recentExperiments: st.experiments.slice(-5).map((e) => ({
            iteration: e.iteration,
            kept: e.kept,
            improved: e.improved,
            metricBefore: e.metricBefore,
            metricAfter: e.metricAfter,
            proposal: e.agentProposal.slice(0, 160),
            durationMs: e.durationMs,
          })),
          startedAt: st.startedAt,
          stoppedAt: st.stoppedAt,
          lastError: st.lastError,
        };
        return { success: true, output: JSON.stringify(summary, null, 2) };
      },
    },
    {
      id: 'autoresearch_history',
      description: 'Read past AutoResearch experiment records from the current or most recent run.',
      parameters: [
        { name: 'limit', type: 'number', description: 'Maximum experiments to return (default: 20, max: 100)', required: false, default: 20 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const limit = clampInt(args.limit, 20, 1, 100);
        const all = bridge.getEngine().readHistory();
        const slice = all.slice(-limit).map((e) => ({
          iteration: e.iteration,
          timestamp: e.timestamp,
          kept: e.kept,
          improved: e.improved,
          metricBefore: e.metricBefore,
          metricAfter: e.metricAfter,
          durationMs: e.durationMs,
          proposal: e.agentProposal.slice(0, 240),
          error: e.error,
        }));
        return {
          success: true,
          output: JSON.stringify({ total: all.length, returned: slice.length, experiments: slice }, null, 2),
        };
      },
    },
    {
      id: 'autoresearch_program_read',
      description: 'Read the workspace program.md instructions used by AutoResearch.',
      parameters: [
        { name: 'workspacePath', type: 'string', description: 'Workspace directory (defaults to current cwd)', required: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        const res = await readJailedProgramMd(args.workspacePath as string | undefined, ctx);
        if (res.ok) {
          return { success: true, output: res.content || '(program.md is empty)' };
        }
        if (res.missing && res.programPath) {
          return { success: true, output: `No program.md found at ${res.programPath}. Default template:\n\n${DEFAULT_PROGRAM_MD}` };
        }
        return res.result;
      },
    },
    {
      id: 'autoresearch_program_write',
      description: 'Write or update the workspace program.md research specification for AutoResearch.',
      parameters: [
        { name: 'content', type: 'string', description: 'Markdown content for program.md', required: true },
        { name: 'workspacePath', type: 'string', description: 'Workspace directory (defaults to current cwd)', required: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot modify program.md.' };
        }
        const content = typeof args.content === 'string' ? args.content : '';
        if (!content.trim()) return { success: false, output: 'Missing required parameter: content' };
        const res = await writeJailedProgramMd(args.workspacePath as string | undefined, content, ctx);
        if (!res.ok) return res.result;
        return { success: true, output: `Wrote ${content.length} chars to ${res.programPath}.` };
      },
    },
    {
      id: 'autoresearch_start',
      description:
        'Start an autonomous AutoResearch optimization loop inside an isolated git worktree (propose change -> run evalCommand -> commit improvement to a branch / revert regression). ' +
        'Requires a clean git repository root. Runs asynchronously in the background; monitor with autoresearch_status or stop with autoresearch_stop.',
      parameters: [
        { name: 'evalCommand', type: 'string', description: 'Shell command that prints the numeric metric to optimize', required: true },
        { name: 'targetFiles', type: 'string[]', description: 'Relative paths of files the loop is allowed to modify', required: true },
        { name: 'metricName', type: 'string', description: 'Metric label to extract from evalCommand output (e.g. "val_loss", "accuracy")', required: true },
        { name: 'metricDirection', type: 'string', description: '"lower" or "higher" (default: "lower")', required: false, default: 'lower' },
        { name: 'workspacePath', type: 'string', description: 'Git repository root path (defaults to current cwd)', required: false },
        { name: 'maxIterations', type: 'number', description: 'Maximum experiment iterations (default: 5, max: 50)', required: false, default: 5 },
        { name: 'timeLimitPerEvalMs', type: 'number', description: 'Timeout per eval in ms (default: 120000, max: 600000)', required: false, default: 120000 },
        { name: 'programMd', type: 'string', description: 'Optional research instructions (defaults to workspace program.md or default template)', required: false },
        { name: 'agentId', type: 'string', description: 'Agent ID for proposals (default: "build")', required: false, default: 'build' },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: cannot start AutoResearch recursively from inside an AutoResearch/MetaHarness inner run.' };
        }
        const engine = bridge.getEngine();
        if (engine.getState().status === 'running') {
          return { success: false, output: 'AutoResearch is already running. Check autoresearch_status or call autoresearch_stop first.' };
        }
        const deps = bridge.getDeps();
        if (!deps) {
          return { success: false, output: 'AutoResearch cannot start: orchestrator dependencies are not initialized.' };
        }

        // Honor Tool Runner policy upfront so Required/installed-Auto mode fails closed
        // before launching an evaluation shell.
        const runnerRoute = await toolRunnerClient.route('bash', permissionStore.getRunnerMode());
        if (typeof runnerRoute === 'string') {
          return { success: false, output: runnerRoute };
        }

        const evalCommand = typeof args.evalCommand === 'string' ? args.evalCommand.trim() : '';
        if (!evalCommand) return { success: false, output: 'Missing required parameter: evalCommand' };

        const metricName = typeof args.metricName === 'string' ? args.metricName.trim() : '';
        if (!metricName) return { success: false, output: 'Missing required parameter: metricName' };

        const rawTargets = args.targetFiles;
        const targetFilesInput = Array.isArray(rawTargets)
          ? rawTargets.map((f) => String(f).trim()).filter(Boolean)
          : typeof rawTargets === 'string' && rawTargets.trim()
            ? rawTargets.split(',').map((f) => f.trim()).filter(Boolean)
            : [];
        if (targetFilesInput.length === 0) {
          return { success: false, output: 'Missing required parameter: targetFiles (provide at least one relative file path).' };
        }

        const rawDir = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : ctx.cwd;
        const absDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir);
        if (!isPathAllowed(absDir, ctx, 'write')) {
          return { success: false, output: pathDeniedMessage(absDir, ctx, 'directory') };
        }
        let realWorkspace: string;
        try {
          realWorkspace = await fs.promises.realpath(absDir);
        } catch {
          return { success: false, output: `Workspace directory does not exist: ${absDir}` };
        }
        if (!isPathAllowed(realWorkspace, ctx, 'write')) {
          return { success: false, output: pathDeniedMessage(realWorkspace, ctx, 'directory') };
        }

        // Canonicalize every targetFile (including symlink targets), verify containment
        // within realWorkspace + write path jail, and pass validated canonical relative paths.
        const canonicalTargetFiles: string[] = [];
        for (const tf of targetFilesInput) {
          const absTarget = path.isAbsolute(tf) ? path.resolve(tf) : path.resolve(realWorkspace, tf);
          let canonicalTarget: string;
          try {
            canonicalTarget = await fs.promises.realpath(absTarget);
          } catch {
            canonicalTarget = realpathOfTarget(absTarget);
          }
          if (!isWithinDir(canonicalTarget, realWorkspace) || !isPathAllowed(canonicalTarget, ctx, 'write')) {
            return {
              success: false,
              output: `Refused: targetFile "${tf}" (resolves to ${canonicalTarget}) is outside allowed workspace (${realWorkspace}).`,
            };
          }
          const relTarget = path.relative(realWorkspace, canonicalTarget);
          if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
            return { success: false, output: `Refused: invalid targetFile "${tf}".` };
          }
          canonicalTargetFiles.push(relTarget);
        }

        const gitCheck = await checkCleanGitRepoAsync(realWorkspace);
        if (!gitCheck.ok) {
          return { success: false, output: gitCheck.reason };
        }

        let programMd = typeof args.programMd === 'string' && args.programMd.trim() ? args.programMd : '';
        if (!programMd) {
          const readProg = await readJailedProgramMd(realWorkspace, ctx);
          if (readProg.ok) {
            programMd = readProg.content;
          } else if (readProg.missing) {
            programMd = DEFAULT_PROGRAM_MD;
          } else {
            return readProg.result;
          }
        }

        const metricDirection: 'lower' | 'higher' = args.metricDirection === 'higher' ? 'higher' : 'lower';
        const maxIterations = clampInt(args.maxIterations, 5, 1, 50);
        const timeLimitPerEvalMs = clampInt(args.timeLimitPerEvalMs, 120_000, 5_000, 600_000);
        const agentId = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : 'build';
        const callerPolicy = bridge.getCallerApprovalPolicy?.() ?? {
          approvalMode: 'destructiveReqConfirm' as ApprovalMode,
          approvalFollowsToggle: false,
        };

        const config: AutoResearchConfig = {
          workspacePath: realWorkspace,
          targetFiles: canonicalTargetFiles,
          evalCommand,
          metricName,
          metricDirection,
          programMd,
          maxIterations,
          timeLimitPerEvalMs,
          agentId,
          approvalMode: callerPolicy.approvalMode,
          approvalFollowsToggle: callerPolicy.approvalFollowsToggle,
        };

        // Wait only for synchronous/initial startup acceptance or rejection;
        // once accepted, the experiment loop continues asynchronously in the background.
        let startedRunId: string | null = null;
        let resolveStartup!: (outcome: { ok: true; runId: string } | { ok: false; error: string }) => void;
        const startupPromise = new Promise<{ ok: true; runId: string } | { ok: false; error: string }>((resolve) => {
          resolveStartup = resolve;
        });

        let startupSettled = false;
        const settleStartup = (outcome: { ok: true; runId: string } | { ok: false; error: string }): void => {
          if (startupSettled) return;
          startupSettled = true;
          resolveStartup(outcome);
        };

        let runPromise: Promise<void>;
        try {
          runPromise = engine.start(
            config,
            deps,
            (progress: AutoResearchProgress) => {
              const win = bridge.getWindow();
              if (win && !win.isDestroyed()) {
                win.webContents.send('autoresearch:progress', progress);
              }
            },
            (runId: string) => {
              startedRunId = runId;
              ownedRun = { runId, ownerSessionId: ctx.sessionId };
              settleStartup({ ok: true, runId });
            },
          );
        } catch (err: unknown) {
          return { success: false, output: `AutoResearch failed to start: ${formatErr(err)}` };
        }

        void runPromise.then(
          () => {
            if (ownedRun && startedRunId && ownedRun.runId === startedRunId) ownedRun = null;
            if (!startupSettled) {
              const id = engine.getState().runId || ('ar_' + crypto.randomUUID().slice(0, 12));
              settleStartup({ ok: true, runId: id });
            }
          },
          (err: unknown) => {
            if (ownedRun && startedRunId && ownedRun.runId === startedRunId) ownedRun = null;
            if (!startupSettled) {
              settleStartup({ ok: false, error: formatErr(err) });
            } else {
              log.error('[AutoResearch tool] Background run failed:', err);
            }
          },
        );

        const startup = await startupPromise;
        if (!startup.ok) {
          return { success: false, output: `AutoResearch failed to start: ${startup.error}` };
        }

        return {
          success: true,
          output:
            `AutoResearch started (runId: ${startup.runId}) in isolated worktree for ${realWorkspace} ` +
            `(${maxIterations} max iterations, optimizing ${metricName} [${metricDirection} is better], ` +
            `targetFiles: ${canonicalTargetFiles.join(', ')}). Use autoresearch_status / autoresearch_history to monitor or autoresearch_stop(runId="${startup.runId}") to halt.`,
          metadata: { runId: startup.runId, workspacePath: realWorkspace, maxIterations, metricName, metricDirection },
        };
      },
    },
    {
      id: 'autoresearch_stop',
      description:
        'Stop a running AutoResearch experiment loop. Pass runId to cancel a run started by this session, or global=true to stop a run started by another session/user.',
      parameters: [
        { name: 'runId', type: 'string', description: 'Run ID returned by autoresearch_start (required unless global=true)', required: false },
        { name: 'global', type: 'boolean', description: 'Explicitly authorize stopping a run started outside this session (default: false)', required: false, default: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot stop the parent loop.' };
        }
        const engine = bridge.getEngine();
        const st = engine.getState();
        const activeRunId = st.runId ?? ownedRun?.runId ?? null;
        if (st.status !== 'running' && !ownedRun) {
          return { success: false, output: 'No active AutoResearch run to stop.' };
        }
        const requestedRunId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : null;
        const allowGlobal = args.global === true;

        if (!allowGlobal) {
          if (!ownedRun || ownedRun.ownerSessionId !== ctx.sessionId) {
            return {
              success: false,
              output:
                'Refused: the active AutoResearch run was not started by this session. ' +
                'Pass global=true (requires explicit approval) to stop an external or user-started run.',
            };
          }
          if (!requestedRunId || requestedRunId !== ownedRun.runId) {
            return {
              success: false,
              output: `Refused: runId mismatch (expected "${ownedRun.runId}", got "${requestedRunId ?? '(none)'}").`,
            };
          }
        }

        engine.stop();
        ownedRun = null;
        return {
          success: true,
          output: `AutoResearch stop signal sent${activeRunId ? ` for run ${activeRunId}` : ''}. Poll autoresearch_status to confirm termination.`,
          metadata: { runId: activeRunId, global: allowGlobal },
        };
      },
    },
  ];
}

// ─── 3. Library Tools ────────────────────────────────────────────────────────
// Strictly read/search + fd-bound raw source ingestion only. Never exposes human-only
// `approve`, `removeEntry`, `removeSource`, or `review-*` operations.

export function createLibraryTools(getLibrary: () => Library): ToolDefinition[] {
  return [
    {
      id: 'library_list',
      description:
        'List approved entries, drafts, and saved reference sources in the Vibe Library (read-only).',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        try {
          const ov = getLibrary().overview();
          const summary = {
            entries: ov.entries.map((e) => ({
              id: e.entry.id,
              title: e.entry.title,
              approved: e.approved,
              sealed: e.sealed,
            })),
            draftCount: ov.drafts.length,
            sources: ov.sources.map((s) => ({
              id: s.id,
              kind: s.kind,
              title: s.title,
              from: s.from,
              words: s.words,
              intact: s.intact,
            })),
          };
          return { success: true, output: JSON.stringify(summary, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `library_list failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'library_search',
      description: 'Search the Vibe Library across saved entries, drafts, and reference sources.',
      parameters: [
        { name: 'query', type: 'string', description: 'Search query text', required: true },
        { name: 'limit', type: 'number', description: 'Maximum hits to return (default: 20, max: 50)', required: false, default: 20 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { success: false, output: 'Missing required parameter: query' };
        const limit = clampInt(args.limit, 20, 1, 50);
        try {
          const hits = await getLibrary().search(query);
          return {
            success: true,
            output: JSON.stringify({ query, total: hits.length, hits: hits.slice(0, limit) }, null, 2),
          };
        } catch (err: unknown) {
          return { success: false, output: `library_search failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'library_read',
      description: 'Read an approved Library entry or saved source document by ID (bounded output).',
      parameters: [
        { name: 'id', type: 'string', description: 'Entry ID or Source ID from library_list / library_search', required: true },
        { name: 'kind', type: 'string', description: 'Optional "entry" or "source" (auto-detected if omitted)', required: false },
        { name: 'maxChars', type: 'number', description: 'Maximum characters to return (default: 16000, max: 64000)', required: false, default: 16000 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) return { success: false, output: 'Missing required parameter: id' };
        const maxChars = clampInt(args.maxChars, 16_000, 500, 64_000);
        const kind = args.kind === 'entry' || args.kind === 'source' ? args.kind : null;
        const lib = getLibrary();

        try {
          if (kind !== 'source') {
            const ov = lib.overview();
            const matchedEntry = ov.entries.find((e) => e.entry.id === id);
            if (matchedEntry) {
              const formatted = lib.forAgent(id);
              const truncated = formatted.length > maxChars;
              return {
                success: true,
                output: truncated ? `${formatted.slice(0, maxChars)}\n\n[truncated at ${maxChars} chars]` : formatted,
                truncated,
              };
            }
            if (kind === 'entry') {
              return { success: false, output: `Library entry not found: ${id}` };
            }
          }

          const src = lib.sourceText(id);
          if (!src) {
            return { success: false, output: `Library item not found: ${id}` };
          }
          const truncated = src.text.length > maxChars;
          const body = truncated ? `${src.text.slice(0, maxChars)}\n\n[truncated at ${maxChars} chars]` : src.text;
          return {
            success: true,
            output: `=== LIBRARY SOURCE: ${src.source.title} (${src.source.id}) ===\nFrom: ${src.source.from}\nKind: ${src.source.kind}\n\n${body}`,
            truncated,
          };
        } catch (err: unknown) {
          return { success: false, output: `library_read failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'library_add_page',
      description:
        'Fetch a public web page (http/https) and save it as a raw reference source in the Vibe Library (does not create approved entries).',
      parameters: [
        { name: 'url', type: 'string', description: 'Public http:// or https:// URL to fetch and save as a source', required: true },
      ],
      execute: async (args): Promise<ToolResult> => {
        const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
        if (!rawUrl) return { success: false, output: 'Missing required parameter: url' };
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          return { success: false, output: `Invalid URL: ${rawUrl}` };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { success: false, output: `Refused: only http:// and https:// URLs are allowed (got ${parsed.protocol}).` };
        }
        try {
          const source = await getLibrary().addPage(parsed.toString());
          return { success: true, output: JSON.stringify(source, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `library_add_page failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'library_add_wikipedia',
      description: 'Fetch a Wikipedia article and save a pinned version as a raw reference source in the Vibe Library.',
      parameters: [
        { name: 'query', type: 'string', description: 'Wikipedia article title or search query', required: true },
      ],
      execute: async (args): Promise<ToolResult> => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) return { success: false, output: 'Missing required parameter: query' };
        try {
          const source = await getLibrary().addWikipedia(query);
          return { success: true, output: JSON.stringify(source, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `library_add_wikipedia failed: ${formatErr(err)}` };
        }
      },
    },
    {
      id: 'library_add_file',
      description: 'Ingest an allowed local regular file from the workspace as a raw reference source in the Vibe Library.',
      parameters: [
        { name: 'path', type: 'string', description: 'Path to the local file to ingest', required: true },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        const readRes = await readJailedRegularFileBuffer(args.path as string | undefined, ctx, MAX_LIBRARY_FILE_BYTES);
        if (!readRes.ok) return readRes.result;
        try {
          // Persist the exact bytes read from the validated file descriptor (no pathname reopen race).
          const source = await getLibrary().addFileBuffer(readRes.realPath, readRes.buffer);
          return { success: true, output: JSON.stringify(source, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `library_add_file failed: ${formatErr(err)}` };
        }
      },
    },
  ];
}

// ─── 4. Meta-Harness Tools ───────────────────────────────────────────────────

export interface MetaHarnessToolBridge {
  getRunner: () => MetaHarnessRunner | null;
  getCallerApprovalPolicy?: () => CallerApprovalPolicy;
}

export function createMetaHarnessTools(
  bridgeOrGetRunner: MetaHarnessToolBridge | (() => MetaHarnessRunner | null),
): ToolDefinition[] {
  const bridge: MetaHarnessToolBridge =
    typeof bridgeOrGetRunner === 'function' ? { getRunner: bridgeOrGetRunner } : bridgeOrGetRunner;
  let ownedRun: { runId: string; ownerSessionId: string } | null = null;

  return [
    {
      id: 'metaharness_status',
      description: 'Check the status and active run progress of the Meta-Harness self-improvement optimizer.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        const active = runner.getActiveRun();
        return {
          success: true,
          output: JSON.stringify(
            {
              running: runner.isRunning(),
              activeRun: active
                ? {
                    id: active.id,
                    status: active.status,
                    targetAgentId: active.config.targetAgentId,
                    currentIteration: active.currentIteration,
                    maxIterations: active.config.maxIterations,
                    baselineScore: active.scoreHistory[0] ?? null,
                    bestScore: active.bestScore,
                    bestVariantId: active.bestVariantId,
                  }
                : null,
            },
            null,
            2,
          ),
        };
      },
    },
    {
      id: 'metaharness_history',
      description: 'List historical Meta-Harness optimization runs with baseline and best scores.',
      parameters: [
        { name: 'limit', type: 'number', description: 'Maximum runs to return (default: 10, max: 50)', required: false, default: 10 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        const limit = clampInt(args.limit, 10, 1, 50);
        const runs = (runner.getHistory() ?? []).slice(0, limit).map((r) => ({
          id: r.id,
          status: r.status,
          targetAgentId: r.config.targetAgentId,
          startedAt: r.startedAt,
          completedAt: r.completedAt,
          baselineScore: r.scoreHistory?.[0] ?? null,
          bestScore: r.bestScore,
          bestVariantId: r.bestVariantId,
          iterations: r.iterations?.length ?? 0,
        }));
        return { success: true, output: JSON.stringify({ count: runs.length, runs }, null, 2) };
      },
    },
    {
      id: 'metaharness_variants',
      description: 'Inspect the candidate harness variants produced during a Meta-Harness run.',
      parameters: [
        { name: 'runId', type: 'string', description: 'Meta-Harness run ID', required: true },
      ],
      execute: async (args): Promise<ToolResult> => {
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
        if (!runId) return { success: false, output: 'Missing required parameter: runId' };
        const variants = runner.getVariantsForRun(runId).map((v) => ({
          id: v.id,
          parentId: v.parentId,
          agentId: v.agentId,
          generation: v.generation,
          mutations: v.mutations,
          createdAt: v.createdAt,
        }));
        return { success: true, output: JSON.stringify({ runId, count: variants.length, variants }, null, 2) };
      },
    },
    {
      id: 'metaharness_start',
      description:
        'Start a Meta-Harness prompt/parameter optimization run in the background for a target agent. ' +
        'Does not auto-apply winning variants; inspect results via metaharness_status / metaharness_variants.',
      parameters: [
        { name: 'targetAgentId', type: 'string', description: 'Target agent ID to optimize (default: "build")', required: false, default: 'build' },
        { name: 'maxIterations', type: 'number', description: 'Max optimization iterations (default: 5, max: 20)', required: false, default: 5 },
        { name: 'candidatesPerIteration', type: 'number', description: 'Candidates per iteration (default: 2, max: 5)', required: false, default: 2 },
        { name: 'evaluationTimeoutMs', type: 'number', description: 'Per-task eval timeout in ms (default: 60000, max: 300000)', required: false, default: 60000 },
        { name: 'proposerModel', type: 'string', description: 'Optional proposer model override', required: false },
        { name: 'evaluationModel', type: 'string', description: 'Optional evaluation model override', required: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: cannot start Meta-Harness recursively from inside an inner AutoResearch/MetaHarness session.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        if (runner.isRunning()) {
          return { success: false, output: 'A Meta-Harness run is already in progress. Use metaharness_status or metaharness_stop.' };
        }

        const callerPolicy = bridge.getCallerApprovalPolicy?.() ?? {
          approvalMode: 'destructiveReqConfirm' as ApprovalMode,
          approvalFollowsToggle: false,
        };

        const config: MetaHarnessConfig = {
          ...DEFAULT_META_HARNESS_CONFIG,
          targetAgentId: (typeof args.targetAgentId === 'string' && args.targetAgentId.trim() ? args.targetAgentId.trim() : 'build') as AgentId,
          taskSuiteId: 'default',
          maxIterations: clampInt(args.maxIterations, 5, 1, 20),
          candidatesPerIteration: clampInt(args.candidatesPerIteration, 2, 1, 5),
          evaluationTimeoutMs: clampInt(args.evaluationTimeoutMs, 60_000, 10_000, 300_000),
          approvalMode: callerPolicy.approvalMode,
          approvalFollowsToggle: callerPolicy.approvalFollowsToggle,
          ...(typeof args.proposerModel === 'string' && args.proposerModel.trim() ? { proposerModel: args.proposerModel.trim() } : {}),
          ...(typeof args.evaluationModel === 'string' && args.evaluationModel.trim() ? { evaluationModel: args.evaluationModel.trim() } : {}),
        };

        const runPromise = runner.start(config);
        const runId = runner.getActiveRun()?.id ?? ('mhr_' + crypto.randomUUID().slice(0, 12));
        ownedRun = { runId, ownerSessionId: ctx.sessionId };
        void runPromise.then(
          () => {
            if (ownedRun?.runId === runId) ownedRun = null;
          },
          (err: unknown) => {
            if (ownedRun?.runId === runId) ownedRun = null;
            log.error('[MetaHarness tool] Run failed:', err);
          },
        );

        return {
          success: true,
          output:
            `Meta-Harness started (runId: ${runId}) for agent "${config.targetAgentId}" (${config.maxIterations} iterations, ` +
            `${config.candidatesPerIteration} candidates/iter). Monitor with metaharness_status or stop with metaharness_stop(runId="${runId}").`,
          metadata: { runId, targetAgentId: config.targetAgentId, maxIterations: config.maxIterations },
        };
      },
    },
    {
      id: 'metaharness_stop',
      description:
        'Abort the currently running Meta-Harness optimization run. Pass runId for a run started by this session, or global=true to stop an external/user run.',
      parameters: [
        { name: 'runId', type: 'string', description: 'Run ID returned by metaharness_start (required unless global=true)', required: false },
        { name: 'global', type: 'boolean', description: 'Explicitly authorize stopping a run started outside this session (default: false)', required: false, default: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot abort the parent run.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        if (!runner.isRunning() && !ownedRun) {
          return { success: false, output: 'No active Meta-Harness run to stop.' };
        }
        const activeRunId = runner.getActiveRun()?.id ?? ownedRun?.runId ?? null;
        const requestedRunId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : null;
        const allowGlobal = args.global === true;

        if (!allowGlobal) {
          if (!ownedRun || ownedRun.ownerSessionId !== ctx.sessionId) {
            return {
              success: false,
              output:
                'Refused: the active Meta-Harness run was not started by this session. ' +
                'Pass global=true (requires explicit approval) to stop an external or user-started run.',
            };
          }
          if (!requestedRunId || requestedRunId !== ownedRun.runId) {
            return {
              success: false,
              output: `Refused: runId mismatch (expected "${ownedRun.runId}", got "${requestedRunId ?? '(none)'}").`,
            };
          }
        }

        runner.abort();
        ownedRun = null;
        return {
          success: true,
          output: `Meta-Harness abort signal sent${activeRunId ? ` for run ${activeRunId}` : ''}. Poll metaharness_status to confirm termination.`,
          metadata: { runId: activeRunId, global: allowGlobal },
        };
      },
    },
  ];
}

// ─── 5. Benchmark Tools ──────────────────────────────────────────────────────

export interface BenchmarkToolBridge {
  getRunner: () => BenchmarkRunner | null;
  getDefaultModel: () => { provider: ProviderId; model: string } | null;
  getProviderRegistry?: () => ProviderRegistry | null;
}

const VALID_SELF_PLAY_CATEGORIES: ReadonlySet<string> = new Set(['completion', 'explanation', 'refactor', 'bugfix']);

export function createBenchmarkTools(bridge: BenchmarkToolBridge): ToolDefinition[] {
  let ownedRun: { runId: string; ownerSessionId: string } | null = null;

  return [
    {
      id: 'benchmark_status',
      description: 'Check whether a Vibe model benchmark is running and view the latest completed benchmark summary.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };
        const latest = runner.getLatestRun();
        return {
          success: true,
          output: JSON.stringify(
            {
              running: runner.isRunning(),
              activeRunId: runner.isRunning() ? (ownedRun?.runId ?? null) : null,
              latestRun: latest
                ? {
                    id: latest.id,
                    status: latest.status,
                    startedAt: latest.startedAt,
                    completedAt: latest.completedAt,
                    modelResults: latest.modelResults,
                  }
                : null,
            },
            null,
            2,
          ),
        };
      },
    },
    {
      id: 'benchmark_history',
      description: 'List past model benchmark runs and their aggregate scores/latencies.',
      parameters: [
        { name: 'limit', type: 'number', description: 'Maximum benchmark runs to return (default: 10, max: 50)', required: false, default: 10 },
      ],
      execute: async (args): Promise<ToolResult> => {
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };
        const limit = clampInt(args.limit, 10, 1, 50);
        const runs = runner.getHistory().slice(0, limit).map((r) => ({
          id: r.id,
          status: r.status,
          startedAt: r.startedAt,
          completedAt: r.completedAt,
          modelResults: r.modelResults,
        }));
        return { success: true, output: JSON.stringify({ count: runs.length, runs }, null, 2) };
      },
    },
    {
      id: 'benchmark_run',
      description:
        'Start a Vibe model benchmark run asynchronously in the background. ' +
        'Optionally pass models as ["provider:model", ...] (omitting models uses the configured defaultProvider/defaultModel) and customTasks.',
      parameters: [
        {
          name: 'models',
          type: 'string[]',
          description: 'Optional list of "provider:model" identifiers (e.g. ["llamacpp:qwen3"]). Omitting models uses the configured default model.',
          required: false,
        },
        { name: 'warmup', type: 'boolean', description: 'Whether to run a warmup prompt first (default: false)', required: false, default: false },
        { name: 'useVibePreamble', type: 'boolean', description: 'Whether to include Vibe system preamble (default: false)', required: false, default: false },
        {
          name: 'customTasks',
          type: 'string',
          description: 'Optional JSON array (or array) of custom tasks: [{ prompt, category?, name?, expectedKeywords? }]',
          required: false,
        },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: cannot start a benchmark from inside an inner AutoResearch/MetaHarness session.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };
        if (runner.isRunning()) {
          return { success: false, output: 'A benchmark is already running. Use benchmark_status or benchmark_stop.' };
        }

        const defaultModel = bridge.getDefaultModel();
        const modelList: Array<{ provider: ProviderId; model: string }> = [];
        const rawModels = args.models;
        const entries = Array.isArray(rawModels)
          ? rawModels.map((m) => String(m).trim())
          : typeof rawModels === 'string' && rawModels.trim()
            ? rawModels.split(',').map((m) => m.trim())
            : [];

        if (entries.length === 0) {
          if (!defaultModel || !defaultModel.model.trim()) {
            return { success: false, output: 'No models specified and no default model is configured.' };
          }
          modelList.push({ provider: defaultModel.provider, model: defaultModel.model.trim() });
        } else {
          for (const entry of entries) {
            if (!entry) {
              return { success: false, output: 'Invalid models entry: model name cannot be empty.' };
            }
            const sep = entry.indexOf(':');
            if (sep > 0) {
              const providerRaw = entry.slice(0, sep).trim();
              const modelName = entry.slice(sep + 1).trim();
              if (!modelName) {
                return { success: false, output: `Invalid model entry "${entry}": model name after "${providerRaw}:" cannot be empty.` };
              }
              if (!VALID_PROVIDER_SET.has(providerRaw)) {
                return {
                  success: false,
                  output: `Unknown provider "${providerRaw}" in "${entry}". Valid providers: ${ALL_PROVIDER_IDS.join(', ')}.`,
                };
              }
              modelList.push({ provider: providerRaw as ProviderId, model: modelName });
            } else if (sep === 0) {
              return { success: false, output: `Invalid model entry "${entry}": missing provider before ":".` };
            } else if (defaultModel) {
              modelList.push({ provider: defaultModel.provider, model: entry });
            } else {
              return { success: false, output: `Model "${entry}" must be formatted as "provider:model" when no default provider is set.` };
            }
          }
        }

        // Validate every requested provider against the provider registry before launching.
        const registry = bridge.getProviderRegistry?.() ?? null;
        if (registry) {
          const unavailable = new Set<string>();
          for (const entry of modelList) {
            if (!VALID_PROVIDER_SET.has(entry.provider) || !registry.isProviderConfigured(entry.provider)) {
              unavailable.add(entry.provider);
            }
          }
          if (unavailable.size > 0) {
            return {
              success: false,
              output: `Benchmark refused: provider(s) not configured or unavailable: ${[...unavailable].join(', ')}.`,
            };
          }
        }

        // Strict validation for customTasks: never silently drop malformed tasks or fall through to built-in suite.
        let customTasks: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> | undefined;
        if (args.customTasks !== undefined) {
          let rawTasks: unknown = args.customTasks;
          if (typeof rawTasks === 'string') {
            if (!rawTasks.trim()) {
              return { success: false, output: 'Invalid customTasks: provide a non-empty JSON array of task objects or omit customTasks.' };
            }
            try {
              rawTasks = JSON.parse(rawTasks);
            } catch {
              return { success: false, output: 'Invalid customTasks: expected a valid JSON array of { prompt, category?, name?, expectedKeywords? }.' };
            }
          }
          if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
            return { success: false, output: 'Invalid customTasks: expected a non-empty array of { prompt, category?, name?, expectedKeywords? } objects.' };
          }
          const validated: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> = [];
          for (let i = 0; i < rawTasks.length; i++) {
            const t = rawTasks[i];
            if (!t || typeof t !== 'object' || Array.isArray(t)) {
              return { success: false, output: `Invalid customTasks[${i}]: expected an object with a non-empty string "prompt".` };
            }
            const rec = t as Record<string, unknown>;
            if (typeof rec.prompt !== 'string' || !rec.prompt.trim()) {
              return { success: false, output: `Invalid customTasks[${i}]: "prompt" must be a non-empty string.` };
            }
            if (rec.category !== undefined && typeof rec.category !== 'string') {
              return { success: false, output: `Invalid customTasks[${i}]: "category" must be a string when provided.` };
            }
            if (rec.name !== undefined && typeof rec.name !== 'string') {
              return { success: false, output: `Invalid customTasks[${i}]: "name" must be a string when provided.` };
            }
            if (
              rec.expectedKeywords !== undefined &&
              (!Array.isArray(rec.expectedKeywords) || !rec.expectedKeywords.every((k) => typeof k === 'string'))
            ) {
              return { success: false, output: `Invalid customTasks[${i}]: "expectedKeywords" must be an array of strings when provided.` };
            }
            validated.push({
              prompt: rec.prompt.trim(),
              ...(typeof rec.category === 'string' && rec.category.trim() ? { category: rec.category.trim() } : {}),
              ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
              ...(Array.isArray(rec.expectedKeywords) ? { expectedKeywords: rec.expectedKeywords as string[] } : {}),
            });
          }
          customTasks = validated;
        }

        const runId = 'bm_' + crypto.randomUUID().slice(0, 12);
        ownedRun = { runId, ownerSessionId: ctx.sessionId };
        void runner
          .runBenchmark(modelList, {
            warmup: args.warmup === true,
            useVibePreamble: args.useVibePreamble === true,
            ...(customTasks ? { customTasks } : {}),
          })
          .then(
            () => {
              if (ownedRun?.runId === runId) ownedRun = null;
            },
            (err: unknown) => {
              if (ownedRun?.runId === runId) ownedRun = null;
              log.error('[Benchmark tool] runBenchmark failed:', err);
            },
          );

        return {
          success: true,
          output: `Benchmark started (runId: ${runId}) for ${modelList.map((m) => `${m.provider}:${m.model}`).join(', ')}. Monitor with benchmark_status or abort with benchmark_stop(runId="${runId}").`,
          metadata: { runId, models: modelList },
        };
      },
    },
    {
      id: 'benchmark_stop',
      description:
        'Abort the currently running Vibe model benchmark. Pass runId for a run started by this session, or global=true to stop an external/user run.',
      parameters: [
        { name: 'runId', type: 'string', description: 'Run ID returned by benchmark_run (required unless global=true)', required: false },
        { name: 'global', type: 'boolean', description: 'Explicitly authorize stopping a run started outside this session (default: false)', required: false, default: false },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot abort benchmarks.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };
        if (!runner.isRunning() && !ownedRun) {
          return { success: false, output: 'No active benchmark run to stop.' };
        }
        const activeRunId = ownedRun?.runId ?? null;
        const requestedRunId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : null;
        const allowGlobal = args.global === true;

        if (!allowGlobal) {
          if (!ownedRun || ownedRun.ownerSessionId !== ctx.sessionId) {
            return {
              success: false,
              output:
                'Refused: the active benchmark run was not started by this session. ' +
                'Pass global=true (requires explicit approval) to stop an external or user-started run.',
            };
          }
          if (!requestedRunId || requestedRunId !== ownedRun.runId) {
            return {
              success: false,
              output: `Refused: runId mismatch (expected "${ownedRun.runId}", got "${requestedRunId ?? '(none)'}").`,
            };
          }
        }

        runner.abort();
        ownedRun = null;
        return {
          success: true,
          output: `Benchmark abort signal sent${activeRunId ? ` for run ${activeRunId}` : ''}. Poll benchmark_status to confirm termination.`,
          metadata: { runId: activeRunId, global: allowGlobal },
        };
      },
    },
    {
      id: 'benchmark_generate_tasks',
      description: 'Generate self-play benchmark tasks from real functions in a workspace directory.',
      parameters: [
        { name: 'sourceDir', type: 'string', description: 'Source directory to scan (defaults to current cwd)', required: false },
        { name: 'taskCount', type: 'number', description: 'Number of tasks to generate (default: 5, max: 20)', required: false, default: 5 },
        {
          name: 'categories',
          type: 'string[]',
          description: 'Task categories: completion, explanation, refactor, bugfix',
          required: false,
        },
      ],
      execute: async (args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: cannot generate benchmark tasks inside a nested engine session.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };

        const rawDir = typeof args.sourceDir === 'string' && args.sourceDir.trim() ? args.sourceDir.trim() : ctx.cwd;
        const absDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir);
        if (!isPathAllowed(absDir, ctx, 'read')) {
          return { success: false, output: pathDeniedMessage(absDir, ctx, 'directory') };
        }
        let realDir: string;
        try {
          realDir = await fs.promises.realpath(absDir);
        } catch {
          return { success: false, output: `Source directory not found: ${absDir}` };
        }
        if (!isPathAllowed(realDir, ctx, 'read')) {
          return { success: false, output: pathDeniedMessage(realDir, ctx, 'directory') };
        }

        const taskCount = clampInt(args.taskCount, 5, 1, 20);
        const rawCats = Array.isArray(args.categories)
          ? args.categories.map((c) => String(c).trim().toLowerCase())
          : ['completion', 'explanation', 'refactor', 'bugfix'];
        const categories = rawCats.filter((c): c is SelfPlayCategory => VALID_SELF_PLAY_CATEGORIES.has(c));
        const finalCats: SelfPlayCategory[] = categories.length > 0 ? categories : ['completion', 'explanation', 'refactor', 'bugfix'];

        try {
          const tasks = await runner.generateSelfPlayTasks({ sourceDir: realDir, taskCount, categories: finalCats });
          return { success: true, output: JSON.stringify({ count: tasks.length, tasks }, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `benchmark_generate_tasks failed: ${formatErr(err)}` };
        }
      },
    },
  ];
}
