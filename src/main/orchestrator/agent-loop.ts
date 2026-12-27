/**
 * Agent Loop — core execution loop for the Vibe orchestration layer.
 *
 * Flow: user -> LLM -> tool calls -> tool results -> LLM -> ... -> done
 *
 * Handles:
 * - Multi-provider streaming via ProviderRegistry (Ollama, Anthropic, OpenAI, Google, OpenRouter)
 * - Per-agent model/provider override (hybrid mode)
 * - Native tool calls and JSON text-based fallback
 * - Tool execution via ToolRegistry with result feedback
 * - Context compaction when approaching model context limit
 * - Sub-agent delegation (spawning child agent loops)
 * - Abort via AbortController
 * - Real-time OrchestratorStreamEvent IPC to renderer
 *
 * Runs in Electron's main process (Node.js 20+, Electron 28+).
 */

import { describeError } from './providers/error-detail';
import * as crypto from 'crypto';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { join, resolve as resolvePath } from 'path';
import { BrowserWindow, ipcMain } from 'electron';
import log from 'electron-log';
import type {
  AgentId,
  AgentDefinition,
  EngineRunOptions,
  OrchestratorMessage,
  OrchestratorStreamEvent,
  ToolCall,
  ToolCallRef,
  ToolCallState,
  ToolId,
  TaskItemStatus,
} from './types';
import type {
  ProviderMessage,
  UnifiedToolDef,
  ProviderId,
  TokenUsage,
} from './providers/types';
import { DEFAULT_OLLAMA_URL, normalizeOllamaEndpoint, toolParameterSchema } from './providers/types';
import { extractFunctionTagToolCalls } from './tool-call-text';
import { ToolRegistry } from './tool-registry';
import type { ToolResult, ToolContext } from './tool-registry';
import { SessionManager } from './session-manager';
import { countImageParts, IMAGE_ESTIMATE_CHARS } from './image-parts';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { getAgent, getAgentSystemPrompt, cleanResponseText } from './agents';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { UndoManager } from './undo-manager';
import { MCPDefense } from './security/mcp-defense';
import { permissionStore, describeRule } from './permission-store';
import { currentApprovalMode, waitForNoPendingApprovals } from './approval-gate';
import { computeThroughputSample } from './throughput';
import { mightRequireInteractiveApproval } from './permissions';
import { enterNestedEngineSession, isNestedEngineSession, leaveNestedEngineSession } from './tools/ide-engines';
import { resolveIterationLimit, formatIterationLimit } from './iteration-limits';
import { redactStreamEvent, StreamDeltaRedactor } from './secret-redactor';
import { fetchOllama } from './providers/ollama-fetch';
import { providerFailover } from './provider-failover';
import { bumpContextGeneration, recordCacheEvent } from './prompt-cache-clock';
import { MemoryStore } from './memory-store';
import { getDiscoveredToolsPromptBlock } from './cli-tool-discovery';
import { resolveEffectiveContextLimit } from './context-limit';
import { getGstackDirective, detectModelTier } from './gstack-directives';
import { loadSeeds, generateBootContext, checkMessageForRenames } from './project-canary';
import { loadProjectRules } from './project-rules';
import { createTraceAccumulator, finalizeTrace } from './passive-optimizer';
import type { TraceAccumulator, PassiveToolCall } from './passive-optimizer';
import { PassiveOptimizer } from './passive-optimizer';
import { extractMemoriesLLMAsync } from './memory-extractor';
import { ContextCompactor, capToolOutput } from './compaction';
// Token estimation uses fixed CHARS_PER_TOKEN (2.5) to match compaction.ts and session-manager.ts.
// Variable tokenizer rates caused 67% estimation mismatch for qwen models, breaking compaction thresholds.
const CHARS_PER_TOKEN = 2.5;
import { TaskPersistence } from './task-persistence';
import type { TaskItem } from './task-persistence';
import { SyntheticWiki } from './synthetic-wiki';
import { getTMuxManager } from '../tmux-manager';
import { muxManager } from '../mux-manager';
import { executeSingleToolCall, isParallelSafeTool, parseToolArguments } from './tool-pipeline';
import { buildHarnessToolCallbacks } from './harness-middleware';

const READ_ONLY_BASH_RE = /^\s*(cat|head|tail|wc|ls|file|stat|md5sum|sha256sum|sha1sum|du|df|echo|printf|test|true)\b/;

/**
 * True when a bash command consists solely of read-only commands without
 * chaining, subshells, heredocs, or file output redirections (preserving
 * `/dev/null` and file-descriptor duplication exemptions).
 */
