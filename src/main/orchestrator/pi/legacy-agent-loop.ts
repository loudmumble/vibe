/**
 * Pi-Orchestrator — Clean-room pi-mono architecture implementation.
 *
 * Pattern: transformContext → convertToLlm → callProvider → executeToolCalls
 *
 * Hardening (Sprint — Orchestrator Hardening):
 *  - ContextCompactor for automatic + manual context compaction
 *  - Three-mode approval gating (autoApproveAll / destructiveReqConfirm / allReqApproval)
 *  - Doom-loop detection with nudge recovery (mirrors legacy AgentLoop)
 *  - Completion signal detection — stops on unambiguous task-done signals
 *  - Steering message injection when model produces text but no tools and no completion
 *  - maxIterations respected from agent definition / run options (no hardcoded cap)
 *  - task_update events emitted during streaming for all task list formats
 *  - TaskPersistence dual-write (session + local .vibe/tasks/<sessionId>.json)
 */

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
} from '../types';
import type {
  ProviderRequest,
  ProviderMessage,
  UnifiedToolDef,
  ProviderId,
  JsonSchemaObject,
  JsonSchemaProperty,
  ApprovalMode,
  TokenUsage,
} from '../providers/types';
import { currentApprovalMode, waitForNoPendingApprovals } from '../approval-gate';
import { computeThroughputSample } from '../throughput';
import { executeToolCallBatch, isParallelSafeTool } from '../tool-pipeline';
import { hooksEngine } from '../hooks-engine';
import {
  buildHarnessPromptContext,
  buildHarnessToolCallbacks,
  buildStageAllowedToolSet,
  runLifecycleHook,
  runSharedGoalVerificationGate,
  runSharedPostTurnAudit,
} from '../harness-middleware';
import {
  DEFERRED_TOOL_THRESHOLD,
  setToolSearchCatalogProvider,
} from '../tools/tool-search';
import { checkpointManager } from '../checkpoint-manager';
import { resolveIterationLimit, formatIterationLimit } from '../iteration-limits';
import { redactStreamEvent, StreamDeltaRedactor } from '../secret-redactor';
import { providerFailover } from '../provider-failover';
import { bumpContextGeneration, clearCacheClock, recordCacheEvent } from '../prompt-cache-clock';
import { subagentStore } from '../subagent-store';
import { resolveEffectiveContextLimit } from '../context-limit';
import { toolParameterSchema } from '../providers/types';
import { offersTaskListTool, TASK_LIST_TOOL_PROMPT, taskListTextFromToolCalls, UPDATE_TASK_LIST_TOOL_ID } from '../tools/task-list';
import { ToolRegistry, isToolAllowedForAgent } from '../tool-registry';
import { registerCompactionSession, unregisterCompactionSession } from '../tools/compact-context';
import { enterNestedEngineSession, isNestedEngineSession, leaveNestedEngineSession } from '../tools/ide-engines';
import { SessionManager } from '../session-manager';
import { ModelManager } from '../model-manager';
import { ProviderRegistry } from '../providers/registry';
import { getAgent, getAgentSystemPrompt, cleanResponseText } from '../agents';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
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

// ─── Constants ────────────────────────────────────────────────────────────────

const DOOM_LOOP_THRESHOLD = 5;
const MAX_DOOM_RECOVERIES = 2;
const STALLED_LOOP_THRESHOLD = 8;

/** Completion signals: if any of these appear in the response text the loop stops.
 * These strings indicate the model considers the task complete. */
const MD_CHECKBOX_REGEX = /^[-*]\s+\[[ xX→>✓✔]\]\s+/m;

// Completion is detected ONLY via the two explicit control signals
// (<promise>DONE</promise> and <ask_user>) through AgentLoop.detectControlSignals,
// plus the task_complete / terminate tool path. Natural-language completion regexes
// were removed — they false-positived and caused the premature-stop regression.

// ─── LegacyAgentLoop ───────────────────────────────────────────────────────

export class LegacyAgentLoop {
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
  private readonly onEvent?: (event: OrchestratorStreamEvent) => void;
  private parallelSlotId?: string;
  private readonly undoManager?: UndoManager;
  private readonly passiveOptimizer?: PassiveOptimizer;

  private recentToolSignatures: string[] = [];
  private doomRecoveryCount = 0;
  private consecutiveErrorCount = 0;
  private consecutiveStalledIters = 0;
  private forceFullPrompt = false;
  private currentContextLimit = 32768;
  private currentEnableWebSearch = false;

  // Task persistence
  private taskPersistence: TaskPersistence;

  // Memory extraction
  private memoryStore: import('../memory-store').MemoryStore | null;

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

  // ─── Public: main run loop ──────────────────────────────────────────────────

