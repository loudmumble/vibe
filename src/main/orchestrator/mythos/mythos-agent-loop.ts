import { describeError } from '../providers/error-detail';
import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { extractMemoriesLLMAsync } from '../memory-extractor';
import type {
  AgentId,
  AgentDefinition,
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
  ProviderMessage,
  UnifiedToolDef,
  ProviderId,
  JsonSchemaObject,
  JsonSchemaProperty,
  TokenUsage,
  ApprovalMode,
} from '../providers/types';
import { currentApprovalMode, waitForNoPendingApprovals } from '../approval-gate';
import { computeThroughputSample } from '../throughput';
import { executeToolCallBatch, isParallelSafeTool } from '../tool-pipeline';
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
import {
  DEFERRED_TOOL_THRESHOLD,
  setToolSearchCatalogProvider,
} from '../tools/tool-search';
import { checkpointManager } from '../checkpoint-manager';
import { toolParameterSchema } from '../providers/types';
import { offersTaskListTool, TASK_LIST_TOOL_PROMPT, taskListTextFromToolCalls, UPDATE_TASK_LIST_TOOL_ID } from '../tools/task-list';
import { ToolRegistry, isToolAllowedForAgent } from '../tool-registry';
import { registerCompactionSession, unregisterCompactionSession } from '../tools/compact-context';
import { enterNestedEngineSession, isNestedEngineSession, leaveNestedEngineSession } from '../tools/ide-engines';
import { SessionManager } from '../session-manager';
import { ModelManager } from '../model-manager';
import { ProviderRegistry } from '../providers/registry';
import { getAgent, getAgentSystemPrompt } from '../agents';
import { DEFAULT_AGENT_MAX_ITERATIONS, resolveIterationLimit, formatIterationLimit } from '../iteration-limits';
import { redactStreamEvent, StreamDeltaRedactor } from '../secret-redactor';
import { providerFailover } from '../provider-failover';
import { bumpContextGeneration, clearCacheClock, recordCacheEvent } from '../prompt-cache-clock';
import { subagentStore } from '../subagent-store';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import { resolveEffectiveContextLimit } from '../context-limit';
import { AgentLoop } from '../agent-loop';
import { ContextCompactor, getCompactionThreshold, capToolOutput, clampProviderMessagesToBudget } from '../compaction';
import { TaskPersistence } from '../task-persistence';
import type { TaskItem } from '../task-persistence';
import { userMessageQueue } from '../user-message-queue';
import { SyntheticWiki } from '../synthetic-wiki';
import {
  isLocalInferenceProvider,
  localInferenceScheduler,
} from '../local-inference-scheduler';
import { resolveLocalEndpointKey } from '../providers/local-endpoints';
import { getGstackDirective, detectModelTier } from '../gstack-directives';
import type { UndoManager } from '../undo-manager';
import type { PassiveOptimizer } from '../passive-optimizer';

/** Markdown checkbox regex for task list parsing */
const MD_CHECKBOX_REGEX = /^[-*]\s+\[[ xX→>✓✔]\]\s+/m;

/**
 * OpenMythos Orchestrator — A reasoning-first implementation based on the 
 * Recurrent-Depth Transformer (RDT) architecture (OpenMythos repo).
 *
 * Pattern: Prelude -> Recurrence(N) -> Coda
 * This mimics the RDT depth by performing multiple inference passes 
 * within a single turn, allowing the model to "deepen" its reasoning 
 * before producing tool calls or a final answer.
 */

