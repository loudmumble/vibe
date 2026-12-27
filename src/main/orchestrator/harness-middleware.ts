/**
 * harness-middleware.ts — Shared harness middleware for cross-engine parity
 * across PiAgentLoop, MythosAgentLoop, and LegacyAgentLoop.
 *
 * Strictly zero Electron imports so main process, CLI, tests, and evals can
 * import this module directly.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { OrchestratorStreamEvent, ToolResult } from './types';
import type { ProviderId, ProviderSettings } from './providers/types';
import type { ProviderRegistry } from './providers/registry';
import type { ModelManager } from './model-manager';
import type {
  AuditRoundReport,
  AuditSummaryReport,
  AutoAuditorConfig,
} from './auditor-types';
import { hooksEngine, type HookDecision } from './hooks-engine';
import { loadProjectRules } from './project-rules';
import { buildPinnedContextBlock, getPinnedContextFolders } from './pinned-context';
import {
  buildDeferredToolCatalog,
  partitionToolsForSession,
} from './tools/tool-search';
import {
  normalizeAutoAuditorConfig,
  runAuditRemediationLoop,
} from './auto-auditor';
import { runVerifyGate } from './verify-gate';
import {
  isLocalInferenceProvider,
  localInferenceScheduler,
} from './local-inference-scheduler';
import { isToolAllowedForAgent } from './tool-registry';
import { isPlanModeAllowedTool } from './tool-pipeline';
import { estimateCost } from './pricing-table';
import {
  buildAutoEnrichmentBundle,
  buildGoalExecutionProtocol,
  formatPinnedGoalBlock,
  isGoalStrictAllowedTool,
  normalizeGoalWorkflowConfig,
  type GeometricReasonerVerdict,
  type GoalContract,
  type GoalWorkflowConfig,
} from './goal-contract';
import { runGoalVerificationLoop } from './geometric-reasoner';
import type { SessionManager } from './session-manager';
import type { IcmStageRunContext } from './icm-types';

export const PLAN_MODE_PROMPT_BLOCK =
  '<plan_mode>\nPlan Mode (read-only) is active. Mutating tools are blocked by the harness until Plan Mode is exited.\n</plan_mode>';

// ─── Tool Callbacks (Plan Mode + Lifecycle Hooks) ────────────────────────────

export interface HarnessToolCallbacksParams {
  sessionId: string;
  cwd: string;
  planMode?: boolean;
}

export interface HarnessToolCallbacks {
  planMode: boolean;
  onPreToolUse: (
    normalizedId: string,
    parsedArgs: Record<string, unknown>,
  ) => Promise<HookDecision>;
  onPostToolUse: (
    normalizedId: string,
    parsedArgs: Record<string, unknown>,
    result: ToolResult,
  ) => Promise<HookDecision>;
}

/**
 * Build unified `planMode`, `onPreToolUse`, and `onPostToolUse` callbacks
 * suitable for spreading into `executeSingleToolCall` or `executeToolCallBatch`.
 */
export function buildHarnessToolCallbacks(
  params: HarnessToolCallbacksParams,
): HarnessToolCallbacks {
  const { sessionId, cwd } = params;
  return {
    planMode: Boolean(params.planMode),
    onPreToolUse: (normalizedId, parsedArgs) =>
      hooksEngine.runHooks('PreToolUse', {
        sessionId,
        cwd,
        toolName: normalizedId,
        toolArgs: parsedArgs,
      }),
    onPostToolUse: (normalizedId, parsedArgs, result) =>
      hooksEngine.runHooks('PostToolUse', {
        sessionId,
        cwd,
        toolName: normalizedId,
        toolArgs: parsedArgs,
        toolOutput: result.output,
      }),
  };
}

// ─── Session / Turn Lifecycle Hooks (SessionStart, UserPromptSubmit, Stop) ───

export type LifecycleHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'Stop';

export interface LifecycleHookContext {
  cwd: string;
  sessionId: string;
  agentId?: string;
  prompt?: string;
}

export class LifecycleHookBlockedError extends Error {
  readonly event: LifecycleHookEvent;
  readonly reason?: string;

  constructor(event: LifecycleHookEvent, reason?: string) {
    super(
      reason
        ? `Blocked by ${event} hook: ${reason}`
        : `Blocked by ${event} hook`,
    );
    this.name = 'LifecycleHookBlockedError';
    this.event = event;
    this.reason = reason;
  }
}

const MAX_STARTED_LIFECYCLE_SESSIONS = 256;
const startedLifecycleSessions = new Set<string>();

