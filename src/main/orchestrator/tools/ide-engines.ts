/**
 * ide-engines.ts — Orchestrator tools exposing Vibe's built-in IDE engines:
 *   1. MojoDojo (remaining HTTP client endpoints: KB search/stats, evaluate, models, specialize)
 *   2. AutoResearch (propose -> eval -> commit/revert autonomous experiment loop)
 *   3. Library (read/search + approval-gated raw source ingestion; never exposes human-only approve/review)
 *   4. Meta-Harness (self-improvement outer loop status, history, variants, start/stop)
 *   5. Benchmarks (model benchmark status, history, run/stop, self-play task generation)
 *
 * All engine-launching tools enforce:
 *   - Nested-session recursion guards (inner AgentLoops spawned by AutoResearch/MetaHarness cannot recurse)
 *   - Single-active-run guards
 *   - Path-jail + canonical regular-file validation where filesystem paths are accepted
 *   - Non-blocking background execution for long-running loops so the outer turn never deadlocks the GPU slot
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { AgentId, ToolContext, ToolDefinition, ToolResult } from '../types';
import type { ProviderId } from '../providers/types';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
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

async function checkCleanGitRepoAsync(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], cwd);
  } catch {
    return {
      ok: false,
      reason: `Workspace is not a git repository: ${cwd}. AutoResearch requires git to commit/revert experiments.`,
    };
  }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], cwd);
    if (stdout.trim()) {
      return {
        ok: false,
        reason: 'Workspace has uncommitted changes. Commit or stash them before starting AutoResearch — it needs a clean git tree to revert failed experiments.',
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `Could not check git status in ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function resolveAllowedRegularFile(
  rawPath: string | undefined,
  ctx: ToolContext,
): Promise<{ ok: true; realPath: string } | { ok: false; result: ToolResult }> {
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
    return { ok: false, result: { success: false, output: `Cannot access file ${absPath}: ${err instanceof Error ? err.message : String(err)}` } };
  }
  if (!isPathAllowed(realPath, ctx, 'read')) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(realPath, ctx, 'path') } };
  }
  const stat = await fs.promises.stat(realPath);
  if (!stat.isFile()) {
    return { ok: false, result: { success: false, output: `Refusing to ingest non-regular file: ${realPath}` } };
  }
  return { ok: true, realPath };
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
          return { success: false, output: `MojoDojo KB search failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `MojoDojo KB stats failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `MojoDojo listModels failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `MojoDojo specializeCheck failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `MojoDojo evaluate failed: ${err instanceof Error ? err.message : String(err)}` };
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
}

export function createAutoResearchTools(bridge: AutoResearchToolBridge): ToolDefinition[] {
  return [
    {
      id: 'autoresearch_status',
      description: 'Inspect the current AutoResearch experiment loop state (status, iteration, baseline/best metric, recent experiments).',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const st = bridge.getEngine().getState();
        const summary = {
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
        const rawDir = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : ctx.cwd;
        const absDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir);
        const programPath = path.join(absDir, 'program.md');
        if (!isPathAllowed(programPath, ctx, 'read')) {
          return { success: false, output: pathDeniedMessage(programPath, ctx, 'path') };
        }
        try {
          const content = await fs.promises.readFile(programPath, 'utf-8');
          return { success: true, output: content || '(program.md is empty)' };
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { success: true, output: `No program.md found at ${programPath}. Default template:\n\n${DEFAULT_PROGRAM_MD}` };
          }
          return { success: false, output: `Failed to read program.md: ${err instanceof Error ? err.message : String(err)}` };
        }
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
        const rawDir = typeof args.workspacePath === 'string' && args.workspacePath.trim() ? args.workspacePath.trim() : ctx.cwd;
        const absDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir);
        const programPath = path.join(absDir, 'program.md');
        if (!isPathAllowed(programPath, ctx, 'write')) {
          return { success: false, output: pathDeniedMessage(programPath, ctx, 'path') };
        }
        try {
          await fs.promises.writeFile(programPath, content, 'utf-8');
          return { success: true, output: `Wrote ${content.length} chars to ${programPath}.` };
        } catch (err: unknown) {
          return { success: false, output: `Failed to write program.md: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
    {
      id: 'autoresearch_start',
      description:
        'Start an autonomous AutoResearch optimization loop (propose change -> run evalCommand -> git commit on improvement / git checkout+clean on regression). ' +
        'Requires a clean git repository. Runs asynchronously in the background; monitor with autoresearch_status or stop with autoresearch_stop.',
      parameters: [
        { name: 'evalCommand', type: 'string', description: 'Shell command that prints the numeric metric to optimize', required: true },
        { name: 'targetFiles', type: 'string[]', description: 'Relative paths of files the loop is allowed to modify', required: true },
        { name: 'metricName', type: 'string', description: 'Metric label to extract from evalCommand output (e.g. "val_loss", "accuracy")', required: true },
        { name: 'metricDirection', type: 'string', description: '"lower" or "higher" (default: "lower")', required: false, default: 'lower' },
        { name: 'workspacePath', type: 'string', description: 'Git workspace path (defaults to current cwd)', required: false },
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

        const evalCommand = typeof args.evalCommand === 'string' ? args.evalCommand.trim() : '';
        if (!evalCommand) return { success: false, output: 'Missing required parameter: evalCommand' };

        const metricName = typeof args.metricName === 'string' ? args.metricName.trim() : '';
        if (!metricName) return { success: false, output: 'Missing required parameter: metricName' };

        const rawTargets = args.targetFiles;
        const targetFiles = Array.isArray(rawTargets)
          ? rawTargets.map((f) => String(f).trim()).filter(Boolean)
          : typeof rawTargets === 'string' && rawTargets.trim()
            ? rawTargets.split(',').map((f) => f.trim()).filter(Boolean)
            : [];
        if (targetFiles.length === 0) {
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

        // Verify every target file stays inside realWorkspace and passes path jail.
        for (const tf of targetFiles) {
          const absTarget = path.isAbsolute(tf) ? path.resolve(tf) : path.resolve(realWorkspace, tf);
          if (!isWithinDir(absTarget, realWorkspace) || !isPathAllowed(absTarget, ctx, 'write')) {
            return { success: false, output: `Refused: targetFile "${tf}" resolves outside allowed workspace (${realWorkspace}).` };
          }
        }

        const gitCheck = await checkCleanGitRepoAsync(realWorkspace);
        if (!gitCheck.ok) {
          return { success: false, output: gitCheck.reason };
        }

        let programMd = typeof args.programMd === 'string' && args.programMd.trim() ? args.programMd : '';
        if (!programMd) {
          try {
            programMd = await fs.promises.readFile(path.join(realWorkspace, 'program.md'), 'utf-8');
          } catch {
            programMd = DEFAULT_PROGRAM_MD;
          }
        }

        const metricDirection: 'lower' | 'higher' = args.metricDirection === 'higher' ? 'higher' : 'lower';
        const maxIterations = clampInt(args.maxIterations, 5, 1, 50);
        const timeLimitPerEvalMs = clampInt(args.timeLimitPerEvalMs, 120_000, 5_000, 600_000);
        const agentId = typeof args.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : 'build';

        const config: AutoResearchConfig = {
          workspacePath: realWorkspace,
          targetFiles,
          evalCommand,
          metricName,
          metricDirection,
          programMd,
          maxIterations,
          timeLimitPerEvalMs,
          agentId,
        };

        void engine.start(config, deps, (progress: AutoResearchProgress) => {
          const win = bridge.getWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.send('autoresearch:progress', progress);
          }
        }).catch((err: unknown) => {
          log.error('[AutoResearch tool] start() threw:', err);
        });

        return {
          success: true,
          output:
            `AutoResearch started in ${realWorkspace} (${maxIterations} max iterations, optimizing ${metricName} [${metricDirection} is better], ` +
            `targetFiles: ${targetFiles.join(', ')}). Use autoresearch_status / autoresearch_history to monitor or autoresearch_stop to halt.`,
          metadata: { workspacePath: realWorkspace, maxIterations, metricName, metricDirection },
        };
      },
    },
    {
      id: 'autoresearch_stop',
      description: 'Stop a currently running AutoResearch experiment loop.',
      parameters: [],
      execute: async (_args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot stop the parent loop.' };
        }
        bridge.getEngine().stop();
        return { success: true, output: 'AutoResearch stop requested.' };
      },
    },
  ];
}

// ─── 3. Library Tools ────────────────────────────────────────────────────────
// Strictly read/search + raw source ingestion only. Never exposes human-only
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
          return { success: false, output: `library_list failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `library_search failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `library_read failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `library_add_page failed: ${err instanceof Error ? err.message : String(err)}` };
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
          return { success: false, output: `library_add_wikipedia failed: ${err instanceof Error ? err.message : String(err)}` };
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
        const resolved = await resolveAllowedRegularFile(args.path as string | undefined, ctx);
        if (!resolved.ok) return resolved.result;
        try {
          const source = await getLibrary().addFile(resolved.realPath);
          return { success: true, output: JSON.stringify(source, null, 2) };
        } catch (err: unknown) {
          return { success: false, output: `library_add_file failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  ];
}

// ─── 4. Meta-Harness Tools ───────────────────────────────────────────────────

export function createMetaHarnessTools(getRunner: () => MetaHarnessRunner | null): ToolDefinition[] {
  return [
    {
      id: 'metaharness_status',
      description: 'Check the status and active run progress of the Meta-Harness self-improvement optimizer.',
      parameters: [],
      execute: async (): Promise<ToolResult> => {
        const runner = getRunner();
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
        const runner = getRunner();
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
        const runner = getRunner();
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
        const runner = getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        if (runner.isRunning()) {
          return { success: false, output: 'A Meta-Harness run is already in progress. Use metaharness_status or metaharness_stop.' };
        }

        const config: MetaHarnessConfig = {
          ...DEFAULT_META_HARNESS_CONFIG,
          targetAgentId: (typeof args.targetAgentId === 'string' && args.targetAgentId.trim() ? args.targetAgentId.trim() : 'build') as AgentId,
          taskSuiteId: 'default',
          maxIterations: clampInt(args.maxIterations, 5, 1, 20),
          candidatesPerIteration: clampInt(args.candidatesPerIteration, 2, 1, 5),
          evaluationTimeoutMs: clampInt(args.evaluationTimeoutMs, 60_000, 10_000, 300_000),
          ...(typeof args.proposerModel === 'string' && args.proposerModel.trim() ? { proposerModel: args.proposerModel.trim() } : {}),
          ...(typeof args.evaluationModel === 'string' && args.evaluationModel.trim() ? { evaluationModel: args.evaluationModel.trim() } : {}),
        };

        void runner.start(config).catch((err: unknown) => {
          log.error('[MetaHarness tool] Run failed:', err);
        });

        return {
          success: true,
          output:
            `Meta-Harness started for agent "${config.targetAgentId}" (${config.maxIterations} iterations, ` +
            `${config.candidatesPerIteration} candidates/iter). Monitor with metaharness_status or stop with metaharness_stop.`,
          metadata: { targetAgentId: config.targetAgentId, maxIterations: config.maxIterations },
        };
      },
    },
    {
      id: 'metaharness_stop',
      description: 'Abort the currently running Meta-Harness optimization run.',
      parameters: [],
      execute: async (_args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot abort the parent run.' };
        }
        const runner = getRunner();
        if (!runner) return { success: false, output: 'Meta-Harness runner is not initialized.' };
        runner.abort();
        return { success: true, output: 'Meta-Harness abort requested.' };
      },
    },
  ];
}

// ─── 5. Benchmark Tools ──────────────────────────────────────────────────────

export interface BenchmarkToolBridge {
  getRunner: () => BenchmarkRunner | null;
  getDefaultModel: () => { provider: ProviderId; model: string } | null;
}

const VALID_SELF_PLAY_CATEGORIES: ReadonlySet<string> = new Set(['completion', 'explanation', 'refactor', 'bugfix']);

export function createBenchmarkTools(bridge: BenchmarkToolBridge): ToolDefinition[] {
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
        'Optionally pass models as ["provider:model", ...] (defaults to the active orchestrator model) and customTasks.',
      parameters: [
        {
          name: 'models',
          type: 'string[]',
          description: 'Optional list of "provider:model" identifiers (e.g. ["llamacpp:qwen3"]). Defaults to active default model.',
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
          ? rawModels.map((m) => String(m).trim()).filter(Boolean)
          : typeof rawModels === 'string' && rawModels.trim()
            ? rawModels.split(',').map((m) => m.trim()).filter(Boolean)
            : [];

        if (entries.length === 0) {
          if (!defaultModel) {
            return { success: false, output: 'No models specified and no default model is configured.' };
          }
          modelList.push(defaultModel);
        } else {
          for (const entry of entries) {
            const sep = entry.indexOf(':');
            if (sep > 0) {
              modelList.push({
                provider: entry.slice(0, sep) as ProviderId,
                model: entry.slice(sep + 1),
              });
            } else if (defaultModel) {
              modelList.push({ provider: defaultModel.provider, model: entry });
            } else {
              return { success: false, output: `Model "${entry}" must be formatted as "provider:model" when no default provider is set.` };
            }
          }
        }

        let customTasks: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> | undefined;
        if (args.customTasks !== undefined) {
          let rawTasks: unknown = args.customTasks;
          if (typeof rawTasks === 'string' && rawTasks.trim()) {
            try {
              rawTasks = JSON.parse(rawTasks);
            } catch {
              return { success: false, output: 'Invalid customTasks: expected a JSON array of { prompt, category?, name?, expectedKeywords? }.' };
            }
          }
          if (Array.isArray(rawTasks) && rawTasks.length > 0) {
            customTasks = rawTasks
              .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && typeof (t as Record<string, unknown>).prompt === 'string'))
              .map((t) => ({
                prompt: String(t.prompt),
                ...(typeof t.category === 'string' ? { category: t.category } : {}),
                ...(typeof t.name === 'string' ? { name: t.name } : {}),
                ...(Array.isArray(t.expectedKeywords) ? { expectedKeywords: t.expectedKeywords.map(String) } : {}),
              }));
          }
        }

        void runner.runBenchmark(modelList, {
          warmup: args.warmup === true,
          useVibePreamble: args.useVibePreamble === true,
          ...(customTasks ? { customTasks } : {}),
        }).catch((err: unknown) => {
          log.error('[Benchmark tool] runBenchmark failed:', err);
        });

        return {
          success: true,
          output: `Benchmark started for ${modelList.map((m) => `${m.provider}:${m.model}`).join(', ')}. Monitor with benchmark_status or abort with benchmark_stop.`,
          metadata: { models: modelList },
        };
      },
    },
    {
      id: 'benchmark_stop',
      description: 'Abort the currently running Vibe model benchmark.',
      parameters: [],
      execute: async (_args, ctx): Promise<ToolResult> => {
        if (isNestedEngineSession(ctx.sessionId)) {
          return { success: false, output: 'Refused: inner AutoResearch/MetaHarness sessions cannot abort benchmarks.' };
        }
        const runner = bridge.getRunner();
        if (!runner) return { success: false, output: 'Benchmark runner is not initialized.' };
        runner.abort();
        return { success: true, output: 'Benchmark abort requested.' };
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
          return { success: false, output: `benchmark_generate_tasks failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  ];
}