export function isBashReadOnlyCommand(cmd: string): boolean {
  if (/[;`]|&&|\|\||[$]\(|<</.test(cmd)) return false;
  const unquoted = cmd
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  const withoutNullOrFdRedir = unquoted
    .replace(/[0-9]*>>?\s*\/dev\/null\b/g, ' ')
    .replace(/[0-9]*>&[0-9]+\b/g, ' ');
  if (/(?:^|[^<>])>>?\s*[^\s&|;)>]/.test(withoutNullOrFdRedir)) return false;
  return cmd.split('|').every(seg => READ_ONLY_BASH_RE.test(seg.trim()));
}

// --- Options ---

interface AgentLoopOptions {
  window: BrowserWindow;
  toolRegistry: ToolRegistry;
  sessionManager: SessionManager;
  modelManager: ModelManager;
  providerRegistry: ProviderRegistry;
  skillRegistry: SkillRegistry;
  templateRegistry: PromptTemplateRegistry;
  cwd: string;
  undoManager?: UndoManager;
  memoryStore?: MemoryStore;
  /** Passive learning system — records traces from every session automatically */
  passiveOptimizer?: import('./passive-optimizer').PassiveOptimizer;
  /**
   * Optional emit callback for non-Electron environments (TUI, CLI) or parallel slots.
   * When provided, AgentLoop calls this instead of window.webContents.send().
   */
  emitCallback?: (event: OrchestratorStreamEvent) => void;
  /** Alias for emitCallback used by parallel session slot runners. */
  onEvent?: (event: OrchestratorStreamEvent) => void;
  /** Originating parallel session slot ID, when running inside or delegated from a parallel slot. */
  parallelSlotId?: string;
}

interface RunOptions extends EngineRunOptions {
  // AgentLoop's internal RunOptions extends the unified EngineRunOptions.
  // agentId is optional here (defaults to current agent) but required in EngineRunOptions.
  // TypeScript allows narrowing required → optional in extending interfaces.
}

// --- Constants ---

const DOOM_LOOP_THRESHOLD = 5;
/** Max doom loop recovery attempts before hard-stopping. When the model repeats
 * identical tool calls, we inject a recovery nudge instead of killing the loop.
 * After this many recoveries we give up entirely. */
const MAX_DOOM_RECOVERIES = 2;
/** Number of consecutive iterations producing ONLY tool call errors before
 * force-stopping. This catches the pattern: model emits garbage tool calls
 * → all fail with "Missing required parameter" → model repeats same garbage.
 * Set to 3 because llama.cpp models often need 1-2 attempts to recover. */
const CONSECUTIVE_ERROR_THRESHOLD = 3;
/** Number of consecutive read-only iterations before force-stopping (prevents verify loops).
 * Set generously (40) because deep codebase audits legitimately read dozens of files. */
const READ_ONLY_LOOP_THRESHOLD = 40;
/** Time threshold (ms) for read-only guard — injects forced summary after 25 minutes of continuous read-only activity. */
const READ_ONLY_TIME_GUARD_MS = 25 * 60 * 1000; // 25 minutes
/** Tools that indicate an agent can write/execute — used to skip verify-loop detection for read-only agents. */
const WRITE_OR_EXEC_TOOLS = new Set(['write_file', 'edit_file', 'bash', 'git_stage', 'git_commit', 'delegate']);
const COMPACTION_THRESHOLD_RATIO = 0.75;
const MAX_TOOL_NUDGE_RETRIES = 2;
/** Completion signals: if any of these appear in the response text the loop stops.
 * These strings indicate the model considers the task complete. */
const COMPLETION_SIGNALS = [
  '<promise>DONE</promise>',
  '<promise>',
  '<DONE>',
  '[DONE]',
  '[TASK COMPLETE]',
  '[COMPLETED]',
  '<finished>'
];
/** Number of consecutive stalled iterations (no tool calls + trivial/empty text) before force-stopping.
 * Catches the degenerate case where the model returns empty thinking or short text with no tool calls
 * iteration after iteration, and the "Please continue." injection just feeds the loop. Set to 8 because
 * agents sometimes need a couple of "Please continue" nudges before producing useful output. */
const STALLED_LOOP_THRESHOLD = 8;
/** Regex to detect markdown checkbox task items (used in streaming hot path).
 * Must stay in sync with the character set in parseTaskList Strategy 2. */
const MD_CHECKBOX_REGEX = /^[-*]\s+\[[ xX→>✓✔]\]\s+/m;

// Per-family compaction thresholds: smaller models need earlier compaction to preserve quality
const COMPACTION_THRESHOLD_BY_SIZE: Record<string, number> = {
  tiny:   0.50,   // 1-3B: very limited context, compact early
  small:  0.55,   // 7-9B: still constrained
  medium: 0.65,   // 14-15B: moderate headroom
  large:  0.75,   // 35B+: standard threshold
  cloud:  0.80,   // Cloud models: generous context windows
};

function getCompactionThreshold(modelInfo: { contextLength: number; provider: string } | undefined, modelName?: string): number {
  if (!modelInfo) return COMPACTION_THRESHOLD_RATIO;
  if (modelInfo.provider !== 'ollama' && modelInfo.provider !== 'llamacpp') return COMPACTION_THRESHOLD_BY_SIZE.cloud;

  const ctx = modelInfo.contextLength;
  let baseThreshold: number;
  if (ctx <= 8192)  baseThreshold = COMPACTION_THRESHOLD_BY_SIZE.tiny;
  else if (ctx <= 32768) baseThreshold = COMPACTION_THRESHOLD_BY_SIZE.small;
  else baseThreshold = 0.80;

  const familyAdj = getFamilyCompactionAdjustment(modelName || '');
  return Math.max(0.50, Math.min(0.90, baseThreshold + familyAdj));
}

// Per-family compaction adjustments: families that lose quality faster with long context
// get compacted earlier (negative), families with good long-context handling can wait (positive).
const FAMILY_COMPACTION_ADJUSTMENTS: Record<string, number> = {
  'phi': -0.10,      // Phi loses track fast, compact 10% earlier
  'gemma': -0.05,    // Gemma quality degrades past half context
  'qwen': 0.05,      // Qwen handles context well
  'deepseek': 0.05,  // DeepSeek efficient with context
  'llama': 0.0,      // Llama neutral
  'mistral': 0.0,    // Mistral neutral
};

function getFamilyCompactionAdjustment(modelName: string): number {
  const name = modelName.toLowerCase();
  for (const [family, adj] of Object.entries(FAMILY_COMPACTION_ADJUSTMENTS)) {
    if (name.includes(family)) return adj;
  }
  return 0;
}
// Per-family tool description char budget: some families need shorter descriptions
// to preserve instruction adherence within limited system prompt space.
function getFamilyToolDescriptionBudget(modelName: string): number | undefined {
  const name = modelName.toLowerCase();
  if (name.includes('phi')) return 1500;
  if (name.includes('gemma') || name.includes('codegemma')) return 1500;
  if (name.includes('qwen') || name.includes('deepseek')) return 3000;
  // Other families: no explicit cap (use default budget-aware trimming)
  return undefined;
}

function genId(): string {
  return crypto.randomUUID().slice(0, 8);
}

// ─── Confidence-gated execution (T13) ─────────────────────────────────────────

export interface ConfidenceGate {
  /** Confidence threshold (0-1) above which tools auto-execute */
  autoExecuteThreshold: number;
  /** Tool names that always require confirmation regardless of confidence */
  alwaysConfirmTools: string[];
  /** Whether confidence gating is enabled */
  enabled: boolean;
}

export const DEFAULT_CONFIDENCE_GATE: ConfidenceGate = {
  autoExecuteThreshold: 0.8,
  alwaysConfirmTools: ['bash', 'write_file'],
  enabled: false, // Off by default — user opt-in
};

/**
 * Extract a confidence score (0-1) from assistant text preceding tool calls.
 * Matches patterns like: "confidence: 0.9", "Confidence: high", "[confidence: 85%]"
 * Returns 0.7 (moderate default) when no marker is found.
 */
export function extractConfidence(text: string): number {
  // Pattern 1: "confidence: 0.85" or "confidence:0.9"
  const numericMatch = text.match(/confidence:\s*(\d+\.?\d*)/i);
  if (numericMatch) {
    const val = parseFloat(numericMatch[1]);
    // If > 1, assume percentage (e.g. "confidence: 85")
    return val > 1 ? Math.min(val / 100, 1) : Math.min(val, 1);
  }

  // Pattern 2: "[confidence: 85%]"
  const percentMatch = text.match(/\[confidence:\s*(\d+)%\]/i);
  if (percentMatch) {
    return Math.min(parseInt(percentMatch[1], 10) / 100, 1);
  }

  // Pattern 3: "Confidence: high" / "Confidence: medium" / "Confidence: low"
  const wordMatch = text.match(/confidence:\s*(high|medium|low)/i);
  if (wordMatch) {
    const word = wordMatch[1].toLowerCase();
    if (word === 'high') return 0.9;
    if (word === 'medium') return 0.6;
    return 0.3; // low
  }

  // No confidence marker found — default moderate confidence
  return 0.7;
}

// --- AgentLoop ---

export class AgentLoop {
  private readonly window: BrowserWindow;
  private readonly toolRegistry: ToolRegistry;
  private readonly sessionManager: SessionManager;
  private readonly modelManager: ModelManager;
  private readonly providerRegistry: ProviderRegistry;
  private readonly skillRegistry: SkillRegistry;
  private readonly templateRegistry: PromptTemplateRegistry;
  private readonly cwd: string;
  private recentToolSignatures: string[] = [];
  /** Counts consecutive iterations where every tool call was read-only. */
  private consecutiveReadOnlyIters = 0;
  /** Timestamp when read-only activity started (null when not in read-only mode). */
  private readOnlyStartTime: number | null = null;
  /** Counts consecutive iterations where ALL tool calls failed with errors. */
  private consecutiveErrorIters = 0;
  /** Counts consecutive iterations with no tool calls and trivial/empty text (outside tool-call gate). */
  private consecutiveStalledIters = 0;
  /** How many times we've recovered from doom loops (reset per run). */
  private doomRecoveryCount = 0;
  /** Cache of read_file results by path — prevents doom loops from re-reading the same file. */
  private readFileCache = new Map<string, string>();
  private readonly undoManager: UndoManager | null;
  private readonly memoryStore: MemoryStore | null;
  private readonly passiveOptimizer: import('./passive-optimizer').PassiveOptimizer | null;
  private readonly mcpDefense = new MCPDefense();
  private readonly taskPersistence: TaskPersistence;
  /** Set during run() — true when the caller has enabled auto-approve for this run */
  private currentRunAutoApprove = false;
  private currentPlanMode = false;
  private currentStageAllowedTools: ReadonlySet<string> | null = null;
  private currentApprovalMode: import('./providers/types').ApprovalMode = 'destructiveReqConfirm';
  private currentApprovalFollowsToggle = false;
  /** Explicit thinkingBudget from options.agentOverride (keeps base-agent default disabled for ordinary runs). */
  private currentOverrideThinkingBudget: number | undefined = undefined;
  /** Ralph-Loop iteration counter — reset at run start, incremented each continuation */
  private _ralphIteration: number = 1;
  /** Consecutive compaction failures — trips circuit breaker at MAX_COMPACTION_FAILURES */
  private _compactionFailures = 0;
  private static readonly MAX_COMPACTION_FAILURES = 3;

  constructor(options: AgentLoopOptions) {
    this.window = options.window;
    this.toolRegistry = options.toolRegistry;
    this.sessionManager = options.sessionManager;
    this.modelManager = options.modelManager;
    this.providerRegistry = options.providerRegistry;
    this.skillRegistry = options.skillRegistry;
    this.templateRegistry = options.templateRegistry;
    this.cwd = options.cwd;
    this.undoManager = options.undoManager ?? null;
    this.memoryStore = options.memoryStore ?? null;
    this.passiveOptimizer = options.passiveOptimizer ?? null;
    this.emitCallback = options.onEvent ?? options.emitCallback ?? null;
    this.parallelSlotId = options.parallelSlotId;
    this.taskPersistence = new TaskPersistence(options.cwd);
  }

  private emitCallback: ((event: OrchestratorStreamEvent) => void) | null = null;
  private parallelSlotId: string | undefined;

  /**
   * Persist accumulated assistant text to session before stopping/recovery.
   * This prevents generated content from being lost when the loop terminates
   * or injects a recovery message.
   */
  private persistAccumulatedText(responseText: string, agentId: AgentId, context: string): void {
    if (responseText.trim().length > 0) {
      const preservedMsg: OrchestratorMessage = {
        id: genId(),
        role: 'assistant',
        content: responseText,
        agentId,
        timestamp: Date.now(),
      };
      this.sessionManager.appendMessage(preservedMsg);
      log.info(`[AgentLoop] Persisted ${responseText.length} chars of assistant text (${context})`);
    }
  }

  // === Public: run a full agent loop ===

  async run(options: RunOptions): Promise<void> {
    const { requestId, userMessage, signal: externalSignal } = options;
    // OMO framework agents (Sisyphus etc.) default to autoApprove for autonomous operation
    const agentId: AgentId = options.agentId ?? 'sisyphus';
    log.info(`[AgentLoop] run() START: agent="${agentId}" requestId="${requestId}" window=${!!this.window} emitCallback=${!!this.emitCallback} toolRegistry=${this.toolRegistry.listIds().length} tools`);
    // Store autoApprove, approvalMode, and planMode for this run — accessible by executeSingleTool
    this.currentRunAutoApprove = options.autoApprove ?? false;
    this.currentPlanMode = options.planMode ?? false;
    this.currentApprovalMode = options.approvalMode ??
      (this.currentRunAutoApprove ? 'autoApproveAll' : 'destructiveReqConfirm');
    this.currentApprovalFollowsToggle = options.approvalFollowsToggle ?? false;
    // Reset Ralph-Loop counter for each new run (prevents stale counter from prior runs)
    this._ralphIteration = 1;
    this._compactionFailures = 0;
    this.recentToolSignatures = [];
    this.consecutiveReadOnlyIters = 0;
    this.readOnlyStartTime = null;
    this.consecutiveStalledIters = 0;
    this.consecutiveErrorIters = 0;
    this.doomRecoveryCount = 0;
    this.readFileCache.clear();

    // Passive trace accumulator — records tool calls for background learning
    let traceAcc: TraceAccumulator | null = null;
    let traceDoneReason = 'unknown';

    this.currentOverrideThinkingBudget = options.agentOverride?.thinkingBudget;
    let elevatedMaxTokensState: { prev: number | undefined; elevatedTo: number } | null = null;

    let agent: AgentDefinition;
    try {
      const baseAgent = getAgent(agentId);
      agent = options.agentOverride ? { ...baseAgent, ...options.agentOverride } : baseAgent;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.emit({ type: 'error', requestId, error: errMsg });
      this.emit({ type: 'done', requestId, doneReason: 'error' });
      return;
    }

    const abortController = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort();
      } else {
        externalSignal.addEventListener('abort', () => abortController.abort(), { once: true });
      }
    }

    // Optional per-run timeout: abort after timeoutMs if set
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        log.warn('[AgentLoop] Hard timeout reached (' + options.timeoutMs + 'ms) — aborting run');
        abortController.abort();
      }, options.timeoutMs);
    }
    const signal = abortController.signal;

    // Clear timeout on completion (success or error)
    const clearRunTimeout = () => { if (timeoutHandle !== null) { clearTimeout(timeoutHandle); timeoutHandle = null; } };
    // Adaptive model routing: assess complexity and dynamically select model.
    // The adaptive result overrides the static assignment when complexity warrants it,
    // UNLESS the user has set a manual per-agent override (which is respected as-is).
    let adaptiveProviderId: ProviderId | null = null;
    let adaptiveModelName: string | null = null;
    try {
      const adaptiveResult = this.modelManager.getAdaptiveModel(
        agent.id,
        options.userMessage,
        this.sessionManager.getEntries().length,
      );
      // Only apply the adaptive result when complexity is moderate or complex AND
      // there's no manual per-agent override set by the user.
      const hasManualOverride = this.providerRegistry.getSettings().agentModelOverrides[agent.id];
      if (!hasManualOverride && (adaptiveResult.assessment.level === 'complex' || adaptiveResult.assessment.level === 'moderate')) {
        adaptiveProviderId = adaptiveResult.provider;
        adaptiveModelName = adaptiveResult.model;
        log.info(
          '[AgentLoop] Adaptive routing: ' + adaptiveResult.assessment.level +
          ' (score=' + adaptiveResult.assessment.score.toFixed(2) + ') → ' +
          adaptiveResult.provider + '/' + adaptiveResult.model,
        );
      }
    } catch (adaptiveErr: unknown) {
      const adaptiveMsg = adaptiveErr instanceof Error ? adaptiveErr.message : String(adaptiveErr);
      log.debug('[AgentLoop] Adaptive routing unavailable:', adaptiveMsg);
    }

    // --- Resolve provider + model for this agent ---
    let assignment = this.modelManager.getAssignment(agentId);
    if (!assignment) {
      // Fallback: pick the best available assignment — prefer coding/reasoning agents
      // (most capable models) over utility agents to avoid tier mismatch.
      const allAssignments = this.modelManager.getAssignments();
      const preferred = allAssignments.find((a) => a.agentId === 'build' || a.agentId === 'junior' || a.agentId === 'coder')
        ?? allAssignments.find((a) => a.agentId === 'sisyphus' || a.agentId === 'atlas')
        ?? allAssignments[0];
      if (preferred) {
        assignment = preferred;
        log.warn(
          '[AgentLoop] No model assigned for agent "' + agentId +
          '" — falling back to ' + assignment.provider + '/' + assignment.modelName,
        );
      } else {
        this.emit({
          type: 'error',
          requestId,
          error: 'No model assigned for agent "' + agentId + '". Run model refresh first.',
        });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }
    }

    const providerId = (adaptiveProviderId ?? assignment.provider) as ProviderId;
    const modelName = adaptiveModelName ?? assignment.modelName;
    const provider = this.providerRegistry.getProvider(providerId);
    if (!provider) {
       log.error(`[AgentLoop] Provider "${providerId}" NOT FOUND in registry`);
    }

    if (!provider || !provider.isConfigured()) {
      const reason = !provider ? 'not found' : 'not configured';
      log.error(`[AgentLoop] Provider "${providerId}" is ${reason} for agent "${agentId}".`);
      this.emit({
        type: 'error',
        requestId,
        error: 'Provider "' + providerId + '" is ' + reason + ' for agent "' + agentId + '".',
      });
      this.emit({ type: 'done', requestId, doneReason: 'error' });
      return;
    }

    // Initialize passive trace accumulator
    if (this.passiveOptimizer) {
      traceAcc = createTraceAccumulator(requestId, agentId, modelName);
    }

    let modelInfo = this.modelManager.getModel(modelName);
    if (!modelInfo && (providerId === 'ollama' || providerId === 'llamacpp') && typeof this.providerRegistry.refreshProviderModels === 'function') {
      try {
        await this.providerRegistry.refreshProviderModels(providerId);
        modelInfo = this.modelManager.getModel(modelName);
      } catch (_refreshErr: unknown) {
        // Proceed with configured budget fallback
      }
    }
    const supportsNativeTools = modelInfo?.supportsTools ?? false;
    const contextLimit = resolveEffectiveContextLimit({
      modelInfo,
      providerId,
      settings: this.providerRegistry.getSettings(),
    });

    // Record agent + model in session
    this.emit({ type: 'agent_change', requestId, agentId });
    this.sessionManager.appendAgentChange(agentId);
    this.sessionManager.appendModelChange(providerId, modelName);

    // CRITICAL: Emit run_start with model/agent info for debug logging
    // This syncs requestId and provides model/framework info to the renderer store
    this.emit({ type: 'run_start', requestId, agentId, model: modelName });

    const parentLeafId = this.sessionManager.getLeafId() || null;
    const userEntry = this.sessionManager.appendMessage({
      id: requestId, // CRITICAL: Use requestId as message ID to avoid double-echo in renderer
      role: 'user',
      content: userMessage,
      agentId,
      timestamp: Date.now(),
    });

    // Start undo tracking for this turn
    if (this.undoManager) {
      this.undoManager.startTurn(userEntry.id, parentLeafId);
    }

    // Build system prompt — budget-aware: all injections are collected first,
    // then the total is trimmed to fit within the model's context window.
    // For local models with small context (≤40K), use 25% budget to leave room for conversation.
    // For large context models, allow up to 40%.
    const promptRatio = contextLimit <= 40960 ? 0.25 : 0.40;
    const systemPromptBudgetChars = Math.floor(contextLimit * 3 * promptRatio);

    const skills = this.skillRegistry.list();
    const templates = this.templateRegistry.list();
    const earlySettings = this.providerRegistry.getSettings();
    const thinkingOverride = earlySettings.agentThinkingOverrides[agent.id];
    const effectiveThinkingBudget = thinkingOverride ?? 0;
    let systemPrompt = getAgentSystemPrompt(agent, skills, templates, modelName, options.systemPromptOverride, options.forceFullPrompt, effectiveThinkingBudget, contextLimit);

    // Collect supplementary context blocks in priority order (highest first).
    // If we exceed the budget, lower-priority blocks are dropped.
    const supplementaryBlocks: Array<{ label: string; content: string }> = [];

    // Project context is highest priority — it's the immediate working context.
    // When running an ICM stage, inject ONLY the tight stage context bundle ("prevent, don't compress").
    if (options.icmStageContext) {
      supplementaryBlocks.push({ label: 'icm-stage-context', content: options.icmStageContext.promptBlock });
    } else {
      const projectContextBudget = contextLimit <= 16384 ? Math.floor(systemPromptBudgetChars * 0.4) : undefined;
      const projectContext = await this.buildProjectContext(this.cwd, projectContextBudget);
      if (projectContext) {
        supplementaryBlocks.push({ label: 'project-context', content: projectContext });
      }
    }

    // Persistent memory (skipped during strict ICM stage runs to protect stage budget)
    if (this.memoryStore && !options.icmStageContext) {
      const memoryBlock = this.memoryStore.buildContextBlock();
      if (memoryBlock) {
        supplementaryBlocks.push({ label: 'memory', content: memoryBlock });
      }
    }

    // Project knowledge wiki read-back (FIX_PLAN E3): skipped during strict ICM stage runs
    if (!options.icmStageContext) {
      const wikiBlock = new SyntheticWiki(this.cwd).buildReadBackBlock(userMessage);
      if (wikiBlock) {
        supplementaryBlocks.push({ label: 'wiki', content: wikiBlock });
      }
    }

    // Ultrawork directive (user-enabled, important when active)
    if (options.ultraworkEnabled) {
      supplementaryBlocks.push({ label: 'ultrawork', content: '<ultrawork_directive>\nYou are in ULTRAWORK mode. Non-negotiable rules:\n1. MANDATORY PLANNING: Before any implementation, analyze the full scope. Use sub-agents for research.\n2. PARALLEL EXECUTION: Fire multiple tool calls simultaneously whenever possible. Never sequential when parallel is available.\n3. ZERO SHORTCUTS: No "simplified versions", no "you can extend later", no partial implementations.\n4. EVIDENCE REQUIRED: Nothing is "done" without proof — build output, test results, or verifiable behavior.\n5. NO STOPPING EARLY: If you encounter an error, fix it. If you need clarification, ask. Never silently stop.\n6. COMPLETE OR FAIL: Either deliver 100% of the requested work, or explicitly report what blocked you and why.\n</ultrawork_directive>' });
    }

    // Gstack directive
    if (options.gstackEnabled) {
      const tier = detectModelTier(modelName);
      supplementaryBlocks.push({ label: 'gstack', content: getGstackDirective(tier) });
    }

    // CLI tools discovery
    const cliToolsContext = getDiscoveredToolsPromptBlock();
    if (cliToolsContext) {
      supplementaryBlocks.push({ label: 'cli-tools', content: cliToolsContext });
    }

    // Rename warnings
    const renameWarnings = checkMessageForRenames(options.userMessage);
    if (renameWarnings.length > 0) {
      supplementaryBlocks.push({ label: 'rename-warnings', content: '⚠ PROJECT NAME CORRECTIONS: ' + renameWarnings.join('; ') + '. Use the current name.' });
    }

    // Seeds.json boot context is LOWEST priority — large and not essential for task execution.
    // Only inject for cloud models or models with large context windows (>16K tokens).
    if (contextLimit > 16384 && !options.icmStageContext) {
      const seeds = loadSeeds();
      if (seeds) {
        supplementaryBlocks.push({ label: 'seeds-boot', content: generateBootContext(seeds) });
      }
    }

    // Build unified tool definitions from agent's allowed tools
    const browserToolIds = ['browser_navigate', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_inspect', 'youtube_transcript'];
    const extraBlockedTools = options.browserVerify === false ? browserToolIds : [];
    const baseUnifiedTools = this.buildUnifiedTools(agent, extraBlockedTools);
    const stageAllowSet = options.icmStageContext?.allowedTools?.length
      ? new Set([...options.icmStageContext.allowedTools.map((id) => id.trim()).filter(Boolean), 'task_complete'])
      : null;
    this.currentStageAllowedTools = stageAllowSet;
    const unifiedTools = stageAllowSet && baseUnifiedTools
      ? baseUnifiedTools.filter((t) => stageAllowSet.has(t.name))
      : baseUnifiedTools;

    // CRITICAL SAFETY NET: if toolRegistry is empty, log it explicitly.
    // This catches the case where initializeOrchestrator() failed before
    // registerBuiltins() completed — the agent would have zero tools.
    if (this.toolRegistry.listIds().length === 0) {
      log.error('[AgentLoop] CRITICAL: ToolRegistry has ZERO tools! Agent "' + agentId + '" will have no tools available. This usually means initializeOrchestrator() failed during ToolRegistry setup.');
    }

    // Ollama models use structured JSON tool calls (not native), so they need
    // text tool descriptions in the system prompt to know what's available.
    // Cloud providers use native tool APIs and don't need this.
    // Tool descriptions are HIGH priority — without them the model can't call tools.
    const needsTextToolDescriptions = (providerId === 'ollama' || providerId === 'llamacpp') || !supportsNativeTools;
    if (needsTextToolDescriptions && unifiedTools && unifiedTools.length > 0) {
      let toolDescContent = this.buildTextToolDescriptions(unifiedTools);
      // Family-aware tool description budget: some families (Phi, Gemma) need
      // shorter descriptions to preserve instruction adherence.
      const familyToolBudget = getFamilyToolDescriptionBudget(modelName);
      if (familyToolBudget && toolDescContent.length > familyToolBudget) {
        toolDescContent = toolDescContent.slice(0, familyToolBudget - 3) + '...';
      }
      supplementaryBlocks.unshift({ label: 'tool-descriptions', content: toolDescContent });
    }

    // Append supplementary blocks within the budget (highest priority first)
    for (const block of supplementaryBlocks) {
      const candidate = systemPrompt + '\n\n' + block.content;
      if (candidate.length <= systemPromptBudgetChars) {
        systemPrompt = candidate;
      } else {
        log.debug('[AgentLoop] Dropping supplementary block "' + block.label + '" (' + block.content.length + ' chars) — would exceed system prompt budget (' + systemPromptBudgetChars + ' chars)');
      }
    }

    // --- VibeMux Integration ---
    let muxPaneId: string | undefined;
    if (muxManager.socketClient.isConnected()) {
      try {
        const res = await muxManager.socketClient.request('pane.split', { direction: 'down', focus: false });
        muxPaneId = res.pane?.pane_id || res.pane_id;
        if (muxPaneId) {
          await muxManager.socketClient.request('pane.rename', { pane_id: muxPaneId, label: `Agent-${requestId.slice(0, 4)}` });
          await muxManager.socketClient.request('pane.report_agent', { pane_id: muxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'working' });
          this.activeMuxPaneId = muxPaneId;
        }
      } catch (e) {
        log.warn('[AgentLoop] Failed to create VibeMux pane', e);
      }
    }

    // --- Main iteration loop (wrapped with undo finalization) ---
    const iterLimit = resolveIterationLimit(options.maxIterOverride, agent.maxIterations);
    const maxIterations = iterLimit.budget;
    const displayMaxIterations = iterLimit.displayMax;
    // Two-tier phase routing state
    let lastIterToolNames: string[] = [];
    let lastIterToolHadErrors = false;
    let consecutiveReviseCount = 0;
    let nudgeCount = 0;
    let truncationContinuationCount = 0;
    let emptyResponseCount = 0;
    let consecutiveErrorCount = 0;
    const MAX_CONSECUTIVE_ERRORS = 5; // Hard stop after 5 consecutive errors
    let disableStructuredFormat = false; // Set true after empty response — allows text fallback
    let itersSinceStructuredDisabled = 0; // Track iterations to periodically re-attempt structured format
    /** Run-level task hash — prevents duplicate task_update emissions across iterations. */
    let runLastTaskHash = '';
    /** Track model changes across iterations for debug logging */
    let lastEmittedModel = modelName;
    try {
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      if (signal.aborted) {
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      this.emit({
        type: 'iteration',
        requestId,
        current: iteration + 1,
        max: displayMaxIterations,
        contextUsage: this.sessionManager.getTokenUsage(),
        contextLimit,
      });

      // Build context messages
      const sessionContext = this.sessionManager.buildSessionContext();
      const maskedMessages = this.sessionManager.maskObservations(sessionContext.messages);

      // RC4-7: Task list reinforcement. If a task list already exists, inject it
      // into the prompt to ensure continuity across iterations.
      let iterSystemPrompt = systemPrompt;
      const currentTasks = this._getLatestTasks();
      if (currentTasks && currentTasks.length > 0) {
        iterSystemPrompt += this._formatTaskListPrompt(currentTasks);
      }

      let providerMessages = this.buildProviderMessages(iterSystemPrompt, maskedMessages);

      // --- Two-tier per-phase model switching (R4) ---
      let iterProviderId = providerId;
      let iterModelName = modelName;
      let iterProvider = provider;

      const settings = this.providerRegistry.getSettings();
      if (agent.tierRouting?.enabled && settings.dualModelEnabled) {
        const phase = this.modelManager.detectPhase(iteration, lastIterToolNames, lastIterToolHadErrors);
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
            // RC4-3: Check if calibration would have recommended a different model
            const calibratedRec = this.modelManager.getCalibratedModelForPhase(phase);
            if (calibratedRec && calibratedRec.recommendedModel !== phaseModel.model) {
              const calibratedAvailable = this.modelManager.getModel(calibratedRec.recommendedModel);
              if (calibratedAvailable) {
                log.debug(
                  '[AgentLoop] Calibration suggests "' + calibratedRec.recommendedModel +
                  '" for phase "' + phase + '", using "' + phaseModel.model +
                  '" instead (reason: tier routing priority)',
                );
              } else {
                log.debug(
                  '[AgentLoop] Calibration suggests "' + calibratedRec.recommendedModel +
                  '" for phase "' + phase + '", using "' + phaseModel.model +
                  '" instead (reason: calibrated model unavailable)',
                );
              }
            }

            iterProviderId = phaseModel.provider;
            iterModelName = phaseModel.model;
            iterProvider = phaseProvider;
          }
        }
      }

      // MojoDojo phase+model logging (R4-2): log the resolved model for this iteration
      log.debug(
        '[AgentLoop] Iteration ' + (iteration + 1) + ': agent="' + agentId +
        '" provider=' + iterProviderId + ' model=' + iterModelName +
        (agent.tierRouting?.enabled ? ' (tier-routed)' : ''),
      );

      // Emit model_change event when model switches mid-session (for debug logging)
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

      // Call provider (streaming)
      let responseText = '';
      let responseRawText = '';
      let toolCalls: ToolCallRef[] = [];
      let doneReason = 'stop';
      let responseThoughts = '';
      let responseUsage: TokenUsage | undefined;

      // Re-check tool support for the possibly-switched model
      const iterModelInfo = this.modelManager.getModel(iterModelName);
      const iterSupportsNativeTools = iterModelInfo?.supportsTools ?? supportsNativeTools;

      // Structured tool calls for ALL Ollama models. The JSON schema format
      // constrains output to valid {"tool","args"} which is more reliable than
      // hoping native tool_calls work across every model family and quantization.
      // No parameter-size heuristics, no model-family detection — just works.
      // Disabled after empty response failures: structured format prevents text
      // output, so the model returns empty when it wants to respond with text
      // instead of a tool call. Text-based extraction handles the fallback.
      const toolNames = (unifiedTools ?? []).map((t) => t.name);
      // Skip structured format on the first iteration when native tools are
      // supported, so the model can emit a free-text planning response (including
      // <task_list> XML or markdown checkboxes) alongside native tool calls.
      // Structured JSON format constrains Ollama to {"tool","args"} only, which
      // makes task list emission impossible. Only skip when native tools are
      // available — without them, the model needs structured format to make any
      // tool calls at all.
      const isFirstIteration = iteration === 0;
      const skipStructuredForPlanning = isFirstIteration && iterSupportsNativeTools;
      // Structured JSON schema tool calls: only for Ollama models that ACTUALLY
      // support tools. Models without tool support (e.g., GLM, older LLMs) get
      // the JSON schema constraint forced on them and produce garbage output
      // (repeated "any":"any" pairs). Without this guard, ANY Ollama model gets
      // structured format regardless of capability.
      // Periodic structured format recovery: after 5 successful iterations with
      // structured disabled, try re-enabling. Prevents permanent degradation from
      // a single flaky response.
      if (disableStructuredFormat) {
        itersSinceStructuredDisabled++;
        if (itersSinceStructuredDisabled >= 5 && emptyResponseCount === 0) {
          log.info('[AgentLoop] Re-attempting structured tool calls after ' + itersSinceStructuredDisabled + ' iterations');
          disableStructuredFormat = false;
          itersSinceStructuredDisabled = 0;
        }
      }
      const useStructuredToolCalls = toolNames.length > 0 && (iterProviderId === 'ollama' || iterProviderId === 'llamacpp') && iterSupportsNativeTools && !disableStructuredFormat && !skipStructuredForPlanning;
      if (useStructuredToolCalls) {
        log.info('[AgentLoop] Using STRUCTURED tool calls for ' + iterProviderId + ' model ' + iterModelName);
      } else if (disableStructuredFormat && toolNames.length > 0 && (iterProviderId === 'ollama' || iterProviderId === 'llamacpp')) {
        log.info('[AgentLoop] Structured tool calls DISABLED (empty response recovery) — using text extraction for ' + iterModelName);
      }
      const toolCallSchema: Record<string, unknown> | undefined = useStructuredToolCalls ? {
        type: 'object',
        properties: {
          tool: { type: 'string', enum: toolNames },
          args: { type: 'object' },
        },
        required: ['tool', 'args'],
      } : undefined;

      // Context window guard: truncate older messages if total exceeds model context.
      // Preserves system prompt (index 0) and most recent messages.
      const ctxModelInfo = this.modelManager.getModel(iterModelName);
      const iterContextLimit = resolveEffectiveContextLimit({
        modelInfo: ctxModelInfo,
        providerId: iterProviderId,
        settings: this.providerRegistry.getSettings(),
      });
      const reserveTokens = Math.floor(iterContextLimit * 0.35);
      const maxPromptTokens = iterContextLimit - reserveTokens;

      const estimateMessageChars = (m: {
        role?: string;
        content?: unknown;
        contentParts?: unknown;
        toolCalls?: unknown;
        tool_calls?: unknown;
        toolCallId?: string;
        tool_call_id?: string;
        name?: string;
      }): number => {
        let chars = 24 + (m.role?.length ?? 0) + (m.name?.length ?? 0) + (m.toolCallId?.length ?? 0) + (m.tool_call_id?.length ?? 0);
        if (typeof m.content === 'string') {
          chars += m.content.length;
        } else if (m.content != null) {
          chars += JSON.stringify(m.content).length;
        }
        const imageCount = countImageParts(m);
        if (imageCount > 0) {
          chars += imageCount * IMAGE_ESTIMATE_CHARS;
        }
        const tc = m.tool_calls ?? m.toolCalls;
        if (tc) {
          chars += JSON.stringify(tc).length;
        }
        return chars;
      };

      const proactiveThreshold = Math.floor(iterContextLimit * 0.60);
      const sessionBeforeCompact = this.sessionManager.buildSessionContext().messages;
      const currentTokens = sessionBeforeCompact.reduce(
        (sum, m) => sum + Math.ceil(estimateMessageChars(m) / CHARS_PER_TOKEN), 0,
      );
      if (currentTokens > proactiveThreshold) {
        log.info('[AgentLoop] Context at ' + Math.round(currentTokens / iterContextLimit * 100) + '% — proactive compaction before iteration');
        const beforeLeaf = this.sessionManager.getLeafId();
        await this.maybeCompact(requestId, iterContextLimit, signal, iterModelName, 0.60);
        if (this.sessionManager.getLeafId() !== beforeLeaf) {
          // Compaction succeeded — rebuild providerMessages from the compacted context
          const refreshedMsgs = this.sessionManager.buildSessionContext().messages;
          const refreshedMasked = this.sessionManager.maskObservations(refreshedMsgs);
          providerMessages = this.buildProviderMessages(iterSystemPrompt, refreshedMasked);
        }
      }
      // Estimate tokens from message content + tool metadata without full-object JSON.stringify
      // on large histories. Keep chars/2.5 for the conservative budget guard.
      let estimatedTokens = providerMessages.reduce(
        (sum, m) => sum + Math.ceil(estimateMessageChars(m) / CHARS_PER_TOKEN), 0,
      );
      if (estimatedTokens > maxPromptTokens) {
        log.warn(
          '[AgentLoop] Context exceeds model limit (' + estimatedTokens +
          ' est. tokens vs ' + maxPromptTokens + ' max) — truncating',
        );
        if (providerMessages.length > 2) {
          // Trim oldest non-system messages first. Preserve system-role messages
          // (compaction summaries) as they contain the most information-dense context.
          let trimIdx = 1;
          while (estimatedTokens > maxPromptTokens && trimIdx < providerMessages.length - 1) {
            if (providerMessages[trimIdx].role === 'system') {
              trimIdx++;
              continue;
            }
            const removed = providerMessages.splice(trimIdx, 1)[0];
            estimatedTokens -= Math.ceil(estimateMessageChars(removed) / CHARS_PER_TOKEN);
          }
          // If still over after removing all non-system messages, trim system messages too
          while (estimatedTokens > maxPromptTokens && providerMessages.length > 2) {
            const removed = providerMessages.splice(1, 1)[0];
            estimatedTokens -= Math.ceil(estimateMessageChars(removed) / CHARS_PER_TOKEN);
          }
        }
        // If STILL over limit (system prompt alone is too large), forcefully truncate the system prompt
        // and optionally truncate the last user/tool message if it is completely monopolizing context.
        if (estimatedTokens > maxPromptTokens && providerMessages.length > 0) {
          log.warn('[AgentLoop] Extreme context overflow: Provider messages still exceed threshold after removing history.');
          const lastMsg = providerMessages.length > 1 ? providerMessages[providerMessages.length - 1] : null;

          // If the last message alone is taking up >60% of maxPromptTokens, brutally slice it.
          // This prevents a single massive tool output from deleting the entire system prompt.
          if (lastMsg && lastMsg.content) {
            const allowedLastMsgChars = Math.floor(maxPromptTokens * 0.6 * CHARS_PER_TOKEN);
            if (lastMsg.content.length > allowedLastMsgChars) {
              log.warn(`[AgentLoop] Last message is huge (${lastMsg.content.length} chars). Truncating to ${allowedLastMsgChars} chars.`);
              lastMsg.content = lastMsg.content.slice(0, allowedLastMsgChars) + '\n\n[... truncated by safety layer]';
            }
          }

          // Recalculate remaining room for system prompt
          const userMsgTokens = providerMessages.length > 1
            ? Math.ceil((providerMessages[providerMessages.length - 1].content ?? '').length / CHARS_PER_TOKEN)
            : 0;
            
          // Guarantee at least 1500 chars for system prompt (persona and basic tools)
          const availableForSystem = Math.max(1500, (maxPromptTokens - userMsgTokens) * CHARS_PER_TOKEN);
          
          if (providerMessages[0].role === 'system' && providerMessages[0].content && providerMessages[0].content.length > availableForSystem) {
             const limit = Math.floor(availableForSystem);
             log.warn(`[AgentLoop] System prompt too large (${providerMessages[0].content.length} chars). Forcefully truncating to ${limit} chars`);
             providerMessages[0].content = providerMessages[0].content.slice(0, limit) + '\n\n[System prompt ruthlessly truncated to fit context window]';
          }

          estimatedTokens = providerMessages.reduce(
            (sum, m) => sum + Math.ceil(JSON.stringify(m).length / CHARS_PER_TOKEN), 0,
          );
        }
        log.info('[AgentLoop] After truncation: ' + estimatedTokens + ' est. tokens, ' + providerMessages.length + ' messages');
      }

      try {
        const result = await this.callProvider(
          iterProvider,
          providerMessages,
          iterModelName,
          (iterSupportsNativeTools && !useStructuredToolCalls && agent.framework !== 'OMO') ? unifiedTools : null,
          signal,
          agent,
          requestId,
          false,
          toolCallSchema,
        );
        responseText = result.text;
        responseRawText = result.rawText;
        toolCalls = result.toolCalls;
        doneReason = result.doneReason;
        responseThoughts = result.thoughts;
        responseUsage = result.usage;
      } catch (err: unknown) {
        if (signal.aborted) {
          this.emit({ type: 'done', requestId, doneReason: 'aborted' });
          return;
        }
        const errMsg = describeError(err);
        log.error('[AgentLoop] Provider call failed (iteration ' + (iteration + 1) + '):', errMsg);

        // Retry on Ollama HTTP 500/503 errors, but hard-stop after MAX_CONSECUTIVE_ERRORS.
        const isRetryable = errMsg.includes('HTTP 500') || errMsg.includes('HTTP 503') || errMsg.includes('fetch failed');
        if (isRetryable && iteration < maxIterations - 1) {
          consecutiveErrorCount++;
          if (consecutiveErrorCount >= MAX_CONSECUTIVE_ERRORS) {
            log.error('[AgentLoop] Hard stop: ' + consecutiveErrorCount + ' consecutive provider errors');
            this.emit({ type: 'error', requestId, error: 'Stopped after ' + consecutiveErrorCount + ' consecutive errors. Server may be down.' });
            this.emit({ type: 'done', requestId, doneReason: 'error' });
            return;
          }
          log.warn('[AgentLoop] Retryable provider error (attempt ' + consecutiveErrorCount + '/' + MAX_CONSECUTIVE_ERRORS + ') — retrying after 3s delay');
          this.emit({ type: 'error', requestId, error: errMsg + ' (retry ' + consecutiveErrorCount + '/' + MAX_CONSECUTIVE_ERRORS + ')' });
          await new Promise<void>(r => { const t = setTimeout(r, 3000); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
          if (signal.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }
          continue;
        } else if (!isRetryable) {
          // Reset consecutive errors on successful iteration
          consecutiveErrorCount = 0;
        }

        this.emit({ type: 'error', requestId, error: errMsg });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }

      // Abort guard: if the signal was aborted DURING streaming (the stream's
      // for-await loop breaks gracefully but callProvider returns normally with
      // partial data), stop immediately. Without this check the loop continues
      // processing partial text/tool calls and makes another provider call.
      if (signal.aborted) {
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      // Empty response guard: if model returned nothing (empty text + no tool calls),
      // retry instead of silently ending the agent run. This happens when Ollama
      // returns an immediate done with no content (e.g. after model swap or context overflow).
      // Thinking-only responses (thinking tokens but no text/tools) are NOT empty — the
      // model responded, it just didn't produce actionable output. Treat thinking as text.
      if (responseText.trim().length === 0 && toolCalls.length === 0 && responseThoughts.trim().length > 0) {
        log.info('[AgentLoop] Model produced thinking but no text/tools — surfacing thoughts as response');
        responseText = responseThoughts.trim();
        responseThoughts = '';
        this.emit({ type: 'text', requestId, accumulated: responseText });
      }
      if (responseText.trim().length === 0 && toolCalls.length === 0 && iteration < maxIterations - 1) {
        // Break Ralph-Loop doom loop: if the model has nothing to say in response to a Ralph-Loop prompt,
        // it means it's fundamentally done and doesn't know what else to do. Forcing it will just cause empty responses.
        const lastUserMsg = providerMessages.slice().reverse().find(m => m.role === 'user');
        if (lastUserMsg && typeof lastUserMsg.content === 'string' && lastUserMsg.content.includes('[Ralph-Loop')) {
          log.warn('[AgentLoop] Model responded to Ralph-Loop prompt with an empty string — breaking doom loop and treating task as complete');
          this.emit({ type: 'done', requestId, doneReason: 'stop' });
          return;
        }

        emptyResponseCount++;
        if (emptyResponseCount <= 3) {
          // Check if the model was evicted from VRAM (common with single-GPU setups).
          // If so, the retry delay must be long enough for the model to reload.
          let modelEvicted = false;
          // Ollama only: it unloads models on demand, and /api/ps says which are
          // loaded. A llama-server keeps the model it was started with for as long
          // as it runs, so there is no eviction to detect there.
          if (iterProviderId === 'ollama') {
            try {
              const configuredUrl = this.providerRegistry.getSettings().providers.ollama?.baseUrl;
              const baseUrl = normalizeOllamaEndpoint(configuredUrl) ?? DEFAULT_OLLAMA_URL;
              const psRes = await fetchOllama(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(3000) }, this.providerRegistry.getSettings().providers.ollama);
              if (psRes.ok) {
                const psData = await psRes.json();
                const loadedModels = (psData as { models?: Array<{ name: string; model: string }> }).models ?? [];
                modelEvicted = !loadedModels.some(
                  (m) => m.name === iterModelName || m.model === iterModelName,
                );
              }
            } catch (psErr: unknown) {
              log.debug('[AgentLoop] model eviction check failed:', psErr instanceof Error ? psErr.message : String(psErr));
            }
          }

          if (modelEvicted) {
            log.warn('[AgentLoop] Empty response — model "' + iterModelName + '" was evicted from VRAM (attempt ' + emptyResponseCount + '/3). Re-warming and retrying...');
            this.emit({ type: 'error', requestId, error: 'Model was evicted from VRAM — reloading (this may take 1-3 minutes)...' });
            // The next callProvider iteration will detect the model is not loaded
            // and send a warmup ping, which blocks until model is loaded.
            // No additional delay needed — the warmup itself waits up to 180s.
          } else {
            // Model is loaded but returned empty — likely structured format constraint
            // (model wants to emit text but JSON schema forces tool-call-only output),
            // or context overflow / immediate EOS.
            // First attempt: disable structured format so model can respond with text.
            // Subsequent attempts: also force compaction to reduce context pressure.
            log.warn('[AgentLoop] Empty response from loaded model (attempt ' + emptyResponseCount + '/3). Context may be too large — ' +
              'prompt had ' + providerMessages.length + ' messages, ~' + estimatedTokens + ' est. tokens vs ' + maxPromptTokens + ' max');
            // Every empty response attempt: disable structured format AND force
            // compaction. The root cause is almost always context overflow — the
            // model has no room to generate. Disabling structured format alone
            // (the old attempt-1 behavior) does nothing when the real problem is
            // that the prompt is 87% of context.
            disableStructuredFormat = true;
            this.emit({ type: 'error', requestId, error: 'Model returned empty response (attempt ' + emptyResponseCount + '/3) — compacting context and retrying...' });
            // Only compact if (a) we know the real context limit (ctxModelInfo non-null) and
            // (b) context is actually large relative to it. If ctxModelInfo is null the model
            // isn't registered — we don't know the real limit, so defaulting to 32768 would
            // produce an 8K threshold and trigger a Layer 2 LLM call against a server that
            // just gave an empty response, which almost always fails with "fetch failed".
            if (ctxModelInfo && estimatedTokens > Math.floor(iterContextLimit * 0.20)) {
              await this.maybeCompact(requestId, iterContextLimit, signal, iterModelName, 0.25);
            }

            // Inject a corrective message so the model understands what happened
            const correctiveMsg: OrchestratorMessage = {
              id: genId(),
              role: 'user',
              content: 'Your last response was empty. This usually means your output was cut off due to context limits. I have compacted the conversation history. Please respond with your next action — either a tool call or a text response. Do NOT repeat any previous tool calls.',
              agentId,
              timestamp: Date.now(),
            };
            this.sessionManager.appendMessage(correctiveMsg);

            await new Promise<void>(r => { const t = setTimeout(r, 2000); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
            if (signal.aborted) { this.emit({ type: 'done', requestId, doneReason: 'aborted' }); return; }
          }
          continue;
        }
        log.error('[AgentLoop] Model returned empty response ' + emptyResponseCount + ' times — aborting');
        this.emit({ type: 'error', requestId, error: 'Model repeatedly returned empty responses. The model may be overloaded or context may be too large.' });
        this.emit({ type: 'done', requestId, doneReason: 'error' });
        return;
      }
      // ── Response quality validation ──────────────────────────────────────
      // Detect repeated token loops: if the response contains the same 20+ char
      // substring repeated 3+ times consecutively, the model is stuck.
      if (responseText.length > 60) {
        const repeatMatch = responseText.match(/(.{20,}?)\1{2,}/);
        if (repeatMatch) {
          log.warn('[AgentLoop] Detected repeated token loop (' + repeatMatch[1].length + ' chars repeated) — truncating response');
          responseText = responseText.slice(0, repeatMatch.index! + repeatMatch[1].length);
          this.emit({ type: 'text', requestId, accumulated: responseText });
        }
      }

      // Thinking model truncation: if done_reason is "length" and visible content
      // is empty but thinking tokens were produced, the model ran out of output
      // budget during its thinking phase. Auto-retry with higher num_predict.
      if (doneReason === 'length' && responseText.trim().length === 0 && responseThoughts.trim().length > 0) {
        const provSettings = this.providerRegistry.getSettings();
        const currentMax = provSettings.maxTokensOverride ?? agent.maxTokens ?? 8192;
        const doubled = Math.min(currentMax * 2, 16384);
        if (doubled > currentMax && emptyResponseCount < 2) {
          emptyResponseCount++;
          log.warn('[AgentLoop] Thinking model exhausted output budget (done_reason=length, empty content). Retrying with num_predict=' + doubled);
          // Record the pre-retry value once and restore it after a successful response.
          if (!elevatedMaxTokensState) {
            elevatedMaxTokensState = { prev: provSettings.maxTokensOverride, elevatedTo: doubled };
          } else {
            elevatedMaxTokensState.elevatedTo = doubled;
          }
          provSettings.maxTokensOverride = doubled;
          this.emit({ type: 'error', requestId, error: 'Thinking model used all tokens for reasoning — retrying with higher output budget...' });
          continue;
        }
      }

      // Restore maxTokensOverride only if THIS run elevated it via the thinking-retry branch.
      // Never clear a pre-existing user override by comparing against agent.maxTokens.
      if (elevatedMaxTokensState) {
        const provSettings = this.providerRegistry.getSettings();
        if (provSettings.maxTokensOverride === elevatedMaxTokensState.elevatedTo) {
          log.info('[AgentLoop] Restoring maxTokensOverride from ' + provSettings.maxTokensOverride + ' to ' + String(elevatedMaxTokensState.prev) + ' (thinking retry cleanup)');
          provSettings.maxTokensOverride = elevatedMaxTokensState.prev;
        }
        elevatedMaxTokensState = null;
      }

      // Reset empty response counter and nudge counter on success. Do NOT
      // re-enable structured format once disabled — text-based tool extraction
      // handles tool calls just fine, and re-enabling causes oscillation:
      // structured format blocks text-only responses → empty → disable → text
      // works → re-enable → empty again.
      if (responseText.trim().length > 0 || toolCalls.length > 0) {
        emptyResponseCount = 0;
        // Reset nudge counter when the model produces a valid response — the
        // nudge budget should only count consecutive failures, not lifetime total.
        nudgeCount = 0;
      }

      // Text-based tool call fallback — also runs for small local models using
      // structured JSON schema, since the output comes back as text content, not
      // native tool_calls. Also runs when structured format was disabled (empty
      // response recovery): the model may emit tool calls as text JSON instead of
      // native tool_calls, and without this fallback those calls are silently lost.
      // We also ALWAYS run this for llamacpp because it instructs the model to use XML.
      if (toolCalls.length === 0 && responseText.length > 0 && (!iterSupportsNativeTools || useStructuredToolCalls || disableStructuredFormat || iterProviderId === 'llamacpp')) {
        log.info('[AgentLoop] Attempting text-based tool extraction (structured=' + useStructuredToolCalls + ' nativeTools=' + iterSupportsNativeTools + ') from: ' + responseText.slice(0, 200));
        toolCalls = AgentLoop.extractToolCallsFromText(responseText, toolNames);
        log.info('[AgentLoop] Extracted ' + toolCalls.length + ' tool call(s) from text');
      }

      // No tool call recovery: for providers WITHOUT native tool-calling, if the model
      // mentioned a tool name in a short reply without emitting a call (and without an
      // explicit stop/ask signal), gently nudge once or twice. Skip when native tools
      // are supported so mentioning tool names like "bash" or "read_file" in final prose
      // never traps the model.
      const earlySignals = AgentLoop.detectControlSignals(responseText);
      if (
        !iterSupportsNativeTools &&
        !earlySignals.done &&
        !earlySignals.askUser &&
        toolCalls.length === 0 &&
        responseText.length > 0 &&
        responseText.length < 500 &&
        toolNames.length > 0 &&
        nudgeCount < MAX_TOOL_NUDGE_RETRIES
      ) {
        const mentionedTool = toolNames.find((t) => {
          const escaped = t.replace(/[-_]/g, '[-_]');
          return new RegExp('\\b' + escaped + '\\b').test(responseText);
        });
        if (mentionedTool) {
          nudgeCount++;
          log.warn('[AgentLoop] Tool "' + mentionedTool + '" mentioned in text but no call parsed — nudge ' + nudgeCount + '/' + MAX_TOOL_NUDGE_RETRIES);
          const recoveryMsg: OrchestratorMessage = {
            id: genId(),
            role: 'assistant',
            content: responseText,
            agentId,
            timestamp: Date.now(),
          };
          this.sessionManager.appendMessage(recoveryMsg);

          const nudgeMsg: OrchestratorMessage = {
            id: genId(),
            role: 'user',
            content: 'You mentioned "' + mentionedTool + '" without emitting a tool call. If you intended to invoke it, emit the tool call directly; if you are finished, simply present your final answer.',
            agentId,
            timestamp: Date.now(),
          };
          this.sessionManager.appendMessage(nudgeMsg);
          continue;
        }
      }

      // Append assistant message — strip control tags to prevent context pollution
      const persistedText = AgentLoop.stripControlTags(responseText);
      const assistantMsg: OrchestratorMessage = {
        id: genId(),
        role: 'assistant',
        content: persistedText,
        thinking: responseThoughts,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        agentId,
        timestamp: Date.now(),
      };
      this.sessionManager.appendMessage(assistantMsg);

      // Iteration-level task list parsing: check the raw (unstripped) response
      // text for task patterns. The streaming parser inside callProvider already
      // emits task_update events, but it operates on a per-call accumulatedText
      // that resets each iteration. This second pass uses a run-level hash to
      // avoid duplicates and catches edge cases (e.g. first-iteration free text
      // for Ollama, or session-accumulated task state).
      if (responseRawText.length > 0) {
        const iterHasXml = responseRawText.includes('</task_list>');
        const iterHasMd = MD_CHECKBOX_REGEX.test(responseRawText);
        if (iterHasXml || iterHasMd) {
          log.debug(`[TaskList:iter] Detected in raw text - xml:${iterHasXml} md:${iterHasMd} len:${responseRawText.length}`);
          const iterTasks = AgentLoop.parseTaskList(responseRawText);
          log.debug(`[TaskList:iter] Parsed ${iterTasks.length} tasks`);
          if (iterTasks.length > 0) {
            const iterHash = iterTasks.map(t => t.id + t.status).join('|');
            log.debug(`[TaskList:iter] Iter hash: ${iterHash}, run hash: ${runLastTaskHash}`);
            if (iterHash !== runLastTaskHash) {
              runLastTaskHash = iterHash;
              log.debug(`[TaskList:iter] Emitting task_update with ${iterTasks.length} tasks`);
              this.emit({ type: 'task_update', requestId, agentId, model: modelName, tasks: iterTasks });
              this._persistTasks(iterTasks);
            } else {
              log.debug(`[TaskList:iter] Skipped - run hash unchanged`);
            }
          }
        }
      }

      // Handle tool calls
      if (toolCalls.length > 0) {
        // Filter out read_file calls that will hit the cache — these aren't real
        // tool actions and shouldn't count toward doom loop detection.
        const nonCachedToolCalls = toolCalls.filter(tc => {
          if (tc.function.name !== 'read_file') return true;
          const args = tc.function.arguments as Record<string, unknown>;
          const filePath = typeof args?.path === 'string' ? args.path : '';
          return !filePath || !this.readFileCache.has(filePath);
        });

        // Validate tool calls BEFORE execution — reject calls missing required params.
        // This prevents the doom-loop pattern: model emits empty args {} → tool errors
        // → model repeats same garbage → infinite error cascade.
        const validCalls: ToolCallRef[] = [];
        const invalidCalls: Array<{ call: ToolCallRef; reason: string }> = [];
        for (const tc of nonCachedToolCalls) {
          const args = tc.function.arguments as Record<string, unknown> | undefined;
          if (!args || Object.keys(args).length === 0) {
            const toolDef = this.toolRegistry.get(tc.function.name as ToolId);
            const required = toolDef?.parameters.filter(p => p.required).map(p => p.name) ?? [];
            invalidCalls.push({
              call: tc,
              reason: required.length > 0
                ? `Missing required parameters: ${required.join(', ')}`
                : 'No parameters provided',
            });
          } else {
            validCalls.push(tc);
          }
        }

        if (invalidCalls.length > 0) {
          // Inject error results for invalid calls so the model sees what went wrong
          for (const { call, reason } of invalidCalls) {
            log.warn('[AgentLoop] Tool call rejected: ' + call.function.name + ' — ' + reason);
            this.sessionManager.appendToolResult(
              call.id,
              'Error: ' + reason + '. You called `' + call.function.name + '` with empty or missing arguments. Use the correct XML format: <' + call.function.name + '><PARAM_NAME>value</PARAM_NAME></' + call.function.name + '>',
              undefined,
            );
          }
        }

        // If ALL non-cached calls were invalid, skip execution and track as error iteration
        if (validCalls.length === 0 && nonCachedToolCalls.length > 0) {
          this.consecutiveErrorIters++;
          if (this.consecutiveErrorIters >= CONSECUTIVE_ERROR_THRESHOLD) {
            log.warn('[AgentLoop] Consecutive error iterations (' + this.consecutiveErrorIters + ') — hard-stopping');
            this.persistAccumulatedText(responseText, agentId, 'consecutive_invalid_calls');
            this.emit({
              type: 'error',
              requestId,
              error: 'All tool calls failed for ' + this.consecutiveErrorIters + ' consecutive iterations. The model appears unable to produce valid tool calls. Stopping.',
            });
            this.emit({ type: 'done', requestId, doneReason: 'tool_call_errors' });
            return;
          }
          // Continue so the model sees the error results and can retry
          continue;
        }

        // Use valid calls for execution (invalid ones already appended as errors)
        const callsToExecute = validCalls.length > 0 ? validCalls : nonCachedToolCalls;

        if (callsToExecute.length > 0 && this.isDoomLoop(callsToExecute)) {
          this.doomRecoveryCount++;
          if (this.doomRecoveryCount > MAX_DOOM_RECOVERIES) {
            log.warn('[AgentLoop] Doom loop detected — max recoveries (' + MAX_DOOM_RECOVERIES + ') exhausted, stopping');
            // Persist any accumulated text before stopping
            this.persistAccumulatedText(responseText, agentId, 'doom_loop_stop');
            // Append a branch summary so the NEXT run knows the agent was stuck.
            // This prevents the poisoned context from carrying over and causing
            // the same doom loop pattern in subsequent runs.
            const doomSummary = 'Agent was stuck in a doom loop calling the same tool repeatedly. The user may provide a new instruction or redirect — follow it immediately without repeating previous actions.';
            this.sessionManager.appendBranchSummary(this.sessionManager.getLeafId(), doomSummary);
            this.emit({
              type: 'error',
              requestId,
              error: 'Doom loop detected: identical tool calls repeated 3+ times. Stopping.',
            });
            this.emit({ type: 'done', requestId, doneReason: 'doom_loop' });
            return;
          }
          // Recovery: clear the signature buffer and inject a nudge so the model
          // tries a different approach instead of killing the loop outright.
          log.warn('[AgentLoop] Doom loop detected — recovery attempt ' + this.doomRecoveryCount + '/' + MAX_DOOM_RECOVERIES);
          this.recentToolSignatures = [];
          const lastTool = toolCalls[0]?.function.name ?? 'unknown';
          const lastArgs = JSON.stringify(toolCalls[0]?.function.arguments ?? {}).slice(0, 200);
          this.emit({
            type: 'error',
            requestId,
            error: 'Doom loop detected: you called ' + lastTool + '(' + lastArgs + ') 3 times with identical arguments. Trying a different approach.',
          });

          // Persist accumulated text BEFORE injecting recovery message
          this.persistAccumulatedText(responseText, agentId, 'doom_recovery');

          const recoveryMsg: OrchestratorMessage = {
            id: genId(),
            role: 'user',
            content: 'STOP: You just called `' + lastTool + '` with the same arguments 3 times in a row. The result has not changed. Do NOT repeat this call. Instead:\n- If you were listing a directory, use the results you already have\n- If a file was not found, try a different path or use `glob` to search\n- If you are stuck, describe what you know so far and what you need\n\nProceed with a DIFFERENT action.',
            agentId,
            timestamp: Date.now(),
          };
          this.sessionManager.appendMessage(recoveryMsg);
          continue;
        }

        this.emit({ type: 'tool_calls', requestId, toolCalls: callsToExecute });

        const toolCtx: ToolContext = {
          cwd: this.cwd,
          pathJailOverride: this.providerRegistry.getSettings().pathJailOverride ?? false,
          unattended: options.unattended,
          // Remaining context (chars) so budget-aware tools (read_file) can fit output.
          contextBudgetChars: Math.max(0, Math.floor((iterContextLimit - this.sessionManager.getTokenUsage()) * CHARS_PER_TOKEN)),
          agentId,
          sessionId: this.sessionManager.getSessionId(),
          messageId: requestId,
          abort: signal,
          onDelegate: async (subAgentId: string, task: string) => {
            const liveMode = currentApprovalMode(this.currentApprovalMode, this.currentApprovalFollowsToggle);
            return this.runSubAgent({
              requestId: genId(),
              agentId: subAgentId as AgentId,
              userMessage: task,
              signal,
              // Forward live autoApprove and toggle tracking to sub-agents so
              // toggling Auto-approve mid-delegation takes effect immediately.
              autoApprove: liveMode === 'autoApproveAll',
              approvalMode: liveMode,
              approvalFollowsToggle: this.currentApprovalFollowsToggle,
              unattended: options.unattended,
            });
          },
        };

        const toolExecStart = Date.now();
        const results = await this.executeToolCalls(callsToExecute, toolCtx, requestId, signal, responseText, agent);

        for (const { toolCallId, result } of results) {
          // Cap a single tool result to a fraction of the context window before
          // it enters the session — history compaction can't shrink one oversized
          // observation, and the over-limit request would still reach the provider.
          const cappedOutput = capToolOutput(result.output, iterContextLimit, this.sessionManager.getTokenUsage());
          // Pre-append context guard: if this tool result would push context
          // near the limit, compact FIRST so the model has output room.
          const estimatedImpact = Math.ceil(JSON.stringify(cappedOutput || '').length / CHARS_PER_TOKEN);
          const currentTokens = this.sessionManager.buildSessionContext().messages.reduce(
            (sum, m) => sum + Math.ceil(JSON.stringify(m).length / CHARS_PER_TOKEN), 0,
          );
          const combined = currentTokens + estimatedImpact;
          const guardThreshold = Math.floor(iterContextLimit * 0.75);
          if (combined > guardThreshold && currentTokens > 0) {
            log.info(`[AgentLoop] Tool result (${estimatedImpact} tok) would push context to ${Math.round(combined / iterContextLimit * 100)}% — compacting first`);
            await this.maybeCompact(requestId, iterContextLimit, signal, iterModelName, 0.50);
          }
          this.sessionManager.appendToolResult(
            toolCallId,
            cappedOutput,
            result.metadata as Record<string, unknown> | undefined,
          );
        }

        // Track consecutive error iterations — hard-stop if MOST tool calls keep failing.
        // This catches the pattern where the agent succeeds on some calls (e.g. list_dir)
        // but keeps failing on others (e.g. read_file for non-existent files).
        // Use a threshold: if >50% of calls failed, count as an error iteration.
        if (results.length > 0) {
          const failedCount = results.filter(r => !r.result.success).length;
          const failureRatio = failedCount / results.length;
          if (failureRatio > 0.5) {
            this.consecutiveErrorIters++;
            if (this.consecutiveErrorIters >= CONSECUTIVE_ERROR_THRESHOLD) {
              log.warn('[AgentLoop] Consecutive tool call errors (' + this.consecutiveErrorIters + ', ' + failedCount + '/' + results.length + ' failed) — hard-stopping');
              this.persistAccumulatedText(responseText, agentId, 'consecutive_tool_errors');
              this.emit({
                type: 'error',
                requestId,
                error: 'Tool calls failed for ' + this.consecutiveErrorIters + ' consecutive iterations (' + failedCount + '/' + results.length + ' per iteration). Stopping.',
              });
              this.emit({ type: 'done', requestId, doneReason: 'tool_call_errors' });
              return;
            }
          } else {
            this.consecutiveErrorIters = 0;
          }
        }

        // Passive trace: record tool calls
        if (traceAcc) {
          const toolExecDuration = Date.now() - toolExecStart;
          for (const { toolCallId: _tcId, result } of results) {
            const tc = toolCalls.find(t => t.id === _tcId);
            traceAcc.toolCalls.push({
              tool: tc?.function.name ?? 'unknown',
              timestamp: Date.now(),
              durationMs: Math.floor(toolExecDuration / results.length),
              success: result.success ?? true,
              outputPreview: (result.output ?? '').slice(0, 200),
            });
            if (result.success === false) traceAcc.hadErrors = true;
          }
          traceAcc.iterations = iteration + 1;
        }

        // Update phase routing state for next iteration
        lastIterToolNames = callsToExecute.map(tc => tc.function.name);
        lastIterToolHadErrors = results.some(r => !r.result.success) || invalidCalls.length > 0;

        // Read-only tool classification — used for both completion detection and
        // the consecutive verify-loop breaker. Computed OUTSIDE the text-length gate
        // so the counter always runs regardless of response length.
        const READ_ONLY_TOOLS = new Set(['read_file', 'list_dir', 'glob', 'search_code', 'git_status', 'git_log', 'git_diff', 'youtube_transcript']);
        const isBashReadOnly = (tc: ToolCallRef): boolean => {
          if (tc.function.name !== 'bash') return false;
          const cmd = (tc.function.arguments as Record<string, unknown>)?.command;
          return typeof cmd === 'string' && isBashReadOnlyCommand(cmd);
        };
        const allToolsReadOnly = callsToExecute.every(tc =>
          READ_ONLY_TOOLS.has(tc.function.name) || isBashReadOnly(tc),
        );

        // Explicit completion in the tool-call path: honor <promise>DONE</promise>
        // ONLY when every tool call this turn is completion-compatible (read-only /
        // delegate) and error-free — i.e. the model is wrapping up, not mid-write.
        // No natural-language regex here: it false-positived on operation-level
        // narration like "completed reading the file" and stopped agents early.
        if (iteration >= 3) {
          const sig = AgentLoop.detectControlSignals(responseText);
          const noErrors = !lastIterToolHadErrors;

          const COMPLETION_COMPATIBLE_TOOLS = new Set([...READ_ONLY_TOOLS, 'delegate']);
          const allToolsCompletionCompatible = toolCalls.every(tc =>
            COMPLETION_COMPATIBLE_TOOLS.has(tc.function.name) || isBashReadOnly(tc),
          );

          if (sig.done && allToolsCompletionCompatible && noErrors) {
            log.info('[AgentLoop] <promise>DONE</promise> with completion-compatible tools — stopping');
            if (this.activeMuxPaneId) {
              muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
            }
            this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
            return;
          }
        }

        // Definitive completion trigger via task_complete tool
        const taskCompleteResult = results.find(r => 
          toolCalls.find(tc => tc.id === r.toolCallId)?.function.name === 'task_complete'
        );
        if (taskCompleteResult && taskCompleteResult.result.success) {
          log.info('[AgentLoop] Definitive completion detected via task_complete tool, stopping');
          this._persistTasks([]);
          this.emit({ type: 'task_update', requestId, agentId, tasks: [] });
          this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
          return;
        }

        // Track consecutive read-only iterations OUTSIDE the text-length gate.
        // Even short responses with read-only tools indicate a verify loop.
        // Skip for inherently read-only agents (explore, librarian, momus, oracle, plan)
        // whose ENTIRE job is read-only — every iteration would be "read-only" by design,
        // so the threshold would prematurely kill them at 4 iterations instead of their maxIterations.
        const agentHasWriteTools = agent.tools.some(t => WRITE_OR_EXEC_TOOLS.has(t));
        if (allToolsReadOnly && agentHasWriteTools) {
          this.consecutiveReadOnlyIters++;
          if (!this.readOnlyStartTime) {
            this.readOnlyStartTime = Date.now();
          }
          const readOnlyDuration = Date.now() - (this.readOnlyStartTime ?? 0);
          if (readOnlyDuration > READ_ONLY_TIME_GUARD_MS) {
            log.warn('[AgentLoop] Read-only time guard triggered (' + Math.round(readOnlyDuration / 60000) + ' min) — injecting forced summary request');
            this.readOnlyStartTime = null;
            this.consecutiveReadOnlyIters = 0;
            this.sessionManager.appendMessage({
              id: genId(),
              role: 'user',
              content: 'You have been reading/analyzing for over 25 minutes without making any changes. Summarize what you know, make a decision, and proceed with implementation.',
              agentId,
              timestamp: Date.now(),
            });
          } else if (this.consecutiveReadOnlyIters >= READ_ONLY_LOOP_THRESHOLD) {
            log.warn('[AgentLoop] Read-only verify loop detected (' + this.consecutiveReadOnlyIters + ' consecutive read-only iterations) — force stopping');
            // Clear any pending tasks so the platform continuation hook won't
            // re-trigger the agent for incomplete todos after a loop breaker stop.
            this._persistTasks([]);
            this.emit({ type: 'task_update', requestId, agentId, tasks: [] });
            this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
            return;
          }
        } else if (!allToolsReadOnly) {
          this.consecutiveReadOnlyIters = 0;
          this.readOnlyStartTime = null;
        }

        // Use tier-routed model's context limit, not the outer agent default.
        // Without this, compaction never fires when tier routing switches to a
        // smaller model (e.g. opus 200K → local 32K).
        await this.maybeCompact(requestId, iterContextLimit, signal, iterModelName);

        // When doneReason=length and tool calls are present, the model's output was
        // truncated. The tool calls may have incomplete arguments or the model may
        // have more to say. Inject a continuation message so the model can complete
        // its work in the next iteration.
        if (doneReason === 'length') {
          truncationContinuationCount++;
          if (truncationContinuationCount < 3) {
            log.warn('[AgentLoop] Tool-call response truncated (doneReason=length) — requesting continuation (' + truncationContinuationCount + '/3)');
            const toolNames = callsToExecute.map(tc => tc.function.name).join(', ');
            const truncatedMsg: OrchestratorMessage = {
              id: genId(),
              role: 'user',
              content: 'Your previous response was cut off while making tool calls (' + toolNames + '). The tool results are included above. If any tool calls were incomplete or if you had more actions to take, continue now.',
              agentId,
              timestamp: Date.now(),
            };
            this.sessionManager.appendMessage(truncatedMsg);
          } else {
            log.warn('[AgentLoop] Truncation continuation limit reached with tool calls (' + truncationContinuationCount + ') — stopping');
            this.persistAccumulatedText(responseText, agentId, 'truncation_limit');
            this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
            return;
          }
        }

        continue;
      }

      // No tool calls — check for truncated response before marking done.
      // Limit truncation continuations: the model can't continue from where it left off
      // when the truncated content is lost from context — it regenerates from scratch.
      // After 2 truncation continuations, stop to prevent infinite re-generation loops.
      if (doneReason === 'length') {
        truncationContinuationCount++;
        if (truncationContinuationCount >= 3) {
          log.warn('[AgentLoop] Truncation continuation limit reached (' + truncationContinuationCount + ') — stopping to prevent re-generation loop');
          this.persistAccumulatedText(responseText, agentId, 'truncation_limit');
        } else if (responseText.length > 0) {
          log.warn('[AgentLoop] Response truncated (doneReason=length) — requesting continuation (' + truncationContinuationCount + '/3)');
          const continuationMsg: OrchestratorMessage = {
            id: genId(),
            role: 'user',
            content: 'Your previous response was cut off. Please continue exactly where you left off.',
            agentId,
            timestamp: Date.now(),
          };
          this.sessionManager.appendMessage(continuationMsg);
          continue;
        } else {
          // Empty text with doneReason=length — likely structured/tool-call output that was truncated.
          // Still need to continue; inject a different message that addresses the truncation.
          log.warn('[AgentLoop] Empty text with truncation (doneReason=length) — tool output may have been cut off (' + truncationContinuationCount + '/3)');
          const continuationMsg: OrchestratorMessage = {
            id: genId(),
            role: 'user',
            content: 'Your previous response was cut off before any text or tool calls could be completed. Please retry your last action.',
            agentId,
            timestamp: Date.now(),
          };
          this.sessionManager.appendMessage(continuationMsg);
          continue;
        }
      }

      // Stalled-iteration detection: catches the degenerate case where the model
      // produces empty/short responses with no tool calls iteration after iteration.
      // The read-only loop breaker (above) only fires inside the tool-calls block,
      // so this check lives outside it.
      if (toolCalls.length === 0 && iteration >= 2) {
        const isStalled = responseText.trim().length === 0 ||
          /^\s*(?:<think>\s*<\/think>\s*)*\s*$/.test(responseText) ||
          (responseText.trim().length < 50 && !/[.!?]/.test(responseText));
        if (isStalled) {
          this.consecutiveStalledIters++;
          log.warn(`[AgentLoop] Stalled iteration ${this.consecutiveStalledIters}/${STALLED_LOOP_THRESHOLD} — no tool calls, trivial text`);
          if (this.consecutiveStalledIters >= STALLED_LOOP_THRESHOLD) {
            log.warn('[AgentLoop] Stalled loop detected (' + this.consecutiveStalledIters + ' consecutive trivial responses with no tool calls) — force stopping');
            this._persistTasks([]);
            this.emit({ type: 'task_update', requestId, agentId, tasks: [] });
            this.emit({ type: 'done', requestId, doneReason: 'stop', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
            return;
          }
        } else {
          this.consecutiveStalledIters = 0;
        }
      }

      // RC4-5/T11: Persistent memory extraction hook (async)
      if (this.memoryStore && responseText.length > 0 && !signal.aborted) {
        extractMemoriesLLMAsync(
          userMessage,
          responseText,
          this.memoryStore,
          this.providerRegistry,
          this.modelManager,
          agentId,
          this.sessionManager.getSessionId(),
          signal,
        ).catch(err => log.error('[AgentLoop] Memory extraction error:', err));
      }

      if (signal.aborted) {
        this.emit({ type: 'done', requestId, doneReason: 'aborted' });
        return;
      }

      // ── EXPLICIT CONTROL SIGNALS — the ONLY clean stops for a text-only turn ──
      const signals = AgentLoop.detectControlSignals(responseText);
      if (signals.askUser) {
        log.info('[AgentLoop] <ask_user> signal — yielding to user for input');
        if (this.activeMuxPaneId) {
          muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
        }
        this.emit({ type: 'done', requestId, doneReason: 'awaiting_user', question: signals.askUser, contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
        return;
      }
      if (signals.done) {
        log.info('[AgentLoop] <promise>DONE</promise> — task complete, stopping');
        traceDoneReason = 'stop';
        this.emit({
          type: 'done',
          requestId,
          doneReason: 'stop',
          contextUsage: this.sessionManager.getTokenUsage(),
          contextLimit,
          usage: responseUsage ? {
            promptTokens: responseUsage.promptTokens,
            completionTokens: responseUsage.completionTokens,
            totalTokens: responseUsage.totalTokens,
          } : undefined,
        });
        if (this.activeMuxPaneId) {
          muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
        }
        return;
      }

      const normalizedText = responseText.trim();
      if (normalizedText.length > 0 && (this.currentPlanMode || !options.ralphLoop)) {
        log.info(
          this.currentPlanMode
            ? '[AgentLoop] Plan Mode text-only response — stopping cleanly'
            : '[AgentLoop] Text-only response in normal mode — stopping cleanly',
        );
        traceDoneReason = 'stop';
        this.emit({
          type: 'done',
          requestId,
          doneReason: 'stop',
          contextUsage: this.sessionManager.getTokenUsage(),
          contextLimit,
          usage: responseUsage ? {
            promptTokens: responseUsage.promptTokens,
            completionTokens: responseUsage.completionTokens,
            totalTokens: responseUsage.totalTokens,
          } : undefined,
        });
        if (this.activeMuxPaneId) {
          muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
        }
        return;
      }

      // ── CONTINUATION NUDGE (Ralph-Loop or empty reply recovery) ──────────────
      {
        const ralphLimit = options.ralphMaxIterations !== undefined
          ? resolveIterationLimit(options.ralphMaxIterations, 25)
          : { displayMax: 25, budget: 25, isUnlimited: false };
        const ralphMax = ralphLimit.budget;
        const ralphMaxLabel = formatIterationLimit(ralphLimit.displayMax);
        if (options.ralphLoop && this._ralphIteration >= ralphMax) {
          log.warn('[AgentLoop] Ralph-Loop max iterations (' + ralphMaxLabel + ') reached — stopping');
          this.emit({ type: 'done', requestId, doneReason: 'max_iterations', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
          if (this.activeMuxPaneId) {
            muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
          }
          return;
        }
        const tasks = AgentLoop.parseTaskList(responseText);
        const hasIncompleteTasks = tasks.some((t) => t.status !== 'completed');
        const taskListBlock = options.ralphLoop && hasIncompleteTasks
          ? '\n\nCurrent task list (for reference):\n' +
            tasks.map(t => '- [' + (t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '→' : ' ') + '] ' + t.content).join('\n')
          : '';
        if (options.ralphLoop) this._ralphIteration += 1;
        const ralphPrefix = options.ralphLoop ? '[Ralph-Loop ' + this._ralphIteration + '/' + ralphMaxLabel + '] ' : '';
        const nudgeBody = normalizedText.length === 0
          ? 'Your last response was empty. Please reply with your next tool call or final answer.'
          : 'If there are remaining steps, continue with the next one. If the task is already complete, reply with <promise>DONE</promise> to finish. If you need user input or a decision first, emit <ask_user>your question</ask_user>.';
        this.sessionManager.appendMessage({
          id: genId(),
          role: 'user',
          content: ralphPrefix + nudgeBody + taskListBlock,
          agentId,
          timestamp: Date.now(),
        });
        if (options.ralphLoop) {
          this.emit({ type: 'text', requestId, accumulated: '\n\n---\n🔄 Ralph-Loop: iteration ' + this._ralphIteration + '/' + ralphMaxLabel + ' — continuing...\n---\n\n' });
        }
        continue;
      }
    }

    log.warn('[AgentLoop] Max iterations (' + maxIterations + ') reached for agent "' + agentId + '"');
    this.emit({ type: 'error', requestId, error: 'Max iterations (' + maxIterations + ') reached.' });
      traceDoneReason = 'max_iterations';
      this.emit({ type: 'done', requestId, doneReason: 'max_iterations', contextUsage: this.sessionManager.getTokenUsage(), contextLimit });
      if (this.activeMuxPaneId) {
        muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
      }
    } catch (err: unknown) {
      if (this.activeMuxPaneId) {
        muxManager.socketClient.request('pane.report_agent', { pane_id: this.activeMuxPaneId, source: 'vibe', agent: 'AgentLoop', state: 'idle' }).catch(() => {});
      }
      // Safety net: if an unhandled exception escapes the main loop, emit
      // error + done so the renderer's isRunning state gets cleared.
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error('[AgentLoop] Unhandled exception in main loop:', errMsg);
      this.emit({ type: 'error', requestId, error: 'Internal error: ' + errMsg });
      traceDoneReason = 'error';
      this.emit({ type: 'done', requestId, doneReason: 'error' });
    } finally {
      // Clear the per-run timeout to avoid spurious aborts after completion
      clearRunTimeout();
      // Finalize undo turn regardless of how the loop exited
      if (this.undoManager) {
        this.undoManager.finalizeTurn();
      }
      // Passive learning: record trace for background optimization
      if (this.passiveOptimizer && traceAcc) {
        const aborted = signal.aborted;
        const trace = finalizeTrace(traceAcc, traceDoneReason, aborted);
        this.passiveOptimizer.recordTrace(trace).catch((err: unknown) => {
          log.warn('[AgentLoop] Failed to record passive trace:', err instanceof Error ? err.message : String(err));
        });
      }
    }
  }

  // === Public: sub-agent delegation ===

  async runSubAgent(options: RunOptions): Promise<string> {
    const subAgentId = options.agentId ?? 'explore';
    log.info('[AgentLoop] Spawning sub-agent "' + subAgentId + '"');

    // Validate agent ID upfront — getAgent() throws on unknown IDs, but run()
    // swallows the error and returns silently, masking the real cause.
    try {
      getAgent(subAgentId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[AgentLoop] Sub-agent delegation failed: ' + msg);
      throw new Error(`Invalid agent ID "${subAgentId}": ${msg}`);
    }

    // TMUX isolation: create isolated session for sub-agent if TMUX is available
    const tmux = getTMuxManager();
    const tmuxSessionName = `vibe-sub-${subAgentId}-${Date.now().toString(36)}`;
    let useTmux = false;
    
    if (tmux.isAvailable) {
      try {
        tmux.createSession({
          name: tmuxSessionName,
          cwd: this.cwd,
          timeoutMs: options.timeoutMs ?? 600_000,
        });
        useTmux = true;
        log.info('[AgentLoop] TMUX session created for sub-agent: ' + tmuxSessionName);
      } catch (err: unknown) {
        log.warn('[AgentLoop] TMUX session creation failed, falling back to in-memory: ' + err);
      }
    }

    const subSession = SessionManager.inMemory();

    // Share parent conversation context with sub-agent.
    // Include compaction summary if available, plus recent conversation turns
    // (both user and assistant) to give the sub-agent adequate context.
    const parentCtx = this.sessionManager.buildSessionContext();
    const summaryMsg = parentCtx.messages.find(
      (m) => m.role === 'system' && m.content?.includes('[Conversation Summary'),
    );

    const contextParts: string[] = [];

    // Include compaction summary if available
    if (summaryMsg) {
      contextParts.push(summaryMsg.content);
    }

    // Include recent conversation turns (user + assistant) for richer context
    const recentMsgs = parentCtx.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-10);
    if (recentMsgs.length > 0) {
      const turnsSummary = recentMsgs.map((m) => {
        const content = typeof m.content === 'string' ? m.content : '';
        // Truncate long messages to keep sub-agent context manageable
        const truncated = content.length > 2000 ? content.slice(0, 2000) + '\n[... truncated]' : content;
        return `[${m.role}]: ${truncated}`;
      }).join('\n---\n');
      contextParts.push('Recent conversation:\n' + turnsSummary);
    }

    const contextBlock = contextParts.join('\n\n');

    if (contextBlock) {
      subSession.appendMessage({
        id: genId(),
        role: 'system',
        content: '<parent_context>\n' + contextBlock + '\n</parent_context>',
        agentId: subAgentId as AgentId,
        timestamp: Date.now(),
      });
    }

    const subLoop = new AgentLoop({
      window: this.window,
      toolRegistry: this.toolRegistry,
      sessionManager: subSession,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      skillRegistry: this.skillRegistry,
      templateRegistry: this.templateRegistry,
      cwd: this.cwd,
      onEvent: this.emitCallback ?? undefined,
      parallelSlotId: this.parallelSlotId,
    });

    const subSessionId = subSession.getSessionId();
    const parentNested = isNestedEngineSession(this.sessionManager.getSessionId());
    if (parentNested) enterNestedEngineSession(subSessionId);
    try {
      await subLoop.run(options);
    } finally {
      if (parentNested) leaveNestedEngineSession(subSessionId);
    }

    // If the parent's abort signal fired, the sub-agent was interrupted.
    // Return a clear indication so the parent doesn't use empty output as real data.
    if (options.signal?.aborted) {
      log.info('[AgentLoop] Sub-agent "' + subAgentId + '" was aborted');
      return '[Sub-agent was aborted before completing]';
    }

    // Collect the last few assistant messages — not just the final one.
    // Multi-turn sub-agents (metis, manus) spread their work across many messages;
    // returning only the terminal "done" message loses all context about what was done.
    const ctx = subSession.buildSessionContext();
    const assistantMsgs = ctx.messages
      .filter((m) => m.role === 'assistant' && m.content?.trim())
      .slice(-3);
    const combined = assistantMsgs.map(m => m.content).join('\n\n---\n\n') || '[Sub-agent produced no output]';
    const MAX_SUBAGENT_RETURN_CHARS = 8000;
    if (combined.length > MAX_SUBAGENT_RETURN_CHARS) {
      log.warn('[AgentLoop] Sub-agent "' + subAgentId + '" output truncated (' + combined.length + ' → ' + MAX_SUBAGENT_RETURN_CHARS + ' chars)');
      return '[Sub-agent output truncated to fit parent context]\n\n' + combined.slice(combined.length - MAX_SUBAGENT_RETURN_CHARS);
    }
    return combined;
  }

  // === Private: call any provider (streaming) ===

  private async callProvider(
    provider: import('./providers/types').AIProvider,
    messages: ProviderMessage[],
    model: string,
    tools: UnifiedToolDef[] | null,
    signal: AbortSignal,
    agent: AgentDefinition,
    requestId: string,
    silent: boolean = false,
    format?: 'json' | Record<string, unknown>,
  ): Promise<{ text: string; rawText: string; toolCalls: ToolCallRef[]; doneReason: string; thoughts: string; usage?: TokenUsage }> {
    const settings = this.providerRegistry.getSettings();
    const resolvedModelInfo = this.modelManager.getModel(model);
    const resolvedContextLength = resolveEffectiveContextLimit({
      modelInfo: resolvedModelInfo,
      providerId: provider.id,
      settings,
    });

    const request: import('./providers/types').ProviderRequest = {
      model,
      messages,
      temperature: settings.temperatureOverride ?? agent.temperature,
      topP: agent.topP,
      signal,
      contextLength: resolvedContextLength,
    };

    // Determine thinking budget: per-run agentOverride > user override > disabled (base-agent default stays off for ordinary runs)
    const thinkingOverride = this.currentOverrideThinkingBudget ?? settings.agentThinkingOverrides[agent.id];
    const effectiveThinkingBudget = thinkingOverride ?? 0;
    if (effectiveThinkingBudget > 0) {
      request.enableThinking = true;
      request.thinkingBudget = effectiveThinkingBudget;
    }

    // Wire reasoning_effort for OpenAI o3/o4-mini and OpenRouter thinking models
    // Defaults to 'medium' when model supports thinking and no explicit budget is set
    const modelInfo = this.modelManager.getModel(model);
    if (modelInfo?.supportsThinking && effectiveThinkingBudget === 0) {
      request.reasoningEffort = (settings.defaultReasoningEffort as 'low' | 'medium' | 'high') ?? 'medium';
    }

    // Wire llama-server settings from provider settings
    if (settings.reasoningFormat) {
      request.reasoningFormat = settings.reasoningFormat;
    }
    // KV cache prefill (`cache_prompt`) is incompatible with thinking mode —
    // llama.cpp rejects requests with both enabled. Skip prefill when thinking
    // is active to avoid 400 errors.
    if (settings.prefillKvCache && !request.enableThinking) {
      request.prefillKvCache = settings.prefillKvCache;
    }
    if (settings.stripThinkingFromHistory) {
      request.stripThinkingFromHistory = settings.stripThinkingFromHistory;
      request.messages = SessionManager.stripThinkingFromMessages(request.messages);
    }

    log.info(`[AgentLoop] Request: enableThinking=${request.enableThinking}, thinkingBudget=${request.thinkingBudget}, model=${request.model}`);

    // Forward max tokens: global override > agent definition > content heuristic
    if (settings.maxTokensOverride !== undefined) {
      request.maxTokens = settings.maxTokensOverride;
    } else if (agent.maxTokens) {
      request.maxTokens = agent.maxTokens;
    } else if (request.maxTokens === undefined) {
      const isCodeTask = messages.some(m =>
        m.content?.includes('```') || m.content?.includes('implement') || m.content?.includes('write code'),
      );
      request.maxTokens = isCodeTask ? 8192 : 4096;
    }
    
    // Safety cap for maxTokens: only apply when the user HASN'T explicitly set a value.
    // When the user sets maxTokens in settings, they know their model's capabilities
    // and the setting should be respected. The safety cap was silently overriding user
    // settings, causing truncation of long responses (e.g. detailed code reviews).
    // Only cap auto-generated defaults (8192/4096) to prevent context overflow.
    if (settings.maxTokensOverride === undefined && !agent.maxTokens) {
      const estPromptTokens = messages.reduce((sum, m) => sum + Math.ceil((m.content?.length ?? 0) / 2.5), 0);
      const availableForOutput = Math.max(512, resolvedContextLength - estPromptTokens - 256);
      if (request.maxTokens && request.maxTokens > availableForOutput) {
        log.debug(`[AgentLoop] Capping auto maxTokens for ${model} from ${request.maxTokens} to ${availableForOutput} (context limit ${resolvedContextLength})`);
        request.maxTokens = availableForOutput;
      }
    }

    if (tools && tools.length > 0) {
      request.tools = tools;
      // Tool call temperature adaptation: local models produce more reliable
      // tool calls at lower temperatures. Cap at 0.3 when tools are provided
      // and the provider is Ollama, unless user explicitly set an override.
      if ((provider.id === 'ollama' || provider.id === 'llamacpp') && settings.temperatureOverride === undefined) {
        const toolCallMaxTemp = 0.3;
        if ((request.temperature ?? 1) > toolCallMaxTemp) {
          request.temperature = toolCallMaxTemp;
        }
      }
    }

    // Structured output (Ollama JSON schema mode for tool call enforcement)
    if (format !== undefined) {
      request.format = format;
    }

    let accumulatedText = '';
    const toolCalls: ToolCallRef[] = [];
    let doneReason = 'stop';
    let accumulatedThoughts = '';
    let lastTaskHash = '';
    let usage: TokenUsage | undefined;

    await waitForNoPendingApprovals(signal);
    if (signal?.aborted) {
      return { text: '', rawText: '', toolCalls: [], doneReason: 'aborted', thoughts: '', usage: undefined };
    }

    log.info(`[AgentLoop] Calling provider "${provider.id}" with model "${request.model}"...`);
    let streamStartMs = Date.now();
    let firstOutputMs: number | null = null;
    let effectiveProviderId: ProviderId = provider.id;
    let effectiveModel = model;
    const sessionId = this.sessionManager.getSessionId();
    bumpContextGeneration(sessionId);

    await providerFailover.executeWithFailover({
      primary: { provider: provider.id, model },
      primaryProvider: provider,
      registry: this.providerRegistry,
      onFallback: (notice) => {
        if (!silent) {
          this.emit({ type: 'text', requestId, accumulated: '' });
          this.emit({ type: 'thought_delta', requestId, accumulated: '' });
          this.emit({ type: 'provider_fallback', requestId, ...notice });
        }
      },
      run: async ({ provider: activeProv, providerId: activePid, model: activeMod }) => {
        accumulatedText = '';
        accumulatedThoughts = '';
        toolCalls.length = 0;
        usage = undefined;
        doneReason = '';
        firstOutputMs = null;
        effectiveProviderId = activePid;
        effectiveModel = activeMod;
        streamStartMs = Date.now();
        let chunkCount = 0;
        let lastTaskParseAt = 0;
        let lastParsedTasks: Array<{ id: string; content: string; status: TaskItemStatus }> | null = null;
        const textRedactor = new StreamDeltaRedactor();
        const thoughtRedactor = new StreamDeltaRedactor();
        const flushRedactors = () => {
          const remText = textRedactor.flush();
          if (remText && !silent) {
            this.emit({ type: 'text', requestId, delta: remText }, true);
          }
          const remThought = thoughtRedactor.flush();
          if (remThought && !silent) {
            this.emit({ type: 'thought_delta', requestId, delta: remThought }, true);
          }
        };
        const attemptReq = activeMod === request.model ? request : { ...request, model: activeMod };
        try {
          for await (const chunk of activeProv.stream(attemptReq)) {
            if (signal?.aborted) break;
            chunkCount++;
            if (chunkCount === 1) log.debug(`[AgentLoop] Received first chunk from "${activeProv.id}"`);

            switch (chunk.type) {
              case 'text':
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                accumulatedText += chunk.text;
                if (!silent) {
                  const safeDelta = textRedactor.push(chunk.text);
                  if (safeDelta) {
                    this.emit({ type: 'text', requestId, delta: safeDelta }, true);
                  }
                  if (this.activeMuxPaneId) {
                    muxManager.socketClient.request('pane.send_text', { pane_id: this.activeMuxPaneId, text: chunk.text.replace(/\n/g, '\r\n') }).catch(() => {});
                  }
                  // Real-time task list parsing: throttled to completed lines / closing tags
                  // (and persisted once after streaming finishes instead of every token).
                  const now = Date.now();
                  if (
                    (chunk.text.includes('\n') || chunk.text.includes('</task_list>')) &&
                    now - lastTaskParseAt >= 250
                  ) {
                    lastTaskParseAt = now;
                    const hasXmlTaskList = accumulatedText.includes('<task_list>');
                    const hasMdCheckbox = !hasXmlTaskList && MD_CHECKBOX_REGEX.test(accumulatedText);
                    if (hasXmlTaskList || hasMdCheckbox) {
                      log.debug(`[TaskList:stream] Detected task pattern - xml:${hasXmlTaskList} md:${hasMdCheckbox}`);
                      const parsedTasks = AgentLoop.parseTaskList(accumulatedText);
                      log.debug(`[TaskList:stream] Parsed ${parsedTasks.length} tasks`);
                      if (parsedTasks.length > 0) {
                        const taskHash = parsedTasks.map(t => t.id + t.status).join('|');
                        log.debug(`[TaskList:stream] Task hash: ${taskHash}, previous: ${lastTaskHash}`);
                        if (taskHash !== lastTaskHash) {
                          lastTaskHash = taskHash;
                          lastParsedTasks = parsedTasks;
                          log.debug(`[TaskList:stream] Emitting task_update with ${parsedTasks.length} tasks`);
                          this.emit({ type: 'task_update', requestId, agentId: agent.id, model: activeMod, tasks: parsedTasks });
                        } else {
                          log.debug(`[TaskList:stream] Skipped - hash unchanged`);
                        }
                      }
                    }
                  }
                }
                break;

              case 'tool_calls':
                if (firstOutputMs === null) firstOutputMs = Date.now();
                for (const tc of chunk.toolCalls) {
                  toolCalls.push({
                    id: tc.id || genId(),
                    function: {
                      name: tc.name,
                      arguments: tc.arguments,
                    },
                  });
                }
                break;

              case 'thinking':
                if (firstOutputMs === null && chunk.text.length > 0) firstOutputMs = Date.now();
                if (!silent) {
                  accumulatedThoughts += chunk.text;
                  const safeThought = thoughtRedactor.push(chunk.text);
                  if (safeThought) {
                    this.emit({ type: 'thought_delta', requestId, delta: safeThought }, true);
                  }
                }
                break;

              case 'done':
                flushRedactors();
                doneReason = chunk.doneReason;
                // Capture usage stats from provider (all providers emit this)
                if (chunk.usage) {
                  usage = { ...chunk.usage };
                }
                break;

              case 'error':
                flushRedactors();
                throw new Error(chunk.error);
            }
          }
        } finally {
          flushRedactors();
        }
        if (!silent && !signal?.aborted) {
          const hasXmlTaskList = accumulatedText.includes('<task_list>');
          const hasMdCheckbox = !hasXmlTaskList && MD_CHECKBOX_REGEX.test(accumulatedText);
          if (hasXmlTaskList || hasMdCheckbox) {
            const parsedTasks = AgentLoop.parseTaskList(accumulatedText);
            if (parsedTasks.length > 0) {
              const taskHash = parsedTasks.map(t => t.id + t.status).join('|');
              if (taskHash !== lastTaskHash) {
                lastTaskHash = taskHash;
                lastParsedTasks = parsedTasks;
                this.emit({ type: 'task_update', requestId, agentId: agent.id, model: activeMod, tasks: parsedTasks });
              }
            }
          }
          if (lastParsedTasks && lastParsedTasks.length > 0) {
            this._persistTasks(lastParsedTasks);
          }
        }
      },
    });

    if (!silent && !signal?.aborted) {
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
        outputChars: accumulatedText.length + accumulatedThoughts.length,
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

    // Final task list check after streaming completes (catches any remaining tasks)
    const finalHasXml = accumulatedText.includes('</task_list>');
    const finalHasMd = MD_CHECKBOX_REGEX.test(accumulatedText);
    if (!silent && (finalHasXml || finalHasMd)) {
      log.debug(`[TaskList:final] Checking for tasks after stream complete - xml:${finalHasXml} md:${finalHasMd}`);
      const parsedTasks = AgentLoop.parseTaskList(accumulatedText);
      log.debug(`[TaskList:final] Parsed ${parsedTasks.length} tasks`);
      if (parsedTasks.length > 0) {
        const taskHash = parsedTasks.map(t => t.id + t.status).join('|');
        log.debug(`[TaskList:final] Task hash: ${taskHash}, previous: ${lastTaskHash}`);
        if (taskHash !== lastTaskHash) {
          log.debug(`[TaskList:final] Emitting task_update with ${parsedTasks.length} tasks`);
          this.emit({ type: 'task_update', requestId, agentId: agent.id, model, tasks: parsedTasks });
          this._persistTasks(parsedTasks);
        }
      }
    } else if (!silent) {
      log.debug(`[TaskList:final] No task patterns found in response (${accumulatedText.length} chars)`);
    }

    // Strip task list markup from display text — tasks are already emitted via
    // task_update events and rendered in the dedicated task drawer. Leaving them
    // in the message content causes them to also appear in the chat feed.
    // Also strip plain-text <think> blocks only when thinking is disabled (budget=0).
    const strippedText = AgentLoop.stripTaskListMarkup(accumulatedText);
    const cleanedText = effectiveThinkingBudget === 0 ? cleanResponseText(strippedText) : strippedText;

    return { text: cleanedText, rawText: accumulatedText, toolCalls, doneReason, thoughts: accumulatedThoughts, usage };
  }

  /**
   * Detect the two explicit control signals in model output.
   */
  public static detectControlSignals(text: string): { done: boolean; askUser: string | null } {
    const done = COMPLETION_SIGNALS.some(signal => text.includes(signal));
    const askMatch = text.match(/<ask_user>([\s\S]*?)<\/ask_user>/i);
    const askUser = askMatch ? askMatch[1].trim() : null;
    return { done, askUser };
  }

  /**
   * Strip control tags from persisted text to prevent context pollution.
   */
  public static stripControlTags(text: string): string {
    let cleaned = text.replace(/<ask_user>[\s\S]*?<\/ask_user>/gi, '');
    cleaned = cleaned.replace(/<\/?ask_user>/gi, '');
    cleaned = cleaned.replace(/<promise>[\s\S]*?<\/promise>/gi, '');
    cleaned = cleaned.replace(/<\/?promise>/gi, '');
    cleaned = cleaned.replace(/<delegate>[\s\S]*?<\/delegate>/gi, '');
    cleaned = cleaned.replace(/<\/?delegate>/gi, '');
    cleaned = cleaned.replace(/<\/?agent_id>[\s\S]*?<\/agent_id>/gi, '');
    cleaned = cleaned.replace(/<\/?agent_id>/gi, '');
    return cleaned.replace(/\n{3,}/g, '\n\n').trim();
  }

  /** Remove <task_list> XML blocks and markdown checkbox lines from text. */
  public static stripTaskListMarkup(text: string): string {
    // Remove XML <task_list>...</task_list> blocks (greedy across newlines)
    let cleaned = text.replace(/<task_list>[\s\S]*?<\/task_list>/g, '');
    // Remove markdown checkbox lines that were parsed as tasks
    // Only strip lines that match the task checkbox pattern (- [ ] / - [x] / - [→] etc.)
    cleaned = cleaned.replace(/^[-*]\s+\[[ xX→>✓✔]\]\s+.+$/gm, '');
    // Clean up leftover blank lines (collapse 3+ newlines to 2)
    cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
    return cleaned.trim();
  }

  // === Public: parse <task_list> XML from agent text (with markdown fallback) ===

  public static parseTaskList(
    text: string,
  ): Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }> {
    const tasks: Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }> = [];

    // Strategy 1: XML <task_list> blocks (support partial streams)
    const blockRegex = /<task_list>([\s\S]*?)(?:<\/task_list>|$)/g;
    const allBlocks = [...text.matchAll(blockRegex)];
    log.debug(`[TaskList:parse] Strategy 1 (XML): ${allBlocks.length} blocks found`);
    if (allBlocks.length > 0) {
      // Use the LAST <task_list> block — agents emit the full list each time,
      // so the last emission is the authoritative state.
      const block = allBlocks[allBlocks.length - 1][1];
      log.debug(`[TaskList:parse] XML block content (${block.length} chars): ${block.slice(0, 200)}...`);
      const taskRegex = /<task\s+status="(pending|in_progress|completed)"(?:\s+priority="(high|medium|low)")?>([\s\S]*?)(?:<\/task>|$)/g;
      let taskMatch: RegExpExecArray | null;
      while ((taskMatch = taskRegex.exec(block)) !== null) {
        const status = taskMatch[1] as TaskItemStatus;
        const priority = taskMatch[2] as 'high' | 'medium' | 'low' | undefined;
        const content = taskMatch[3].trim();
        const id = crypto.createHash('md5').update(content).digest('hex').slice(0, 8);
        tasks.push({ id, content, status, ...(priority ? { priority } : {}) });
        log.debug(`[TaskList:parse] XML task parsed: status=${status} content="${content.slice(0, 50)}"`);
      }
      log.debug(`[TaskList:parse] Strategy 1 result: ${tasks.length} tasks`);
      return tasks;
    }

    // Strategy 2: Markdown checkbox fallback — local models (qwen3-coder, qwen3.5)
    // naturally emit "- [ ] task", "- [x] done", "- [→] in progress" instead of XML.
    const mdRegex = /^[-*]\s+\[([ xX→>✓✔])\]\s+(.+)$/gm;
    let mdMatch: RegExpExecArray | null;
    let mdCount = 0;
    while ((mdMatch = mdRegex.exec(text)) !== null) {
      mdCount++;
      const marker = mdMatch[1];
      const content = mdMatch[2].trim();
      let status: TaskItemStatus;
      if (marker === 'x' || marker === 'X' || marker === '✓' || marker === '✔') {
        status = 'completed';
      } else if (marker === '→' || marker === '>') {
        status = 'in_progress';
      } else {
        status = 'pending';
      }
      const id = crypto.createHash('md5').update(content).digest('hex').slice(0, 8);
      tasks.push({ id, content, status });
      log.debug(`[TaskList:parse] MD task parsed: marker="${marker}" status=${status} content="${content.slice(0, 50)}"`);
    }
    
    // Strategy 2b: Emoji fallback (models sometimes emit literal emojis instead of checkboxes)
    // Matches "⬜ Task" or "⬜\nTask"
    const emojiRegex = /^(?:[-*]\s+)?([⬜✅☑️🔄⏳])\s*\n?\s*(.+)$/gm;
    let emojiMatch: RegExpExecArray | null;
    while ((emojiMatch = emojiRegex.exec(text)) !== null) {
      mdCount++;
      const marker = emojiMatch[1];
      const content = emojiMatch[2].trim();
      let status: TaskItemStatus;
      if (marker === '✅' || marker === '☑️') {
        status = 'completed';
      } else if (marker === '🔄' || marker === '⏳') {
        status = 'in_progress';
      } else {
        status = 'pending';
      }
      const id = crypto.createHash('md5').update(content).digest('hex').slice(0, 8);
      tasks.push({ id, content, status });
      log.debug(`[TaskList:parse] Emoji task parsed: marker="${marker}" status=${status} content="${content.slice(0, 50)}"`);
    }

    log.debug(`[TaskList:parse] Strategy 2 (MD/Emoji): ${mdCount} matches, ${tasks.length} tasks`);
    if (tasks.length > 0) return tasks;

    // Strategy 3: Numbered list with status keywords — local models often emit
    // "1. ✅ Extract transcript" or "1. Extract transcript (completed)" instead
    // of XML or checkboxes.
    const numberedRegex = /^\d+\.\s+(.+)$/gm;
    let numMatch: RegExpExecArray | null;
    const numberedItems: string[] = [];
    while ((numMatch = numberedRegex.exec(text)) !== null) {
      numberedItems.push(numMatch[1].trim());
    }
    log.debug(`[TaskList:parse] Strategy 3 (Numbered): ${numberedItems.length} items found`);
    if (numberedItems.length >= 2) {
      for (const item of numberedItems) {
        const lower = item.toLowerCase();
        let status: TaskItemStatus = 'pending';
        let content = item;

        if (item.startsWith('✅') || item.startsWith('✓') ||
            lower.includes('(completed)') || lower.includes('(done)')) {
          status = 'completed';
          content = item.replace(/^[✅✓]\s*/, '').replace(/\s*\((?:completed|done)\)\s*/i, '').trim();
        } else if (item.startsWith('🔄') || item.startsWith('⏳') ||
                   lower.includes('(in progress)') || lower.includes('(working)')) {
          status = 'in_progress';
          content = item.replace(/^[🔄⏳]\s*/, '').replace(/\s*\((?:in progress|working)\)\s*/i, '').trim();
        }

        if (content.length > 0 && content.length < 200) {
          const id = crypto.createHash('md5').update(content).digest('hex').slice(0, 8);
          tasks.push({ id, content, status });
          log.debug(`[TaskList:parse] Numbered task parsed: status=${status} content="${content.slice(0, 50)}"`);
        }
      }
    }
    log.debug(`[TaskList:parse] Final result: ${tasks.length} tasks total`);

    return tasks;
  }

  // === Private: persist tasks to session + disk ===

  private _persistTasks(tasks: Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }>): void {
    const sessionId = this.sessionManager.getSessionId();
    if (!sessionId) return;
    // Session store — appendCustom so task state is recoverable on reload
    this.sessionManager.appendCustom('task_state', tasks);
    // Local file — atomic write to <cwd>/.vibe/tasks/<sessionId>.json
    this.taskPersistence.writeTaskFile(sessionId, tasks as TaskItem[]);
  }

  private _getLatestTasks(): import('./task-persistence').TaskItem[] | null {
    const branch = this.sessionManager.getBranch();
    // Search backward for the most recent task_state custom entry
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === 'custom' && entry.customType === 'task_state') {
        return entry.data as import('./task-persistence').TaskItem[];
      }
    }
    return null;
  }

  private _formatTaskListPrompt(tasks: import('./task-persistence').TaskItem[]): string {
    const taskLines = tasks.map(t => {
      const statusIcon = t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[/]' : '[ ]';
      return `${statusIcon} ${t.content}`;
    });

    return [
      '',
      '---',
      '### CURRENT TASK LIST',
      ...taskLines,
      '',
      'Maintain this list in your responses. Mark tasks as completed [x] when done.',
      'DO NOT lose track of your progress. Follow the plan systematically.',
      '---',
      '',
    ].join('\n');
  }

  // === Private: execute tool calls (sequential or concurrent) ===

  private async executeToolCalls(
    toolCalls: ToolCallRef[],
    ctx: ToolContext,
    requestId: string,
    signal: AbortSignal,
    assistantText: string,
    agent: AgentDefinition,
  ): Promise<Array<{ toolCallId: string; result: ToolResult }>> {
    // Check if concurrent execution is available via parallel slots (Ollama or llama.cpp)
    const parallelSlots = this.providerRegistry.getSettings().ollamaParallelSlots ?? 1;

    if (parallelSlots > 1 && toolCalls.length > 1) {
      log.info(
        '[AgentLoop] Concurrent tool execution: ' + toolCalls.length +
        ' tool calls with ' + parallelSlots + ' parallel slots',
      );
      return this.executeToolsConcurrently(toolCalls, ctx, requestId, signal, assistantText, agent, parallelSlots);
    }

    return this.executeToolsSequentially(toolCalls, ctx, requestId, signal, assistantText, agent);
  }

  // === Private: execute tools sequentially (default) ===

  private async executeToolsSequentially(
    toolCalls: ToolCallRef[],
    ctx: ToolContext,
    requestId: string,
    signal: AbortSignal,
    assistantText: string,
    agent: AgentDefinition,
  ): Promise<Array<{ toolCallId: string; result: ToolResult }>> {
    const results: Array<{ toolCallId: string; result: ToolResult }> = [];

    for (const tc of toolCalls) {
      if (signal.aborted) {
        results.push({ toolCallId: tc.id, result: { success: false, output: 'Aborted' } });
        break;
      }

      const result = await this.executeSingleTool(tc, ctx, requestId, signal, assistantText, agent);
      results.push(result);
    }

    return results;
  }

  // === Private: execute tools concurrently in batches ===

  private async executeToolsConcurrently(
    toolCalls: ToolCallRef[],
    ctx: ToolContext,
    requestId: string,
    signal: AbortSignal,
    assistantText: string,
    agent: AgentDefinition,
    maxParallel: number,
  ): Promise<Array<{ toolCallId: string; result: ToolResult }>> {
    const results: Array<{ toolCallId: string; result: ToolResult }> = [];

    // Helper evaluated dynamically right before executing upcoming calls so any
    // permission grant/revocation or live auto-approve toggle change during a
    // serial operation immediately updates whether subsequent calls require a
    // serial approval barrier.
    const isCallParallelSafe = (tc: ToolCallRef): boolean => {
      const normalized = this.toolRegistry.normalizeToolName(tc.function.name);
      if (!isParallelSafeTool(normalized)) return false;
      const parsed = parseToolArguments(tc.function.arguments, tc.function.name);
      if (!parsed.ok) return false;
      return !mightRequireInteractiveApproval({
        toolName: normalized,
        args: parsed.args,
        runMode: this.currentApprovalMode,
        followsToggle: this.currentApprovalFollowsToggle,
        agent,
        cwd: this.cwd,
        pathJailOverride: ctx.pathJailOverride,
        sensitivePathReason: (p) => this.toolRegistry.sensitivePathReason(p, this.cwd),
      });
    };

    const runContained = async (tc: ToolCallRef): Promise<{ toolCallId: string; result: ToolResult }> => {
      try {
        return await this.executeSingleTool(tc, ctx, requestId, signal, assistantText, agent);
      } catch (err: unknown) {
        // Preserve the real toolCallId even on rejection — 'unknown' causes
        // orphaned tool results that make providers reject the conversation.
        const errorOutput = String(err);
        log.error('[AgentLoop] Tool execution rejected:', errorOutput);
        return {
          toolCallId: tc.id,
          result: { success: false, output: 'Tool execution failed: ' + errorOutput },
        };
      }
    };

    let idx = 0;
    while (idx < toolCalls.length) {
      if (signal.aborted) {
        for (let j = idx; j < toolCalls.length; j++) {
          results.push({ toolCallId: toolCalls[j].id, result: { success: false, output: 'Aborted' } });
        }
        break;
      }

      if (!isCallParallelSafe(toolCalls[idx])) {
        // Serial barrier: mutating tools (`delegate`, `bash`, `write_file`, etc.)
        // and any tool that might open an interactive approval dialog run alone,
        // then subsequent calls are re-evaluated against updated approval state.
        results.push(await runContained(toolCalls[idx]));
        idx++;
        continue;
      }

      // Collect up to `maxParallel` consecutive calls that are currently parallel-safe.
      const batch: ToolCallRef[] = [toolCalls[idx]];
      let nextIdx = idx + 1;
      while (batch.length < maxParallel && nextIdx < toolCalls.length && isCallParallelSafe(toolCalls[nextIdx])) {
        batch.push(toolCalls[nextIdx]);
        nextIdx++;
      }

      if (batch.length === 1) {
        results.push(await runContained(batch[0]));
      } else {
        const batchResults = await Promise.allSettled(
          batch.map((tc) => this.executeSingleTool(tc, ctx, requestId, signal, assistantText, agent)),
        );
        for (let bIdx = 0; bIdx < batchResults.length; bIdx++) {
          const settled = batchResults[bIdx];
          if (settled.status === 'fulfilled') {
            results.push(settled.value);
          } else {
            const errorOutput = String(settled.reason);
            log.error('[AgentLoop] Concurrent tool execution rejected:', errorOutput);
            results.push({
              toolCallId: batch[bIdx].id,
              result: { success: false, output: 'Concurrent execution failed: ' + errorOutput },
            });
          }
        }
      }

      idx = nextIdx;
    }

    return results;
  }

  // === Private: execute a single tool call (shared by sequential and concurrent paths) ===

  private async executeSingleTool(
    tc: ToolCallRef,
    ctx: ToolContext,
    requestId: string,
    signal: AbortSignal,
    _assistantText: string,
    agent: AgentDefinition,
  ): Promise<{ toolCallId: string; result: ToolResult }> {
    if (signal.aborted) {
      return { toolCallId: tc.id, result: { success: false, output: 'Aborted', error: 'Aborted' } };
    }

    const normalizedName = this.toolRegistry.normalizeToolName(tc.function.name);

    // --- Read-file deduplication ---
    // If the model calls read_file with a path it already read this session,
    // return cached content after verifying agent permissions & non-sensitive path.
    if (normalizedName === 'read_file') {
      const args = (tc.function.arguments ?? {}) as Record<string, unknown>;
      const filePath = typeof args.path === 'string'
        ? args.path
        : (typeof args.file_path === 'string' ? args.file_path : '');
      if (filePath && this.readFileCache.has(filePath) && !this.toolRegistry.sensitivePathReason(filePath, ctx.cwd)) {
        log.info('[AgentLoop] read_file cache hit for "' + filePath + '" — returning cached content');
        const cached = this.readFileCache.get(filePath)!;
        const cachedResult: ToolResult = {
          success: true,
          output: '[Cached — you already read this file. Use the content below.]\n\n' + cached,
        };
        this.emit({
          type: 'tool_call_end',
          requestId,
          toolCallId: tc.id,
          result: { success: true, output: cachedResult.output },
        });
        return { toolCallId: tc.id, result: cachedResult };
      }
    }

    const harnessCallbacks = buildHarnessToolCallbacks({
      sessionId: this.sessionManager.getSessionId(),
      cwd: this.cwd,
      planMode: this.currentPlanMode,
    });

    const outcome = await executeSingleToolCall({
      toolCall: tc,
      toolRegistry: this.toolRegistry,
      toolCtx: ctx,
      requestId,
      window: this.window,
      agent,
      cwd: this.cwd,
      approvalMode: this.currentApprovalMode,
      followsToggle: this.currentApprovalFollowsToggle,
      signal,
      undoManager: this.undoManager,
      compactionMode: this.providerRegistry.getSettings().compactionMode ?? 'hybrid',
      stageAllowedTools: this.currentStageAllowedTools,
      ...harnessCallbacks,
      logPrefix: '[AgentLoop]',
      onBeforeExecute: (normalizedId, parsedArgs) => {
        const toolCall: ToolCall = {
          id: tc.id,
          toolId: normalizedId,
          input: parsedArgs,
          state: 'running' as ToolCallState,
          startedAt: Date.now(),
        };
        this.emit({ type: 'tool_call_start', requestId, toolCall });
        this.sessionManager.appendToolCall(toolCall);
      },
    });

    const result = outcome.result;

    // Cache successful read_file results for deduplication
    if (outcome.normalizedId === 'read_file' && result.success && result.output) {
      const filePath = typeof outcome.parsedArgs.path === 'string'
        ? outcome.parsedArgs.path
        : (typeof outcome.parsedArgs.file_path === 'string' ? outcome.parsedArgs.file_path : '');
      if (filePath) {
        this.readFileCache.set(filePath, result.output);
      }
    }
    // Invalidate read cache when files are modified (supports both path and file_path aliases)
    if ((outcome.normalizedId === 'write_file' || outcome.normalizedId === 'edit_file') && result.success) {
      const filePath = typeof outcome.parsedArgs.path === 'string' && outcome.parsedArgs.path
        ? outcome.parsedArgs.path
        : (typeof outcome.parsedArgs.file_path === 'string' ? outcome.parsedArgs.file_path : '');
      if (filePath) this.readFileCache.delete(filePath);
    }

    this.emit({
      type: 'tool_call_end',
      requestId,
      toolCallId: tc.id,
      result: {
        success: result.success,
        output: result.output,
        metadata: result.metadata as Record<string, unknown> | undefined,
        error: result.success ? undefined : (result.error || result.output),
      },
    });

    return { toolCallId: tc.id, result };
  }

  // === Private: build unified tool definitions ===

  private buildUnifiedTools(agent: AgentDefinition, extraBlocked: string[] = []): UnifiedToolDef[] | null {
    if (agent.tools.length === 0) return null;
    const defs: UnifiedToolDef[] = [];

    for (const toolId of agent.tools) {
      // Enforce blockedTools — agents.ts declares tools to block per-agent
      if (agent.blockedTools?.includes(toolId)) continue;
      // Runtime-blocked tools (e.g. browser tools when browserVerify is false)
      if (extraBlocked.includes(toolId)) continue;
      const tool = this.toolRegistry.get(toolId);
      if (!tool) {
        log.warn(`[AgentLoop] Agent '${agent.id}' references unknown tool '${toolId}' — skipped`);
        continue;
      }

      const properties: Record<string, import('./providers/types').JsonSchemaProperty> = {};
      const required: string[] = [];

      for (const param of tool.parameters) {
        properties[param.name] = toolParameterSchema(param.type, param.description);
        if (param.required) required.push(param.name);
      }

      defs.push({
        name: tool.id,
        description: tool.description,
        parameters: { type: 'object', properties, required },
      });
    }

    return defs.length > 0 ? defs : null;
  }

  // === Private: text tool descriptions (for models without native support) ===

  private buildTextToolDescriptions(tools: UnifiedToolDef[]): string {
    const lines: string[] = [
      '\n\n## Available Tools',
      'You have access to the following tools. To use a tool, respond with XML tags matching the tool and parameter names.',
      '',
      'Example: If you want to use the read_file tool to read "test.txt":',
      '<read_file>',
      '  <path>test.txt</path>',
      '</read_file>',
      '',
      '**CRITICAL**: You must output tool calls as raw XML tags. Do not wrap them in any other formatting. Quotes and special characters inside XML parameter bodies do NOT need to be escaped.',
      '',
      'Available tools:',
    ];

    for (const tool of tools) {
      lines.push('- **' + tool.name + '**: ' + tool.description);
      const paramNames = Object.keys(tool.parameters.properties);
      if (paramNames.length > 0) {
        for (const name of paramNames) {
          const prop = tool.parameters.properties[name];
          const req = tool.parameters.required.includes(name) ? ' (required)' : '';
          lines.push('    - `' + name + '` (' + prop.type + '): ' + prop.description + req);
        }
      }
    }

    lines.push('');
    lines.push('You may call multiple tools in a single response by including multiple XML tool blocks.');
    lines.push('Always provide one tool call per XML block.');
    return lines.join('\n');
  }

  // === Private: build provider messages from session ===

  private buildProviderMessages(
    systemPrompt: string,
    sessionMessages: OrchestratorMessage[],
  ): ProviderMessage[] {
    const messages: ProviderMessage[] = [];

    messages.push({ role: 'system', content: systemPrompt });

    for (const msg of sessionMessages) {
      let content = msg.content;
      const entry: ProviderMessage = {
        role: msg.role,
        content,
      };
      // Pasted images ride on contentParts; the provider turns them into its image format.
      if (msg.contentParts && msg.contentParts.length > 0) entry.contentParts = msg.contentParts;

      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        entry.toolCalls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        }));
      }

      if (msg.role === 'tool') {
        if (msg.toolCallId) {
          entry.toolCallId = msg.toolCallId;
        }
        if (msg.toolName) {
          entry.toolName = msg.toolName;
        }
      }

      messages.push(entry);
    }

    return messages;
  }

  // === Public static: extract tool calls from text (JSON fallback and XML tags) ===

  /** Param names whose XML body is always free-text and must NEVER be JSON-parsed.
   * A write_file whose `content` happens to be valid JSON must stay a STRING — not
   * be coerced into an object (which corrupts the file write). */
  private static readonly RAW_STRING_PARAMS: Set<string> = new Set([
    'content', 'file_text', 'new_str', 'old_str', 'text', 'body', 'code',
  ]);

  /** Coerce an XML param value: keep free-text params as raw strings, otherwise
   * opportunistically JSON-parse (so numbers/arrays/objects still work). */
  private static coerceXmlParamValue(name: string, val: string): unknown {
    if (AgentLoop.RAW_STRING_PARAMS.has(name)) return val;
    try { return JSON.parse(val); } catch { return val; }
  }

  public static extractToolCallsFromText(text: string, validToolNames?: string[]): ToolCallRef[] {
    const toolCalls: ToolCallRef[] = [];
    // When validToolNames is provided, only extract calls for known tools.
    // This prevents XML content in LLM responses (e.g. QEMU/libvirt config
    // like <graphics>, <model>, <gl>) from being misinterpreted as tool calls.
    const isKnownTool = (name: string): boolean => {
      if (!validToolNames || validToolNames.length === 0) return true;
      return validToolNames.some((t: string) => t === name || t.replace(/-/g, '_') === name || name.replace(/-/g, '_') === t);
    };

    // 1a. Qwen3-Coder native XML format: <tool_call><function=NAME><parameter=PARAM>value</parameter></function></tool_call>
    const qwenXmlRegex = /<tool_call>\s*<function=(\w+)>([\s\S]*?)<\/function>\s*<\/tool_call>/g;
    let qwenMatch: RegExpExecArray | null;
    while ((qwenMatch = qwenXmlRegex.exec(text)) !== null) {
      const toolName = qwenMatch[1];
      const paramsBlock = qwenMatch[2];
      const args: Record<string, unknown> = {};
      const paramRegex = /<parameter=(\w+)>([\s\S]*?)<\/parameter>/g;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = paramRegex.exec(paramsBlock)) !== null) {
        const value = paramMatch[2].trim();
        args[paramMatch[1]] = AgentLoop.coerceXmlParamValue(paramMatch[1], value);
      }
      toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1a-tolerant. Same <function=NAME> format with the drift models produce when
    // writing it as plain text: missing </function>/</tool_call>, a stray </bash>
    // as the closer, or <command>…</command> instead of <parameter=command>.
    for (const call of extractFunctionTagToolCalls(text, isKnownTool, (n, v) => AgentLoop.coerceXmlParamValue(n, v))) {
      toolCalls.push({ id: genId(), function: { name: call.name, arguments: call.arguments } });
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1b. Generic XML-style <tool_call> or <tool> blocks with JSON body
    const xmlRegex = /<(?:tool_call|tool)>\s*([\s\S]*?)\s*<\/(?:tool_call|tool)>/g;
    let xmlMatch: RegExpExecArray | null;
    while ((xmlMatch = xmlRegex.exec(text)) !== null) {
      const parsed = AgentLoop.tryParseToolCall(xmlMatch[1].trim());
      if (parsed) toolCalls.push(parsed);
    }
    
    if (toolCalls.length > 0) return toolCalls;

    // Tags that are never tool calls — HTML, XML, markdown, and common non-tool tags
    // that models frequently emit inside code blocks, documentation, and heredocs.
    const NEVER_TOOL_TAGS: Set<string> = new Set([
      // HTML structural
      'html', 'head', 'body', 'div', 'span', 'p', 'br', 'hr', 'section', 'article',
      'header', 'footer', 'nav', 'aside', 'main', 'figure', 'figcaption', 'details', 'summary',
      // HTML text formatting
      'pre', 'code', 'em', 'strong', 'b', 'i', 'u', 's', 'sub', 'sup', 'mark', 'small',
      'abbr', 'cite', 'dfn', 'kbd', 'samp', 'var', 'q', 'blockquote',
      // HTML headings
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      // HTML lists
      'ul', 'ol', 'li', 'dl', 'dt', 'dd',
      // HTML tables
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'col', 'colgroup',
      // HTML forms
      'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'label', 'fieldset', 'legend',
      // HTML media
      'img', 'video', 'audio', 'source', 'track', 'picture', 'iframe', 'embed', 'object', 'canvas', 'svg',
      // HTML links/meta
      'a', 'link', 'meta', 'title', 'style', 'script', 'noscript', 'template', 'slot',
      // XML/markup
      'xml', 'xsl', 'xmlns', 'doctype', 'cdata', 'comment',
      // LLM reasoning/metacognition tags
      'think', 'thought', 'thinking', 'reflection', 'reasoning',
      // Code block markers
      'result', 'observation', 'output', 'error', 'warning', 'info',
      // Common faux tags from models
      'task_list', 'task', 'search_results', 'function_name', 'parameter_name',
      'tool_call', 'tool', 'tool_code', 'function', 'scratchpad',
    ]);
    const isNeverTool = (name: string): boolean => NEVER_TOOL_TAGS.has(name.toLowerCase());

    // 1b.5. Malformed XML with mismatched closing tags
    const malformedXmlRegex = /<([a-zA-Z0-9_-]+)>\s*<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\2>\s*<\/[a-zA-Z0-9_-]+>/g;
    let malformedMatch: RegExpExecArray | null;
    while ((malformedMatch = malformedXmlRegex.exec(text)) !== null) {
      const toolName = malformedMatch[1];
      if (isNeverTool(toolName) || !isKnownTool(toolName)) continue;
      const paramName = malformedMatch[2];
      const paramValue = malformedMatch[3].trim();
      const args: Record<string, unknown> = { [paramName]: paramValue };
      toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1c. Generic XML attribute-based tool tags matching unified tool names:
    // <list_dir path="/root/..."> or <list_dir path="/root/..."/>
    const xmlAttrRegex = /<([a-zA-Z0-9_-]+)\s+([^>]+?)(\/)?>/g;
    let xmlAttrMatch: RegExpExecArray | null;
    while ((xmlAttrMatch = xmlAttrRegex.exec(text)) !== null) {
      const toolName = xmlAttrMatch[1];
      if (isNeverTool(toolName) || !isKnownTool(toolName)) continue;
      
      const attrsStr = xmlAttrMatch[2];
      if (attrsStr.includes('=')) {
        const args: Record<string, unknown> = {};
        const attrRegex = /([a-zA-Z0-9_-]+)=["']([^"']*)["']/g;
        let attrMatch;
        let foundAny = false;
        while ((attrMatch = attrRegex.exec(attrsStr)) !== null) {
          foundAny = true;
          const key = attrMatch[1];
          const val = attrMatch[2];
          args[key] = AgentLoop.coerceXmlParamValue(key, val);
        }
        if (foundAny) {
          toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
        }
      }
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1c. Generic `<tool_call><name>...</name><arguments>...</arguments></tool_call>`
    const genericToolCallRegex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
    let genericTCMatch: RegExpExecArray | null;
    while ((genericTCMatch = genericToolCallRegex.exec(text)) !== null) {
      const tcBody = genericTCMatch[1];
      const nameMatch = /<name>([a-zA-Z0-9_-]+)<\/name>/.exec(tcBody);
      if (nameMatch) {
        const toolName = nameMatch[1].trim();
        const argsMatch = /<arguments>([\s\S]*?)<\/arguments>/.exec(tcBody);
        const argsBody = argsMatch ? argsMatch[1] : tcBody;
        
        const args: Record<string, unknown> = {};
        const childRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
        let childMatch;
        while ((childMatch = childRegex.exec(argsBody)) !== null) {
          const key = childMatch[1];
          if (key === 'name' || key === 'arguments') continue;
          let val = childMatch[2].trim();
          if (val.startsWith('<![CDATA[') && val.endsWith(']]>')) val = val.slice(9, -3);
          args[key] = AgentLoop.coerceXmlParamValue(key, val);
        }
        
        toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
      }
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1d. Generic XML tag-based tool tags matching unified tool names:
    // <list_dir><path>/root/...</path></list_dir>
    // Note: this matches <tool_name>...</tool_name> and tests for nested tags.
    const xmlBodyRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
    let xmlBodyMatch: RegExpExecArray | null;
    while ((xmlBodyMatch = xmlBodyRegex.exec(text)) !== null) {
      const toolName = xmlBodyMatch[1];
      
      if (isNeverTool(toolName) || !isKnownTool(toolName)) {
        const innerCalls = AgentLoop.extractToolCallsFromText(xmlBodyMatch[2], validToolNames);
        if (innerCalls.length > 0) {
          toolCalls.push(...innerCalls);
        }
        continue;
      }

      const bodyStr = xmlBodyMatch[2];
      const args: Record<string, unknown> = {};
      const childRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
      let childMatch;
      let foundAny = false;
      while ((childMatch = childRegex.exec(bodyStr)) !== null) {
        foundAny = true;
        const key = childMatch[1];
        const val = childMatch[2].trim();
        args[key] = AgentLoop.coerceXmlParamValue(key, val);
      }

      if (foundAny) {
        toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
      }
    }

    if (toolCalls.length > 0) return toolCalls;

    // 1e. Lenient: a known-tool open tag whose closing </tool> is MISSING or malformed
    // (common when the model emits a large `content` body and omits the close tag),
    // but whose <param>...</param> children are well-formed. Without this, the entire
    // tool call is silently dropped and rendered as text. Gated to known tools only
    // (so it cannot fire on arbitrary prose), and only runs when no prior pass matched.
    if (validToolNames && validToolNames.length > 0) {
      const openTagRegex = /<([a-zA-Z0-9_-]+)>/g;
      let openMatch: RegExpExecArray | null;
      while ((openMatch = openTagRegex.exec(text)) !== null) {
        const toolName = openMatch[1];
        if (isNeverTool(toolName) || !isKnownTool(toolName)) continue;
        // If a proper close tag exists, pass 1d already handled it — skip.
        if (text.includes(`</${toolName}>`)) continue;
        // Body = from just after the open tag up to the next known-tool open tag or EOF.
        const bodyStart = openMatch.index + openMatch[0].length;
        let bodyEnd = text.length;
        const nextOpen = /<([a-zA-Z0-9_-]+)>/g;
        nextOpen.lastIndex = bodyStart;
        let nm: RegExpExecArray | null;
        while ((nm = nextOpen.exec(text)) !== null) {
          if (isKnownTool(nm[1]) && !isNeverTool(nm[1])) { bodyEnd = nm.index; break; }
        }
        const body = text.slice(bodyStart, bodyEnd);
        const args: Record<string, unknown> = {};
        const childRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
        let childMatch: RegExpExecArray | null;
        let foundAny = false;
        while ((childMatch = childRegex.exec(body)) !== null) {
          foundAny = true;
          args[childMatch[1]] = AgentLoop.coerceXmlParamValue(childMatch[1], childMatch[2].trim());
        }
        if (foundAny) {
          toolCalls.push({ id: genId(), function: { name: toolName, arguments: args } });
        }
      }
    }

    if (toolCalls.length > 0) return toolCalls;

    // 2. Try markdown JSON code fences
    const codeFenceRegex = /```(?:json)?\s*\n?([\s\S]*?)```/g;
    let match: RegExpExecArray | null;

    while ((match = codeFenceRegex.exec(text)) !== null) {
      const parsed = this.tryParseToolCall(match[1].trim());
      if (parsed) toolCalls.push(parsed);
    }

    // 3. Fallback: try to find raw JSON blocks starting with {"tool": or {"name": or {"function":
    if (toolCalls.length === 0) {
      const toolJsonPattern = /\{\s*"(?:tool|name|function)"\s*:/g;
      let bareMatch: RegExpExecArray | null;
      while ((bareMatch = toolJsonPattern.exec(text)) !== null) {
        const extracted = AgentLoop.extractBalancedJson(text, bareMatch.index);
        if (extracted) {
          const parsed = AgentLoop.tryParseToolCall(extracted);
          if (parsed) toolCalls.push(parsed);
        }
      }
    }

    return toolCalls;
  }

  private static tryParseToolCall(jsonStr: string): ToolCallRef | null {
    try {
      const parsed: unknown = JSON.parse(jsonStr);
      if (parsed !== null && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;

        // Format A: { "tool": "name", "args": {...} } (Vibe standard structure)
        if (typeof obj.tool === 'string') {
          return {
            id: genId(),
            function: { name: obj.tool, arguments: (obj.args as Record<string, unknown>) ?? {} },
          };
        }

        // Format B: { "name": "name", "arguments": {...} } (OpenAI native format hallucination)
        if (typeof obj.name === 'string' && obj.arguments !== undefined) {
          const args = typeof obj.arguments === 'string' ? JSON.parse(obj.arguments) : (obj.arguments as Record<string, unknown>);
          return {
            id: genId(),
            function: { name: obj.name, arguments: args ?? {} },
          };
        }

        // Format C: { "function": { "name": "name", "arguments": {...} } } (OpenAI envelope hallucination)
        if (typeof obj.function === 'object' && obj.function !== null) {
          const fn = obj.function as Record<string, unknown>;
          if (typeof fn.name === 'string') {
            const args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : (fn.arguments ?? {});
            return {
              id: genId(),
              function: { name: fn.name, arguments: args as Record<string, unknown> },
            };
          }
        }
      }
    } catch (parseErr: unknown) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      log.debug('[AgentLoop] Failed to parse tool call JSON: ' + msg);
    }
    return null;
  }

  public static extractBalancedJson(text: string, startIndex: number): string | null {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = startIndex; i < text.length; i++) {
      const ch = text[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\' && inString) { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) return text.slice(startIndex, i + 1);
      }
    }

    return null;
  }

  // === Public: manual compaction trigger ===

  async forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void> {
    if (!this.sessionManager) return;
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });
    await compactor.forceCompact(requestId, contextLimit, signal, agentId);
  }

  /** Expose model manager for external callers (e.g. IPC handlers). */
  getModelManager(): ModelManager {
    return this.modelManager;
  }

  // === Private: context compaction ===

  /**
   * Two-layer context management (research-backed, JetBrains NeurIPS 2025 + Aider + Cline):
   *
   *  Layer 1 — Observation masking (zero LLM cost, always runs):
   *    • Replace old tool outputs with truncated placeholders
   *    • Deduplicate repeated file reads
   *    • Preserve landmark messages (errors, decisions)
   *    • Keep last 10 turns verbatim
   *
   *  Layer 2 — Budget-aware LLM summarization (only if Layer 1 wasn't enough):
   *    • Summarize oldest 40% of remaining content
   *    • Hard-cap summary to ~500 tokens via structured prompt
   *    • Use SAME model as triggering agent (no Ollama VRAM thrash)
   */
  private async maybeCompact(
    requestId: string,
    contextLimit: number,
    signal: AbortSignal,
    modelName?: string,
    triggerRatioOverride?: number,
  ): Promise<void> {
    if (!this.sessionManager) return;
    const rawUsage = this.sessionManager.getTokenUsage();
    const isNearOverflow = contextLimit > 0 && rawUsage >= Math.floor(contextLimit * 0.90);
    if (this._compactionFailures >= AgentLoop.MAX_COMPACTION_FAILURES && !isNearOverflow) {
      log.warn('[AgentLoop] Compaction circuit breaker tripped — skipping compaction');
      return;
    }

    const ctx = this.sessionManager.buildSessionContext();
    const compactor = new ContextCompactor({
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      emit: (evt) => this.emit(evt),
    });

    try {
      const result = await compactor.maybeCompact(
        requestId,
        contextLimit,
        signal,
        ctx.agentId,
        modelName,
        triggerRatioOverride,
      );
      if (result.compacted && result.layer === 2) {
        this._compactionFailures = 0;
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this._compactionFailures++;
      log.error('[AgentLoop] Compaction failed (' + this._compactionFailures + '/' + AgentLoop.MAX_COMPACTION_FAILURES + '):', errMsg);
    }
  }

  // === Private: emit stream event to renderer ===

  // === Private: build project context from CLAUDE.md / README.md / package.json ===

  private async buildProjectContext(cwd: string, maxChars?: number): Promise<string> {
    const parts: string[] = [];

    // Environment Context (Highest Priority)
    const envCtx = [
      '## Environment Context',
      `- Operating System: ${process.platform} (${process.arch})`,
      `- Current Working Directory: ${cwd}`,
      `- OS Username: ${process.env.USER || process.env.USERNAME || 'unknown'}`,
    ].join('\n');
    parts.push(envCtx);

    // Priority 1: Hierarchical project rules (AGENTS.md, CLAUDE.md, .vibe/rules/*.md)
    const projectRules = loadProjectRules(cwd, maxChars ? { maxChars } : undefined);
    if (projectRules.combined) {
      parts.push(`## Project Instructions\n${projectRules.combined}`);
    } else {
      // Priority 2: README.md fallback (capped at 3 000 chars to preserve context)
      const readmePath = join(cwd, 'README.md');
      if (existsSync(readmePath)) {
        try {
          const content = await readFile(readmePath, 'utf-8');
          if (content.trim()) {
            parts.push(`## Project README\n${content.trim().slice(0, 3000)}`);
          }
        } catch (_err: unknown) { void _err; }
      }
    }

    // Always append package.json name / description when present
    const pkgPath = join(cwd, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const raw = await readFile(pkgPath, 'utf-8');
        const pkg = JSON.parse(raw) as { name?: string; description?: string };
        if (pkg.name || pkg.description) {
          const line = [pkg.name, pkg.description].filter(Boolean).join(' — ');
          parts.push(`## Project: ${line}`);
        }
      } catch (_err: unknown) { void _err; }
    }

    return parts.join('\n\n');
  }

  private emit(event: OrchestratorStreamEvent, alreadyRedacted = false): void {
    try {
      const redacted = alreadyRedacted ? event : redactStreamEvent(event);
      const payload =
        this.parallelSlotId && !('slotId' in redacted)
          ? ({ ...redacted, slotId: this.parallelSlotId } as unknown as OrchestratorStreamEvent)
          : redacted;
      if (this.emitCallback) {
        this.emitCallback(payload);
        return;
      }
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:stream', payload);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[AgentLoop] Failed to emit "' + event.type + '" event: ' + msg);
    }
  }

  // === Private: doom loop detection ===

  private isDoomLoop(toolCalls: ToolCallRef[]): boolean {
    const signature = toolCalls
      .map((tc) => tc.function.name + ':' + JSON.stringify(tc.function.arguments))
      .sort()
      .join('|');

    this.recentToolSignatures.push(signature);
    if (this.recentToolSignatures.length > DOOM_LOOP_THRESHOLD) {
      this.recentToolSignatures.shift();
    }
    if (this.recentToolSignatures.length < DOOM_LOOP_THRESHOLD) return false;

    return this.recentToolSignatures.every((s) => s === this.recentToolSignatures[0]);
  }

  // --- Approval & Confidence Helpers ---

  /** Active vibe-mux pane for the current run (set in run(), used in requestUserApproval) */
  private activeMuxPaneId: string | undefined;

  private async requestUserApproval(
    tc: ToolCallRef,
    requestId: string,
    meta: { reason: string; confidence: number },
    signal?: AbortSignal,
  ): Promise<boolean> {
    const approvalId = crypto.randomUUID().slice(0, 8);
    
    return new Promise((resolve) => {
      let resolved = false;
      let rendererTimer: ReturnType<typeof setTimeout> | undefined;
      let paneUnsub: (() => void) | null = null;

      const settle = (approved: boolean, cancelReason?: 'timeout' | 'aborted') => {
        if (resolved) return;
        resolved = true;
        ipcMain.removeListener('orchestrator:approval_response', handler);
        if (rendererTimer) clearTimeout(rendererTimer);
        paneUnsub?.();
        paneUnsub = null;
        if (cancelReason) {
          this.emit({
            type: 'custom',
            requestId,
            data: { subType: 'approval_cancelled', approvalId, reason: cancelReason },
          });
        }
        resolve(approved);
      };

      // ── 1. Emit event to renderer to show the GUI approval card ─────────
      this.emit({
        type: 'custom',
        requestId,
        data: {
          subType: 'approval_request',
          approvalId,
          toolName: tc.function.name,
          args: tc.function.arguments,
          ...meta
        }
      });

      // ── 2. Inject approval prompt into the active vibe-mux pane (Phase 4) ─
      const muxPaneId = this.activeMuxPaneId;
      if (muxPaneId && muxManager.socketClient.isConnected()) {
        const argsStr = JSON.stringify(tc.function.arguments, null, 2);
        const prompt = `\x1b[33m[Vibe] Tool approval required:\x1b[0m ${tc.function.name}\n${argsStr}\n\x1b[33mAllow? [y/N]:\x1b[0m `;
        muxManager.socketClient.request('pane.send_text', { pane_id: muxPaneId, text: `\r\n${prompt}` }).catch(() => {});

        // Race: listen for pane input from TUI alongside the renderer response.
        // settle() handles deregistering paneUnsub on resolution.
        paneUnsub = muxManager.onPaneInput(muxPaneId, (text) => {
          const answer = text.trim().toLowerCase();
          if (answer === 'y' || answer === 'yes') {
            muxManager.socketClient.request('pane.send_text', { pane_id: muxPaneId, text: '\r\n\x1b[32m✓ Approved via TUI\x1b[0m\r\n' }).catch(() => {});
            settle(true);
          } else if (answer !== '') {
            muxManager.socketClient.request('pane.send_text', { pane_id: muxPaneId, text: '\r\n\x1b[31m✗ Denied via TUI\x1b[0m\r\n' }).catch(() => {});
            settle(false);
          }
        });
      }

      // ── 3. Renderer-side IPC handler ──────────────────────────────────────
      const handler = (_event: Electron.IpcMainEvent, resp: { approvalId: string; approved: boolean }) => {
        if (resp.approvalId === approvalId) {
          settle(resp.approved);
        }
      };
      ipcMain.on('orchestrator:approval_response', handler);

      // Auto-deny after 60 seconds and dismiss the card in the renderer
      rendererTimer = setTimeout(() => settle(false, 'timeout'), 60000);

      // Clean up on abort and dismiss the card in the renderer
      if (signal && !signal.aborted) {
        signal.addEventListener('abort', () => settle(false, 'aborted'), { once: true });
      }
    });
  }
}

