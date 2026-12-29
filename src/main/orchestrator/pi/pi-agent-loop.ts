/**
 * Pi.dev Reference Orchestrator — implements the agent loop pattern from
 * earendil-works/pi's `packages/agent/src/agent-loop.ts`.
 *
 * Core loop: while (hasMoreToolCalls) → stream → execute → terminate check.
 * Tools report `terminate` to signal they're done. Config hooks control stop behavior.
 *
 * INTENTIONAL DIVERGENCES FROM AgentLoop (DO NOT "FIX" THESE):
 * - No doom-loop detection — STRUCTURAL termination only (terminate flag +
 *   maxIterations ceiling + control signals). Heuristic signature-matching was
 *   tried and churned ~10x on 2026-05-17, reverted twice (fa3b286, 8424a58),
 *   removed for good in 8811bb1, and ratified as intentional in b649965. Legacy
 *   keeps it as a feature-retention fallback; Pi must NOT re-add it.
 * - No stalled/read-only loop breaker — structural termination only (same rationale;
 *   the read-only breaker is the most false-positive-prone of the legacy guards).
 * - No read_file dedup cache — rejected as unnecessary heuristic bloat.
 * - No CLI tool discovery injection — rejected as bloat.
 * - No structured format recovery cycling — simpler tool handling path.
 * - Compaction thresholds use getCompactionThreshold() from compaction.ts (model-aware).
 * Full rationale + commit trail: LOCKED-DESIGN-DECISIONS.md (internal, gitignored).
 *
 * TERMINATION CONTRACT (authoritative — verified against user intent, NOT against
 * older "stop on text-only" comments which were themselves the recurring regression):
 * - A text-only response (no tool calls) NEVER stops the loop on its own. The model
 *   may be thinking out loud, narrating a tool result, or planning. Continue.
 * - The ONLY clean stops are the two EXPLICIT control signals, detected via
 *   AgentLoop.detectControlSignals() (no natural-language regex — it false-positives):
 *     • <promise>DONE</promise>  → task complete.
 *     • <ask_user>question</ask_user> → yield to the user (doneReason 'awaiting_user').
 *   Plus: the task_complete tool, all-tools-terminate, max/ralph iterations, abort,
 *   and a generous stall guard (consecutive no-progress turns) as a safety net.
 * - Steering nudge fires ONLY on no-progress (text-only/empty) turns, re-injecting the
 *   current task list. It never fires after tool calls/reads (those continue silently),
 *   so it cannot spam. Ralph ON adds per-iteration nudges + an extended iteration budget.
 */

import { describeError } from '../providers/error-detail';
import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type {
  AgentId,
  AgentDefinition,
  ContentPart,
  EngineRunOptions,
  OrchestratorMessage,
  OrchestratorStreamEvent,
  ToolCallRef,
  ToolDefinition,
  ToolParameter,
  TaskItemStatus,
} from '../types';
import type {
  ProviderRequest,
  TokenUsage,
  ProviderMessage,
  UnifiedToolDef,
  ApprovalMode,
  ProviderId,
  JsonSchemaObject,
  JsonSchemaProperty,
} from '../providers/types';
import { ToolRegistry, isToolAllowedForAgent } from '../tool-registry';
import { registerCompactionSession, unregisterCompactionSession } from '../tools/compact-context';
import { enterNestedEngineSession, isNestedEngineSession, leaveNestedEngineSession } from '../tools/ide-engines';
import { resolveIterationLimit, formatIterationLimit } from '../iteration-limits';
import { redactStreamEvent, StreamDeltaRedactor } from '../secret-redactor';
import { providerFailover } from '../provider-failover';
import { bumpContextGeneration, clearCacheClock, recordCacheEvent, scheduleIdleCompaction } from '../prompt-cache-clock';
import { subagentStore } from '../subagent-store';
import { SessionManager } from '../session-manager';
import { ModelManager } from '../model-manager';
import { ProviderRegistry } from '../providers/registry';
import { getAgent, getAgentSystemPrompt, cleanResponseText } from '../agents';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import { ContextCompactor, getCompactionThreshold, capToolOutput, clampProviderMessagesToBudget } from '../compaction';
import { resolveEffectiveContextLimit, DEFAULT_LOCAL_CONTEXT_LIMIT } from '../context-limit';
import { TaskPersistence } from '../task-persistence';
import { AgentLoop } from '../agent-loop';
// Token estimation uses fixed CHARS_PER_TOKEN (2.5) to match compaction.ts and session-manager.ts
const CHARS_PER_TOKEN = 2.5;
import { extractMemoriesLLMAsync } from '../memory-extractor';

import { toolParameterSchema } from '../providers/types';
import { messageCharSize } from '../image-parts';
import { offersTaskListTool, TASK_LIST_TOOL_PROMPT, taskListTextFromToolCalls, UPDATE_TASK_LIST_TOOL_ID } from '../tools/task-list';
import {
  DEFERRED_TOOL_THRESHOLD,
  setToolSearchCatalogProvider,
} from '../tools/tool-search';
import { currentApprovalMode, waitForNoPendingApprovals } from '../approval-gate';
import { computeThroughputSample } from '../throughput';
import { mightRequireInteractiveApproval } from '../permissions';
import { executeSingleToolCall, executeToolCallBatch, isParallelSafeTool, parseToolArguments } from '../tool-pipeline';
import { hooksEngine } from '../hooks-engine';
import {
  buildHarnessPromptContext,
  buildHarnessToolCallbacks,
  buildStageAllowedToolSet,
  buildStaticHarnessPromptBlocks,
  runLifecycleHook,
  runSharedGoalVerificationGate,
  runSharedPostTurnAudit,
} from '../harness-middleware';
import { StreamingToolExecutor } from '../streaming-tool-executor';
import { getGstackDirective, detectModelTier } from '../gstack-directives';
import { muxManager } from '../../mux-manager';
import { userMessageQueue } from '../user-message-queue';
import { SyntheticWiki } from '../synthetic-wiki';
import { checkpointManager } from '../checkpoint-manager';
import type { UndoManager } from '../undo-manager';
import type { PassiveOptimizer, PassiveToolCall } from '../passive-optimizer';
import { localInferenceScheduler } from '../local-inference-scheduler';
import { resolveLocalEndpointKey } from '../providers/local-endpoints';
import { SessionSpendTracker } from '../pricing-table';


/**
 * Detect shell commands that write/modify files or repository state via bash
 * (e.g. heredoc redirection `cat << 'EOF' > file`, `echo ... > file`, `tee`,
 * `sed -i`, inline Node/Python file writes, `mkdir`/`mv`/`cp`/`rm`/`touch`,
 * `git add`/`commit`, etc.) so legitimate multi-turn file writes through bash
 * reset the doom-loop and boilerplate-text trackers just like `write_file`/`edit_file`.
 */