/** Clear tracked SessionStart session IDs (primarily for unit tests). */
export function resetLifecycleHookSessions(): void {
  startedLifecycleSessions.clear();
}

/**
 * Safely invoke a session/turn lifecycle hook (`SessionStart`, `UserPromptSubmit`,
 * or `Stop`) across all orchestrator engines.
 *
 * - `SessionStart` is deduplicated so it fires at most once per `sessionId`.
 * - Hook execution errors are caught and logged (best-effort, non-throwing).
 * - If `UserPromptSubmit` explicitly returns `{ deny: true }`, throws
 *   `LifecycleHookBlockedError` so the turn is halted before processing.
 */
export async function runLifecycleHook(
  event: LifecycleHookEvent,
  ctx: LifecycleHookContext,
): Promise<HookDecision> {
  if (event === 'SessionStart') {
    if (ctx.sessionId && startedLifecycleSessions.has(ctx.sessionId)) {
      return {};
    }
    if (ctx.sessionId) {
      if (startedLifecycleSessions.size >= MAX_STARTED_LIFECYCLE_SESSIONS) {
        const oldest = startedLifecycleSessions.values().next().value;
        if (oldest !== undefined) startedLifecycleSessions.delete(oldest);
      }
      startedLifecycleSessions.add(ctx.sessionId);
    }
  }

  let decision: HookDecision;
  try {
    decision = await hooksEngine.runHooks(event, {
      cwd: ctx.cwd,
      sessionId: ctx.sessionId,
      ...(ctx.prompt !== undefined ? { prompt: ctx.prompt } : {}),
    });
  } catch (err: unknown) {
    console.warn(
      `[Harness] ${event} lifecycle hook error (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
    return {};
  }

  if (event === 'UserPromptSubmit' && decision.deny) {
    throw new LifecycleHookBlockedError('UserPromptSubmit', decision.reason);
  }

  return decision;
}

// ─── Prompt Context (Project Rules + Deferred Tools + Plan Mode) ─────────────

export interface HarnessPromptContextParams<
  T extends { id: string; description: string },
> {
  cwd: string;
  sessionId: string;
  allTools: T[];
  agent?: import('./types').AgentDefinition;
  planMode?: boolean;
  compactionMode?: 'deterministic' | 'hybrid' | 'model';
  contextUsagePct?: number;
  goalContract?: GoalContract | null;
  goalWorkflowConfig?: Partial<GoalWorkflowConfig>;
  goalEnrichmentBlock?: string | null;
  /** Optional active ICM stage context for "prevent, don't compress" scoping. */
  icmStageContext?: IcmStageRunContext | null;
  /**
   * Optional precomputed static blocks (from `buildStaticHarnessPromptBlocks`)
   * snapshotted once per run to avoid per-iteration filesystem walks and keep
   * the system prompt byte-stable for prompt / KV cache reuse.
   */
  precomputedStaticBlocks?: readonly string[];
}

/**
 * Build the normalized `ReadonlySet<string>` of tools permitted by an ICM stage
 * contract (always including `task_complete` so the loop can conclude cleanly),
 * or `null` when the stage declares no tool restriction.
 */
export function buildStageAllowedToolSet(
  allowedTools: readonly string[] | null | undefined,
): ReadonlySet<string> | null {
  if (!allowedTools || allowedTools.length === 0) return null;
  const allowSet = new Set(allowedTools.map((id) => id.trim()).filter(Boolean));
  if (allowSet.size === 0) return null;
  allowSet.add('task_complete');
  return allowSet;
}

/**
 * Strictly narrow an already-authorized tool list to the subset declared by an
 * ICM stage contract's frontmatter `tools:` field. Never widens permissions:
 * any tool not already present in `eligibleTools` is ignored. Preserves
 * `task_complete` whenever it was already eligible so the agent loop can finish cleanly.
 */
export function narrowToolsForIcmStage<T extends { id: string }>(
  eligibleTools: T[],
  allowedTools: readonly string[] | null | undefined,
): T[] {
  const allowSet = buildStageAllowedToolSet(allowedTools);
  if (!allowSet) return eligibleTools;
  return eligibleTools.filter((t) => allowSet.has(t.id));
}

export interface HarnessPromptContextResult<
  T extends { id: string; description: string },
> {
  activeTools: T[];
  deferredTools: T[];
  supplementaryBlocks: string[];
}

const WORKSPACE_SKIP_ENTRIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

function readGitBranchFast(cwd: string): string | null {
  try {
    const dotGit = path.join(cwd, '.git');
    if (!fs.existsSync(dotGit)) return null;
    let headPath = path.join(dotGit, 'HEAD');
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match) return null;
      headPath = path.join(path.resolve(cwd, match[1].trim()), 'HEAD');
    }
    if (!fs.existsSync(headPath)) return null;
    const head = fs.readFileSync(headPath, 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (refMatch) return refMatch[1];
    return head.length >= 7 ? `detached@${head.slice(0, 7)}` : null;
  } catch {
    return null;
  }
}

/**
 * Build a compact `<workspace_context>` prompt block telling the model which
 * project directory is currently connected to the session / File Browser.
 */
export function buildWorkspaceContextBlock(cwd: string): string | null {
  if (!cwd || !cwd.trim()) return null;
  try {
    const resolvedCwd = path.resolve(cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      return null;
    }
    const projectName = path.basename(resolvedCwd) || resolvedCwd;
    const branch = readGitBranchFast(resolvedCwd);

    let layoutLine = '';
    try {
      const dirents = fs.readdirSync(resolvedCwd, { withFileTypes: true });
      const visible = dirents
        .filter((d) => !WORKSPACE_SKIP_ENTRIES.has(d.name) && (!d.name.startsWith('.') || d.name === '.env.example'))
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
      const MAX_ITEMS = 25;
      const shown = visible.slice(0, MAX_ITEMS).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
      if (shown.length > 0) {
        const suffix = visible.length > MAX_ITEMS ? ` (+${visible.length - MAX_ITEMS} more)` : '';
        layoutLine = `\nTop-Level Layout: ${shown.join(', ')}${suffix}`;
      }
    } catch {
      // Unreadable directory listing is non-fatal
    }

    const lines = [
      '<workspace_context>',
      `Connected Project: ${projectName}`,
      `Working Directory: ${resolvedCwd}`,
    ];
    if (branch) lines.push(`Git Branch: ${branch}`);
    if (layoutLine) lines.push(layoutLine.trimStart());
    lines.push(
      'All relative file paths and tools (read_file, list_dir, search_code, glob, bash) operate directly inside this connected project directory — do not search elsewhere on disk for this project.',
      '</workspace_context>',
    );
    return lines.join('\n');
  } catch {
    return null;
  }
}

/**
 * Assemble the shared harness prompt context for any orchestrator engine:
 *  - Connected workspace context (`<workspace_context>`)
 *  - Hierarchical project rules (`AGENTS.md`, `CLAUDE.md`, `.vibe/rules/*.md`)
 *    OR tightly scoped ICM stage context ("prevent, don't compress") when active
 *  - Session-aware tool partitioning (`activeTools` vs `deferredTools`)
 *  - Compact deferred tool catalog for on-demand `tool_search` hydration
 *  - Optional `<plan_mode>` read-only block when `planMode` is true
 */
/**
 * Compute the run-scoped static harness prompt blocks (workspace layout,
 * pinned goal contract/enrichment, ICM stage or pinned folders + project rules)
 * once per run so agent loops avoid per-iteration synchronous filesystem walks
 * and preserve byte-identical system prompts for prompt / KV cache reuse.
 */
export function buildStaticHarnessPromptBlocks(params: {
  cwd: string;
  goalContract?: GoalContract | null;
  goalWorkflowConfig?: Partial<GoalWorkflowConfig>;
  goalEnrichmentBlock?: string | null;
  icmStageContext?: IcmStageRunContext | null;
}): string[] {
  const blocks: string[] = [];

  const workspaceBlock = buildWorkspaceContextBlock(params.cwd);
  if (workspaceBlock) {
    blocks.push(workspaceBlock);
  }

  const goalConfig = normalizeGoalWorkflowConfig(params.goalWorkflowConfig);
  if (params.goalContract) {
    blocks.push(formatPinnedGoalBlock(params.goalContract));
    blocks.push(buildGoalExecutionProtocol(params.goalContract, goalConfig));
    const enrichment =
      params.goalEnrichmentBlock !== undefined
        ? params.goalEnrichmentBlock
        : buildAutoEnrichmentBundle(params.cwd, params.goalContract, goalConfig);
    if (enrichment) {
      blocks.push(enrichment);
    }
  }

  if (params.icmStageContext) {
    // ICM stage-scoped execution ("prevent, don't compress"): load ONLY the stage's
    // L0 + L1 + L2 + declared Inputs instead of broad project rules & pinned folders.
    blocks.push(params.icmStageContext.promptBlock);
  } else {
    const pinnedBlock = buildPinnedContextBlock(getPinnedContextFolders(params.cwd));
    if (pinnedBlock) {
      blocks.push(pinnedBlock);
    }

    const projectRules = loadProjectRules(params.cwd);
    if (projectRules.combined) {
      blocks.push(projectRules.combined);
    }
  }

  return blocks;
}

export function buildHarnessPromptContext<
  T extends { id: string; description: string },
>(params: HarnessPromptContextParams<T>): HarnessPromptContextResult<T> {
  const goalConfig = normalizeGoalWorkflowConfig(params.goalWorkflowConfig);
  const supplementaryBlocks: string[] = params.precomputedStaticBlocks
    ? [...params.precomputedStaticBlocks]
    : buildStaticHarnessPromptBlocks({
        cwd: params.cwd,
        goalContract: params.goalContract,
        goalWorkflowConfig: params.goalWorkflowConfig,
        goalEnrichmentBlock: params.goalEnrichmentBlock,
        icmStageContext: params.icmStageContext,
      });

  if (params.planMode) {
    supplementaryBlocks.push(PLAN_MODE_PROMPT_BLOCK);
  }

  if (params.compactionMode === 'model') {
    const pctNote =
      typeof params.contextUsagePct === 'number' && params.contextUsagePct >= 50
        ? ` Current context usage is ~${Math.min(100, Math.round(params.contextUsagePct))}% — consider calling compact_context soon to keep working smoothly.`
        : '';
    supplementaryBlocks.push(
      `<self_compaction>\nModel-driven compaction is active. You control when and how older conversation history is compacted by calling the \`compact_context\` tool with a concise handoff summary (user goal, decisions, files read/modified, and next steps). The harness will stay hands-off unless context approaches overflow (>=90%).${pctNote}\n</self_compaction>`,
    );
  }

  let eligibleTools = params.allTools;
  if (params.agent) {
    eligibleTools = eligibleTools.filter(
      (t) => isToolAllowedForAgent(params.agent, t.id, { compactionMode: params.compactionMode }).allowed,
    );
  }
  if (params.planMode) {
    eligibleTools = eligibleTools.filter((t) => isPlanModeAllowedTool(t.id));
  }
  if (params.goalContract && goalConfig.strictDeterministicTools) {
    eligibleTools = eligibleTools.filter((t) => isGoalStrictAllowedTool(t.id));
  }
  if (params.icmStageContext?.allowedTools?.length) {
    eligibleTools = narrowToolsForIcmStage(eligibleTools, params.icmStageContext.allowedTools);
  }

  const { activeTools, deferredTools } = partitionToolsForSession(
    params.sessionId,
    eligibleTools,
  );
  const deferredCatalog = buildDeferredToolCatalog(deferredTools);
  if (deferredCatalog) {
    supplementaryBlocks.push(deferredCatalog);
  }

  return {
    activeTools,
    deferredTools,
    supplementaryBlocks,
  };
}

// ─── Shared Post-Turn Auto-Audit Runner ──────────────────────────────────────

export interface SharedPostTurnAuditParams {
  cwd: string;
  baselineTreeHash?: string;
  requestId: string;
  providerRegistry: ProviderRegistry;
  modelManager: ModelManager;
  authorProvider: string;
  authorModel: string;
  signal?: AbortSignal;
  runAuthorTurn?: (remediationPrompt: string) => Promise<string>;
  emit: (ev: OrchestratorStreamEvent) => void;
  logPrefix?: string;
}

/**
 * Shared post-turn Auto-Audit runner usable by every orchestrator engine.
 * Loads `autoAuditorConfig`, builds configured candidate models, executes a
 * strictly read-only `callAuditor` with structured `format: req.responseSchema`,
 * runs `runAuditRemediationLoop`, and emits live `audit_report` events on each
 * round and upon completion (or error).
 */
export async function runSharedPostTurnAudit(
  params: SharedPostTurnAuditParams,
): Promise<void> {
  const {
    cwd,
    baselineTreeHash,
    requestId,
    providerRegistry,
    modelManager,
    authorProvider,
    authorModel,
    signal,
    runAuthorTurn,
    emit,
    logPrefix = '[Harness]',
  } = params;

  const auditStartedAt = Date.now();
  try {
    const settings = providerRegistry.getSettings() as ProviderSettings & {
      autoAuditorConfig?: Partial<AutoAuditorConfig>;
    };
    const auditorConfig = normalizeAutoAuditorConfig(settings.autoAuditorConfig);

    const candidateModels = modelManager
      .getModels()
      .filter((m) => providerRegistry.getProvider(m.provider)?.isConfigured())
      .map((m) => ({ provider: m.provider as string, model: m.id }));

    const projectRules = loadProjectRules(cwd).combined || undefined;
    const completedRounds: AuditRoundReport[] = [];

    const report = await runAuditRemediationLoop({
      cwd,
      baselineTreeHash,
      config: auditorConfig,
      authorProvider,
      authorModel,
      candidateModels,
      projectRules,
      signal,
      ...(auditorConfig.verifyGateEnabled !== false
        ? {
            verifyGate: () =>
              runVerifyGate({
                cwd,
                command: auditorConfig.verifyCommand,
                signal,
              }),
          }
        : {}),
      callAuditor: async (req) => {
        const audProvider = providerRegistry.getProvider(req.provider as ProviderId);
        if (!audProvider || !audProvider.isConfigured()) {
          throw new Error(`Auditor provider '${req.provider}' is not configured`);
        }
        const gpuPermit = isLocalInferenceProvider(req.provider)
          ? await localInferenceScheduler.acquire({
              slotId: `auditor:${requestId}`,
              provider: req.provider,
              model: req.model,
              singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
              maxLocalParallelSlots: settings.ollamaParallelSlots,
              maxLoadedModels:
                settings.ollamaMaxLoadedModels ??
                (settings as { maxLoadedModels?: number }).maxLoadedModels,
              signal: req.signal,
            })
          : null;
        try {
          // Strictly read-only: NO tools passed to the Auditor provider.
          let text = '';
          let costUsd = 0;
          for await (const chunk of audProvider.stream({
            model: req.model,
            messages: [
              { role: 'system', content: req.systemPrompt },
              { role: 'user', content: req.userPrompt },
            ],
            format: req.responseSchema,
            temperature: 0.1,
            signal: req.signal,
          })) {
            if (req.signal?.aborted) break;
            if (chunk.type === 'text') {
              text += chunk.text;
            } else if (chunk.type === 'done' && chunk.usage) {
              costUsd += estimateCost(req.model, chunk.usage, req.provider).costUsd;
            } else if (chunk.type === 'error') {
              throw new Error(chunk.error || 'Auditor stream error');
            }
          }
          return { text, costUsd };
        } finally {
          gpuPermit?.release();
        }
      },
      runAuthorTurn: runAuthorTurn
        ? async (remediationPrompt) => runAuthorTurn(remediationPrompt)
        : undefined,
      onRoundComplete: (roundReport) => {
        completedRounds.push(roundReport);
        let fixed = 0;
        let overridden = 0;
        let deferred = 0;
        let totalCostUsd = 0;
        const uniqueKeys = new Set<string>();
        for (const r of completedRounds) {
          totalCostUsd += r.costUsd ?? 0;
          for (const f of r.findings) {
            uniqueKeys.add(`${f.file.toLowerCase()}::${f.title.toLowerCase()}`);
          }
          for (const d of r.dispositions) {
            if (d.disposition === 'FIX') fixed++;
            else if (d.disposition === 'OVERRIDE') overridden++;
            else deferred++;
          }
        }
        const interim: AuditSummaryReport = {
          status: roundReport.actionableFindings.length === 0 ? 'clean' : 'unresolved',
          authorProvider,
          authorModel,
          auditorProvider: roundReport.auditorProvider,
          auditorModel: roundReport.auditorModel,
          isDistinctModel: roundReport.isDistinctModel,
          rounds: [...completedRounds],
          totals: {
            findings: uniqueKeys.size,
            fixed,
            overridden,
            deferred,
            unresolved: roundReport.actionableFindings.length,
          },
          totalDurationMs: Date.now() - auditStartedAt,
          totalCostUsd,
        };
        emit({ type: 'audit_report', requestId, report: interim });
      },
    });

    emit({ type: 'audit_report', requestId, report });
    console.info(
      `${logPrefix} Auto-audit completed: status=${report.status}, rounds=${report.rounds.length}, findings=${report.totals.findings}, fixed=${report.totals.fixed}, distinct=${report.isDistinctModel}`,
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`${logPrefix} Auto-audit failed: ${msg}`);
    const errorReport: AuditSummaryReport = {
      status: 'error',
      reason: msg,
      authorProvider,
      authorModel,
      auditorProvider: authorProvider,
      auditorModel: authorModel,
      isDistinctModel: false,
      rounds: [],
      totals: { findings: 0, fixed: 0, overridden: 0, deferred: 0, unresolved: 0 },
      totalDurationMs: Date.now() - auditStartedAt,
      totalCostUsd: 0,
    };
    emit({ type: 'audit_report', requestId, report: errorReport });
  }
}

// ─── Shared Post-Turn Geometric Reasoner Goal Gate ───────────────────────────

export interface SharedGoalVerificationGateParams {
  cwd: string;
  requestId: string;
  contract: GoalContract;
  config?: Partial<GoalWorkflowConfig>;
  assistantSummary: string;
  sessionManager: SessionManager;
  providerRegistry: ProviderRegistry;
  authorProvider: string;
  authorModel: string;
  signal?: AbortSignal;
  runAuthorTurn?: (remediationPrompt: string) => Promise<string>;
  emit: (ev: OrchestratorStreamEvent) => void;
  logPrefix?: string;
}

/**
 * Shared post-turn Geometric Reasoner verification gate for active `/goal` runs.
 * Uses only the caller's active author provider/model (never switches to an unapproved
 * external provider), persists updated contract phase/verdict to `SessionManager`,
 * and emits live `goal_update` stream events.
 */
export async function runSharedGoalVerificationGate(
  params: SharedGoalVerificationGateParams,
): Promise<GeometricReasonerVerdict | null> {
  const {
    cwd,
    requestId,
    contract,
    assistantSummary,
    sessionManager,
    providerRegistry,
    authorProvider,
    authorModel,
    signal,
    runAuthorTurn,
    emit,
    logPrefix = '[Harness]',
  } = params;

  const settings = providerRegistry.getSettings() as ProviderSettings & {
    goalWorkflowConfig?: Partial<GoalWorkflowConfig>;
  };
  const config = normalizeGoalWorkflowConfig(params.config ?? settings.goalWorkflowConfig);
  if (!config.geometricGateEnabled || signal?.aborted) {
    return null;
  }

  try {
    const provider = providerRegistry.getProvider(authorProvider as ProviderId);
    const canUseLlm = Boolean(provider && provider.isConfigured() && authorModel);

    const { contract: finalContract, verdict } = await runGoalVerificationLoop({
      cwd,
      contract,
      config,
      assistantSummary,
      signal,
      callReasonerLlm: canUseLlm
        ? async (req) => {
            if (!provider || req.signal?.aborted) return '';
            const gpuPermit = isLocalInferenceProvider(authorProvider)
              ? await localInferenceScheduler.acquire({
                  slotId: `goal-gate:${requestId}`,
                  provider: authorProvider,
                  model: authorModel,
                  singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
                  maxLocalParallelSlots: settings.ollamaParallelSlots,
                  maxLoadedModels:
                    settings.ollamaMaxLoadedModels ??
                    (settings as { maxLoadedModels?: number }).maxLoadedModels,
                  signal: req.signal,
                })
              : null;
            try {
              let text = '';
              for await (const chunk of provider.stream({
                model: authorModel,
                messages: [
                  { role: 'system', content: req.systemPrompt },
                  { role: 'user', content: req.userPrompt },
                ],
                format: req.responseSchema,
                temperature: 0.1,
                enableThinking: false,
                signal: req.signal,
              })) {
                if (req.signal?.aborted) break;
                if (chunk.type === 'text') text += chunk.text;
                else if (chunk.type === 'error') throw new Error(chunk.error || 'Geometric Reasoner stream error');
              }
              return text;
            } finally {
              gpuPermit?.release();
            }
          }
        : undefined,
      runAuthorTurn,
      onUpdate: (updated, latestVerdict) => {
        sessionManager.setGoalContract(updated);
        emit({ type: 'goal_update', requestId, contract: updated, verdict: latestVerdict });
      },
    });

    sessionManager.setGoalContract(finalContract);
    emit({ type: 'goal_update', requestId, contract: finalContract, verdict });
    console.info(
      `${logPrefix} Geometric Reasoner gate: status=${verdict.status}, overall=${verdict.overallScore.toFixed(2)} (cov=${verdict.coverageScore.toFixed(2)}, con=${verdict.constraintScore.toFixed(2)}, coh=${verdict.coherenceScore.toFixed(2)}), rounds=${verdict.round}/${verdict.maxRounds}`,
    );
    return verdict;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`${logPrefix} Geometric Reasoner gate error (non-fatal): ${msg}`);
    return null;
  }
}