export class MythosAgentLoop {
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
  private readonly taskPersistence: TaskPersistence;
  private readonly onEvent?: (event: OrchestratorStreamEvent) => void;
  private parallelSlotId?: string;
  private readonly undoManager?: UndoManager;
  private readonly passiveOptimizer?: PassiveOptimizer;
  private memoryStore: import('../memory-store').MemoryStore | null;
  private lastTaskHash = '';
  private forceFullPrompt = false;
  private currentContextLimit = 32768;
  private currentUltrawork = false;
  private currentGstack = false;
  private currentEnableWebSearch = false;
  private currentIcmStageContext: import('../icm-types').IcmStageRunContext | null = null;
  private runStaticHarnessBlocks?: string[];
  private runStaticHarnessKey: string | null = null;
  private runMemoryBlock?: string;
  private runWikiBlock: string | null = null;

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
    this.undoManager = options.undoManager;
    this.passiveOptimizer = options.passiveOptimizer;
    this.parallelSlotId = options.parallelSlotId;
    this.onEvent = options.onEvent;
    this.taskPersistence = new TaskPersistence(options.cwd);
    setToolSearchCatalogProvider(() => this.toolRegistry.list());
  }

  // ─── Loop-guard state ───────────────────────────────────────────────────────
  private recentToolSignatures: string[] = [];
  private readonly DOOM_LOOP_THRESHOLD = 5;
  private consecutiveErrorCount = 0;
  private consecutiveReadOnlyIters = 0;
  private static readonly READ_ONLY_LOOP_THRESHOLD = 40;
  // Coda stall guard: consecutive outer iterations where the Coda produced
  // only text (no tool calls, no explicit signal). Each outer iteration burns
  // a full Prelude+Recurrence+Coda cycle — stopping early saves significant compute.
  private consecutiveCodaTextOnlyIters = 0;
  private static readonly CODA_STALL_THRESHOLD = 5;
  private static readonly READ_ONLY_TOOLS = new Set([
    'read_file', 'list_dir', 'glob', 'search_code', 'git_status', 'git_log', 'git_diff', 'youtube_transcript',
  ]);

  /**
   * Main Mythos RDT execution loop.
   */
  async run(options: EngineRunOptions): Promise<void> {
    const { requestId, agentId, userMessage, signal, forceFullPrompt } = options;
    const forceFull = forceFullPrompt === true;
    this.forceFullPrompt = forceFull;
    const n_loops = options.mythosLoopCount ?? options.n_loops ?? 5;
    const ralphLoop = options.ralphLoop ?? false;
    const planMode = options.planMode ?? false;
    const autoAudit = options.autoAudit ?? false;
    let ralphIteration = 0;
    let truncationContinuationCount = 0;

    // Reset per-run loop-guard state so prior runs never poison a new run.
    this.recentToolSignatures = [];
    this.consecutiveErrorCount = 0;
    this.consecutiveReadOnlyIters = 0;
    this.consecutiveCodaTextOnlyIters = 0;
    this.lastTaskHash = '';
    const runSettings = this.providerRegistry.getSettings();
    this.currentUltrawork = Boolean(options.ultraworkEnabled || runSettings.ultraworkEnabled);
    this.currentGstack = Boolean(options.gstackEnabled || runSettings.gstackEnabled);
    this.currentEnableWebSearch = Boolean(options.enableWebSearch);
    this.currentIcmStageContext = options.icmStageContext ?? null;

    // Resolve approvalMode: prefer value passed from IPC handler (stable for run);
    // fall back to provider settings, then safe default.
    const approvalMode: ApprovalMode = options.approvalMode ??
      (options.autoApprove === true
        ? 'autoApproveAll'
        : options.autoApprove === false
          ? 'destructiveReqConfirm'
          : (runSettings.autoApprove
              ? 'autoApproveAll'
              : 'destructiveReqConfirm'));
    this.currentApprovalMode = approvalMode;
    this.currentRunFollowsToggle = options.approvalFollowsToggle ?? false;
    this.currentUnattended = options.unattended ?? false;

    log.info(`[OpenMythos] Starting Recurrent-Depth run ${requestId} (n_loops=${n_loops})`);

    const agent = getAgent(agentId);
    const assignment = this.modelManager.getAssignment(agentId);
    if (!assignment) throw new Error(`No model for ${agentId}`);

    const providerId = assignment.provider as ProviderId;
    const modelName = assignment.modelName;
    const provider = this.providerRegistry.getProvider(providerId);
    if (!provider || !provider.isConfigured()) throw new Error(`Provider ${providerId} not configured`);

    const sessionId = this.sessionManager.getSessionId();
    registerCompactionSession(sessionId, this.sessionManager, (ev) => this.emit(ev));
    await runLifecycleHook('SessionStart', { cwd: this.cwd, sessionId, agentId });
    await runLifecycleHook('UserPromptSubmit', {
      cwd: this.cwd,
      sessionId,
      agentId,
      prompt: userMessage,
    });

    // Append user message — use requestId as the message ID so the renderer's
    // double-echo prevention in the run_start handler can match and deduplicate it.
    const parentLeafId = this.sessionManager.getLeafId();
    const hasImages = Boolean(options.userImages && options.userImages.length > 0);
    const hasAttachments = Boolean(options.attachments && options.attachments.length > 0);
    const userContentParts = hasImages || hasAttachments
      ? [
          { type: 'text' as const, text: userMessage },
          ...(options.userImages ?? []).map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.media_type, data: im.data } })),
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

    let currentIteration = 0;
    const minGlobalIterations = options.mythosLoopCount
      ? (options.n_loops ?? options.mythosLoopCount) + 6  // recurrence depth + buffer
      : (options.n_loops ?? n_loops) + 6;
    // Honor explicit maxIterOverride / maxIterations (including 0 = unlimited);
    // otherwise use agent.maxIterations (default 500) with a floor of minGlobalIterations
    // so recurrence passes always have sufficient budget.
    const hasExplicitLimit =
      (typeof options.maxIterOverride === 'number' && Number.isFinite(options.maxIterOverride) && options.maxIterOverride >= 0) ||
      (typeof options.maxIterations === 'number' && Number.isFinite(options.maxIterations) && options.maxIterations >= 0);
    const rawLimit = resolveIterationLimit(
      options.maxIterOverride,
      agent.maxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS,
      options.maxIterations,
    );
    const effectiveMaxIter = !hasExplicitLimit && !rawLimit.isUnlimited
      ? Math.max(minGlobalIterations, rawLimit.budget)
      : rawLimit.budget;
    const displayMaxIterations = rawLimit.isUnlimited
      ? 0
      : effectiveMaxIter;
    // Ralph-Loop uses the agent's maxIterations as its continuation budget.
    // No separate hardcoded cap — the agent's own iteration limit controls Ralph-Loop.
    const ralphLimit = options.ralphMaxIterations !== undefined
      ? resolveIterationLimit(options.ralphMaxIterations, displayMaxIterations)
      : { displayMax: displayMaxIterations, budget: effectiveMaxIter, isUnlimited: rawLimit.isUnlimited };
    const ralphMaxIterations = ralphLimit.budget;
    const ralphMaxLabel = formatIterationLimit(ralphLimit.displayMax);
    let lastUsage: TokenUsage | undefined;
    const settings = this.providerRegistry.getSettings();
    let modelInfo = this.modelManager.getModel(modelName);
    if (!modelInfo && (providerId === 'ollama' || providerId === 'llamacpp') && typeof this.providerRegistry.refreshProviderModels === 'function') {
      try {
        await this.providerRegistry.refreshProviderModels(providerId);
        modelInfo = this.modelManager.getModel(modelName);
      } catch (_refreshErr: unknown) {
        // Proceed with configured budget fallback
      }
    }
    const contextLimit = resolveEffectiveContextLimit({ modelInfo, providerId, settings });
    this.currentContextLimit = contextLimit;
    const queueScope = this.parallelSlotId ?? 'main';

    // Track whether we just executed tool calls. If so, skip Prelude+Recurrence
    // on the next iteration — the reasoning was already done, just continue with Coda.
    let skipReasoningPass = false;

    // Repetition guard: 3 consecutive IDENTICAL text-only Coda responses → stop.
    // Exact-match detection of a model literally repeating itself — NOT a
    // natural-language completion heuristic (those are forbidden; they false-positive).
    let lastTextOnlyResponse = '';
    let identicalTextOnlyCount = 0;
    const IDENTICAL_TEXT_STOP_THRESHOLD = 3;

    // Create ContextCompactor for this run
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });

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
          '[OpenMythos] Auto-checkpoint skipped:',
          cpErr instanceof Error ? cpErr.message : String(cpErr),
        );
      }
    };

    // Snapshot run-scoped static prompt components once per run (revalidated on
    // goal or workflow config changes) to avoid per-turn filesystem walks while
    // never retaining stale goal or protocol blocks.
    this.runStaticHarnessBlocks = undefined;
    this.runStaticHarnessKey = null;
    const runGoalContract = this.sessionManager.getGoalContract();
    const runGoalConfig = (this.providerRegistry.getSettings() as { goalWorkflowConfig?: Partial<import('../goal-contract').GoalWorkflowConfig> }).goalWorkflowConfig;
    this.getStaticHarnessBlocks(runGoalContract, runGoalConfig);
    this.runMemoryBlock = this.currentIcmStageContext
      ? undefined
      : this.memoryStore?.buildContextBlock({ recordReference: true });
    this.runWikiBlock = this.currentIcmStageContext
      ? null
      : new SyntheticWiki(this.cwd).buildReadBackBlock(userMessage);

    while (currentIteration < effectiveMaxIter) {
      if (signal?.aborted) break;

      // ── MID-RUN QUEUE CHECK ──────────────────────────────────────────────
      // Inject any user follow-ups queued while the run is in flight. The wrapper
      // tells the model to keep its current task list unless the follow-up
      // actually changes the requirements.
      for (const queued of userMessageQueue.drain(queueScope)) {
        log.info('[OpenMythos] Injecting queued user message mid-run');
        this.sessionManager.appendMessage({
          id: crypto.randomUUID(),
          role: 'user',
          content: `[User follow-up — received mid-run]\n${queued}\n\n(Incorporate this into your current work. Only modify your task list if this changes the requirements; otherwise continue the current task list and address it at the appropriate point.)`,
          agentId,
          timestamp: Date.now(),
        });
        this.emit({ type: 'custom', requestId, data: { subType: 'queued_message_injected', message: queued } });
      }

      // Proactive compaction — model-aware threshold (matches Pi engine)
      const currentUsage = this.sessionManager.getTokenUsage();
      const iterModelInfo = this.modelManager.getModel(modelName);
      const compactionRatio = getCompactionThreshold(
        iterModelInfo ? { contextLength: contextLimit, provider: iterModelInfo.provider } : undefined,
        modelName,
      );
      const proactiveRatio = Math.max(0.40, compactionRatio - 0.15);
      const proactiveThreshold = Math.floor(contextLimit * proactiveRatio);
      if (currentUsage > proactiveThreshold) {
        log.info(`[Mythos] Context at ${Math.round(currentUsage / contextLimit * 100)}% — proactive compaction before iteration ${currentIteration + 1}`);
        await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName, proactiveRatio);
        if (signal?.aborted) break;
      }

      // Emit iteration telemetry AFTER proactive compaction so UI shows post-compaction usage
      this.emit({
        type: 'iteration',
        requestId,
        current: currentIteration + 1,
        max: displayMaxIterations,
        contextUsage: this.sessionManager.getTokenUsage(),
        contextLimit,
      });

      try {
      // ──────────────────────────────────────────────────────────────────────────
      // 1. PRELUDE — Analysis & Planning pass (skip if we just executed tool calls)
      // ──────────────────────────────────────────────────────────────────────────
      let fullRunText = '';
      let preludeResponse = '';
      if (!skipReasoningPass) {
        fullRunText = `\n[Mythos: Prelude Stage]\n`;
        this.emit({ type: 'text', requestId, accumulated: fullRunText });
        preludeResponse = await this.executeReasoningPass(requestId, agent, provider, modelName, 'Analyze the request and outline a deep reasoning path. DO NOT call tools or finalize yet.', fullRunText, signal, undefined, planMode);
        if (signal?.aborted) break;
        fullRunText += preludeResponse;

        // ──────────────────────────────────────────────────────────────────────────
        // 2. RECURRENCE — N depth passes
        // ──────────────────────────────────────────────────────────────────────────
        // Recurrent depth: each pass receives the FULL accumulated reasoning chain and
        // must add a new layer (the prior passes are real context, not a 500-char tail),
        // so the run compounds across N passes instead of repeating one step N times.
        let reasoningChain = preludeResponse;
        for (let i = 1; i <= n_loops; i++) {
          if (signal?.aborted) break;
          fullRunText += `\n\n[Mythos: Recurrence Loop ${i}/${n_loops}]\n`;
          this.emit({ type: 'text', requestId, accumulated: fullRunText });
          const loopResponse = await this.executeReasoningPass(
            requestId,
            agent,
            provider,
            modelName,
            `Recurrence depth ${i}/${n_loops}: advance the reasoning one layer deeper than everything above. Surface the next-most-important constraints, edge cases, risks, or a more concrete plan that has NOT been stated yet.`,
            fullRunText,
            signal,
            reasoningChain,
            planMode,
          );
          if (signal?.aborted) break;
          reasoningChain += `\n\n${loopResponse}`;
          fullRunText += loopResponse;
        }
        if (signal?.aborted) break;
        preludeResponse = reasoningChain; // carry the full chain into the Coda below
      } else {
        // Skip reasoning — we just executed tools, continue directly to Coda
        log.info('[OpenMythos] Skipping Prelude+Recurrence — continuing from previous tool results');
        fullRunText = `\n[Mythos: Continuing from tool results]\n`;
        this.emit({ type: 'text', requestId, accumulated: fullRunText });
        skipReasoningPass = false; // Reset for next time
      }

      if (signal?.aborted) break;

      // ──────────────────────────────────────────────────────────────────────────
      // 3. CODA — Final implementation / tool calls
      // ──────────────────────────────────────────────────────────────────────────
      fullRunText += `\n\n[Mythos: Coda Stage]\n`;
      this.emit({ type: 'text', requestId, accumulated: fullRunText });
      const finalResult = await this.executeFinalPass(requestId, agent, provider, modelName, fullRunText, signal, planMode);
      if (signal?.aborted) break;

      // Capture usage from final pass
      if (finalResult.usage) {
        lastUsage = finalResult.usage;
      }

      // Task list parsing from Coda stage (parity with Legacy/Pi)
      const codaText = finalResult.text;
      // An update_task_list call is the model's explicit report and takes precedence.
      const codaToolListText = taskListTextFromToolCalls(finalResult.toolCalls ?? []);
      if (codaToolListText || (codaText && (codaText.includes('<task_list>') || MD_CHECKBOX_REGEX.test(codaText)))) {
        const toolTasks = codaToolListText ? AgentLoop.parseTaskList(codaToolListText) : [];
        const tasks = toolTasks.length > 0 ? toolTasks : AgentLoop.parseTaskList(codaText ?? '');
        if (tasks.length > 0) {
          const hash = tasks.map(t => t.id + t.status).join('|');
          if (hash !== this.lastTaskHash) {
            this.lastTaskHash = hash;
            this.emit({ type: 'task_update', requestId, agentId, model: modelName, tasks });
            this._persistTasks(tasks);
          }
        }
      }

      // RC4-5: Persistent memory extraction hook (async)
      if (this.memoryStore && codaText.length > 0 && !signal?.aborted) {
        extractMemoriesLLMAsync(
          userMessage,
          codaText,
          this.memoryStore,
          this.providerRegistry,
          this.modelManager,
          agentId,
          this.sessionManager.getSessionId(),
          signal,
        ).catch(err => log.error('[Mythos] Memory extraction error:', err));
      }

      if (finalResult.toolCalls.length > 0) {
        // Doom-loop detection BEFORE execution — avoids running bad tools an extra time
        if (this.isDoomLoop(finalResult.toolCalls)) {
          log.warn('[OpenMythos] Doom loop detected — identical tool calls repeated. Stopping.');
          for (const tc of finalResult.toolCalls) {
            this.sessionManager.appendToolResult(tc.id, '[Blocked: doom loop detected — identical tool call repeated]');
          }
          this.emit({ type: 'error', requestId, error: 'Doom loop: identical tool calls repeated. Stopping.' });
          this.emit({ type: 'done', requestId, doneReason: 'doom_loop' });
          return;
        }

        // Read-only loop detection
        // update_task_list only updates the display, so it does not count as progress.
        const allReadOnly = finalResult.toolCalls.every(tc => MythosAgentLoop.READ_ONLY_TOOLS.has(tc.function.name) || tc.function.name === UPDATE_TASK_LIST_TOOL_ID);
        if (allReadOnly) {
          this.consecutiveReadOnlyIters++;
          if (this.consecutiveReadOnlyIters >= MythosAgentLoop.READ_ONLY_LOOP_THRESHOLD) {
            log.warn(`[OpenMythos] Read-only loop detected (${this.consecutiveReadOnlyIters} iters) — stopping`);
            for (const tc of finalResult.toolCalls) {
              this.sessionManager.appendToolResult(tc.id, '[Blocked: read-only loop threshold reached]');
            }
            this.emit({ type: 'error', requestId, error: 'Read-only loop detected' });
            this.emit({ type: 'done', requestId, doneReason: 'read_only_loop' });
            return;
          }
        } else {
          this.consecutiveReadOnlyIters = 0;
        }

        // Execute tools with the resolved approval mode
        if (
          !checkpointAttempted &&
          (finalResult.toolCalls.some((tc) => !isParallelSafeTool(this.toolRegistry.normalizeToolName(tc.function.name))) ||
            hooksEngine.hasActiveToolHooks(this.cwd))
        ) {
          await ensurePreEditCheckpoint();
        }
        const results = await this.executeToolCalls(finalResult.toolCalls, requestId, agentId, signal, approvalMode, agent, planMode);
        identicalTextOnlyCount = 0; // tool calls = real progress; reset the repetition guard
        lastTextOnlyResponse = '';
        this.consecutiveCodaTextOnlyIters = 0; // real progress also resets the Coda stall guard

        for (const res of results) {
          this.sessionManager.appendToolResult(res.toolCallId, capToolOutput(res.output, contextLimit, this.sessionManager.getTokenUsage()), res.metadata);
        }

        if (signal?.aborted) break;

        const allTerminated = results.length > 0 && results.every(r => r.terminate);
        if (allTerminated) {
          log.info(`[OpenMythos] Tools returned terminate: true — stopping`);
          break;
        }

        await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName);
        if (signal?.aborted) break;

        const postToolTokens = this.sessionManager.getTokenUsage();
        const postToolCompactionMode = this.providerRegistry.getSettings().compactionMode ?? 'hybrid';
        const guardRatio = postToolCompactionMode === 'model' ? 0.90 : compactionRatio;
        const guardThreshold = Math.floor(contextLimit * guardRatio);
        if (postToolTokens > guardThreshold) {
          log.info(`[Mythos] Post-tool context at ${Math.round(postToolTokens / contextLimit * 100)}% — guard-rail compaction`);
          const aggressiveRatio = Math.max(0.40, compactionRatio - 0.25);
          await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName, aggressiveRatio);
          if (signal?.aborted) break;
        }

        // Truncation continuation: if the Coda was cut off mid-tool-call, inject a
        // continuation prompt so the next outer iteration can complete the work.
        if (finalResult.doneReason === 'length') {
          truncationContinuationCount++;
          if (truncationContinuationCount < 3) {
            log.warn(`[OpenMythos] Coda truncated (doneReason=length) — requesting continuation (${truncationContinuationCount}/3)`);
            const truncatedNames = finalResult.toolCalls.map(tc => tc.function.name).join(', ');
            this.sessionManager.appendMessage({
              id: this.genId(),
              role: 'user',
              content: `Your previous Coda response was cut off while making tool calls (${truncatedNames}). The tool results are included above. If any tool calls were incomplete or if you had more actions to take, continue now.`,
              agentId,
              timestamp: Date.now(),
            });
          } else {
            log.warn(`[OpenMythos] Coda truncation continuation limit reached (${truncationContinuationCount}) — stopping`);
            break;
          }
        }

        currentIteration++;
        skipReasoningPass = true; // Next iteration skips Prelude+Recurrence, goes straight to Coda
        continue;
      }

      // ── EXPLICIT CONTROL SIGNALS — the ONLY clean stops for a text-only turn ──
      // No natural-language completion regex (it false-positives on operation-level
      // narration and causes premature stops — the recurring regression). Only the
      // two explicit tags stop the loop here.
      const signals = AgentLoop.detectControlSignals(finalResult.text ?? '');
      if (signals.askUser) {
        log.info('[OpenMythos] <ask_user> signal — yielding to user for input');
        this.emit({ type: 'done', requestId, doneReason: 'awaiting_user', question: signals.askUser, contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
        return;
      }
      if (signals.done) {
        log.info('[OpenMythos] <promise>DONE</promise> — task complete, stopping');
        break;
      }

      const normalizedText = (finalResult.text ?? '').trim();
      const continueTasks = AgentLoop.parseTaskList(finalResult.text ?? '');
      const hasIncompleteTasks = continueTasks.some((t) => t.status !== 'completed');

      // In normal mode (!ralphLoop) or Plan Mode, let the model decide when a task is done.
      if (normalizedText.length > 0 && (planMode || !ralphLoop)) {
        log.info(
          planMode
            ? '[OpenMythos] Plan Mode text-only response — stopping cleanly'
            : '[OpenMythos] Text-only response in normal mode — stopping cleanly',
        );
        break;
      }

      // ── REPETITION GUARD: 3 consecutive IDENTICAL text-only responses → stop ──
      {
        if (normalizedText.length > 0 && normalizedText === lastTextOnlyResponse) {
          identicalTextOnlyCount++;
        } else {
          identicalTextOnlyCount = 1;
          lastTextOnlyResponse = normalizedText;
        }
        if (normalizedText.length > 0 && identicalTextOnlyCount >= IDENTICAL_TEXT_STOP_THRESHOLD) {
          log.warn(`[OpenMythos] Repetition guard: ${identicalTextOnlyCount} consecutive identical text-only responses — stopping`);
          this.emit({ type: 'error', requestId, error: `Stopped: the model repeated the same text-only response ${IDENTICAL_TEXT_STOP_THRESHOLD} times in a row.` });
          break;
        }
      }

      // ── CODA STALL GUARD ─────────────────────────────────────────────────────
      this.consecutiveCodaTextOnlyIters++;
      if (this.consecutiveCodaTextOnlyIters >= MythosAgentLoop.CODA_STALL_THRESHOLD) {
        log.warn(`[OpenMythos] Coda stall guard: ${this.consecutiveCodaTextOnlyIters} consecutive text-only Coda passes — stopping`);
        this.emit({ type: 'error', requestId, error: `Coda stall: ${MythosAgentLoop.CODA_STALL_THRESHOLD} consecutive outer iterations produced no tool calls or explicit stop signal.` });
        break;
      }

      if (ralphLoop && ralphIteration >= ralphMaxIterations) {
        log.warn(`[OpenMythos] Ralph-Loop max iterations (${ralphMaxLabel}) reached — stopping`);
        break;
      }
      if (ralphLoop) ralphIteration++;
      const taskListBlock = ralphLoop && hasIncompleteTasks
        ? '\n\nCurrent task list (for reference):\n' +
          continueTasks.map(t => '- [' + (t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '→' : ' ') + '] ' + t.content).join('\n')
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
      currentIteration++;
      continue;
      } catch (err: unknown) {
        if (signal?.aborted) {
          log.info(`[OpenMythos] Run ${requestId} stopped by user`);
          break;
        }
        const msg = describeError(err);
        log.error(`[OpenMythos] Provider error: ${msg}`);
        this.consecutiveErrorCount++;
        if (this.consecutiveErrorCount >= 5) {
          log.error(`[OpenMythos] Hard stop: ${this.consecutiveErrorCount} consecutive errors`);
          this.emit({ type: 'error', requestId, error: 'Stopped after ' + this.consecutiveErrorCount + ' consecutive errors. Server may be down.' });
          this.emit({ type: 'done', requestId, doneReason: 'error' });
          return;
        }
        const isRetryable = msg.includes('HTTP 500') || msg.includes('HTTP 503') || msg.includes('fetch failed');
        if (isRetryable && currentIteration < effectiveMaxIter - 1) {
          this.emit({ type: 'error', requestId, error: msg + ` (retry ${this.consecutiveErrorCount}/5)` });
          await new Promise<void>(r => { const t = setTimeout(r, 3000); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
          if (signal?.aborted) break;
          currentIteration++;
          continue;
        }
        this.emit({ type: 'error', requestId, error: msg });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }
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
        authorModel: modelName,
        signal,
        runAuthorTurn: async (remediationPrompt) => {
          const prevLen = this.sessionManager.buildSessionContext().messages.length;
          await this.run({
            ...options,
            requestId: `${requestId}-goalrem-${Date.now()}`,
            userMessage: remediationPrompt,
            autoAudit: false,
            ralphLoop: false,
            goalWorkflowConfig: {
              ...options.goalWorkflowConfig,
              pinGoalInCompaction: options.goalWorkflowConfig?.pinGoalInCompaction ?? true,
              autoEnrichContext: false,
              icmKickoffEnabled: options.goalWorkflowConfig?.icmKickoffEnabled ?? false,
              strictDeterministicTools: options.goalWorkflowConfig?.strictDeterministicTools ?? true,
              geometricGateEnabled: false,
              deterministicVerifyFirst: false,
              maxRemediationRetries: 0,
              gateStrictness: options.goalWorkflowConfig?.gateStrictness ?? 'balanced',
              verifyCommand: options.goalWorkflowConfig?.verifyCommand ?? '',
            },
            maxIterOverride: Math.min(8, effectiveMaxIter),
          });
          const msgs = this.sessionManager.buildSessionContext().messages.slice(prevLen);
          const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
          return lastAsst?.content ?? '';
        },
        emit: (ev) => this.emit(ev),
        logPrefix: '[OpenMythos]',
      });
    }

    if (autoAudit && !planMode && !signal?.aborted) {
      await ensurePreEditCheckpoint();
      await runSharedPostTurnAudit({
        cwd: this.cwd,
        baselineTreeHash: auditBaselineTreeHash,
        requestId,
        providerRegistry: this.providerRegistry,
        modelManager: this.modelManager,
        authorProvider: providerId,
        authorModel: modelName,
        signal,
        emit: (ev) => this.emit(ev),
        logPrefix: '[OpenMythos]',
        runAuthorTurn: async (remediationPrompt) => {
          const prevLen = this.sessionManager.buildSessionContext().messages.length;
          await this.run({
            ...options,
            requestId: `${requestId}-rem-${Date.now()}`,
            userMessage: remediationPrompt,
            autoAudit: false,
            ralphLoop: false,
            maxIterOverride: Math.min(8, effectiveMaxIter),
          });
          const msgs = this.sessionManager.buildSessionContext().messages.slice(prevLen);
          const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
          return lastAsst?.content ?? '';
        },
      });
    }

    this.emit({
      type: 'done',
      requestId,
      doneReason: signal?.aborted ? 'aborted' : 'stop',
      contextUsage: this.sessionManager.getTokenUsage(),
      contextLimit,
      usage: lastUsage ? {
        promptTokens: lastUsage.promptTokens,
        completionTokens: lastUsage.completionTokens,
        totalTokens: lastUsage.totalTokens,
      } : undefined,
    });
    } finally {
      unregisterCompactionSession(sessionId, this.sessionManager);
      await runLifecycleHook('Stop', { cwd: this.cwd, sessionId, agentId });
    }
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

  private getStaticHarnessBlocks(
    goalContract: import('../goal-contract').GoalContract | null | undefined,
    goalWorkflowConfig?: Partial<import('../goal-contract').GoalWorkflowConfig>,
  ): string[] {
    const key = JSON.stringify({
      cwd: this.cwd,
      goalContract: goalContract ?? null,
      goalWorkflowConfig: goalWorkflowConfig ?? null,
      icmStageContext: this.currentIcmStageContext ?? null,
    });
    if (this.runStaticHarnessBlocks && this.runStaticHarnessKey === key) {
      return this.runStaticHarnessBlocks;
    }
    this.runStaticHarnessBlocks = buildStaticHarnessPromptBlocks({
      cwd: this.cwd,
      goalContract,
      goalWorkflowConfig,
      icmStageContext: this.currentIcmStageContext,
    });
    this.runStaticHarnessKey = key;
    return this.runStaticHarnessBlocks;
  }

  /**
   * Performs an internal reasoning pass without persisting to the main session.
   * This mimics the Recurrent-Depth internal state.
   */
  private async executeReasoningPass(
    requestId: string,
    agent: AgentDefinition,
    provider: any,
    model: string,
    instructions: string,
    accumulatedPrefix: string,
    signal?: AbortSignal,
    priorReasoning?: string,
    planMode = false,
  ): Promise<string> {
    const sessionContext = this.sessionManager.buildSessionContext();
    const shouldMaskNow = this.sessionManager.getTokenUsage() >= Math.floor(this.currentContextLimit * 0.70);
    const maskedMessages = shouldMaskNow
      ? this.sessionManager.maskObservations(sessionContext.messages)
      : sessionContext.messages;
    const currentGoal = this.sessionManager.getGoalContract();
    const reasoningGoalConfig = (this.providerRegistry.getSettings() as { goalWorkflowConfig?: Partial<import('../goal-contract').GoalWorkflowConfig> }).goalWorkflowConfig;
    const harnessPrompt = buildHarnessPromptContext({
      cwd: this.cwd,
      sessionId: this.sessionManager.getSessionId(),
      allTools: [],
      agent,
      planMode,
      goalContract: currentGoal,
      goalWorkflowConfig: reasoningGoalConfig,
      goalEnrichmentBlock: null,
      icmStageContext: this.currentIcmStageContext,
      precomputedStaticBlocks: this.getStaticHarnessBlocks(currentGoal, reasoningGoalConfig),
    });
    // CRITICAL: Strip tool calls from reasoning pass history. The model sees previous
    // tool calls and re-generates them, causing the recurrence loop to repeat the same
    // commands. Reasoning passes are text-only — they must not see or produce tool calls.
    const messages: ProviderMessage[] = [
      { role: 'system', content: (() => { const sp = getAgentSystemPrompt(agent, this.skillRegistry.list(), [], model, undefined, this.forceFullPrompt, 0, this.currentContextLimit); return [sp, this.runMemoryBlock, this.runWikiBlock, ...harnessPrompt.supplementaryBlocks].filter(Boolean).join('\n\n'); })() },
      ...maskedMessages.map(m => ({
        role: (m.role === 'tool' ? 'user' : m.role) as 'user' | 'assistant' | 'system',
        content: m.role === 'tool'
          ? `[Tool result${m.toolName ? ` (${m.toolName})` : ''}]\n${m.content || ''}`
          : (m.content || ''),
        // Pasted images: the reasoning passes need to see them too.
        ...(m.contentParts && m.contentParts.length > 0 ? { contentParts: m.contentParts } : {}),
        // Remove toolCalls from reasoning pass — model must not see them
      })),
      // Feed the accumulated reasoning chain (Prelude + prior Recurrence passes) into the
      // model so each pass genuinely COMPOUNDS on the last (recurrent depth) instead of
      // re-deriving from identical context and repeating the same step.
      ...(priorReasoning && priorReasoning.trim()
        ? [{ role: 'assistant' as const, content: `Reasoning so far:\n${priorReasoning.trim()}` }]
        : []),
      { role: 'user', content: `INTERNAL REASONING INSTRUCTION: ${instructions}\n\nCRITICAL: This is a reasoning-only pass. DO NOT produce tool calls, bash commands, or any structured tool call syntax. Build STRICTLY on the reasoning so far — do NOT repeat points already made; add new depth. Plain text only.` }
    ];

    // Get settings for llama-server options
    const settings = this.providerRegistry.getSettings();
    clampProviderMessagesToBudget(messages, this.currentContextLimit, settings.compactionMode ?? 'hybrid', '[Mythos:Reasoning]');

    const request: ProviderRequest = {
      model,
      messages,
      temperature: settings.temperatureOverride ?? 0.7, // slightly warmer for reasoning exploration
      contextLength: this.currentContextLimit,
      signal,
    };

    // Wire llama-server settings from provider settings
    if (settings.reasoningFormat) {
      request.reasoningFormat = settings.reasoningFormat;
    }
    // KV cache prefill is incompatible with thinking mode — llama.cpp rejects both.
    if (settings.prefillKvCache && !request.enableThinking) {
      request.prefillKvCache = settings.prefillKvCache;
    }
    if (settings.stripThinkingFromHistory) {
      request.stripThinkingFromHistory = settings.stripThinkingFromHistory;
      // Strip thinking content from messages to save tokens
      request.messages = SessionManager.stripThinkingFromMessages(request.messages);
    }

    let responseText = '';
    if (signal?.aborted) return '';
    const reasoningProviderId = String(provider.id ?? '');
    const reasoningPermit = isLocalInferenceProvider(reasoningProviderId)
      ? await localInferenceScheduler.acquire({
          slotId: this.parallelSlotId ?? this.sessionManager.getSessionId(),
          provider: reasoningProviderId,
          model,
          endpointKey: resolveLocalEndpointKey(reasoningProviderId, model, settings),
          singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
          maxLocalParallelSlots: settings.ollamaParallelSlots,
          maxLoadedModels:
            settings.ollamaMaxLoadedModels ??
            (settings as { maxLoadedModels?: number }).maxLoadedModels,
          signal,
        })
      : null;

    let reasoningUsage: TokenUsage | undefined;
    let streamStartMs = 0;
    let firstOutputMs: number | null = null;
    try {
      await waitForNoPendingApprovals(signal);
      if (signal?.aborted) return '';

      await providerFailover.executeWithFailover({
        primary: { provider: provider.id, model },
        primaryProvider: provider,
        registry: this.providerRegistry,
        onFallback: (notice) => {
          this.emit({ type: 'text', requestId, accumulated: accumulatedPrefix });
          this.emit({ type: 'thought_delta', requestId, accumulated: '' });
          this.emit({ type: 'provider_fallback', requestId, ...notice });
        },
        run: async ({ provider: activeProv, model: activeMod }) => {
          responseText = '';
          reasoningUsage = undefined;
          firstOutputMs = null;
          streamStartMs = Date.now();
          const textRedactor = new StreamDeltaRedactor();
          const flushTextRedactor = () => {
            const rem = textRedactor.flush();
            if (rem) {
              this.emit({ type: 'text', requestId, delta: rem }, true);
            }
          };
          const attemptReq = activeMod === request.model ? request : { ...request, model: activeMod };
          try {
            for await (const chunk of activeProv.stream(attemptReq)) {
              if (signal?.aborted) break;
              if (chunk.type === 'text') {
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                responseText += chunk.text;
                const safeDelta = textRedactor.push(chunk.text);
                if (safeDelta) {
                  this.emit({ type: 'text', requestId, delta: safeDelta }, true);
                }
              } else if (chunk.type === 'done') {
                flushTextRedactor();
                if (chunk.usage) {
                  reasoningUsage = { ...chunk.usage };
                }
              } else if (chunk.type === 'error') {
                flushTextRedactor();
                throw new Error(chunk.error || 'Provider stream returned an unknown error');
              }
            }
          } finally {
            flushTextRedactor();
          }
        },
      });
    } finally {
      reasoningPermit?.release();
    }
    // Discard partial response if aborted mid-stream
    if (signal?.aborted) return '';
    if (streamStartMs > 0) {
      const throughput = computeThroughputSample({
        usage: reasoningUsage,
        streamStartMs,
        firstOutputMs,
        streamEndMs: Date.now(),
        outputChars: responseText.length,
        model,
      });
      if (throughput) {
        this.emit({
          type: 'custom',
          requestId,
          data: { subType: 'throughput', ...throughput },
        });
      }
    }
    // Strip any tool call patterns from reasoning pass response to prevent them
    // from leaking into the conversation history and being re-executed by Coda
    const cleaned = responseText
      .replace(/⟫\s*\w+\s*\n⎘\s*\S+/g, '')  // Remove tool call markers (⟫ bash\n⎘ command)
      .replace(/\n{3,}/g, '\n\n')  // Clean up extra blank lines from stripping
      .trim();
    return cleaned;
  }

  /**
   * Final pass of a Turn — allows tool calls.
   */
  private async executeFinalPass(
    requestId: string,
    agent: AgentDefinition,
    provider: any,
    model: string,
    accumulatedPrefix: string,
    signal?: AbortSignal,
    planMode = false,
  ) {
    const sessionContext = this.sessionManager.buildSessionContext();
    const shouldMaskNow = this.sessionManager.getTokenUsage() >= Math.floor(this.currentContextLimit * 0.70);
    const maskedMessages = shouldMaskNow
      ? this.sessionManager.maskObservations(sessionContext.messages)
      : sessionContext.messages;
    
    // Build unified tools via shared harness prompt context (project rules + deferred tools + plan mode)
    const toolParamsToSchema = (params: ToolParameter[]): JsonSchemaObject => {
      const props: Record<string, JsonSchemaProperty> = {};
      const required: string[] = [];
      for (const p of params) {
        // Vibe's 'string[]' is not a JSON Schema type — llama.cpp and others reject it.
        props[p.name] = toolParameterSchema(p.type, p.description);
        if (p.required) required.push(p.name);
      }
      return { type: 'object', properties: props, required };
    };

    setToolSearchCatalogProvider(() => this.toolRegistry.list());
    const compactionMode = this.providerRegistry.getSettings().compactionMode ?? 'hybrid';
    const baseAgentTools = this.resolveAgentTools(agent);
    const compactTool =
      compactionMode === 'model' && isToolAllowedForAgent(agent, 'compact_context', { compactionMode }).allowed
        ? this.toolRegistry.get('compact_context')
        : undefined;
    const allAgentTools = compactTool && !baseAgentTools.some((t) => t.id === 'compact_context')
      ? [...baseAgentTools, compactTool]
      : baseAgentTools.filter((t) => t.id !== 'compact_context' || Boolean(compactTool));
    const currentGoal = this.sessionManager.getGoalContract();
    const mythosGoalConfig = (this.providerRegistry.getSettings() as { goalWorkflowConfig?: Partial<import('../goal-contract').GoalWorkflowConfig> }).goalWorkflowConfig;
    const { activeTools, supplementaryBlocks } = buildHarnessPromptContext({
      cwd: this.cwd,
      sessionId: this.sessionManager.getSessionId(),
      allTools: allAgentTools,
      agent,
      planMode,
      compactionMode,
      goalContract: currentGoal,
      goalWorkflowConfig: mythosGoalConfig,
      icmStageContext: this.currentIcmStageContext,
      precomputedStaticBlocks: this.getStaticHarnessBlocks(currentGoal, mythosGoalConfig),
    });
    if (this.currentUltrawork) {
      supplementaryBlocks.push('<ultrawork_directive>\nYou are in ULTRAWORK mode. Plan thoroughly, execute tools in parallel where safe, leave zero shortcuts, verify with real evidence, and complete the full scope.\n</ultrawork_directive>');
    }
    if (this.currentGstack) {
      supplementaryBlocks.push(getGstackDirective(detectModelTier(model)));
    }

    const unifiedTools: UnifiedToolDef[] = activeTools.map((tool) => ({
      name: tool.id,
      description: tool.description,
      parameters: toolParamsToSchema(tool.parameters),
    }));

    const taskListToolPrompt = unifiedTools.some(t => t.name === UPDATE_TASK_LIST_TOOL_ID) ? TASK_LIST_TOOL_PROMPT : '';

    const providerMessages: ProviderMessage[] = [
      { role: 'system', content: (() => { const sp = getAgentSystemPrompt(agent, this.skillRegistry.list(), [], model, undefined, this.forceFullPrompt, 0, this.currentContextLimit); return [sp, taskListToolPrompt, this.runMemoryBlock, this.runWikiBlock, ...supplementaryBlocks].filter(Boolean).join('\n\n'); })() },
      ...maskedMessages.map(m => {
        if (m.role === 'tool') {
          return {
            role: 'tool' as const,
            content: m.content || '',
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            ...(m.toolName ? { toolName: m.toolName } : {}),
            ...(m.contentParts && m.contentParts.length > 0 ? { contentParts: m.contentParts } : {}),
          };
        }
        return {
          role: m.role,
          content: m.content || '',
          ...(m.contentParts && m.contentParts.length > 0 ? { contentParts: m.contentParts } : {}),
          ...(m.toolCalls ? { toolCalls: m.toolCalls.map(tc => ({
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments
          })) } : {})
        };
      }),
      // Coda acts on the Prelude+Recurrence reasoning. Without this the deep reasoning was
      // produced but never reached the acting pass, so the recurrence had no effect on output.
      ...(accumulatedPrefix && accumulatedPrefix.trim()
        ? [{ role: 'user' as const, content: `[Your internal reasoning for this turn]\n${accumulatedPrefix.trim()}\n\nBased on this reasoning, take the next concrete action(s) now — call the tools you need, or finalize if the task is complete.` }]
        : []),
    ];

    // Get settings for llama-server options
    const settings = this.providerRegistry.getSettings();
    clampProviderMessagesToBudget(providerMessages, this.currentContextLimit, compactionMode, '[Mythos:Coda]');
    const thinkingOverride = settings.agentThinkingOverrides?.[agent.id];

    const request: ProviderRequest = {
      model,
      messages: providerMessages,
      tools: unifiedTools,
      temperature: settings.temperatureOverride ?? 1.0,
      contextLength: this.currentContextLimit,
      ...(thinkingOverride && thinkingOverride > 0 ? { enableThinking: true, thinkingBudget: thinkingOverride } : {}),
      ...(this.currentEnableWebSearch ? { enableWebSearch: true } : {}),
      signal,
    };

    // Tool call temperature adaptation: local models produce more reliable
    // tool calls at lower temperatures. Cap at 0.3 when tools are provided.
    if (unifiedTools.length > 0 && settings.temperatureOverride === undefined) {
      const toolCallMaxTemp = 0.3;
      if ((request.temperature as number ?? 1) > toolCallMaxTemp) {
        request.temperature = toolCallMaxTemp;
      }
    }

    // Wire llama-server settings from provider settings
    if (settings.reasoningFormat) {
      request.reasoningFormat = settings.reasoningFormat;
    }
    // KV cache prefill is incompatible with thinking mode — llama.cpp rejects both.
    if (settings.prefillKvCache && !request.enableThinking) {
      request.prefillKvCache = settings.prefillKvCache;
    }
    if (settings.stripThinkingFromHistory) {
      request.stripThinkingFromHistory = settings.stripThinkingFromHistory;
      // Strip thinking content from messages to save tokens
      request.messages = SessionManager.stripThinkingFromMessages(request.messages);
    }

    let responseText = '';
    let accumulatedCodaThoughts = '';
    let toolCalls: ToolCallRef[] = [];
    let usage: TokenUsage | undefined;
    let doneReason: string | undefined;

    if (signal?.aborted) {
      return { text: '', toolCalls: [], usage: undefined, thoughts: '', doneReason: 'aborted' };
    }

    const finalProviderId = String(provider.id ?? '');
    const finalPermit = isLocalInferenceProvider(finalProviderId)
      ? await localInferenceScheduler.acquire({
          slotId: this.parallelSlotId ?? this.sessionManager.getSessionId(),
          provider: finalProviderId,
          model,
          endpointKey: resolveLocalEndpointKey(finalProviderId, model, settings),
          singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
          maxLocalParallelSlots: settings.ollamaParallelSlots,
          maxLoadedModels:
            settings.ollamaMaxLoadedModels ??
            (settings as { maxLoadedModels?: number }).maxLoadedModels,
          signal,
        })
      : null;

    let streamStartMs = 0;
    let firstOutputMs: number | null = null;
    let effectiveProviderId: ProviderId = provider.id;
    let effectiveModel = model;
    const sessionId = this.sessionManager.getSessionId();
    bumpContextGeneration(sessionId);
    try {
      await waitForNoPendingApprovals(signal);
      if (signal?.aborted) {
        return { text: '', toolCalls: [], usage: undefined, thoughts: '', doneReason: 'aborted' };
      }

      await providerFailover.executeWithFailover({
        primary: { provider: provider.id, model },
        primaryProvider: provider,
        registry: this.providerRegistry,
        onFallback: (notice) => {
          this.emit({ type: 'text', requestId, accumulated: accumulatedPrefix });
          this.emit({ type: 'thought_delta', requestId, accumulated: '' });
          this.emit({ type: 'provider_fallback', requestId, ...notice });
        },
        run: async ({ provider: activeProv, providerId: activePid, model: activeMod }) => {
          responseText = '';
          accumulatedCodaThoughts = '';
          toolCalls = [];
          usage = undefined;
          doneReason = undefined;
          firstOutputMs = null;
          effectiveProviderId = activePid;
          effectiveModel = activeMod;
          streamStartMs = Date.now();
          const textRedactor = new StreamDeltaRedactor();
          const thoughtRedactor = new StreamDeltaRedactor();
          const flushRedactors = () => {
            const remText = textRedactor.flush();
            if (remText) {
              this.emit({ type: 'text', requestId, delta: remText }, true);
            }
            const remThought = thoughtRedactor.flush();
            if (remThought) {
              this.emit({ type: 'thought_delta', requestId, delta: remThought }, true);
            }
          };
          const attemptReq = activeMod === request.model ? request : { ...request, model: activeMod };
          try {
            for await (const chunk of activeProv.stream(attemptReq)) {
              if (signal?.aborted) break;
              if (chunk.type === 'text') {
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                responseText += chunk.text;
                const safeDelta = textRedactor.push(chunk.text);
                if (safeDelta) {
                  this.emit({ type: 'text', requestId, delta: safeDelta }, true);
                }
              } else if (chunk.type === 'thinking') {
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                accumulatedCodaThoughts += chunk.text;
                const safeThought = thoughtRedactor.push(chunk.text);
                if (safeThought) {
                  this.emit({ type: 'thought_delta', requestId, delta: safeThought }, true);
                }
              } else if (chunk.type === 'citations' && chunk.citations?.length) {
                this.emit({ type: 'citations', requestId, citations: chunk.citations });
              } else if (chunk.type === 'tool_calls') {
                const safeProse = textRedactor.drainSafeProse();
                if (safeProse) {
                  this.emit({ type: 'text', requestId, delta: safeProse }, true);
                }
                const safeThoughtProse = thoughtRedactor.drainSafeProse();
                if (safeThoughtProse) {
                  this.emit({ type: 'thought_delta', requestId, delta: safeThoughtProse }, true);
                }
                if (firstOutputMs === null) firstOutputMs = Date.now();
                const newCalls = chunk.toolCalls.map((tc: { id: string; name: string; arguments: Record<string, unknown> }) => ({
                  id: tc.id,
                  function: { name: tc.name, arguments: tc.arguments },
                }));
                toolCalls.push(...newCalls);
                this.emit({ type: 'tool_calls', requestId, toolCalls });
              } else if (chunk.type === 'done') {
                flushRedactors();
                // Capture usage stats and doneReason from provider
                if (chunk.usage) {
                  usage = { ...chunk.usage };
                }
                if (chunk.doneReason) doneReason = chunk.doneReason;
              } else if (chunk.type === 'error') {
                flushRedactors();
                throw new Error(chunk.error || 'Provider stream returned an unknown error');
              }
            }
          } finally {
            flushRedactors();
          }
        },
      });
    } finally {
      finalPermit?.release();
    }

    if (signal?.aborted) {
      return { text: '', toolCalls: [], usage, doneReason: 'aborted' };
    }

    if (streamStartMs > 0) {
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
      const throughput = computeThroughputSample({
        usage,
        streamStartMs,
        firstOutputMs,
        streamEndMs: Date.now(),
        outputChars: responseText.length + accumulatedCodaThoughts.length,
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
      log.info('[OpenMythos] Attempting text-based tool extraction...');
      const stageAllow = buildStageAllowedToolSet(this.currentIcmStageContext?.allowedTools);
      const validToolNames = stageAllow
        ? this.toolRegistry.listIds().filter((id) => stageAllow.has(id))
        : this.toolRegistry.listIds();
      toolCalls = AgentLoop.extractToolCallsFromText(responseText, validToolNames);
      if (toolCalls.length > 0) {
        log.info('[OpenMythos] Extracted ' + toolCalls.length + ' tool call(s) from text');
        this.emit({ type: 'tool_calls', requestId, toolCalls });
      }
    }

    const result = { text: responseText, toolCalls, usage, doneReason };

    if (result.text || result.toolCalls.length > 0) {
      // Strip control/task markup from the STORED message so the html-like tags
      // (<promise>, <ask_user>, <task_list>) don't pollute the chat display or the
      // context fed to subsequent passes. Detection above uses the raw result.text.
      this.sessionManager.appendMessage({
        id: this.genId(),
        role: 'assistant',
        content: AgentLoop.stripControlTags(AgentLoop.stripTaskListMarkup(result.text)),
        agentId: agent.id,
        timestamp: Date.now(),
        toolCalls: result.toolCalls.length > 0 ? result.toolCalls : undefined,
      });
    }

    return result;
  }

  private async executeToolCalls(
    toolCalls: ToolCallRef[],
    requestId: string,
    agentId: string,
    signal?: AbortSignal,
    approvalMode: ApprovalMode = 'destructiveReqConfirm',
    agent?: AgentDefinition,
    planMode = false,
  ) {
    const results: Array<{ toolCallId: string; output: string; success: boolean; metadata?: Record<string, unknown>; terminate?: boolean }> = [];
    const sessionId = this.sessionManager.getSessionId();
    const toolCtx = {
      sessionId,
      messageId: this.genId(),
      agentId,
      abort: signal ?? new AbortController().signal,
      cwd: this.cwd,
      pathJailOverride: this.providerRegistry.getSettings().pathJailOverride ?? false,
      // Remaining context (chars) so budget-aware tools (read_file) can fit output.
      contextBudgetChars: Math.max(0, Math.floor((this.currentContextLimit - this.sessionManager.getTokenUsage()) * 2.5)),
      unattended: this.currentUnattended,
      onDelegate: (subAgentId: string, task: string) => this.runSubAgent(subAgentId as AgentId, task, signal),
      onResumeSubAgent: (subagentId: string, followUp?: string) => this.resumeSubAgent(subagentId, followUp, signal),
    };

    const harnessCallbacks = buildHarnessToolCallbacks({
      sessionId,
      cwd: this.cwd,
      planMode,
    });

    const stageAllowedTools = buildStageAllowedToolSet(this.currentIcmStageContext?.allowedTools);
    const outcomes = await executeToolCallBatch({
      toolCalls,
      buildOptions: (tc) => ({
        toolRegistry: this.toolRegistry,
        toolCtx: { ...toolCtx, agentId: agentId as AgentId },
        requestId,
        stageAllowedTools,
        window: this.window,
        agent,
        cwd: this.cwd,
        approvalMode,
        followsToggle: this.currentRunFollowsToggle,
        signal,
        undoManager: this.undoManager,
        compactionMode: this.providerRegistry.getSettings().compactionMode ?? 'hybrid',
        ...harnessCallbacks,
        logPrefix: '[OpenMythos]',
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
        results.push({
          toolCallId: tc.id,
          output: abortedOutput,
          success: false,
          terminate: false,
        });
        this.emit({
          type: 'tool_call_end',
          requestId,
          toolCallId: tc.id,
          result: { output: abortedOutput, error: 'Aborted' },
        });
        continue;
      }
      const { result } = outcome;
      results.push({
        toolCallId: tc.id,
        output: result.output ?? '',
        success: result.success ?? true,
        metadata: result.metadata,
        terminate: result.terminate ?? false,
      });
      this.emit({
        type: 'tool_call_end',
        requestId,
        toolCallId: tc.id,
        result: { output: result.output, error: result.error },
      });
    }
    return results;
  }

  private genId(): string {
    return crypto.randomUUID().slice(0, 8);
  }

  private isDoomLoop(toolCalls: ToolCallRef[]): boolean {
    const sig = toolCalls
      .map(tc => tc.function.name + ':' + (typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments)))
      .sort()
      .join('|');

    this.recentToolSignatures.push(sig);
    if (this.recentToolSignatures.length > this.DOOM_LOOP_THRESHOLD) {
      this.recentToolSignatures.shift();
    }
    if (this.recentToolSignatures.length < this.DOOM_LOOP_THRESHOLD) return false;
    return this.recentToolSignatures.every(s => s === this.recentToolSignatures[0]);
  }

  /** Approval mode of the run in progress — sub-agents inherit it. */
  private currentApprovalMode: ApprovalMode = 'destructiveReqConfirm';
  /** The run's mode came from the chat toggle, so the toggle is re-read live. */
  private currentRunFollowsToggle = false;
  /** Whether the run in progress is unattended (blocks shipping actions). */
  private currentUnattended = false;

  private emit(event: OrchestratorStreamEvent, alreadyRedacted = false): void {
    const safeEvent = alreadyRedacted ? event : redactStreamEvent(event);
    if (this.onEvent) {
      this.onEvent(safeEvent);
      return;
    }
    try {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:stream', safeEvent);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[MythosAgentLoop] Failed to emit:', msg);
    }
  }

  // Sub-agent delegation: spawn an AgentLoop in an isolated in-memory session and
  // return the last 3 assistant messages. Mirrors AgentLoop.runSubAgent() so that
  // orchestrator agents (sisyphus, atlas) can use the delegate tool in Mythos engine.
  async runSubAgent(subAgentId: AgentId, task: string, signal?: AbortSignal): Promise<string> {
    const parentSessionId = this.sessionManager.getSessionId();
    const record = subagentStore.createRun({ parentSessionId, agentId: subAgentId, task, cwd: this.cwd });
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
      subSession.appendMessage({ id: this.genId(), role: 'system', content: '<parent_context>\n' + contextBlock + '\n</parent_context>', agentId: subAgentId, timestamp: Date.now() });
    }
    const subSessionId = subSession.getSessionId();
    const parentNested = isNestedEngineSession(parentSessionId);
    registerCompactionSession(subSessionId, subSession, (ev) => this.emit(ev));
    if (parentNested) enterNestedEngineSession(subSessionId);
    let runErr: unknown = null;
    try {
      const subLoop = new AgentLoop({ window: this.window, toolRegistry: this.toolRegistry, sessionManager: subSession, modelManager: this.modelManager, providerRegistry: this.providerRegistry, skillRegistry: this.skillRegistry, templateRegistry: this.templateRegistry, cwd: this.cwd, memoryStore: this.memoryStore ?? undefined, parallelSlotId: this.parallelSlotId, onEvent: this.onEvent });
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
    if (!record) throw new Error(`Sub-agent session "${subagentId}" not found.`);
    const subSession = SessionManager.inMemory();
    for (const m of record.messages) {
      subSession.appendMessage({ id: this.genId(), role: m.role, content: m.content, agentId: record.agentId as AgentId, timestamp: m.timestamp });
    }
    const resumePrompt = followUp || 'Continue from where you left off and complete the remaining work for the original task.';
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

  private _persistTasks(tasks: Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }>): void {
    const sessionId = this.sessionManager.getSessionId();
    if (!sessionId) return;
    this.sessionManager.appendCustom('task_state', tasks);
    this.taskPersistence.writeTaskFile(sessionId, tasks as TaskItem[]);
  }


  /**
   * Public forceCompact method — called by IPC handler for manual compaction trigger.
   */
  async forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void> {
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });
    await compactor.forceCompact(requestId, contextLimit, signal, agentId);
  }
}