export function isMutatingBashCommand(command: string): boolean {
  if (!command || !command.trim()) return false;
  // Strip single/double-quoted literals before checking shell redirections so
  // `grep "a>b"` or `node -e "x => x + 1"` do not false-positive as redirections.
  const unquoted = command
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  // Strip harmless fd-only / /dev/null redirections before checking for file output redirection.
  const withoutNullOrFdRedir = unquoted
    .replace(/[0-9]*>>?\s*\/dev\/null\b/g, ' ')
    .replace(/[0-9]*>&[0-9]+\b/g, ' ');
  // File redirection: `> file`, `>> file`, `printf x>>notes.txt`, `cat << 'EOF' > file`, `1> file`
  if (/(?:^|[^<>])>>?\s*[^\s&|;)>]/.test(withoutNullOrFdRedir)) return true;
  // File-mutating CLI utilities
  if (/(?:^|[\s;|&(])(tee|mkdir|touch|rm|rmdir|mv|cp|install|ln|chmod|chown|patch|truncate|dd)\b/.test(command)) return true;
  // In-place stream editors (`sed -i`, `perl -pi`, `awk -i inplace`)
  if (/\bsed\b[^\n;|&]*\s-[a-zA-Z]*i/.test(command)) return true;
  if (/\bperl\b[^\n;|&]*\s-[a-zA-Z]*i/.test(command)) return true;
  if (/\bawk\b[^\n;|&]*-i\s+inplace\b/.test(command)) return true;
  // Inline Node / Python / Ruby / Perl script file write APIs (only when executing an inline script,
  // NOT when searching for those identifiers via grep/rg/cat)
  const isInlineScript = /(?:^|[\s;|&(])(?:node|tsx|ts-node|bun|deno|python3?|ruby|perl)\b[^\n;|&]*(?:\s-(?:[a-zA-Z]*[ecp]|-eval)\b|<<)/.test(command);
  if (isInlineScript) {
    if (/\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|write_text|write_bytes)\b/.test(command)) return true;
    if (/\bopen\s*\([^)]*['"][wax+]/i.test(command)) return true;
  }
  // Git / package manager state mutations
  if (/\bgit\s+(add|commit|checkout|switch|reset|revert|merge|rebase|cherry-pick|apply|am|stash|mv|rm|init|clone|pull)\b/.test(command)) return true;
  if (/\b(npm|pnpm|yarn|bun|pip|pip3|uv|cargo)\s+(install|add|remove|uninstall|update|upgrade|ci|init|create)\b/.test(command)) return true;
  return false;
}

/**
 * Extract normalized nonexistent file/directory paths from tool outputs
 * (e.g. `File not found: ...`, `Directory not found: ...`, or coreutils
 * `cat`/`head`/`stat`/`ls` `No such file or directory` errors) so the doom-loop
 * guard can catch models repeatedly probing the same missing path via different commands.
 */
export function extractMissingPathsFromOutput(output: string, cwd?: string): string[] {
  if (!output) return [];
  const found = new Set<string>();
  const normCwd = cwd ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';

  const add = (raw: string): void => {
    let p = raw.trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
    if (!p || p.length > 300) return;
    if (normCwd && p.startsWith(normCwd + '/')) {
      p = p.slice(normCwd.length + 1);
    }
    p = p.replace(/^\.\//, '');
    if (p) found.add(p);
  };

  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const toolMatch = /^(?:File|Directory)\s+not\s+found:\s*(.+)$/i.exec(trimmed);
    if (toolMatch) {
      add(toolMatch[1]);
      continue;
    }

    if (!/No such file or directory/i.test(trimmed)) continue;

    const coreMatch =
      /cannot\s+(?:open|access|statx?)\s+[`'"]([^`'"]+)[`'"]/i.exec(trimmed) ||
      /^[a-z0-9._-]+:\s+([^:\n]+?):\s+No such file or directory/i.exec(trimmed);
    if (coreMatch) {
      add(coreMatch[1]);
    }
  }

  return [...found];
}

// ─── PiAgentLoop ─────────────────────────────────────────────────────────────

export class PiAgentLoop {
  private readonly spendTracker = new SessionSpendTracker();
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly toolRegistry: ToolRegistry;
  private readonly sessionManager: SessionManager;
  private readonly modelManager: ModelManager;
  private readonly providerRegistry: ProviderRegistry;
  private readonly skillRegistry: SkillRegistry;
  private readonly templateRegistry: PromptTemplateRegistry;
  private readonly cwd: string;
  private taskPersistence: TaskPersistence;
  private memoryStore: import('../memory-store').MemoryStore | null;
  private readonly undoManager: UndoManager | null;
  private readonly passiveOptimizer: PassiveOptimizer | null;
  private readonly onEvent?: (event: OrchestratorStreamEvent) => void;
  private parallelSlotId?: string;

  constructor(options: {
    window: BrowserWindow;
    toolRegistry: ToolRegistry;
    sessionManager: SessionManager;
    modelManager: ModelManager;
    providerRegistry: ProviderRegistry;
    skillRegistry: SkillRegistry;
    templateRegistry: PromptTemplateRegistry;
    cwd: string;
    memoryStore?: import('../memory-store').MemoryStore;
    undoManager?: UndoManager;
    passiveOptimizer?: PassiveOptimizer;
    parallelSlotId?: string;
    onEvent?: (event: OrchestratorStreamEvent) => void;
  }) {
    this.window = options.window;
    this.toolRegistry = options.toolRegistry;
    this.sessionManager = options.sessionManager;
    this.modelManager = options.modelManager;
    this.providerRegistry = options.providerRegistry;
    this.skillRegistry = options.skillRegistry;
    this.templateRegistry = options.templateRegistry;
    this.cwd = options.cwd;
    this.memoryStore = options.memoryStore ?? null;
    this.undoManager = options.undoManager ?? null;
    this.passiveOptimizer = options.passiveOptimizer ?? null;
    this.parallelSlotId = options.parallelSlotId;
    this.onEvent = options.onEvent;
    this.taskPersistence = new TaskPersistence(options.cwd);
    setToolSearchCatalogProvider(() => this.toolRegistry.list());
  }

  async run(options: EngineRunOptions & { parallelSlotId?: string }): Promise<void> {
    if (options.parallelSlotId !== undefined) {
      this.parallelSlotId = options.parallelSlotId;
    }
    const { requestId, agentId, userMessage, signal } = options;
    // Keep the normal Pi session and event lifecycle. A live, pinned text turn
    // must never enter routing, plugin hooks, tools or cloud failover.
    if (options.localDictation) {
      if (!signal || signal.aborted) throw new Error('Dictation cancelled.');
      await waitForNoPendingApprovals(signal);
      const result = await options.localDictation(signal);
      if (signal.aborted) throw new Error('Dictation cancelled.');
      this.sessionManager.appendMessage({ id: requestId, role: 'user', content: userMessage, agentId, timestamp: Date.now() });
      this.sessionManager.appendMessage({
        id: crypto.randomUUID(), role: 'assistant', content: result.text, agentId, timestamp: Date.now(),
      });
      this.emit({ type: 'text', requestId, accumulated: result.text });
      this.emit({ type: 'done', requestId, doneReason: 'stop' });
      return;
    }
    const forceFullPrompt = options.forceFullPrompt ?? false;
    const ralphLoop = options.ralphLoop ?? false;
    const ultraworkEnabled = options.ultraworkEnabled ?? false;
    const gstackEnabled = options.gstackEnabled ?? false;
    const enableWebSearch = options.enableWebSearch ?? false;
    const planMode = options.planMode ?? false;
    const autoAudit = options.autoAudit ?? false;
    let ralphIteration = 0;
    let truncationContinuationCount = 0;

    const approvalMode: ApprovalMode = options.approvalMode ??
      (options.autoApprove === true
        ? 'autoApproveAll'
        : options.autoApprove === false
          ? 'destructiveReqConfirm'
          : (this.providerRegistry.getSettings().autoApprove
              ? 'autoApproveAll'
              : 'destructiveReqConfirm'));
    // Delegated sub-agents follow the same setting (see runSubAgent).
    this.currentApprovalMode = approvalMode;
    this.currentRunFollowsToggle = options.approvalFollowsToggle ?? false;
    this.currentUnattended = options.unattended ?? false;
    this.currentIcmStageContext = options.icmStageContext ?? null;

    const agent = getAgent(agentId);
    const iterLimit = resolveIterationLimit(options.maxIterOverride, agent.maxIterations);
    const maxIterations = iterLimit.budget;
    const displayMaxIterations = iterLimit.displayMax;

    // Ralph-Loop uses the agent's maxIterations as its continuation budget.
    // No separate hardcoded cap — the agent's own iteration limit controls Ralph-Loop.
    const ralphLimit = options.ralphMaxIterations !== undefined
      ? resolveIterationLimit(options.ralphMaxIterations, displayMaxIterations)
      : iterLimit;
    const ralphMaxIterations = ralphLimit.budget;
    const ralphMaxLabel = formatIterationLimit(ralphLimit.displayMax);

    log.info(`[PiAgent] Starting run ${requestId} for agent ${agentId} (maxIter=${formatIterationLimit(displayMaxIterations)})`);

    const sessionId = this.sessionManager.getSessionId();
    registerCompactionSession(sessionId, this.sessionManager, (ev) => this.emit(ev));
    await runLifecycleHook('SessionStart', { cwd: this.cwd, sessionId, agentId });
    await runLifecycleHook('UserPromptSubmit', {
      cwd: this.cwd,
      sessionId,
      agentId,
      prompt: userMessage,
    });
    
    // --- VibeMux Integration ---
    let muxPaneId: string | undefined;
    if (muxManager.socketClient.isConnected()) {
      try {
        const res = await muxManager.socketClient.request('pane.split', { direction: 'down', focus: false });
        muxPaneId = res.pane?.pane_id || res.pane_id;
        if (muxPaneId) {
          await muxManager.socketClient.request('pane.rename', { pane_id: muxPaneId, label: `PiAgent-${requestId.slice(0, 4)}` });
          await muxManager.socketClient.request('pane.report_agent', { pane_id: muxPaneId, source: 'vibe', agent: 'PiAgent', state: 'working' });
        }
      } catch (e) {
        log.warn('[PiAgent] Failed to create VibeMux pane', e);
      }
    }

    const runStartedAt = Date.now();
    const traceToolCalls: PassiveToolCall[] = [];
    let traceHadErrors = false;
    let finalDoneReason = 'stop';

    const parentLeafId = this.sessionManager.getLeafId?.() || null;
    const hasImages = Boolean(options.userImages && options.userImages.length > 0);
    const hasAttachments = Boolean(options.attachments && options.attachments.length > 0);
    const userContentParts: ContentPart[] | undefined = hasImages || hasAttachments
      ? [
          { type: 'text' as const, text: userMessage },
          ...(options.userImages ?? []).map((im) => ({
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: im.media_type, data: im.data },
          })),
          ...(options.attachments ?? []),
        ]
      : undefined;
    const userEntry = this.sessionManager.appendMessage({
      id: requestId,
      role: 'user',
      content: userMessage,
      ...(userContentParts ? { contentParts: userContentParts } : {}),
      agentId,
      timestamp: Date.now(),
    });
    if (this.undoManager) {
      this.undoManager.startTurn(userEntry?.id ?? requestId, parentLeafId);
    }

    const assignment = this.modelManager.getAssignment(agentId);
    if (!assignment) throw new Error(`No model assignment for agent ${agentId}`);
    const providerId = assignment.provider as ProviderId;
    const provider = this.providerRegistry.getProvider(providerId);
    if (!provider || !provider.isConfigured()) throw new Error(`Provider ${providerId} not configured`);
    const settings = this.providerRegistry.getSettings();
    let modelInfo = this.modelManager.getModel(assignment.modelName);
    if (!modelInfo && (providerId === 'ollama' || providerId === 'llamacpp') && typeof this.providerRegistry.refreshProviderModels === 'function') {
      try {
        await this.providerRegistry.refreshProviderModels(providerId);
        modelInfo = this.modelManager.getModel(assignment.modelName);
      } catch (_refreshErr: unknown) {
        // Proceed with configured budget fallback if server is busy
      }
    }
    const contextLimit = resolveEffectiveContextLimit({ modelInfo, providerId, settings });

    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });

    const retryEnabled = settings.retryEnabled ?? false;
    const maxRetryAttempts = settings.maxRetryAttempts ?? 3;
    const retryDelayMs = settings.retryDelayMs ?? 3000;

    let lastTaskHash = '';
    let lastTasks: Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }> = [];
    let iteration = 0;
    let hasMoreToolCalls = true;
    let lastIterToolNames: string[] = [];
    let lastIterToolHadErrors = false;
    let consecutiveReviseCount = 0;
    let lastEmittedModel = assignment.modelName;
    // Stall guard: consecutive no-progress iterations (text-only / empty, no tool calls).
    // Reset to 0 whenever tool calls execute. Bounds the continue-by-default behavior so
    // a genuinely stuck model can't loop forever, WITHOUT ever stopping on a normal
    // text-only response. Set generously — review/planning turns are legitimate.
    let stallCount = 0;
    const STALLED_LOOP_THRESHOLD = 10;
    // Repetition guard: 3 consecutive IDENTICAL text-only responses → stop.
    // This is exact-match detection of a model literally repeating itself, NOT a
    // natural-language completion heuristic (those are forbidden — they false-positive).
    // A model emitting the same text three turns in a row is stuck, not thinking.
    let lastTextOnlyResponse = '';
    let identicalTextOnlyCount = 0;
    const IDENTICAL_TEXT_STOP_THRESHOLD = 3;
    // Exact-match & cyclic tool-call doom-loop guard: catches a model repeating the
    // exact same tool call(s) (period 1) or cycling over already-seen calls/outputs
    // (period 2..6) with zero intervening file mutations. Resets completely whenever
    // a file-modifying tool succeeds.
    let lastToolIterationSignature = '';
    let identicalToolSignatureCount = 0;
    let lastToolArgsSignature = '';
    let identicalArgsCount = 0;
    let lastMutatingBashArgs = '';
    let toolLoopRecoveryCount = 0;
    const recentToolSignatures: string[] = [];
    const recentArgsSignatures: string[] = [];
    const recentCallKeyTurns: string[][] = [];
    const missingPathHits = new Map<string, number>();
    const IDENTICAL_TOOL_LOOP_THRESHOLD = 5;
    const IDENTICAL_TOOL_ARGS_LOOP_THRESHOLD = 5;
    const MISSING_PATH_LOOP_THRESHOLD = 4;
    const MAX_TOOL_LOOP_RECOVERIES = 2;
    const CYCLIC_WINDOW_SIZE = 6;
    const MUTATING_TOOLS = new Set([
      'edit_file', 'write_file', 'create_file', 'delete_file',
      'patch_file', 'apply_patch', 'multi_edit', 'replace_in_file',
    ]);
    // Boilerplate assistant-text repetition tracker (nudge-only, never stops on its own):
    // breaks autoregressive repetition lock-in when a local model repeats the exact same
    // status line for 10+ consecutive tool turns without editing any file.
    let lastToolTurnAssistantText = '';
    let consecutiveIdenticalAssistantText = 0;
    const IDENTICAL_TOOL_TEXT_NUDGE_THRESHOLD = 10;
    // Empty-response recovery cap in normal mode so repeated blank replies stop promptly.
    let consecutiveEmptyResponses = 0;
    const MAX_CONSECUTIVE_EMPTY_RESPONSES = 3;

    const triggerMemoryExtraction = (text: string): void => {
      if (this.memoryStore && text.length > 0 && !signal?.aborted) {
        extractMemoriesLLMAsync(
          userMessage,
          text,
          this.memoryStore,
          this.providerRegistry,
          this.modelManager,
          agentId,
          this.sessionManager.getSessionId(),
          signal,
        ).catch(err => log.error('[PiAgent] Memory extraction error:', err));
      }
    };

    try {
    let auditBaselineTreeHash: string | undefined;
    let checkpointAttempted = false;
    const ensurePreEditCheckpoint = async (): Promise<void> => {
      if (checkpointAttempted || planMode || !this.cwd) return;
      checkpointAttempted = true;
      try {
        const promptPreview = userMessage.replace(/\s+/g, ' ').trim().slice(0, 60);
        const cp = await checkpointManager.createCheckpoint(this.cwd, {
          sessionId,
          label: promptPreview ? `Before: ${promptPreview}` : 'auto-checkpoint',
        });
        auditBaselineTreeHash = cp.treeHash;
      } catch (cpErr: unknown) {
        log.debug(
          '[PiAgent] Auto-checkpoint skipped:',
          cpErr instanceof Error ? cpErr.message : String(cpErr),
        );
      }
    };

    // Snapshot run-scoped static prompt components ONCE per run to eliminate
    // per-iteration synchronous filesystem walks (workspace layout, project rules,
    // pinned folders, wiki pages, memory scores) and keep the system prompt
    // byte-identical across turns for cloud prompt caching and local KV-cache reuse.
    const runGoalContract = options.goalContract ?? this.sessionManager.getGoalContract();
    const runStaticHarnessBlocks = buildStaticHarnessPromptBlocks({
      cwd: this.cwd,
      goalContract: runGoalContract,
      goalWorkflowConfig: options.goalWorkflowConfig,
      icmStageContext: options.icmStageContext ?? null,
    });
    const runMemoryBlock = options.icmStageContext
      ? undefined
      : this.memoryStore?.buildContextBlock({ recordReference: true });
    const runWikiBlock = options.icmStageContext
      ? null
      : new SyntheticWiki(this.cwd).buildReadBackBlock(userMessage);

    while (hasMoreToolCalls && iteration < maxIterations) {
      iteration++;

      if (signal?.aborted) {
        log.info(`[PiAgent] Run ${requestId} stopped by user before iteration ${iteration}`);
        finalDoneReason = 'aborted';
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      // ── MID-RUN QUEUE CHECK ──────────────────────────────────────────────
      // Inject any user follow-ups queued while the run is in flight, so the
      // user can steer without waiting for the loop to finish. The wrapper
      // tells the model to keep its current task list unless the follow-up
      // actually changes the requirements.
      for (const queued of userMessageQueue.drain(this.parallelSlotId ?? 'main')) {
        log.info('[PiAgent] Injecting queued user message mid-run');
        this.sessionManager.appendMessage({
          id: crypto.randomUUID(),
          role: 'user',
          content: `[User follow-up — received mid-run]\n${queued}\n\n(Incorporate this into your current work. Only modify your task list if this changes the requirements; otherwise continue the current task list and address it at the appropriate point.)`,
          agentId,
          timestamp: Date.now(),
        });
        this.emit({ type: 'custom', requestId, data: { subType: 'queued_message_injected', message: queued } });
      }

      // ── Proactive compaction: check BEFORE building context ──────────────
      let currentTokenEstimate = this.sessionManager.buildSessionContext().messages.reduce(
        (sum, m) => sum + Math.ceil(messageCharSize(m) / CHARS_PER_TOKEN), 0,
      );
      const compactionRatio = getCompactionThreshold(
        modelInfo ? { contextLength: contextLimit, provider: modelInfo.provider } : undefined,
        assignment.modelName,
      );
      const proactiveRatio = Math.max(0.40, compactionRatio - 0.15);
      const proactiveThreshold = Math.floor(contextLimit * proactiveRatio);

      if (currentTokenEstimate > proactiveThreshold) {
        log.info(`[PiAgent] Context at ${Math.round(currentTokenEstimate / contextLimit * 100)}% — proactive compaction before iteration ${iteration}`);
        await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, undefined, proactiveRatio);
        if (signal?.aborted) {
          log.info(`[PiAgent] Run ${requestId} stopped by user during context compaction`);
          finalDoneReason = 'aborted';
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }
        currentTokenEstimate = this.sessionManager.buildSessionContext().messages.reduce(
          (sum, m) => sum + Math.ceil(messageCharSize(m) / CHARS_PER_TOKEN), 0,
        );
      }

      const currentUsage = this.sessionManager.getTokenUsage();

      // Emit iteration telemetry so the UI shows real-time (post-compaction) context usage
      this.emit({
        type: 'iteration',
        requestId,
        current: iteration,
        max: displayMaxIterations,
        contextUsage: currentUsage,
        contextLimit,
      });

      // ── Dual-model / tier routing per turn ──────────────────────────────
      let iterProviderId = providerId;
      let iterModelName = assignment.modelName;
      let iterProvider = provider;
      const iterSettings = this.providerRegistry.getSettings();
      if (agent.tierRouting?.enabled && iterSettings.dualModelEnabled) {
        const phase = this.modelManager.detectPhase(iteration - 1, lastIterToolNames, lastIterToolHadErrors);
        if (phase === 'revise') {
          consecutiveReviseCount++;
        } else if (phase !== 'review') {
          consecutiveReviseCount = 0;
        }
        const phaseModel = this.modelManager.getPhaseModel(
          agentId, agent.tierRouting, phase, consecutiveReviseCount,
        );
        if (phaseModel) {
          const phaseProvider = this.providerRegistry.getProvider(phaseModel.provider);
          if (phaseProvider?.isConfigured()) {
            iterProviderId = phaseModel.provider;
            iterModelName = phaseModel.model;
            iterProvider = phaseProvider;
          }
        }
      }
      if (iterModelName !== lastEmittedModel) {
        this.emit({
          type: 'model_change',
          requestId,
          model: iterModelName,
          provider: iterProviderId,
          previousModel: lastEmittedModel,
        });
        lastEmittedModel = iterModelName;
      }

      const ctx = this.sessionManager.buildSessionContext();
      // Preserve both cloud prompt cache and local KV-cache prefix reuse until
      // context reaches the 70% cache-break threshold (D-25). Mutating earlier
      // tool results on every local turn forces full prompt re-prefill in Ollama / llama.cpp.
      const shouldMaskNow = currentTokenEstimate >= Math.floor(contextLimit * 0.70);
      const messages = shouldMaskNow
        ? this.sessionManager.maskObservations(ctx.messages)
        : ctx.messages;
      const providerMessages: ProviderMessage[] = [];
      const thinkingOverride = iterSettings.agentThinkingOverrides?.[agent.id];
      const effectiveThinkingBudget = thinkingOverride ?? 0;
      const systemPrompt = getAgentSystemPrompt(agent, this.skillRegistry.list(), [], iterModelName, undefined, forceFullPrompt, effectiveThinkingBudget, contextLimit) +
        (offersTaskListTool(agent.id) && (agent.tools?.length ?? 0) > 0 ? '\n\n' + TASK_LIST_TOOL_PROMPT : '');
      const memoryBlock = runMemoryBlock;

      setToolSearchCatalogProvider(() => this.toolRegistry.list());
      const compactionMode = iterSettings.compactionMode ?? 'hybrid';
      const baseAgentTools = this.resolveAgentTools(agent);
      const compactTool =
        compactionMode === 'model' && isToolAllowedForAgent(agent, 'compact_context', { compactionMode }).allowed
          ? this.toolRegistry.get('compact_context')
          : undefined;
      const allAgentTools = compactTool && !baseAgentTools.some((t) => t.id === 'compact_context')
        ? [...baseAgentTools, compactTool]
        : baseAgentTools.filter((t) => t.id !== 'compact_context' || Boolean(compactTool));
      const activeGoalContract = options.goalContract ?? this.sessionManager.getGoalContract();
      const staticBlocks = activeGoalContract === runGoalContract
        ? runStaticHarnessBlocks
        : undefined;
      // Omit volatile contextUsagePct from the system prompt so the cached prefix
      // stays byte-identical across iterations (the >=90% overflow guard still protects).
      const harnessPrompt = buildHarnessPromptContext({
        cwd: this.cwd,
        sessionId: this.sessionManager.getSessionId(),
        allTools: allAgentTools,
        agent,
        planMode,
        compactionMode,
        goalContract: activeGoalContract,
        goalWorkflowConfig: options.goalWorkflowConfig,
        goalEnrichmentBlock: iteration === 1 ? options.goalEnrichmentBlock : null,
        icmStageContext: options.icmStageContext ?? null,
        precomputedStaticBlocks: staticBlocks,
      });
      const { activeTools } = harnessPrompt;

      const supplementaryBlocks: { label: string; content: string }[] = [];
      for (const content of harnessPrompt.supplementaryBlocks) {
        supplementaryBlocks.push({ label: 'harness', content });
      }
      // Project knowledge wiki read-back (FIX_PLAN E3) — snapshotted once per run
      if (runWikiBlock) {
        supplementaryBlocks.push({ label: 'wiki', content: runWikiBlock });
      }
      if (ultraworkEnabled) {
        supplementaryBlocks.push({ label: 'ultrawork', content: '<ultrawork_directive>\nYou are in ULTRAWORK mode. Non-negotiable rules:\n1. MANDATORY PLANNING: Before any implementation, analyze the full scope. Use sub-agents for research.\n2. PARALLEL EXECUTION: Fire multiple tool calls simultaneously whenever possible. Never sequential when parallel is available.\n3. ZERO SHORTCUTS: No "simplified versions", no "you can extend later", no partial implementations.\n4. EVIDENCE REQUIRED: Nothing is "done" without proof — build output, test results, or verifiable behavior.\n5. NO STOPPING EARLY: If you encounter an error, fix it. If you need clarification, ask. Never silently stop.\n6. COMPLETE OR FAIL: Either deliver 100% of the requested work, or explicitly report what blocked you and why.\n</ultrawork_directive>' });
      }
      if (gstackEnabled) {
        const tier = detectModelTier(iterModelName);
        supplementaryBlocks.push({ label: 'gstack', content: getGstackDirective(tier) });
      }

      let finalSystemPrompt = memoryBlock ? systemPrompt + '\n\n' + memoryBlock : systemPrompt;
      for (const block of supplementaryBlocks) {
        finalSystemPrompt += '\n\n' + block.content;
      }
      providerMessages.push({ role: 'system', content: finalSystemPrompt });

      for (const m of messages) {
        if (m.role === 'tool') {
          const entry: ProviderMessage = { role: 'tool', content: m.content || '', toolCallId: m.toolCallId, toolName: m.toolName };
          if (m.contentParts && m.contentParts.length > 0) entry.contentParts = m.contentParts;
          providerMessages.push(entry);
        } else {
          const entry: ProviderMessage = { role: m.role as 'user' | 'assistant' | 'system', content: m.content || '' };
          // Pasted images ride on contentParts; the provider turns them into its image format.
          if (m.contentParts && m.contentParts.length > 0) entry.contentParts = m.contentParts;
          if (m.toolCalls && m.toolCalls.length > 0) {
            entry.toolCalls = m.toolCalls.map(tc => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments }));
          }
          providerMessages.push(entry);
        }
      }

      // ── FINAL PROMPT-SIZE CLAMP (shared with Legacy/Mythos/AgentLoop) ────────
      // Threshold-based compaction above can lag the real assembled prompt: it
      // targets a ratio, not a hard cap, and cannot shrink below the most-recent
      // preserved messages. Without a final clamp the prompt can still exceed the
      // model's actual context window — on llama.cpp that forces a full KV-cache
      // re-tokenize (the multi-minute stall). This is a size clamp (LOCKED §3),
      // NOT a loop heuristic (§2), and preserves atomic tool rounds + UTF-16 surrogates.
      clampProviderMessagesToBudget(providerMessages, contextLimit, compactionMode, '[PiAgent]');

      let responseText = '';
      let toolCalls: ToolCallRef[] = [];
      let consecutiveErrors = 0;
      let doneReason: string | undefined;
      let activeStreamingExecutor: StreamingToolExecutor | undefined;

      const createStreamingExecutor = (): StreamingToolExecutor => {
        const toolCtx = {
          sessionId: this.sessionManager.getSessionId(),
          messageId: requestId,
          agentId,
          abort: signal ?? new AbortController().signal,
          cwd: this.cwd,
          pathJailOverride: this.providerRegistry.getSettings().pathJailOverride ?? false,
          unattended: options.unattended,
          contextBudgetChars: Math.max(4000, Math.floor((contextLimit - this.sessionManager.getTokenUsage()) * 2.5)),
          onDelegate: (subAgentId: string, task: string) => this.runSubAgent(subAgentId as AgentId, task, signal),
          onResumeSubAgent: (subagentId: string, followUp?: string) => this.resumeSubAgent(subagentId, followUp, signal),
        };
        const harnessCallbacks = buildHarnessToolCallbacks({
          sessionId: this.sessionManager.getSessionId(),
          cwd: this.cwd,
          planMode,
        });
        return new StreamingToolExecutor({
          signal,
          isParallelSafe: (name, tc) => {
            if (hooksEngine.hasActiveToolHooks(this.cwd)) return false;
            const normalized = this.toolRegistry.normalizeToolName(name);
            if (!isParallelSafeTool(normalized)) return false;
            const parsed = parseToolArguments(tc.function.arguments, name);
            if (!parsed.ok) return false;
            return !mightRequireInteractiveApproval({
              toolName: normalized,
              args: parsed.args,
              runMode: approvalMode ?? 'destructiveReqConfirm',
              followsToggle: this.currentRunFollowsToggle,
              agent,
              cwd: this.cwd,
              pathJailOverride: toolCtx.pathJailOverride,
              sensitivePathReason: (p) => this.toolRegistry.sensitivePathReason(p, this.cwd),
            });
          },
          execute: (tc) =>
            executeSingleToolCall({
              toolCall: tc,
              toolRegistry: this.toolRegistry,
              toolCtx,
              requestId,
              window: this.window,
              agent,
              cwd: this.cwd,
              approvalMode: approvalMode ?? 'destructiveReqConfirm',
              followsToggle: this.currentRunFollowsToggle,
              signal,
              undoManager: this.undoManager,
              compactionMode: this.providerRegistry.getSettings().compactionMode ?? 'hybrid',
              stageAllowedTools: buildStageAllowedToolSet(this.currentIcmStageContext?.allowedTools),
              ...harnessCallbacks,
              logPrefix: '[PiAgent]',
              onBeforeExecute: (normalizedId, parsedArgs) => {
                this.emit({
                  type: 'tool_call_start',
                  requestId,
                  toolCallId: tc.id,
                  toolId: normalizedId,
                  toolCall: {
                    id: tc.id,
                    toolId: normalizedId,
                    input: parsedArgs,
                    state: 'running',
                    startedAt: Date.now(),
                  },
                });
              },
            }),
        });
      };

      const callWithRetry = async (): Promise<{
        text: string;
        toolCalls: ToolCallRef[];
        usage?: TokenUsage;
        doneReason?: string;
        streamingExecutor: StreamingToolExecutor;
      }> => {
        while (true) {
          let executor = createStreamingExecutor();
          try {
            const result = await this.callProvider(
              iterProvider,
              providerMessages,
              iterModelName,
              agent,
              requestId,
              signal,
              enableWebSearch,
              activeTools,
              executor,
              () => (executor = createStreamingExecutor()),
            );
            consecutiveErrors = 0;
            return { ...result, streamingExecutor: executor };
          } catch (err: unknown) {
            executor.abort();
            await executor.finish().catch(() => {});
            // Stop cancels the request in flight; that surfaces here as an error
            // from the provider. It is not one, and must never be retried.
            if (signal?.aborted) throw err;
            const msg = describeError(err);
            const isRetryable = msg.includes('HTTP 500') || msg.includes('HTTP 503') || msg.includes('fetch failed');
            // Skip redundant outer retries when fallbackProviders are configured —
            // providerFailover already rotated keys and fallbacks across candidates.
            const hasFallbacks = (iterSettings.fallbackProviders?.length ?? 0) > 0;
            const effectiveMaxRetries = hasFallbacks ? Math.min(1, maxRetryAttempts) : maxRetryAttempts;

            if (retryEnabled && isRetryable && consecutiveErrors < effectiveMaxRetries) {
              consecutiveErrors++;
              log.warn(`[PiAgent] Retryable error (attempt ${consecutiveErrors}/${effectiveMaxRetries}) — retrying in ${retryDelayMs}ms`);
              this.emit({ type: 'error', requestId, error: `${msg} (retry ${consecutiveErrors}/${effectiveMaxRetries})` });
              await new Promise<void>(r => {
                const t = setTimeout(r, retryDelayMs);
                signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
              });
              if (signal?.aborted) {
                throw new Error('Aborted during retry');
              }
              continue;
            }
            throw err;
          }
        }
      };

      try {
        const result = await callWithRetry();
        responseText = result.text;
        toolCalls = result.toolCalls;
        doneReason = result.doneReason;
        activeStreamingExecutor = result.streamingExecutor;
        if (result.usage) {
          this.spendTracker.record(iterModelName, result.usage, iterProviderId);
          const maxSpendUsd = iterSettings.maxSessionSpendUsd ?? 0;
          if (maxSpendUsd > 0 && this.spendTracker.exceedsCap(maxSpendUsd)) {
            const spent = this.spendTracker.getSummary().costUsd;
            activeStreamingExecutor?.abort();
            await activeStreamingExecutor?.finish().catch(() => {});
            const capMsg = `Session spend cap reached ($${spent.toFixed(4)} >= $${maxSpendUsd.toFixed(2)}). Stopping run.`;
            log.warn(`[PiAgent] ${capMsg}`);
            finalDoneReason = 'error';
            this.emit({ type: 'error', requestId, error: capMsg });
            this.emit({ type: 'done', requestId, doneReason: 'error' });
            return;
          }
        }
      } catch (err: unknown) {
        if (signal?.aborted) {
          log.info(`[PiAgent] Run ${requestId} stopped by user while the model was responding`);
          finalDoneReason = 'aborted';
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }
        const msg = describeError(err);
        log.error(`[PiAgent] Provider error: ${msg}`);
        traceHadErrors = true;
        finalDoneReason = 'error';
        this.emit({ type: 'error', requestId, error: msg });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }

      // Stopped mid-response: the partial reply and any half-received tool calls
      // must not be acted on.
      if (signal?.aborted) {
        activeStreamingExecutor?.abort();
        await activeStreamingExecutor?.finish().catch(() => {});
        log.info(`[PiAgent] Run ${requestId} stopped by user while the model was responding`);
        finalDoneReason = 'aborted';
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      // Always append the assistant message when there is text OR tool calls so
      // subsequent `role: 'tool'` results are never orphaned (HTTP 400).
      if (responseText || toolCalls.length > 0) {
        // Only strip plain-text <think> blocks when thinking is disabled.
        // When budget > 0, think content is already routed to thought_delta by the provider.
        // Strip task list markup from stored message — tasks are already emitted
        // via task_update events and rendered in the dedicated task drawer.
        // Leaving them in the message content causes them to appear in the chat feed
        // and pollute the conversation context on subsequent iterations.
        const strippedText = responseText ? AgentLoop.stripControlTags(AgentLoop.stripTaskListMarkup(responseText)) : '';
        const displayText = effectiveThinkingBudget === 0 ? cleanResponseText(strippedText) : strippedText;
        if (displayText) {
          this.emit({ type: 'text', requestId, accumulated: displayText });

          if (muxPaneId) {
            muxManager.socketClient.request('pane.send_text', { pane_id: muxPaneId, text: displayText + '\r\n' }).catch(() => {});
          }
        }

        this.sessionManager.appendMessage({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: displayText,
          agentId,
          timestamp: Date.now(),
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });
      }

      if (toolCalls.length > 0) {
        if (
          !checkpointAttempted &&
          (toolCalls.some((tc) => !isParallelSafeTool(this.toolRegistry.normalizeToolName(tc.function.name))) ||
            hooksEngine.hasActiveToolHooks(this.cwd))
        ) {
          await ensurePreEditCheckpoint();
        }
        const toolResults = await this.executeToolCalls(
          toolCalls, requestId, agentId, signal, approvalMode, agent, contextLimit, traceToolCalls, planMode, activeStreamingExecutor,
        );
        lastIterToolNames = toolCalls.map(tc => tc.function.name);
        lastIterToolHadErrors = toolResults.some(r => r.hadError);
        if (lastIterToolHadErrors) traceHadErrors = true;
        hasMoreToolCalls = true;
        stallCount = 0; // tool calls = real progress; reset the stall guard
        identicalTextOnlyCount = 0; // real progress also resets the repetition guard
        lastTextOnlyResponse = '';

        if (signal?.aborted) {
          log.info(`[PiAgent] Run ${requestId} stopped by user during tool execution`);
          finalDoneReason = 'aborted';
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }

        // Definitive completion via task_complete tool — stop immediately.
        const taskCompleteResult = toolResults.find(r =>
          toolCalls.find(tc => tc.id === r.toolCallId)?.function.name === 'task_complete'
        );
        if (taskCompleteResult && taskCompleteResult.output?.includes('Task marked as complete')) {
          log.info('[PiAgent] Definitive completion detected via task_complete tool — stopping');
          triggerMemoryExtraction(responseText || taskCompleteResult.output || '');
          this._persistTasks([]);
          this.emit({ type: 'task_update', requestId, agentId, model: iterModelName, tasks: [] });
          break;
        }

        // Post-tool compaction: standard check at full context limit
        await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId);
        if (signal?.aborted) {
          log.info(`[PiAgent] Run ${requestId} stopped by user during post-tool compaction`);
          finalDoneReason = 'aborted';
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }

        // Guard-rail: if tool results pushed context past threshold, force aggressive compaction
        const postToolTokens = this.sessionManager.buildSessionContext().messages.reduce(
          (sum, m) => sum + Math.ceil(messageCharSize(m) / CHARS_PER_TOKEN), 0,
        );
        const postToolCompactionMode = this.providerRegistry.getSettings().compactionMode ?? 'hybrid';
        const guardRatio = postToolCompactionMode === 'model' ? 0.90 : compactionRatio;
        const guardThreshold = Math.floor(contextLimit * guardRatio);
        if (postToolTokens > guardThreshold) {
          log.info(`[PiAgent] Post-tool context at ${Math.round(postToolTokens / contextLimit * 100)}% — guard-rail compaction`);
          const aggressiveRatio = Math.max(0.40, compactionRatio - 0.25);
          await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, undefined, aggressiveRatio);
          if (signal?.aborted) {
            log.info(`[PiAgent] Run ${requestId} stopped by user during guard-rail compaction`);
            finalDoneReason = 'aborted';
            this.emit({ type: 'done', requestId, doneReason: 'aborted' });
            return;
          }
        }

        // Exact-match & cyclic tool-call doom-loop guard: triggers when the model
        // repeats identical tool call(s) (period 1) or cycles over already-seen
        // call/output pairs (period 2..6) without any intervening file mutation.
        // Treat successful file-writing / state-mutating `bash` commands (e.g.
        // heredocs `cat << 'EOF' > file`, `echo ... > file`, `tee`, `sed -i`,
        // inline Node/Python writes, `mv`/`cp`/`mkdir`, `git commit`) as real
        // mutations ONLY when their arguments differ from the immediately preceding
        // mutating bash turn — so distinct bash file writes reset loop trackers
        // while repeating the exact same shell command (e.g. `mkdir -p dist`) still
        // triggers doom-loop recovery and stop.
        const currentCallKeys: string[] = [];
        const currentArgsKeys: string[] = [];
        const turnMissingPaths = new Set<string>();
        for (const tc of toolCalls) {
          const res = toolResults.find((r) => r.toolCallId === tc.id);
          const argsStr = typeof tc.function.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function.arguments ?? {});
          const outStr = (res?.output ?? '').slice(0, 300);
          currentCallKeys.push(`${tc.function.name}(${argsStr})=>${outStr}`);
          currentArgsKeys.push(`${tc.function.name}(${argsStr})`);
          for (const mp of extractMissingPathsFromOutput(res?.output ?? '', this.cwd)) {
            turnMissingPaths.add(mp);
          }
        }
        currentCallKeys.sort();
        currentArgsKeys.sort();
        const iterToolSignature = currentCallKeys.join('||');
        const iterArgsSignature = currentArgsKeys.join('||');

        const hasDirectFileMutation = toolCalls.some((tc) => {
          const res = toolResults.find((r) => r.toolCallId === tc.id);
          return Boolean(res && !res.hadError && MUTATING_TOOLS.has(tc.function.name));
        });
        const hasMutatingBash = !hasDirectFileMutation && toolCalls.some((tc) => {
          const res = toolResults.find((r) => r.toolCallId === tc.id);
          if (!res || res.hadError) return false;
          if (tc.function.name !== 'bash' && tc.function.name !== 'shell_execute') return false;
          const rawArgs = tc.function.arguments;
          let cmd = '';
          if (typeof rawArgs === 'string') {
            try {
              const parsed = JSON.parse(rawArgs) as { command?: unknown };
              cmd = typeof parsed?.command === 'string' ? parsed.command : rawArgs;
            } catch {
              cmd = rawArgs;
            }
          } else if (rawArgs && typeof rawArgs === 'object') {
            const c = (rawArgs as { command?: unknown }).command;
            if (typeof c === 'string') cmd = c;
          }
          return isMutatingBashCommand(cmd);
        });

        const isDistinctBashMutation = Boolean(
          hasMutatingBash && iterArgsSignature && iterArgsSignature !== lastMutatingBashArgs,
        );
        const hasSuccessfulMutation = hasDirectFileMutation || isDistinctBashMutation;

        let doomLoopNudgedThisTurn = false;
        if (hasSuccessfulMutation) {
          if (hasDirectFileMutation) {
            lastMutatingBashArgs = '';
            lastToolIterationSignature = '';
            identicalToolSignatureCount = 0;
            lastToolArgsSignature = '';
            identicalArgsCount = 0;
            recentToolSignatures.length = 0;
            recentArgsSignatures.length = 0;
          } else {
            // Distinct mutating bash command: reset prior loop/recovery state,
            // but seed this turn as count=1 so immediately repeating the exact
            // same shell command triggers recovery on the 3rd invocation.
            lastMutatingBashArgs = iterArgsSignature;
            lastToolIterationSignature = iterToolSignature;
            identicalToolSignatureCount = 1;
            lastToolArgsSignature = iterArgsSignature;
            identicalArgsCount = 1;
            recentToolSignatures.length = 0;
            recentArgsSignatures.length = 0;
            if (iterToolSignature) recentToolSignatures.push(iterToolSignature);
            if (iterArgsSignature) recentArgsSignatures.push(iterArgsSignature);
          }
          toolLoopRecoveryCount = 0;
          recentCallKeyTurns.length = 0;
          if (!hasDirectFileMutation && currentCallKeys.length > 0) {
            recentCallKeyTurns.push(currentCallKeys);
          }
          missingPathHits.clear();
          lastToolTurnAssistantText = '';
          consecutiveIdenticalAssistantText = 0;
        } else {
          const recentSeenKeySet = new Set<string>();
          for (const turnKeys of recentCallKeyTurns) {
            for (const k of turnKeys) recentSeenKeySet.add(k);
          }
          const isExactRepeat = Boolean(iterToolSignature && iterToolSignature === lastToolIterationSignature);
          const isCyclicRepeat = Boolean(
            iterToolSignature &&
            (recentToolSignatures.includes(iterToolSignature) ||
              (currentCallKeys.length > 0 && currentCallKeys.every((k) => recentSeenKeySet.has(k)))),
          );

          if (isExactRepeat || isCyclicRepeat) {
            identicalToolSignatureCount++;
          } else {
            lastToolIterationSignature = iterToolSignature;
            identicalToolSignatureCount = 1;
          }

          if (iterToolSignature) {
            recentToolSignatures.push(iterToolSignature);
            if (recentToolSignatures.length > CYCLIC_WINDOW_SIZE) {
              recentToolSignatures.shift();
            }
          }
          if (currentCallKeys.length > 0) {
            recentCallKeyTurns.push(currentCallKeys);
            if (recentCallKeyTurns.length > CYCLIC_WINDOW_SIZE) {
              recentCallKeyTurns.shift();
            }
          }

          // Args-only repeat tracker: catches identical tool calls whose output
          // varies non-deterministically across runs (e.g. parallel `go: downloading`
          // lines, timestamps, PIDs) that would otherwise evade output-keyed detection.
          const isExactArgsRepeat = Boolean(iterArgsSignature && iterArgsSignature === lastToolArgsSignature);
          const isCyclicArgsRepeat = Boolean(iterArgsSignature && recentArgsSignatures.includes(iterArgsSignature));
          if (isExactArgsRepeat || isCyclicArgsRepeat) {
            identicalArgsCount++;
          } else {
            lastToolArgsSignature = iterArgsSignature;
            identicalArgsCount = 1;
          }
          if (iterArgsSignature) {
            recentArgsSignatures.push(iterArgsSignature);
            if (recentArgsSignatures.length > CYCLIC_WINDOW_SIZE) {
              recentArgsSignatures.shift();
            }
          }

          // Repeated nonexistent-path tracker: catches models probing the exact same
          // missing file across different tools/commands (`read_file`, `head`, `cat`, `stat`, `ls`).
          let repeatedMissingPath: string | null = null;
          let repeatedMissingHits = 0;
          for (const mp of turnMissingPaths) {
            const hits = (missingPathHits.get(mp) ?? 0) + 1;
            missingPathHits.set(mp, hits);
            if (hits >= MISSING_PATH_LOOP_THRESHOLD && hits > repeatedMissingHits) {
              repeatedMissingPath = mp;
              repeatedMissingHits = hits;
            }
          }
          if (missingPathHits.size > 60) {
            missingPathHits.clear();
          }

          const hitExactOutputLoop = identicalToolSignatureCount >= IDENTICAL_TOOL_LOOP_THRESHOLD;
          const hitArgsOnlyLoop = identicalArgsCount >= IDENTICAL_TOOL_ARGS_LOOP_THRESHOLD;
          const hitMissingPathLoop = repeatedMissingPath !== null;

          if (hitExactOutputLoop || hitArgsOnlyLoop || hitMissingPathLoop) {
            toolLoopRecoveryCount++;
            identicalToolSignatureCount = 0;
            lastToolIterationSignature = '';
            identicalArgsCount = 0;
            lastToolArgsSignature = '';
            recentToolSignatures.length = 0;
            recentArgsSignatures.length = 0;
            recentCallKeyTurns.length = 0;
            missingPathHits.clear();
            consecutiveIdenticalAssistantText = 0;
            doomLoopNudgedThisTurn = true;
            const repeatedTools = [...new Set(toolCalls.map((tc) => tc.function.name))].join(', ');
            if (toolLoopRecoveryCount > MAX_TOOL_LOOP_RECOVERIES) {
              log.warn(`[PiAgent] Tool doom loop (${repeatedTools}) persisted after ${MAX_TOOL_LOOP_RECOVERIES} recovery nudges — stopping`);
              finalDoneReason = 'doom_loop';
              const stopError = hitMissingPathLoop && !hitExactOutputLoop && !hitArgsOnlyLoop
                ? `Stopped: model repeatedly probed nonexistent path \`${repeatedMissingPath}\` without making progress.`
                : `Stopped: model repeated identical \`${repeatedTools}\` call without making progress.`;
              this.emit({
                type: 'error',
                requestId,
                error: stopError,
              });
              this.emit({
                type: 'done',
                requestId,
                doneReason: 'doom_loop',
                contextUsage: this.sessionManager.getTokenUsage(),
                contextLimit,
              });
              return;
            }
            log.warn(`[PiAgent] Tool doom loop detected (${repeatedTools}${repeatedMissingPath ? `, missing: ${repeatedMissingPath}` : ''}) — recovery nudge ${toolLoopRecoveryCount}/${MAX_TOOL_LOOP_RECOVERIES}`);
            const nudgeContent = hitMissingPathLoop && !hitExactOutputLoop && !hitArgsOnlyLoop
              ? `STOP REPEATING: \`${repeatedMissingPath}\` does not exist (checked ${repeatedMissingHits} times). Use only exact paths returned by list_dir, glob, or search_code — or if you already have what you need, present your answer directly to finish.`
              : `STOP REPEATING: \`${repeatedTools}\` was called with repeated arguments ${hitExactOutputLoop ? IDENTICAL_TOOL_LOOP_THRESHOLD : IDENTICAL_TOOL_ARGS_LOOP_THRESHOLD} times without new results. Try a different approach/path, or if you already have enough information, present your final response directly to finish.`;
            this.sessionManager.appendMessage({
              id: crypto.randomUUID(),
              role: 'user',
              content: nudgeContent,
              agentId,
              timestamp: Date.now(),
            });
          }

          // Nudge-only guard against autoregressive boilerplate text lock-in
          // (e.g. repeating the exact same status sentence 10+ turns without progress).
          const normalizedTurnText = responseText.replace(/\s+/g, ' ').trim();
          if (!doomLoopNudgedThisTurn && normalizedTurnText.length >= 20) {
            if (normalizedTurnText === lastToolTurnAssistantText) {
              consecutiveIdenticalAssistantText++;
            } else {
              lastToolTurnAssistantText = normalizedTurnText;
              consecutiveIdenticalAssistantText = 1;
            }
            if (consecutiveIdenticalAssistantText >= IDENTICAL_TOOL_TEXT_NUDGE_THRESHOLD) {
              consecutiveIdenticalAssistantText = 0;
              log.warn(`[PiAgent] Detected ${IDENTICAL_TOOL_TEXT_NUDGE_THRESHOLD} consecutive tool turns with identical boilerplate text and no progress — injecting course-correction nudge`);
              this.sessionManager.appendMessage({
                id: crypto.randomUUID(),
                role: 'user',
                content: `COURSE CORRECTION: You have repeated the exact same status message for ${IDENTICAL_TOOL_TEXT_NUDGE_THRESHOLD} turns in a row. If you still have concrete steps left, take a different action; if you already have enough information, summarize your findings and finish.`,
                agentId,
                timestamp: Date.now(),
              });
            }
          } else if (normalizedTurnText.length === 0) {
            consecutiveIdenticalAssistantText = 0;
          }
        }
      } else {
        lastIterToolNames = [];
        lastIterToolHadErrors = false;
        lastToolIterationSignature = '';
        identicalToolSignatureCount = 0;
        lastToolArgsSignature = '';
        identicalArgsCount = 0;
        lastMutatingBashArgs = '';
        recentToolSignatures.length = 0;
        recentArgsSignatures.length = 0;
        recentCallKeyTurns.length = 0;
        missingPathHits.clear();
        consecutiveIdenticalAssistantText = 0;
      }

      // ── TRUNCATION CONTINUATION ──────────────────────────────────────────────
      // When doneReason=length and tool calls were present, the model's output was
      // truncated. Inject a continuation message so the model can complete its work.
      if (toolCalls.length > 0 && doneReason === 'length') {
        truncationContinuationCount++;
        if (truncationContinuationCount < 3) {
          log.warn(`[PiAgent] Response truncated (doneReason=length) — requesting continuation (${truncationContinuationCount}/3)`);
          const truncatedToolNames = toolCalls.map(tc => tc.function.name).join(', ');
          this.sessionManager.appendMessage({
            id: crypto.randomUUID(),
            role: 'user',
            content: `Your previous response was cut off while making tool calls (${truncatedToolNames}). The tool results are included above. If any tool calls were incomplete or if you had more actions to take, continue now.`,
            agentId,
            timestamp: Date.now(),
          });
          hasMoreToolCalls = true;
        } else {
          log.warn(`[PiAgent] Truncation continuation limit reached (${truncationContinuationCount}) — stopping`);
          break;
        }
      }

      // ── TASK LIST PARSING ────────────────────────────────────────────────────
      // Parse from the RAW responseText (the stored/displayed message has task markup
      // stripped, so parsing that would always find nothing). Parse BEFORE the
      // stop/continue decision so task state is always current, and retain the last
      // non-empty list (lastTasks) for optional reference in Ralph-Loop mode.
      {
        // An update_task_list call is the model's explicit report; otherwise
        // read a <task_list> (or checkbox list) from the reply text as before.
        const toolListText = taskListTextFromToolCalls(toolCalls);
        const toolTasks = toolListText ? AgentLoop.parseTaskList(toolListText) : [];
        const tasks = toolTasks.length > 0 ? toolTasks : AgentLoop.parseTaskList(responseText);
        if (tasks.length > 0) {
          lastTasks = tasks;
          const hash = tasks.map(t => t.id + t.status).join('|');
          if (hash !== lastTaskHash) {
            lastTaskHash = hash;
            this.emit({ type: 'task_update', requestId, agentId, model: iterModelName, tasks });
            this._persistTasks(tasks);
          }
        }
      }

      // ── TOOL-CALL PATH: always continue ─────────────────────────────────────
      // When the model executed tool calls this iteration, the loop must continue
      // so the model can see the tool results and decide on the next action.
      if (toolCalls.length > 0) {
        consecutiveEmptyResponses = 0;
        continue;
      }

      // ── EXPLICIT CONTROL SIGNALS ─────────────────────────────────────────────
      const signals = AgentLoop.detectControlSignals(responseText);
      if (signals.askUser) {
        log.info('[PiAgent] <ask_user> signal — yielding to user for input');
        triggerMemoryExtraction(responseText);
        finalDoneReason = 'awaiting_user';
        this.emit({
          type: 'done',
          requestId,
          doneReason: 'awaiting_user',
          question: signals.askUser,
          contextUsage: this.sessionManager.getTokenUsage(),
          contextLimit,
        });
        return;
      }
      if (signals.done) {
        log.info('[PiAgent] <promise>DONE</promise> — task complete, stopping');
        triggerMemoryExtraction(responseText);
        break;
      }

      const normalizedText = responseText.trim();
      const hasIncompleteTasks = lastTasks.some((t) => t.status !== 'completed');

      // In normal mode (!ralphLoop) or Plan Mode, trust the model to decide when a
      // task is done: any non-empty text-only response (no tool calls) stops cleanly
      // without injecting continuation nudges (even if an earlier task list or prose
      // checklist had unchecked items). Only empty replies or explicit Ralph-Loop
      // mode continue automatically.
      if (normalizedText.length > 0) {
        consecutiveEmptyResponses = 0;
        if (planMode || !ralphLoop) {
          log.info(
            planMode
              ? '[PiAgent] Plan Mode text-only response — stopping cleanly'
              : '[PiAgent] Text-only response in normal mode — stopping cleanly',
          );
          triggerMemoryExtraction(responseText);
          break;
        }
      } else {
        consecutiveEmptyResponses++;
        if (consecutiveEmptyResponses > MAX_CONSECUTIVE_EMPTY_RESPONSES) {
          log.warn(`[PiAgent] Stopped after ${consecutiveEmptyResponses} consecutive empty responses`);
          traceHadErrors = true;
          finalDoneReason = 'error';
          this.emit({
            type: 'error',
            requestId,
            error: `Stopped after ${consecutiveEmptyResponses} consecutive empty responses from the model.`,
          });
          this.emit({
            type: 'done',
            requestId,
            doneReason: 'error',
            contextUsage: this.sessionManager.getTokenUsage(),
            contextLimit,
          });
          return;
        }
      }

      // ── REPETITION GUARD: 3 consecutive IDENTICAL text-only responses → stop ──
      // Exact-match only. A model that outputs the same text three turns in a row
      // is looping, not working.
      if (normalizedText.length > 0 && normalizedText === lastTextOnlyResponse) {
        identicalTextOnlyCount++;
      } else {
        identicalTextOnlyCount = 1;
        lastTextOnlyResponse = normalizedText;
      }
      if (normalizedText.length > 0 && identicalTextOnlyCount >= IDENTICAL_TEXT_STOP_THRESHOLD) {
        log.warn(`[PiAgent] Repetition guard: ${identicalTextOnlyCount} consecutive identical text-only responses — stopping`);
        this.emit({ type: 'error', requestId, error: `Stopped: the model repeated the same text-only response ${IDENTICAL_TEXT_STOP_THRESHOLD} times in a row.` });
        break;
      }

      // ── CONTINUATION NUDGE (Ralph-Loop or empty reply recovery) ──────────────
      stallCount++;
      if (stallCount > STALLED_LOOP_THRESHOLD) {
        log.warn(`[PiAgent] Stall guard: ${stallCount} consecutive no-progress iterations — stopping`);
        break;
      }
      if (ralphLoop) {
        ralphIteration++;
        if (ralphIteration > ralphMaxIterations) {
          log.warn(`[PiAgent] Ralph-Loop max iterations (${ralphMaxLabel}) reached`);
          break;
        }
      }

      // Re-inject the task list ONLY in Ralph-Loop when there are incomplete tasks remaining.
      const taskListBlock = ralphLoop && hasIncompleteTasks
        ? '\n\nCurrent task list (for reference):\n' +
          lastTasks.map(t => {
            const mark = t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '→' : ' ';
            return `- [${mark}] ${t.content}`;
          }).join('\n')
        : '';
      const ralphPrefix = ralphLoop ? `[Ralph-Loop ${ralphIteration}/${ralphMaxLabel}] ` : '';
      const nudgeBody = normalizedText.length === 0
        ? 'Your last response was empty. Please reply with your next tool call or final answer.'
        : 'If there are remaining steps, continue with the next one. If the task is already complete, reply with <promise>DONE</promise> to finish. If you need user input or a decision first, emit <ask_user>your question</ask_user>.';
      this.sessionManager.appendMessage({
        id: crypto.randomUUID(),
        role: 'user',
        content: `${ralphPrefix}${nudgeBody}${taskListBlock}`,
        agentId,
        timestamp: Date.now(),
      });
      if (ralphLoop) {
        this.emit({ type: 'text', requestId, accumulated: `\n\n---\n🔄 Ralph-Loop: iteration ${ralphIteration}/${ralphMaxLabel} — continuing...\n---\n\n` });
      }
      hasMoreToolCalls = true;

      triggerMemoryExtraction(responseText);
    }

    if (iteration >= maxIterations) {
      log.warn(`[PiAgent] Hit maxIterations (${maxIterations}) — stopping`);
    }

    const postRunGoal = options.goalContract ?? this.sessionManager.getGoalContract();
    if (postRunGoal && !planMode && !signal?.aborted) {
      const latestAssistant = [...this.sessionManager.buildSessionContext().messages]
        .reverse()
        .find((m) => m.role === 'assistant')?.content ?? '';
      await runSharedGoalVerificationGate({
        cwd: this.cwd,
        requestId,
        contract: postRunGoal,
        config: options.goalWorkflowConfig,
        assistantSummary: latestAssistant,
        sessionManager: this.sessionManager,
        providerRegistry: this.providerRegistry,
        authorProvider: providerId,
        authorModel: lastEmittedModel,
        signal,
        runAuthorTurn: async (remediationPrompt) => {
          await ensurePreEditCheckpoint();
          const res = await this.runAuditRemediationTurn({
            requestId,
            agentId,
            agent,
            authorProvider: provider,
            authorModel: lastEmittedModel,
            remediationPrompt,
            approvalMode,
            contextLimit,
            enableWebSearch,
            forceFullPrompt,
            traceToolCalls,
            icmStageContext: options.icmStageContext ?? null,
            signal,
          });
          return res.text;
        },
        emit: (ev) => this.emit(ev),
        logPrefix: '[PiAgent]',
      });
    }

    if (autoAudit && !planMode && !signal?.aborted) {
      await ensurePreEditCheckpoint();
      await this.runPostTurnAutoAudit({
        requestId,
        agentId,
        agent,
        authorProviderId: providerId,
        authorModel: lastEmittedModel,
        authorProvider: provider,
        baselineTreeHash: auditBaselineTreeHash,
        approvalMode,
        contextLimit,
        enableWebSearch,
        forceFullPrompt,
        traceToolCalls,
        icmStageContext: options.icmStageContext ?? null,
        signal,
      });
    }

    if (!signal?.aborted) {
      await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId);
    }

    if (signal?.aborted) {
      finalDoneReason = 'aborted';
    }
    this.emit({
      type: 'done',
      requestId,
      doneReason: signal?.aborted ? 'aborted' : 'stop',
      contextUsage: this.sessionManager.getTokenUsage(),
      contextLimit,
    });
    } finally {
      this.currentIcmStageContext = null;
      if (muxPaneId) {
        muxManager.socketClient.request('pane.report_agent', {
          pane_id: muxPaneId,
          source: 'vibe',
          agent: 'PiAgent',
          state: 'idle',
        }).catch(() => {});
      }
      if (this.undoManager) {
        this.undoManager.finalizeTurn();
      }
      if (this.passiveOptimizer) {
        this.passiveOptimizer.recordTrace({
          sessionId: this.sessionManager.getSessionId(),
          agentId,
          model: lastEmittedModel,
          startedAt: runStartedAt,
          completedAt: Date.now(),
          doneReason: finalDoneReason,
          iterations: iteration,
          toolCalls: traceToolCalls,
          estimatedTokens: this.sessionManager.getTokenUsage(),
          hadErrors: traceHadErrors,
          aborted: finalDoneReason === 'aborted' || Boolean(signal?.aborted),
        }).catch((err: unknown) => {
          log.warn('[PiAgent] Failed to record passive trace:', err);
        });
      }
      unregisterCompactionSession(sessionId, this.sessionManager);
      await runLifecycleHook('Stop', { cwd: this.cwd, sessionId, agentId });
    }
  }

  async forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void> {
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });
    await compactor.forceCompact(requestId, contextLimit, signal, agentId);
  }

  private emit(event: OrchestratorStreamEvent, alreadyRedacted = false): void {
    const safeEvent = alreadyRedacted ? event : redactStreamEvent(event);
    if (this.onEvent) {
      this.onEvent(safeEvent);
      return;
    }
    if (this.window && !this.window.isDestroyed()) {
      try {
        this.window.webContents.send('orchestrator:stream', safeEvent);
      } catch (_err: unknown) {
        // Window may have been destroyed concurrently
      }
    }
  }

  // Sub-agent delegation: spawn an AgentLoop in an isolated in-memory session and
  // return the last 3 assistant messages. Mirrors AgentLoop.runSubAgent() so that
  // orchestrator agents (sisyphus, atlas) can use the delegate tool in Pi engine.
  async runSubAgent(subAgentId: AgentId, task: string, signal?: AbortSignal): Promise<string> {
    const parentSessionId = this.sessionManager.getSessionId();
    const record = subagentStore.createRun({
      parentSessionId,
      agentId: subAgentId,
      task,
      cwd: this.cwd,
    });
    const subSession = SessionManager.inMemory();
    const parentCtx = this.sessionManager.buildSessionContext();
    const contextParts: string[] = [];
    const summaryMsg = parentCtx.messages.find(m => m.role === 'system' && m.content?.includes('[Conversation Summary'));
    if (summaryMsg?.content) contextParts.push(summaryMsg.content);
    const recentMsgs = parentCtx.messages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-10);
    if (recentMsgs.length > 0) {
      contextParts.push('Recent conversation:\n' + recentMsgs.map(m => `[${m.role}]: ${(m.content ?? '').slice(0, 2000)}`).join('\n---\n'));
    }
    const contextBlock = contextParts.join('\n\n');
    if (contextBlock) {
      subSession.appendMessage({ id: crypto.randomUUID().slice(0, 8), role: 'system', content: '<parent_context>\n' + contextBlock + '\n</parent_context>', agentId: subAgentId, timestamp: Date.now() });
    }
    const subSessionId = subSession.getSessionId();
    const parentNested = isNestedEngineSession(parentSessionId);
    registerCompactionSession(subSessionId, subSession, (ev) => this.emit(ev));
    if (parentNested) enterNestedEngineSession(subSessionId);
    let runErr: unknown = null;
    try {
      const subLoop = new AgentLoop({ window: this.window, toolRegistry: this.toolRegistry, sessionManager: subSession, modelManager: this.modelManager, providerRegistry: this.providerRegistry, skillRegistry: this.skillRegistry, templateRegistry: this.templateRegistry, cwd: this.cwd, memoryStore: this.memoryStore ?? undefined, parallelSlotId: this.parallelSlotId, onEvent: this.onEvent });
      // A sub-agent must not bypass the user's approval setting: with approval on,
      // its bash/write/edit calls show the same card and wait for an answer.
      const liveMode = currentApprovalMode(this.currentApprovalMode, this.currentRunFollowsToggle);
      await subLoop.run({
        requestId: crypto.randomUUID().slice(0, 8),
        agentId: subAgentId,
        userMessage: task,
        signal,
        autoApprove: liveMode === 'autoApproveAll',
        approvalMode: liveMode,
        approvalFollowsToggle: this.currentRunFollowsToggle,
        unattended: this.currentUnattended,
      });
    } catch (err: unknown) {
      runErr = err;
    } finally {
      if (parentNested) leaveNestedEngineSession(subSessionId);
      unregisterCompactionSession(subSessionId, subSession);
      clearCacheClock(subSessionId);
    }
    const subCtx = subSession.buildSessionContext();
    const persistedMsgs = subCtx.messages.map((m) => ({
      role: m.role as 'system' | 'user' | 'assistant' | 'tool',
      content: m.content ?? '',
      timestamp: m.timestamp ?? Date.now(),
    }));
    if (runErr || signal?.aborted) {
      const errMsg = runErr instanceof Error ? runErr.message : signal?.aborted ? 'Aborted by user' : String(runErr);
      subagentStore.failRun(record.id, errMsg, Boolean(signal?.aborted), persistedMsgs);
      if (runErr) throw runErr;
      return `[Sub-agent ${record.id} interrupted — resume with resume_subagent("${record.id}")]`;
    }
    const assistantMsgs = subCtx.messages.filter(m => m.role === 'assistant' && m.content?.trim()).slice(-3);
    const summary = assistantMsgs.map(m => m.content).join('\n\n---\n\n') || '[Sub-agent produced no output]';
    subagentStore.completeRun(record.id, summary, persistedMsgs);
    return `${summary}\n\n[subagent_id: ${record.id}]`;
  }

  async resumeSubAgent(subagentId: string, followUp?: string, signal?: AbortSignal): Promise<string> {
    const record = subagentStore.getRun(subagentId);
    if (!record) {
      throw new Error(`Sub-agent session "${subagentId}" not found.`);
    }
    const subSession = SessionManager.inMemory();
    for (const m of record.messages) {
      subSession.appendMessage({
        id: crypto.randomUUID().slice(0, 8),
        role: m.role,
        content: m.content,
        agentId: record.agentId as AgentId,
        timestamp: m.timestamp,
      });
    }
    const resumePrompt =
      followUp ||
      'Continue from where you left off and complete the remaining work for the original task.';
    subagentStore.updateMessages(record.id, record.messages, { status: 'running', error: undefined });

    const subSessionId = subSession.getSessionId();
    const parentNested = isNestedEngineSession(this.sessionManager.getSessionId());
    registerCompactionSession(subSessionId, subSession, (ev) => this.emit(ev));
    if (parentNested) enterNestedEngineSession(subSessionId);
    let runErr: unknown = null;
    try {
      const subLoop = new AgentLoop({ window: this.window, toolRegistry: this.toolRegistry, sessionManager: subSession, modelManager: this.modelManager, providerRegistry: this.providerRegistry, skillRegistry: this.skillRegistry, templateRegistry: this.templateRegistry, cwd: record.cwd || this.cwd, memoryStore: this.memoryStore ?? undefined, parallelSlotId: this.parallelSlotId, onEvent: this.onEvent });
      const liveMode = currentApprovalMode(this.currentApprovalMode, this.currentRunFollowsToggle);
      await subLoop.run({
        requestId: crypto.randomUUID().slice(0, 8),
        agentId: record.agentId as AgentId,
        userMessage: resumePrompt,
        signal,
        autoApprove: liveMode === 'autoApproveAll',
        approvalMode: liveMode,
        approvalFollowsToggle: this.currentRunFollowsToggle,
        unattended: this.currentUnattended,
      });
    } catch (err: unknown) {
      runErr = err;
    } finally {
      if (parentNested) leaveNestedEngineSession(subSessionId);
      unregisterCompactionSession(subSessionId, subSession);
      clearCacheClock(subSessionId);
    }
    const subCtx = subSession.buildSessionContext();
    const persistedMsgs = subCtx.messages.map((m) => ({
      role: m.role as 'system' | 'user' | 'assistant' | 'tool',
      content: m.content ?? '',
      timestamp: m.timestamp ?? Date.now(),
    }));
    if (runErr || signal?.aborted) {
      const errMsg = runErr instanceof Error ? runErr.message : signal?.aborted ? 'Aborted by user' : String(runErr);
      subagentStore.failRun(record.id, errMsg, Boolean(signal?.aborted), persistedMsgs);
      if (runErr) throw runErr;
      return `[Sub-agent ${record.id} interrupted again]`;
    }
    const assistantMsgs = subCtx.messages.filter(m => m.role === 'assistant' && m.content?.trim()).slice(-3);
    const summary = assistantMsgs.map(m => m.content).join('\n\n---\n\n') || '[Resumed sub-agent produced no output]';
    subagentStore.completeRun(record.id, summary, persistedMsgs);
    return `${summary}\n\n[subagent_id: ${record.id}]`;
  }

  private resolveAgentTools(agent: AgentDefinition): ToolDefinition[] {
    const seen = new Set<string>();
    const resolved: ToolDefinition[] = [];
    for (const toolId of agent.tools ?? []) {
      const tool = this.toolRegistry.get(toolId);
      if (tool && !seen.has(tool.id)) {
        seen.add(tool.id);
        resolved.push(tool);
      }
    }

    // update_task_list: lets the model report its task list from a tool call —
    // with native tool calling it often sends no reply text to carry <task_list>.
    if (resolved.length > 0 && offersTaskListTool(agent.id) && !seen.has(UPDATE_TASK_LIST_TOOL_ID)) {
      const tlTool = this.toolRegistry.get(UPDATE_TASK_LIST_TOOL_ID);
      if (tlTool) {
        seen.add(tlTool.id);
        resolved.push(tlTool);
      }
    }

    // Ensure tool_search is present whenever tools will be deferred.
    if (resolved.length > DEFERRED_TOOL_THRESHOLD && !seen.has('tool_search')) {
      const searchTool = this.toolRegistry.get('tool_search');
      if (searchTool) {
        seen.add(searchTool.id);
        resolved.push(searchTool);
      }
    }

    return resolved;
  }

  private async callProvider(
    provider: import('../providers/types').AIProvider,
    messages: ProviderMessage[],
    model: string,
    agent: AgentDefinition,
    requestId: string,
    signal?: AbortSignal,
    enableWebSearch?: boolean,
    activeTools?: ToolDefinition[],
    streamingExecutor?: StreamingToolExecutor,
    replaceExecutor?: () => StreamingToolExecutor,
  ): Promise<{ text: string; toolCalls: ToolCallRef[]; usage?: TokenUsage; thoughts?: string; doneReason?: string }> {
    const toolParamsToSchema = (params: ToolParameter[]): JsonSchemaObject => {
      const props: Record<string, JsonSchemaProperty> = {};
      const required: string[] = [];
      for (const p of params) {
        // Vibe's 'string[]' is not a JSON Schema type — every backend rejects it.
        props[p.name] = toolParameterSchema(p.type, p.description);
        if (p.required) required.push(p.name);
      }
      return { type: 'object', properties: props, required };
    };

    const toolsForRequest = activeTools ?? this.resolveAgentTools(agent);
    const unifiedTools: UnifiedToolDef[] = toolsForRequest.map((tool) => ({
      name: tool.id,
      description: tool.description,
      parameters: toolParamsToSchema(tool.parameters),
    }));

    const settings = this.providerRegistry.getSettings();
    const modelInfo = this.modelManager.getModel(model);

    let responseText = '';
    const toolCalls: ToolCallRef[] = [];
    let usage: TokenUsage | undefined;
    let accumulatedThoughts = '';
    let doneReason: string | undefined;

    const thinkingOverride = settings.agentThinkingOverrides?.[agent.id];
    const effectiveThinkingBudget = thinkingOverride !== undefined ? thinkingOverride : 0;

    const requestObj: ProviderRequest = {
      model,
      messages,
      tools: unifiedTools.length > 0 ? unifiedTools : undefined,
      temperature: settings.temperatureOverride ?? agent.temperature,
      maxTokens: settings.maxTokensOverride ?? agent.maxTokens ?? (
        messages.some(m => m.content?.includes('```') || m.content?.includes('implement') || m.content?.includes('write code'))
          ? 8192 : 4096
      ),
      contextLength: resolveEffectiveContextLimit({ modelInfo, providerId: provider.id, settings }),
      signal,
    };

    if (effectiveThinkingBudget > 0) {
      requestObj.enableThinking = true;
      requestObj.thinkingBudget = effectiveThinkingBudget;
    }

    if (enableWebSearch) {
      requestObj.enableWebSearch = enableWebSearch;
    }

    if (unifiedTools.length > 0 && settings.temperatureOverride === undefined) {
      const toolCallMaxTemp = 0.3;
      if ((requestObj.temperature as number ?? 1) > toolCallMaxTemp) {
        requestObj.temperature = toolCallMaxTemp;
      }
    }

    if (settings.reasoningFormat) {
      requestObj.reasoningFormat = settings.reasoningFormat;
    }
    if (settings.prefillKvCache && !requestObj.enableThinking) {
      requestObj.prefillKvCache = settings.prefillKvCache;
    }
    if (settings.stripThinkingFromHistory) {
      requestObj.stripThinkingFromHistory = settings.stripThinkingFromHistory;
      requestObj.messages = SessionManager.stripThinkingFromMessages(requestObj.messages);
    }

    log.info(`[PiAgent] Request: enableThinking=${requestObj.enableThinking}, thinkingBudget=${requestObj.thinkingBudget}, model=${requestObj.model}`);

    if (signal?.aborted) {
      return { text: '', toolCalls: [], usage: undefined, thoughts: '', doneReason: 'aborted' };
    }

    const gpuPermit = await localInferenceScheduler.acquire({
      slotId: this.parallelSlotId ?? this.sessionManager.getSessionId(),
      provider: provider.id,
      model,
      endpointKey: resolveLocalEndpointKey(provider.id, model, settings),
      singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
      maxLocalParallelSlots: settings.ollamaParallelSlots,
      maxLoadedModels:
        settings.ollamaMaxLoadedModels ??
        (settings as { maxLoadedModels?: number }).maxLoadedModels,
      signal,
    });

    let streamStartMs = 0;
    let firstOutputMs: number | null = null;
    let textRedactor = new StreamDeltaRedactor();
    let thoughtRedactor = new StreamDeltaRedactor();
    const flushStreamRedactors = (): void => {
      const flushedThought = thoughtRedactor.flush();
      if (flushedThought) {
        this.emit({ type: 'thought_delta', requestId, delta: flushedThought }, true);
      }
      const flushedText = textRedactor.flush();
      if (flushedText) {
        this.emit({ type: 'text', requestId, delta: flushedText }, true);
      }
    };
    let effectiveProviderId: ProviderId = provider.id;
    let effectiveModel = model;
    const sessionId = this.sessionManager.getSessionId();
    bumpContextGeneration(sessionId);
    try {
      // Never start a model generation while an interactive approval modal is awaiting user input.
      // Checked after permit acquisition (at stream admission) so approvals opened while queued
      // still pause stream start, and inside try/finally so abort always releases the permit.
      await waitForNoPendingApprovals(signal);
      if (signal?.aborted) {
        return { text: '', toolCalls: [], usage: undefined, thoughts: '', doneReason: 'aborted' };
      }

      let firstAttempt = true;
      await providerFailover.executeWithFailover({
        primary: { provider: provider.id, model },
        primaryProvider: provider,
        registry: this.providerRegistry,
        onFallback: (notice) => {
          this.emit({ type: 'text', requestId, accumulated: '' });
          this.emit({ type: 'thought_delta', requestId, accumulated: '' });
          this.emit({
            type: 'provider_fallback',
            requestId,
            ...notice,
          });
        },
        run: async ({ provider: activeProv, providerId: activePid, model: activeMod }) => {
          // A failed stream may have queued tool calls or aborted its executor.
          // Drain only started reads and discard queued writes before fallback.
          if (!firstAttempt && streamingExecutor && replaceExecutor) {
            streamingExecutor.abort();
            await streamingExecutor.finish().catch(() => {});
            signal?.throwIfAborted();
            streamingExecutor = replaceExecutor();
          }
          firstAttempt = false;
          textRedactor = new StreamDeltaRedactor();
          thoughtRedactor = new StreamDeltaRedactor();
          responseText = '';
          accumulatedThoughts = '';
          toolCalls.length = 0;
          usage = undefined;
          doneReason = undefined;
          firstOutputMs = null;
          effectiveProviderId = activePid;
          effectiveModel = activeMod;
          streamStartMs = Date.now();
          const attemptReq = activeMod === requestObj.model ? requestObj : { ...requestObj, model: activeMod };
          for await (const chunk of activeProv.stream(attemptReq)) {
            if (signal?.aborted) {
              streamingExecutor?.abort();
              break;
            }

            if (chunk.type === 'text') {
              if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
              responseText += chunk.text;
              const safeDelta = textRedactor.push(chunk.text);
              if (safeDelta) {
                this.emit({ type: 'text', requestId, delta: safeDelta }, true);
              }
            } else if (chunk.type === 'thinking') {
              if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
              accumulatedThoughts += chunk.text;
              const safeThought = thoughtRedactor.push(chunk.text);
              if (safeThought) {
                this.emit({ type: 'thought_delta', requestId, delta: safeThought }, true);
              }
            } else if (chunk.type === 'citations') {
              this.emit({ type: 'citations', requestId, citations: chunk.citations });
            } else if (chunk.type === 'tool_calls') {
              if (firstOutputMs === null) firstOutputMs = Date.now();
              const newCalls = chunk.toolCalls.map(tc => ({
                id: tc.id,
                function: { name: tc.name, arguments: tc.arguments as Record<string, unknown> },
              }));
              toolCalls.push(...newCalls);
              if (streamingExecutor) {
                for (const tc of newCalls) {
                  streamingExecutor.enqueue(tc);
                }
              }
            } else if (chunk.type === 'done') {
              flushStreamRedactors();
              if (chunk.usage) {
                usage = { ...chunk.usage };
              }
              // Capture doneReason for truncation detection.
              // CRITICAL: do NOT return early here. LlamaCppProvider sets doneReason
              // ('stop') on EVERY response, and an early return skips the text-based
              // tool-call extraction below — which silently disabled ALL tool calling
              // on the llamacpp provider (the model's XML tool calls were treated as
              // plain text, so the loop nudged/stalled instead of executing tools).
              if (chunk.doneReason) {
                doneReason = chunk.doneReason;
              }
            } else if (chunk.type === 'error') {
              flushStreamRedactors();
              streamingExecutor?.abort();
              throw new Error(chunk.error || 'Provider stream error');
            }
          }
        },
      });
    } catch (err) {
      streamingExecutor?.abort();
      throw err;
    } finally {
      try {
        flushStreamRedactors();
      } finally {
        gpuPermit.release();
      }
    }

    if (!signal?.aborted && streamStartMs > 0) {
      const clock = recordCacheEvent(sessionId, {
        providerId: effectiveProviderId,
        model: effectiveModel,
        cacheReadTokens: usage?.cacheReadTokens,
        inputTokens: usage?.promptTokens,
      });
      this.emit({
        type: 'cache_clock',
        requestId,
        sessionId: clock.sessionId,
        status: clock.status,
        providerId: clock.providerId,
        model: clock.model,
        expiresAt: clock.expiresAt,
        remainingMs: clock.remainingMs,
        cacheReadTokens: clock.cacheReadTokens,
      });
      const idleSec = this.providerRegistry.getSettings()?.idleCompactAfterSeconds ?? 0;
      if (idleSec > 0) {
        scheduleIdleCompaction(sessionId, idleSec, () => {
          this.emit({
            type: 'custom',
            requestId,
            data: { subType: 'idle_cache_cold_compact_ready', sessionId },
          });
        });
      }
      const throughput = computeThroughputSample({
        usage,
        streamStartMs,
        firstOutputMs,
        streamEndMs: Date.now(),
        outputChars: responseText.length + accumulatedThoughts.length,
        model: effectiveModel,
      });
      if (throughput) {
        this.emit({
          type: 'custom',
          requestId,
          data: { subType: 'throughput', ...throughput },
        });
      }
    }

    if (toolCalls.length === 0 && responseText.length > 0) {
      const stageAllow = buildStageAllowedToolSet(this.currentIcmStageContext?.allowedTools);
      const validToolNames = stageAllow
        ? this.toolRegistry.listIds().filter((id) => stageAllow.has(id))
        : this.toolRegistry.listIds();
      const extracted = AgentLoop.extractToolCallsFromText(responseText, validToolNames);
      if (extracted.length > 0) {
        log.info(`[PiAgent] Extracted ${extracted.length} tool call(s) from text`);
        toolCalls.push(...extracted);
        if (streamingExecutor) {
          for (const tc of extracted) {
            streamingExecutor.enqueue(tc);
          }
        }
      }
    }

    return { text: responseText, toolCalls, usage, thoughts: accumulatedThoughts, doneReason };
  }

  private async executeToolCalls(
    toolCalls: ToolCallRef[],
    requestId: string,
    agentId: AgentId,
    signal?: AbortSignal,
    approvalMode?: ApprovalMode,
    agent?: AgentDefinition,
    contextLimit = DEFAULT_LOCAL_CONTEXT_LIMIT,
    traceToolCalls?: PassiveToolCall[],
    planMode = false,
    streamingExecutor?: StreamingToolExecutor,
  ): Promise<Array<{ toolCallId: string; output: string; terminate: boolean; hadError?: boolean }>> {
    const results: Array<{ toolCallId: string; output: string; terminate: boolean; hadError?: boolean }> = [];
    const toolCtx = {
      sessionId: this.sessionManager.getSessionId(),
      messageId: requestId,
      agentId,
      abort: signal ?? new AbortController().signal,
      cwd: this.cwd,
      pathJailOverride: this.providerRegistry.getSettings().pathJailOverride ?? false,
      unattended: this.currentUnattended,
      // Remaining context (chars) so budget-aware tools (read_file) can fit output.
      contextBudgetChars: Math.max(0, Math.floor((contextLimit - this.sessionManager.getTokenUsage()) * 2.5)),
      onDelegate: (subAgentId: string, task: string) => this.runSubAgent(subAgentId as AgentId, task, signal),
      onResumeSubAgent: (subagentId: string, followUp?: string) => this.resumeSubAgent(subagentId, followUp, signal),
    };

    const harnessCallbacks = buildHarnessToolCallbacks({
      sessionId: this.sessionManager.getSessionId(),
      cwd: this.cwd,
      planMode,
    });

    const stageAllowedTools = buildStageAllowedToolSet(this.currentIcmStageContext?.allowedTools);
    const outcomes = streamingExecutor
      ? await streamingExecutor.finish()
      : await executeToolCallBatch({
          toolCalls,
          buildOptions: (tc) => ({
            toolRegistry: this.toolRegistry,
            toolCtx,
            requestId,
            window: this.window,
            agent,
            cwd: this.cwd,
            approvalMode: approvalMode ?? 'destructiveReqConfirm',
            followsToggle: this.currentRunFollowsToggle,
            signal,
            undoManager: this.undoManager,
            compactionMode: this.providerRegistry.getSettings().compactionMode ?? 'hybrid',
            stageAllowedTools,
            ...harnessCallbacks,
            logPrefix: '[PiAgent]',
            onBeforeExecute: (normalizedId, parsedArgs) => {
              this.emit({
                type: 'tool_call_start',
                requestId,
                toolCallId: tc.id,
                toolId: normalizedId,
                toolCall: {
                  id: tc.id,
                  toolId: normalizedId,
                  input: parsedArgs,
                  state: 'running',
                  startedAt: Date.now(),
                },
              });
            },
          }),
        });

    const outcomeById = new Map<string, (typeof outcomes)[number]>();
    for (let i = 0; i < outcomes.length; i++) {
      const id = outcomes[i].toolCallId ?? toolCalls[i]?.id;
      if (id) outcomeById.set(id, outcomes[i]);
    }

    for (const tc of toolCalls) {
      const outcome = outcomeById.get(tc.id);
      if (!outcome) {
        const abortedOutput = 'Aborted by user.';
        this.sessionManager.appendToolResult(tc.id, abortedOutput);
        results.push({ toolCallId: tc.id, output: abortedOutput, terminate: false, hadError: true });
        this.emit({
          type: 'tool_call_end',
          requestId,
          toolCallId: tc.id,
          result: { output: abortedOutput, error: 'Aborted' },
        });
        continue;
      }
      const { normalizedId, result, denied, durationMs, startedAt } = outcome;
      const terminate = result.terminate ?? false;
      const hadError = result.success === false || Boolean(result.error);
      const isExecuted =
        !denied &&
        result.error !== 'MalformedArgs' &&
        result.error !== 'MissingArgs' &&
        result.error !== 'ToolNotFound';
      const cappedOutput = isExecuted
        ? capToolOutput(result.output ?? '', contextLimit, this.sessionManager.getTokenUsage())
        : (result.output ?? '');

      this.sessionManager.appendToolResult(tc.id, cappedOutput, result.metadata);
      results.push({ toolCallId: tc.id, output: cappedOutput, terminate, hadError });

      if (isExecuted) {
        traceToolCalls?.push({
          tool: normalizedId,
          timestamp: startedAt,
          durationMs,
          success: !hadError,
          outputPreview: (result.output ?? '').slice(0, 200),
        });
      }

      this.emit({
        type: 'tool_call_end',
        requestId,
        toolCallId: tc.id,
        result: { output: result.output, error: result.error },
      });
    }

    return results;
  }

  /** Approval mode of the run in progress — sub-agents inherit it. */
  private currentApprovalMode: ApprovalMode = 'autoApproveAll';
  /** The run's mode came from the chat toggle, so the toggle is re-read live. */
  private currentRunFollowsToggle = false;
  private currentUnattended = false;
  private currentIcmStageContext: import('../icm-types').IcmStageRunContext | null = null;

  private async runPostTurnAutoAudit(params: {
    requestId: string;
    agentId: AgentId;
    agent: AgentDefinition;
    authorProviderId: ProviderId;
    authorModel: string;
    authorProvider: import('../providers/types').AIProvider;
    baselineTreeHash?: string;
    approvalMode: ApprovalMode;
    contextLimit: number;
    enableWebSearch: boolean;
    forceFullPrompt: boolean;
    traceToolCalls: PassiveToolCall[];
    icmStageContext?: import('../icm-types').IcmStageRunContext | null;
    signal?: AbortSignal;
  }): Promise<void> {
    const {
      requestId,
      agentId,
      agent,
      authorProviderId,
      authorModel,
      authorProvider,
      baselineTreeHash,
      approvalMode,
      contextLimit,
      enableWebSearch,
      forceFullPrompt,
      traceToolCalls,
      icmStageContext,
      signal,
    } = params;

    await runSharedPostTurnAudit({
      cwd: this.cwd,
      baselineTreeHash,
      requestId,
      providerRegistry: this.providerRegistry,
      modelManager: this.modelManager,
      authorProvider: authorProviderId,
      authorModel,
      signal,
      runAuthorTurn: async (remediationPrompt) => {
        const res = await this.runAuditRemediationTurn({
          requestId,
          agentId,
          agent,
          authorProvider,
          authorModel,
          remediationPrompt,
          approvalMode,
          contextLimit,
          enableWebSearch,
          forceFullPrompt,
          traceToolCalls,
          icmStageContext,
          signal,
        });
        return res.text;
      },
      emit: (ev) => this.emit(ev),
      logPrefix: '[PiAgent]',
    });
  }

  private async runAuditRemediationTurn(params: {
    requestId: string;
    agentId: AgentId;
    agent: AgentDefinition;
    authorProvider: import('../providers/types').AIProvider;
    authorModel: string;
    remediationPrompt: string;
    approvalMode: ApprovalMode;
    contextLimit: number;
    enableWebSearch: boolean;
    forceFullPrompt: boolean;
    traceToolCalls: PassiveToolCall[];
    icmStageContext?: import('../icm-types').IcmStageRunContext | null;
    signal?: AbortSignal;
  }): Promise<{ text: string }> {
    const {
      requestId,
      agentId,
      agent,
      authorProvider,
      authorModel,
      remediationPrompt,
      approvalMode,
      contextLimit,
      enableWebSearch,
      forceFullPrompt,
      traceToolCalls,
      icmStageContext,
      signal,
    } = params;

    const MAX_REMEDIATION_ITERATIONS = 4;

    this.sessionManager.appendMessage({
      id: crypto.randomUUID(),
      role: 'user',
      content: remediationPrompt,
      agentId,
      timestamp: Date.now(),
    });

    const assistantChunks: string[] = [];

    for (let remIter = 1; remIter <= MAX_REMEDIATION_ITERATIONS; remIter++) {
      if (signal?.aborted) break;

      const iterSettings = this.providerRegistry.getSettings();
      const thinkingOverride = iterSettings.agentThinkingOverrides?.[agent.id];
      const effectiveThinkingBudget = thinkingOverride ?? 0;

      const ctx = this.sessionManager.buildSessionContext();
      const messages = this.sessionManager.maskObservations(ctx.messages);
      const baseSystemPrompt = getAgentSystemPrompt(
        agent,
        this.skillRegistry.list(),
        [],
        authorModel,
        undefined,
        forceFullPrompt,
        effectiveThinkingBudget,
        contextLimit,
      );
      const effectiveStageContext = icmStageContext ?? this.currentIcmStageContext;
      const memoryBlock = effectiveStageContext ? undefined : this.memoryStore?.buildContextBlock();
      const allAgentTools = this.resolveAgentTools(agent);
      const { activeTools, supplementaryBlocks } = buildHarnessPromptContext({
        cwd: this.cwd,
        sessionId: this.sessionManager.getSessionId(),
        allTools: allAgentTools,
        agent,
        planMode: false,
        icmStageContext: effectiveStageContext,
      });

      const finalSystemPrompt = [
        baseSystemPrompt,
        memoryBlock,
        ...supplementaryBlocks,
      ]
        .filter(Boolean)
        .join('\n\n');

      const providerMessages: ProviderMessage[] = [{ role: 'system', content: finalSystemPrompt }];
      for (const m of messages) {
        if (m.role === 'tool') {
          const entry: ProviderMessage = {
            role: 'tool',
            content: m.content || '',
            toolCallId: m.toolCallId,
            toolName: m.toolName,
          };
          if (m.contentParts && m.contentParts.length > 0) entry.contentParts = m.contentParts;
          providerMessages.push(entry);
        } else {
          const entry: ProviderMessage = {
            role: m.role as 'user' | 'assistant' | 'system',
            content: m.content || '',
          };
          if (m.contentParts && m.contentParts.length > 0) entry.contentParts = m.contentParts;
          if (m.toolCalls && m.toolCalls.length > 0) {
            entry.toolCalls = m.toolCalls.map((tc) => ({
              id: tc.id,
              name: tc.function.name,
              arguments: tc.function.arguments,
            }));
          }
          providerMessages.push(entry);
        }
      }

      const result = await this.callProvider(
        authorProvider,
        providerMessages,
        authorModel,
        agent,
        requestId,
        signal,
        enableWebSearch,
        activeTools,
      );

      if (signal?.aborted) break;

      if (result.text) {
        assistantChunks.push(result.text);
      }

      if (result.text || result.toolCalls.length > 0) {
        const strippedText = result.text
          ? AgentLoop.stripControlTags(AgentLoop.stripTaskListMarkup(result.text))
          : '';
        const displayText =
          effectiveThinkingBudget === 0 ? cleanResponseText(strippedText) : strippedText;
        if (displayText) {
          this.emit({ type: 'text', requestId, accumulated: displayText });
        }
        this.sessionManager.appendMessage({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: displayText,
          agentId,
          timestamp: Date.now(),
          toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
        });
      }

      if (result.toolCalls.length > 0) {
        const toolResults = await this.executeToolCalls(
          result.toolCalls,
          requestId,
          agentId,
          signal,
          approvalMode,
          agent,
          contextLimit,
          traceToolCalls,
          false,
        );
        const taskCompleteResult = toolResults.find(
          (r) =>
            result.toolCalls.find((tc) => tc.id === r.toolCallId)?.function.name === 'task_complete',
        );
        if (taskCompleteResult && taskCompleteResult.output?.includes('Task marked as complete')) {
          break;
        }
      } else {
        // Author finished remediation pass and emitted disposition block
        break;
      }
    }

    return { text: assistantChunks.join('\n\n') };
  }

  private _persistTasks(tasks: import('../task-persistence').TaskItem[]): void {
    const sessionId = this.sessionManager.getSessionId();
    if (!sessionId) return;
    this.sessionManager.appendCustom('task_state', tasks);
    this.taskPersistence.writeTaskFile(sessionId, tasks);
  }
}