  async run(options: EngineRunOptions): Promise<void> {
    const { requestId, agentId, userMessage, signal, forceFullPrompt } = options;
    const ralphLoop = options.ralphLoop ?? false;
    const planMode = options.planMode ?? false;
    const autoAudit = options.autoAudit ?? false;
    let ralphIteration = 0;
    this.forceFullPrompt = forceFullPrompt ?? false;
    this.currentEnableWebSearch = Boolean(options.enableWebSearch);

    // Resolve approvalMode: prefer the value passed from the IPC handler (stable for the
    // entire run) so that toggling settings mid-run doesn't affect in-flight tool calls.
    // Fall back to deriving from provider settings only for direct programmatic calls
    // that don't pass options.approvalMode (e.g. tests, TUI, CLI).
    // Legacy autoApprove boolean is also accepted for backwards compat.
    const approvalMode: ApprovalMode = options.approvalMode ??
      (options.autoApprove === true
        ? 'autoApproveAll'
        : (this.providerRegistry.getSettings().autoApprove
            ? 'autoApproveAll'
            : 'destructiveReqConfirm'));
    this.currentApprovalMode = approvalMode;
    this.currentRunFollowsToggle = options.approvalFollowsToggle ?? false;
    this.currentUnattended = options.unattended ?? false;
    this.currentIcmStageContext = options.icmStageContext ?? null;

    // Resolve maxIterations — options override wins over agent definition (0 = unlimited)
    const agent = getAgent(agentId);
    const iterLimit = resolveIterationLimit(
      options.maxIterOverride,
      agent.maxIterations,
      options.maxIterations,
    );
    const maxIterations = iterLimit.budget;
    const displayMaxIterations = iterLimit.displayMax;

    // Ralph-Loop uses the agent's maxIterations as its continuation budget.
    // No separate hardcoded cap — the agent's own iteration limit controls Ralph-Loop.
    const ralphLimit = options.ralphMaxIterations !== undefined
      ? resolveIterationLimit(options.ralphMaxIterations, displayMaxIterations)
      : iterLimit;
    const ralphMaxIterations = ralphLimit.budget;
    const ralphMaxLabel = formatIterationLimit(ralphLimit.displayMax);

    log.info(`[Pi] Starting run ${requestId} for agent ${agentId} (maxIter=${formatIterationLimit(displayMaxIterations)}, approval=${approvalMode})`);

    const sessionId = this.sessionManager.getSessionId();
    registerCompactionSession(sessionId, this.sessionManager, (ev) => this.emit(ev));
    await runLifecycleHook('SessionStart', { cwd: this.cwd, sessionId, agentId });
    await runLifecycleHook('UserPromptSubmit', {
      cwd: this.cwd,
      sessionId,
      agentId,
      prompt: userMessage,
    });

    // Reset per-run state
    this.recentToolSignatures = [];
    this.doomRecoveryCount = 0;
    this.consecutiveErrorCount = 0;
    this.consecutiveStalledIters = 0;

    // Create ContextCompactor for this run
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });

    // Resolve provider
    const assignment = this.modelManager.getAssignment(agentId);
    if (!assignment) throw new Error(`No model assignment for agent ${agentId}`);
    const providerId = assignment.provider as ProviderId;
    const modelName = assignment.modelName;
    const provider = this.providerRegistry.getProvider(providerId);
    if (!provider || !provider.isConfigured()) throw new Error(`Provider ${providerId} not configured`);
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

    // NOTE: run_start is emitted by the IPC handler BEFORE calling run().
    // Do NOT emit it here — that would fire it twice and corrupt the renderer's
    // currentRequestId sync logic.

    // Task state tracker (for dedup + persistence)
    let lastTaskHash = '';

    // Track usage across iterations
    let lastResponseUsage: TokenUsage | undefined;

    // Repetition guard: 3 consecutive IDENTICAL text-only responses → stop.
    // Exact-match detection of a model literally repeating itself — NOT a
    // natural-language completion heuristic (those are forbidden; they false-positive).
    let lastTextOnlyResponse = '';
    let identicalTextOnlyCount = 0;
    const IDENTICAL_TEXT_STOP_THRESHOLD = 3;

    // Truncation continuation: tracks how many times we've continued after doneReason=length
    let truncationContinuationCount = 0;

    // ── Main Loop ─────────────────────────────────────────────────────────────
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
          '[Legacy] Auto-checkpoint skipped:',
          cpErr instanceof Error ? cpErr.message : String(cpErr),
        );
      }
    };

    let iteration = 0;
    let consecutiveEmptyResponses = 0;
    const MAX_CONSECUTIVE_EMPTY_RESPONSES = 3;

    while (iteration < maxIterations) {
      if (signal?.aborted) {
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      // ── MID-RUN QUEUE CHECK ──────────────────────────────────────────────
      // Inject any user follow-ups queued while the run is in flight. The wrapper
      // tells the model to keep its current task list unless the follow-up
      // actually changes the requirements.
      const queueScope = this.parallelSlotId ?? 'main';
      for (const queued of userMessageQueue.drain(queueScope)) {
        log.info('[Legacy] Injecting queued user message mid-run');
        this.sessionManager.appendMessage({
          id: this.genId(),
          role: 'user',
          content: `[User follow-up — received mid-run]\n${queued}\n\n(Incorporate this into your current work. Only modify your task list if this changes the requirements; otherwise continue the current task list and address it at the appropriate point.)`,
          agentId,
          timestamp: Date.now(),
        });
        this.emit({ type: 'custom', requestId, data: { subType: 'queued_message_injected', message: queued } });
      }

      // Proactive compaction check at start of each iteration (model-aware, matches Pi)
      const iterModelInfo = this.modelManager.getModel(modelName);
      const compactionRatio = getCompactionThreshold(
        iterModelInfo ? { contextLength: contextLimit, provider: iterModelInfo.provider } : undefined,
        modelName,
      );
      const proactiveRatio = Math.max(0.40, compactionRatio - 0.15);
      await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName, proactiveRatio);
      if (signal?.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }

      this.emit({
        type: 'iteration',
        requestId,
        current: iteration + 1,
        max: displayMaxIterations,
        contextUsage: this.sessionManager.getTokenUsage(),
        contextLimit,
      });

      // Stage A: transformContext + harness prompt context + convertToLlm
      // Also resolve thinking budget here so we can conditionally clean response text below.
      setToolSearchCatalogProvider(() => this.toolRegistry.list());
      const iterSettings = this.providerRegistry.getSettings();
      const compactionMode = iterSettings.compactionMode ?? 'hybrid';
      const baseAgentTools = this.resolveAgentTools(agent);
      const compactTool =
        compactionMode === 'model' && isToolAllowedForAgent(agent, 'compact_context', { compactionMode }).allowed
          ? this.toolRegistry.get('compact_context')
          : undefined;
      const allAgentTools = compactTool && !baseAgentTools.some((t) => t.id === 'compact_context')
        ? [...baseAgentTools, compactTool]
        : baseAgentTools.filter((t) => t.id !== 'compact_context' || Boolean(compactTool));
      const contextUsagePct = contextLimit > 0
        ? Math.round((this.sessionManager.getTokenUsage() / contextLimit) * 100)
        : 0;
      const activeGoalContract = options.goalContract ?? this.sessionManager.getGoalContract();
      const { activeTools, supplementaryBlocks } = buildHarnessPromptContext({
        cwd: this.cwd,
        sessionId: this.sessionManager.getSessionId(),
        allTools: allAgentTools,
        agent,
        planMode,
        compactionMode,
        contextUsagePct,
        goalContract: activeGoalContract,
        goalWorkflowConfig: options.goalWorkflowConfig,
        goalEnrichmentBlock: iteration === 0 ? options.goalEnrichmentBlock : null,
        icmStageContext: options.icmStageContext ?? null,
      });
      if (options.ultraworkEnabled || iterSettings.ultraworkEnabled) {
        supplementaryBlocks.push('<ultrawork_directive>\nYou are in ULTRAWORK mode. Plan thoroughly, execute tools in parallel where safe, leave zero shortcuts, verify with real evidence, and complete the full scope.\n</ultrawork_directive>');
      }
      if (options.gstackEnabled || iterSettings.gstackEnabled) {
        supplementaryBlocks.push(getGstackDirective(detectModelTier(modelName)));
      }
      const messages = this.sessionManager.buildSessionContext().messages;
      const transformed = this.transformContext(messages);
      const providerMessages = this.convertToLlm(transformed, agent, modelName, supplementaryBlocks);
      clampProviderMessagesToBudget(providerMessages, contextLimit, compactionMode, '[Legacy]');
      const effectiveThinkingBudget = (this.providerRegistry.getSettings().agentThinkingOverrides?.[agent.id]) ?? 0;

      // Stage B: callProvider
      let responseText = '';
      let toolCalls: ToolCallRef[] = [];
      let iterDoneReason: string | undefined;
      let lastTaskParseAt = 0;
      let pendingPersistTasks: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' | 'aborted' }> | null = null;
      try {
        const result = await this.callProvider(
          provider, providerMessages, modelName, agent, requestId, signal,
          (update: { type: string; delta?: string; accumulated?: string; rawChunk?: string; toolCalls?: ToolCallRef[] }) => {
            if (update.type === 'text') {
              if (update.delta !== undefined) {
                if (update.delta.length > 0) {
                  this.emit({ type: 'text', requestId, delta: update.delta }, true);
                }
              } else if (update.accumulated !== undefined) {
                this.emit({ type: 'text', requestId, accumulated: update.accumulated });
              }
              // Real-time task list parsing (throttled to completed lines / closing tags)
              const rawChunk = update.rawChunk ?? update.delta ?? '';
              const now = Date.now();
              if (
                update.accumulated &&
                (rawChunk.includes('\n') || rawChunk.includes('</task_list>')) &&
                now - lastTaskParseAt >= 250
              ) {
                lastTaskParseAt = now;
                const txt = update.accumulated;
                if (txt.includes('<task_list>') || MD_CHECKBOX_REGEX.test(txt)) {
                  const tasks = AgentLoop.parseTaskList(txt);
                  if (tasks.length > 0) {
                    const hash = tasks.map(t => t.id + t.status).join('|');
                    if (hash !== lastTaskHash) {
                      lastTaskHash = hash;
                      pendingPersistTasks = tasks;
                      this.emit({ type: 'task_update', requestId, agentId, model: modelName, tasks });
                    }
                  }
                }
              }
            } else if (update.type === 'tool_calls') {
              this.emit({ type: 'tool_calls', requestId, toolCalls: update.toolCalls ?? [] });
            }
          },
          activeTools,
        );
        responseText = result.text;
        toolCalls = result.toolCalls;
        iterDoneReason = result.doneReason;
        if (result.usage) lastResponseUsage = result.usage;
        this.consecutiveErrorCount = 0;

        if (responseText && (responseText.includes('<task_list>') || MD_CHECKBOX_REGEX.test(responseText))) {
          const tasks = AgentLoop.parseTaskList(responseText);
          if (tasks.length > 0) {
            const hash = tasks.map(t => t.id + t.status).join('|');
            pendingPersistTasks = tasks;
            if (hash !== lastTaskHash) {
              lastTaskHash = hash;
              this.emit({ type: 'task_update', requestId, agentId, model: modelName, tasks });
            }
          }
        }
        if (pendingPersistTasks && pendingPersistTasks.length > 0) {
          this._persistTasks(pendingPersistTasks, lastTaskHash);
        }

        if (responseText.trim().length === 0 && toolCalls.length === 0 && result.thoughts && result.thoughts.trim().length > 0) {
          log.info('[Pi] Model produced thinking but no text/tools — surfacing thoughts as response');
          responseText = result.thoughts.trim();
          this.emit({ type: 'text', requestId, accumulated: responseText });
        }
      } catch (err: unknown) {
        if (signal?.aborted) {
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }
        const msg = describeError(err);
        log.error(`[Pi] Provider error: ${msg}`);

        const isRetryable = msg.includes('HTTP 500') || msg.includes('HTTP 503') || msg.includes('fetch failed');
        if (isRetryable && iteration < maxIterations - 1) {
          this.consecutiveErrorCount++;
          if (this.consecutiveErrorCount >= 5) {
            log.error(`[Pi] Hard stop: ${this.consecutiveErrorCount} consecutive errors`);
            this.emit({ type: 'error', requestId, error: 'Stopped after ' + this.consecutiveErrorCount + ' consecutive errors. Server may be down.' });
            this.emit({ type: 'done', requestId, doneReason: 'error' });
            return;
          }
          log.warn(`[Pi] Retryable error (attempt ${this.consecutiveErrorCount}/5) — retrying`);
          this.emit({ type: 'error', requestId, error: msg + ` (retry ${this.consecutiveErrorCount}/5)` });
          await new Promise<void>(r => { const t = setTimeout(r, 3000); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
          if (signal?.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }
          iteration++;
          continue;
        }

        this.emit({ type: 'error', requestId, error: msg });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }

      if (signal?.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }

      if (responseText.trim().length === 0 && toolCalls.length === 0) {
        consecutiveEmptyResponses++;
        if (consecutiveEmptyResponses <= MAX_CONSECUTIVE_EMPTY_RESPONSES && iteration < maxIterations - 1) {
          // Empty response mid-run usually means context overflow truncated the output.
          // Compact aggressively and inject a corrective recovery message so the model
          // can resume rather than silently dropping the whole run.
          log.warn(`[Legacy] Empty response (${consecutiveEmptyResponses}/${MAX_CONSECUTIVE_EMPTY_RESPONSES}) — compacting context and injecting corrective message`);
          await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, undefined, 0.25);
          if (signal?.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }
          this.sessionManager.appendMessage({
            id: this.genId(), role: 'user',
            content: 'Your last response was empty. This usually means your output was cut off due to context limits. I have compacted the conversation history. Please respond with your next action — either a tool call or a text response.',
            agentId, timestamp: Date.now(),
          });
          iteration++;
          continue;
        }
        if (consecutiveEmptyResponses > MAX_CONSECUTIVE_EMPTY_RESPONSES) {
          log.warn(`[Legacy] Stopped after ${consecutiveEmptyResponses} consecutive empty responses`);
          this.emit({ type: 'error', requestId, error: `Stopped after ${consecutiveEmptyResponses} consecutive empty responses from the model.` });
        } else {
          log.warn('[Legacy] Empty response at final iteration — stopping');
        }
        break;
      }
      consecutiveEmptyResponses = 0;

      // Final task list check after streaming completes. An update_task_list
      // call is the model's explicit report and takes precedence over the text.
      const toolListText = taskListTextFromToolCalls(toolCalls);
      if (toolListText || responseText.includes('</task_list>') || MD_CHECKBOX_REGEX.test(responseText)) {
        const toolTasks = toolListText ? AgentLoop.parseTaskList(toolListText) : [];
        const tasks = toolTasks.length > 0 ? toolTasks : AgentLoop.parseTaskList(responseText);
        if (tasks.length > 0) {
          const hash = tasks.map(t => t.id + t.status).join('|');
          if (hash !== lastTaskHash) {
            lastTaskHash = hash;
            this.emit({ type: 'task_update', requestId, agentId, model: modelName, tasks });
          }
          this._persistTasks(tasks, hash);
        }
      }

      // Stage C: Log assistant response
      if (responseText || toolCalls.length > 0) {
        // Only strip plain-text <think> blocks when thinking is disabled.
        // When budget > 0, think content is already routed to thought_delta by the provider.
        const displayText = effectiveThinkingBudget === 0 ? cleanResponseText(responseText) : responseText;
        this.sessionManager.appendMessage({
          id: this.genId(),
          role: 'assistant',
          content: AgentLoop.stripControlTags(AgentLoop.stripTaskListMarkup(displayText)),
          agentId,
          timestamp: Date.now(),
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        });

        // RC4-5: Persistent memory extraction hook (async)
        if (this.memoryStore && responseText.length > 0 && !signal?.aborted) {
          extractMemoriesLLMAsync(
            userMessage,
            responseText,
            this.memoryStore,
            this.providerRegistry,
            this.modelManager,
            agentId,
            this.sessionManager.getSessionId(),
            signal,
          ).catch(err => log.error('[Pi] Memory extraction error:', err));
        }
      }

      // Stage D: Tool execution
      if (toolCalls.length > 0) {
        // Doom-loop detection
        if (this.isDoomLoop(toolCalls)) {
          this.doomRecoveryCount++;
          for (const tc of toolCalls) {
            this.sessionManager.appendToolResult(tc.id, '[Blocked: doom loop detected — identical tool call repeated]');
          }
          if (this.doomRecoveryCount > MAX_DOOM_RECOVERIES) {
            log.warn('[Pi] Doom loop max recoveries exhausted — stopping');
            this.emit({ type: 'error', requestId, error: 'Doom loop: identical tool calls repeated. Stopping.' });
            this.emit({ type: 'done', requestId, doneReason: 'doom_loop' });
            return;
          }
          log.warn(`[Pi] Doom loop — recovery ${this.doomRecoveryCount}/${MAX_DOOM_RECOVERIES}`);
          this.recentToolSignatures = [];
          const lastTool = toolCalls[0]?.function.name ?? 'unknown';
          const READ_ONLY_TOOLS = new Set(['list_dir', 'read_file', 'glob', 'search_code', 'git_status', 'git_log', 'git_diff']);
          const loopingOnReadOnly = toolCalls.every(tc => READ_ONLY_TOOLS.has(tc.function.name));
          this.sessionManager.appendMessage({
            id: this.genId(), role: 'user',
            content: loopingOnReadOnly
              ? `STOP: You have called \`${lastTool}\` with repeated arguments ${DOOM_LOOP_THRESHOLD} times without making progress. Do NOT repeat the same inspection call. Follow the user's original instructions: inspect a different existing file, apply a change only if edits were requested, or respond with your findings/plan now.`
              : `STOP: You called \`${lastTool}\` with the same arguments ${DOOM_LOOP_THRESHOLD} times. The result has not changed. Use a different tool or different arguments.`,
            agentId, timestamp: Date.now(),
          });
          iteration++;
          continue;
        }

        // Execute tools with approval gating
        if (
          !checkpointAttempted &&
          (toolCalls.some((tc) => !isParallelSafeTool(this.toolRegistry.normalizeToolName(tc.function.name))) ||
            hooksEngine.hasActiveToolHooks(this.cwd))
        ) {
          await ensurePreEditCheckpoint();
        }
        const results = await this.executeToolCalls(toolCalls, requestId, agentId, signal, approvalMode, agent, planMode);
        for (const res of results) {
          this.sessionManager.appendToolResult(res.toolCallId, capToolOutput(res.output, contextLimit, this.sessionManager.getTokenUsage()), res.metadata);
        }
        identicalTextOnlyCount = 0; // tool calls = real progress; reset the repetition guard
        lastTextOnlyResponse = '';

        if (signal?.aborted) {
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }

        // Compaction after tool execution
        await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName);
        if (signal?.aborted) {
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }

        // Guard-rail: if tool results pushed context past threshold, force aggressive compaction
        const postToolTokens = this.sessionManager.getTokenUsage();
        const postToolCompactionMode = this.providerRegistry.getSettings().compactionMode ?? 'hybrid';
        const guardRatio = postToolCompactionMode === 'model' ? 0.90 : compactionRatio;
        const guardThreshold = Math.floor(contextLimit * guardRatio);
        if (postToolTokens > guardThreshold) {
          log.info(`[Legacy] Post-tool context at ${Math.round(postToolTokens / contextLimit * 100)}% — guard-rail compaction`);
          const aggressiveRatio = Math.max(0.40, compactionRatio - 0.25);
          await compactor.maybeCompact(requestId, contextLimit, signal ?? new AbortController().signal, agentId, modelName, aggressiveRatio);
          if (signal?.aborted) {
            this.emit({ type: 'done', requestId, doneReason: 'aborted' });
            return;
          }
        }

        const allTerminated = results.length > 0 && results.every(r => r.terminate);
        if (allTerminated) {
          log.info(`[Pi] Tools returned terminate: true — stopping`);
          break;
        }

        // Truncation continuation: if the response was cut off mid-tool-call, inject
        // a continuation prompt so the model can complete its work.
        if (iterDoneReason === 'length') {
          truncationContinuationCount++;
          if (truncationContinuationCount < 3) {
            log.warn(`[Legacy] Response truncated (doneReason=length) — requesting continuation (${truncationContinuationCount}/3)`);
            const truncatedToolNames = toolCalls.map(tc => tc.function.name).join(', ');
            this.sessionManager.appendMessage({
              id: this.genId(), role: 'user',
              content: `Your previous response was cut off while making tool calls (${truncatedToolNames}). The tool results are included above. If any tool calls were incomplete or if you had more actions to take, continue now.`,
              agentId, timestamp: Date.now(),
            });
          } else {
            log.warn(`[Legacy] Truncation continuation limit reached (${truncationContinuationCount}) — stopping`);
            break;
          }
        }

        iteration++;
        continue;
      }

      // Stage E: No tool calls — check for stalled iterations, completion, or steering
      if (toolCalls.length === 0 && iteration >= 2) {
        const isStalled = responseText.trim().length === 0 ||
          /^\s*(?:<think>\s*<\/think>\s*)*\s*$/.test(responseText) ||
          (responseText.trim().length < 50 && !/[.!?]/.test(responseText));
        if (isStalled) {
          this.consecutiveStalledIters++;
          log.warn(`[Pi] Stalled iteration ${this.consecutiveStalledIters}/${STALLED_LOOP_THRESHOLD} — no tool calls, trivial text`);
          if (this.consecutiveStalledIters >= STALLED_LOOP_THRESHOLD) {
            log.warn('[Pi] Stalled loop detected — force stopping');
            this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
            return;
          }
        } else {
          this.consecutiveStalledIters = 0;
        }
      }

      // ── EXPLICIT CONTROL SIGNALS — the ONLY clean stops for a text-only turn ──
      // No natural-language completion regex (it false-positives on operation-level
      // narration → premature stops, the recurring regression). Only the two
      // explicit tags stop the loop here.
      const signals = AgentLoop.detectControlSignals(responseText);
      if (signals.askUser) {
        log.info('[Legacy] <ask_user> signal — yielding to user for input');
        this.emit({ type: 'done', requestId, doneReason: 'awaiting_user', question: signals.askUser, contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
        return;
      }
      if (signals.done) {
        log.info('[Legacy] <promise>DONE</promise> — task complete, stopping');
        break;
      }

      const normalizedText = responseText.trim();
      const continueTasks = AgentLoop.parseTaskList(responseText);
      const hasIncompleteTasks = continueTasks.some((t) => t.status !== 'completed');

      // In normal mode (!ralphLoop) or Plan Mode, let the model decide when a task is done.
      if (normalizedText.length > 0 && (planMode || !ralphLoop)) {
        log.info(
          planMode
            ? '[Legacy] Plan Mode text-only response — stopping cleanly'
            : '[Legacy] Text-only response in normal mode — stopping cleanly',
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
          log.warn(`[Legacy] Repetition guard: ${identicalTextOnlyCount} consecutive identical text-only responses — stopping`);
          this.emit({ type: 'error', requestId, error: `Stopped: the model repeated the same text-only response ${IDENTICAL_TEXT_STOP_THRESHOLD} times in a row.` });
          break;
        }
      }

      if (ralphLoop && ralphIteration >= ralphMaxIterations) {
        log.warn(`[Legacy] Ralph-Loop max iterations (${ralphMaxLabel}) reached — stopping`);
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
        id: this.genId(),
        role: 'user',
        content: `${ralphPrefix}${nudgeBody}${taskListBlock}`,
        agentId,
        timestamp: Date.now(),
      });
      if (ralphLoop) {
        this.emit({ type: 'text', requestId, accumulated: `\n\n---\n🔄 Ralph-Loop: iteration ${ralphIteration}/${ralphMaxLabel} — continuing...\n---\n\n` });
      }
      iteration++;
      continue;
    }

    if (iteration >= maxIterations) {
      log.warn(`[Pi] Hit maxIterations (${maxIterations}) — stopping`);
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
          await ensurePreEditCheckpoint();
          const prevTextLen = this.sessionManager.buildSessionContext().messages.length;
          const remediationCap = Math.min(8, maxIterations);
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
            maxIterOverride: remediationCap,
            maxIterations: remediationCap,
          });
          const msgs = this.sessionManager.buildSessionContext().messages.slice(prevTextLen);
          const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant');
          return lastAsst?.content ?? '';
        },
        emit: (ev) => this.emit(ev),
        logPrefix: '[Legacy]',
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
        logPrefix: '[Legacy]',
        runAuthorTurn: async (remediationPrompt) => {
          const prevTextLen = this.sessionManager.buildSessionContext().messages.length;
          const remediationCap = Math.min(8, maxIterations);
          await this.run({
            ...options,
            requestId: `${requestId}-rem-${Date.now()}`,
            userMessage: remediationPrompt,
            autoAudit: false,
            ralphLoop: false,
            maxIterOverride: remediationCap,
            maxIterations: remediationCap,
          });
          const msgs = this.sessionManager.buildSessionContext().messages.slice(prevTextLen);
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
      usage: lastResponseUsage ? {
        promptTokens: lastResponseUsage.promptTokens,
        completionTokens: lastResponseUsage.completionTokens,
        totalTokens: lastResponseUsage.totalTokens,
      } : undefined,
    });
    } finally {
      unregisterCompactionSession(sessionId, this.sessionManager);
      await runLifecycleHook('Stop', { cwd: this.cwd, sessionId, agentId });
    }
  }

  // ─── Public: force compaction (called by IPC compact button) ────────────────

  async forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void> {
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });
    await compactor.forceCompact(requestId, contextLimit, signal, agentId);
  }

  // ─── Pipeline stages ─────────────────────────────────────────────────────────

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

  private transformContext(messages: OrchestratorMessage[]): OrchestratorMessage[] {
    const filtered = messages.filter(m => !('isThinking' in m && (m as unknown as Record<string, unknown>).isThinking));
    return this.sessionManager.maskObservations(filtered);
  }

  private convertToLlm(
    messages: OrchestratorMessage[],
    agent: AgentDefinition,
    modelName: string,
    supplementaryBlocks: string[] = [],
  ): ProviderMessage[] {
    const skills = this.skillRegistry.list();
    const forceFull = this.forceFullPrompt;
    const settings = this.providerRegistry.getSettings();
    const thinkingOverride = settings.agentThinkingOverrides?.[agent.id];
    const effectiveThinkingBudget = thinkingOverride ?? 0;
    const systemPrompt = getAgentSystemPrompt(agent, skills, [], modelName, undefined, forceFull, effectiveThinkingBudget, this.currentContextLimit) +
      (offersTaskListTool(agent.id) && (agent.tools?.length ?? 0) > 0 ? '\n\n' + TASK_LIST_TOOL_PROMPT : '');
    const memoryBlock = this.memoryStore?.buildContextBlock();
    // Project knowledge wiki read-back (FIX_PLAN E3): inject existing wiki
    // knowledge for the current query instead of re-deriving via RAG.
    const lastUserMsg = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
    const wikiBlock = new SyntheticWiki(this.cwd).buildReadBackBlock(lastUserMsg);
    const finalSystemPrompt = [systemPrompt, memoryBlock, wikiBlock, ...supplementaryBlocks].filter(Boolean).join('\n\n');
    const providerMessages: ProviderMessage[] = [{ role: 'system', content: finalSystemPrompt }];

    for (const m of messages) {
      if (m.role === 'tool') {
        providerMessages.push({ role: 'tool', content: m.content || '', toolCallId: m.toolCallId, toolName: m.toolName });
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
    return providerMessages;
  }

  private async callProvider(
    provider: import('../providers/types').AIProvider,
    messages: ProviderMessage[],
    model: string,
    agent: AgentDefinition,
    requestId: string,
    signal?: AbortSignal,
    updateCallback?: (update: { type: string; delta?: string; accumulated?: string; rawChunk?: string; toolCalls?: ToolCallRef[] }) => void,
    activeTools?: ToolDefinition[],
  ) {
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

    const toolsForRequest = activeTools ?? this.resolveAgentTools(agent);
    const unifiedTools: UnifiedToolDef[] = toolsForRequest.map((tool) => ({
      name: tool.id,
      description: tool.description,
      parameters: toolParamsToSchema(tool.parameters),
    }));

    const settings = this.providerRegistry.getSettings();
    const modelInfo = this.modelManager.getModel(model);

    let responseText = '';
    let toolCalls: ToolCallRef[] = [];
    let usage: TokenUsage | undefined;
    let accumulatedThoughts = '';
    let doneReason: string | undefined;

    const thinkingOverride = settings.agentThinkingOverrides?.[agent.id];
    const requestObj: ProviderRequest = {
      model,
      messages,
      tools: unifiedTools.length > 0 ? unifiedTools : undefined,
      temperature: settings.temperatureOverride ?? agent.temperature,
      maxTokens: settings.maxTokensOverride ?? agent.maxTokens ?? (
      // Heuristic: code tasks need more tokens; use content signal from messages
      messages.some(m => m.content?.includes('```') || m.content?.includes('implement') || m.content?.includes('write code'))
        ? 8192 : 4096
    ),
      contextLength: resolveEffectiveContextLimit({ modelInfo, providerId: provider.id, settings }),
      ...(thinkingOverride && thinkingOverride > 0 ? { enableThinking: true, thinkingBudget: thinkingOverride } : {}),
      ...(this.currentEnableWebSearch ? { enableWebSearch: true } : {}),
      signal,
    };

    // Tool call temperature adaptation: local models produce more reliable
    // tool calls at lower temperatures. Cap at 0.3 when tools are provided.
    if (unifiedTools.length > 0 && settings.temperatureOverride === undefined) {
      const toolCallMaxTemp = 0.3;
      if ((requestObj.temperature as number ?? 1) > toolCallMaxTemp) {
        requestObj.temperature = toolCallMaxTemp;
      }
    }

    // Wire llama-server settings from provider settings
    if (settings.reasoningFormat) {
      requestObj.reasoningFormat = settings.reasoningFormat;
    }
    // KV cache prefill is incompatible with thinking mode — llama.cpp rejects
    // requests with both enabled. Skip when thinking is active.
    if (settings.prefillKvCache && !requestObj.enableThinking) {
      requestObj.prefillKvCache = settings.prefillKvCache;
    }
    if (settings.stripThinkingFromHistory) {
      requestObj.stripThinkingFromHistory = settings.stripThinkingFromHistory;
      // Strip thinking content from messages to save tokens
      requestObj.messages = SessionManager.stripThinkingFromMessages(requestObj.messages);
    }

    if (signal?.aborted) {
      return { text: '', toolCalls: [], usage: undefined, thoughts: '', doneReason: 'aborted' };
    }

    const providerId = String(provider.id ?? '');
    const gpuPermit = isLocalInferenceProvider(providerId)
      ? await localInferenceScheduler.acquire({
          slotId: this.parallelSlotId ?? this.sessionManager.getSessionId(),
          provider: providerId,
          model,
          endpointKey: resolveLocalEndpointKey(providerId, model, settings),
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
          this.emit({ type: 'text', requestId, accumulated: '' });
          this.emit({ type: 'thought_delta', requestId, accumulated: '' });
          this.emit({ type: 'provider_fallback', requestId, ...notice });
        },
        run: async ({ provider: activeProv, providerId: activePid, model: activeMod }) => {
          responseText = '';
          accumulatedThoughts = '';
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
              updateCallback?.({ type: 'text', delta: remText, accumulated: responseText, rawChunk: '' });
            }
            const remThought = thoughtRedactor.flush();
            if (remThought) {
              this.emit({ type: 'thought_delta', requestId, delta: remThought }, true);
            }
          };
          const attemptReq = activeMod === requestObj.model ? requestObj : { ...requestObj, model: activeMod };
          try {
            for await (const chunk of activeProv.stream(attemptReq)) {
              if (signal?.aborted) break;

              if (chunk.type === 'text') {
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                responseText += chunk.text;
                const safeDelta = textRedactor.push(chunk.text);
                if (safeDelta || chunk.text.includes('\n') || chunk.text.includes('</task_list>')) {
                  updateCallback?.({ type: 'text', delta: safeDelta, accumulated: responseText, rawChunk: chunk.text });
                }
              } else if (chunk.type === 'thinking') {
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                accumulatedThoughts += chunk.text;
                const safeThought = thoughtRedactor.push(chunk.text);
                if (safeThought) {
                  this.emit({ type: 'thought_delta', requestId, delta: safeThought }, true);
                }
              } else if (chunk.type === 'citations' && chunk.citations?.length) {
                this.emit({ type: 'citations', requestId, citations: chunk.citations });
              } else if (chunk.type === 'tool_calls') {
                if (firstOutputMs === null) firstOutputMs = Date.now();
                const newCalls = chunk.toolCalls.map(tc => ({
                  id: tc.id,
                  function: { name: tc.name, arguments: tc.arguments as Record<string, unknown> },
                }));
                toolCalls.push(...newCalls);
                updateCallback?.({ type: 'tool_calls', toolCalls });
              } else if (chunk.type === 'done') {
                flushRedactors();
                if (chunk.usage) {
                  usage = { ...chunk.usage };
                }
                if (chunk.doneReason) doneReason = chunk.doneReason;
              } else if (chunk.type === 'error') {
                flushRedactors();
                throw new Error(chunk.error || 'Provider stream error');
              }
            }
          } finally {
            flushRedactors();
          }
        },
      });
    } finally {
      gpuPermit?.release();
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
        log.info(`[Pi] Extracted ${extracted.length} tool call(s) from text`);
        toolCalls = extracted;
        updateCallback?.({ type: 'tool_calls', toolCalls });
      }
    }

    return { text: responseText, toolCalls, usage, thoughts: accumulatedThoughts, doneReason };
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
        logPrefix: '[Pi]',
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

  // ─── Doom-loop detection ─────────────────────────────────────────────────────

  private isDoomLoop(toolCalls: ToolCallRef[]): boolean {
    const sig = toolCalls
      .map(tc => tc.function.name + ':' + JSON.stringify(tc.function.arguments))
      .sort()
      .join('|');

    this.recentToolSignatures.push(sig);
    if (this.recentToolSignatures.length > DOOM_LOOP_THRESHOLD) {
      this.recentToolSignatures.shift();
    }
    if (this.recentToolSignatures.length < DOOM_LOOP_THRESHOLD) return false;
    return this.recentToolSignatures.every(s => s === this.recentToolSignatures[0]);
  }

  // ─── Approval gating ─────────────────────────────────────────────────────────

  /** Approval mode of the run in progress — sub-agents inherit it. */
  private currentApprovalMode: ApprovalMode = 'destructiveReqConfirm';
  /** The run's mode came from the chat toggle, so the toggle is re-read live. */
  private currentRunFollowsToggle = false;
  /** Whether the run in progress is unattended (blocks shipping actions). */
  private currentUnattended = false;
  private currentIcmStageContext: import('../icm-types').IcmStageRunContext | null = null;

  // ─── Task persistence ────────────────────────────────────────────────────────

  private _persistTasks(tasks: TaskItem[], _hash: string): void {
    const sessionId = this.sessionManager.getSessionId();
    if (!sessionId) return;
    // Session store — appendCustom so task state is recoverable on reload
    this.sessionManager.appendCustom('task_state', tasks);
    // Local file — atomic write to <cwd>/.vibe/tasks/<sessionId>.json
    this.taskPersistence.writeTaskFile(sessionId, tasks);
  }

  // Sub-agent delegation — mirrors AgentLoop.runSubAgent() for delegate tool support.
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
        requestId: this.genId(),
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
        requestId: this.genId(),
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

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private genId(): string {
    return crypto.randomUUID().slice(0, 8);
  }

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
      log.warn('[Pi] Failed to emit event:', msg);
    }
  }
}
