import { isCompletion } from '../utils/taskCompletion';
import { create } from 'zustand';
import { logger } from '../utils/logger';
import { useAIStore } from './aiStore';
import { buildSlashCommandItems, isProtectedPlanInput } from '../components/Agent/SlashCommandPalette';

const MAX_RENDERER_MESSAGES = 500;
import type {
  BenchmarkRunData,
  BenchmarkProgressData,
  ProviderInfo,
  ProviderModelData,
  GoogleAccountInfo,
  ProviderConfigUpdate,
  CustomPersonaConfig,
  MemoryEntryInfo,
  MemoryCategory,
  OrchestratorStateResponse,
  IpcResult,
} from '../types/electron';

const log = logger.child('OrchestratorStore');

// ─── Types (mirrored from main process orchestrator/types.ts) ────────────────

export type AgentId = 'build' | 'plan' | 'security' | 'explore' | 'compaction' | 'title' | 'sisyphus' | 'atlas' | 'prometheus' | 'metis' | 'momus' | 'oracle' | 'junior' | 'librarian' | 'looker' | 'manus' | 'coder' | 'tutor' | 'daedalus' | 'verifier' | 'claude-code' | 'qwen-code' | (string & {});

export type OrchestratorEngine = 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent';

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface GenerationStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  tokensPerSecond: number;
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface OrchestratorMessage {
  id: string;
  role: MessageRole;
  content: string;
  contentParts?: ContentPart[];
  /** Thinking/reasoning content from models like Qwen, Claude with thinking */
  thinking?: string;
  toolCalls?: Array<{ id: string; function: { name: string; arguments: Record<string, unknown> } }>;
  toolName?: string;
  agentId?: string;
  timestamp: number;
  /** Session entry ID — used for forking from this point */
  entryId?: string;
  /** Model name used for this response (populated from model_change events) */
  model?: string;
  /** Generation statistics (tokens/sec, token counts, duration) */
  stats?: GenerationStats;
  /** Agent yielded for user input — UI should add visual flair (emoji/wrapper) but content stays clean for LLM context */
  awaitingUser?: boolean;
}

export interface ToolCallDisplay {
  id: string;
  toolId: string;
  input: Record<string, unknown>;
  state: 'pending' | 'running' | 'completed' | 'error' | 'denied';
  output?: string;
  startedAt?: number;
  completedAt?: number;
  error?: string;
  collapsed: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  description: string;
  mode: string;
  tools: string[];
  maxIterations: number;
  framework?: 'Native' | 'OMO' | 'Manus';
  hidden?: boolean;
}

export interface ModelInfo {
  name: string;
  capabilities: {
    supportsTools: boolean;
    supportsThinking: boolean;
    contextLength: number;
    family: string;
    parameterSize: string;
    quantization: string;
  };
  isAvailable: boolean;
}

export interface ModelAssignment {
  agentId: string;
  provider: string;
  modelName: string;
  reason: string;
}

export interface SessionInfo {
  id: string;
  name?: string;
  cwd: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
}

export type WorkflowCategory = 'builtin' | 'speckit' | 'icm' | 'design' | 'review' | 'git' | 'custom';

export interface SkillInfo {
  name: string;
  description: string;
  source: string;
  category?: WorkflowCategory;
  composerButton?: boolean;
  hotkey?: string;
  aliases?: string[];
  disableModelInvocation?: boolean;
  resources?: string[];
}

export interface PromptTemplateInfo {
  name: string;
  description: string;
  source: string;
  category?: WorkflowCategory;
  composerButton?: boolean;
  hotkey?: string;
  aliases?: string[];
}

export interface ExtensionInfo {
  name: string;
  version?: string;
}

export interface TaskItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'aborted';
  priority?: 'high' | 'medium' | 'low';
  /** Agent ID that created/handled this task */
  agentId?: string;
  /** Model name used when this task was created/updated */
  model?: string;
}

/** Debug log entry for task list, request ID, and session tracking */
export interface DebugLogEntry {
  timestamp: number;
  category: 'task_list' | 'request_id' | 'stream' | 'general' | 'session' | 'config';
  message: string;
  data?: Record<string, unknown>;
}

export interface StreamEvent {
  type: string;
  requestId: string;
  delta?: string;
  accumulated?: string;
  toolCall?: Omit<ToolCallDisplay, 'collapsed'> & { collapsed?: boolean };
  toolCallId?: string;
  toolId?: string;
  input?: Record<string, unknown>;
  result?: { output: string; error?: string };
  toolCalls?: Array<{ id: string; function: { name: string; arguments: Record<string, unknown> | string } }>;
  agentId?: string;
  current?: number;
  max?: number;
  error?: string;
  doneReason?: string;
  /** When doneReason === 'awaiting_user', the clean question the agent is asking
   *  (the raw <ask_user> tag was stripped from streamed text — this carries it). */
  question?: string;
  summary?: string;
  tasks?: TaskItem[];
  contextUsage?: number;
  contextLimit?: number;
  model?: string;
  provider?: string;
  previousModel?: string;
}

/** Done event with generation stats from provider */
export interface StreamEventDone extends StreamEvent {
  type: 'done';
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
  durationMs?: number;
}

export interface CitationRef {
  title: string;
  url: string;
  snippet?: string;
}

export interface AuditFindingView {
  id: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  category: string;
  file: string;
  lineStart?: number;
  lineEnd?: number;
  title: string;
  description: string;
  suggestedFix?: string;
  confidence: number;
}

export interface AuditDispositionView {
  findingId: string;
  disposition: 'FIX' | 'OVERRIDE' | 'DEFER';
  rationale: string;
  resolvedInRound?: number;
}

export interface AuditSummaryView {
  status: 'clean' | 'remediated' | 'overridden' | 'unresolved' | 'skipped' | 'error';
  reason?: string;
  authorProvider: string;
  authorModel: string;
  auditorProvider: string;
  auditorModel: string;
  isDistinctModel: boolean;
  diffTarget?: { mode: 'working_tree' | 'branch' | 'pr'; baseRef?: string; prNumber?: number };
  verification?: { passed: boolean; skipped?: boolean; command: string; exitCode: number; summary: string; durationMs: number };
  rounds: Array<{
    round: number;
    auditorProvider: string;
    auditorModel: string;
    findings: AuditFindingView[];
    actionableFindings: AuditFindingView[];
    dispositions: AuditDispositionView[];
    durationMs: number;
    costUsd?: number;
  }>;
  totals: {
    findings: number;
    fixed: number;
    overridden: number;
    deferred: number;
    unresolved: number;
  };
  totalDurationMs: number;
  totalCostUsd: number;
}

export type MultimodalAttachment =
  | { type: 'document'; name: string; source: { type: 'base64'; media_type: 'application/pdf'; data: string } }
  | { type: 'media'; name: string; source: { type: 'base64' | 'file_uri'; media_type: string; data: string } };

/** Tool / path approval request queued in the persistent store (survives panel unmount) */
export interface PendingApprovalRequest {
  approvalId: string;
  requestId?: string;
  toolName: string;
  args: Record<string, unknown>;
  kind: 'tool' | 'path';
  path?: string;
  access: 'read' | 'write';
  reason?: string;
  warning?: string;
  options: Array<{ id: string; label: string }>;
  supportsScopes: boolean;
  autoReleasable: boolean;
}

/** Latest model read (prefill) and write (decode) throughput telemetry */
export interface ModelThroughput {
  readTokensPerSecond?: number;
  writeTokensPerSecond?: number;
  source: 'server' | 'client';
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  model?: string;
  updatedAt: number;
}

// ─── Store State ─────────────────────────────────────────────────────────────

export interface OrchestratorState {
  // Connection
  initialized: boolean;
  initError: string | null;

  // Agent state
  activeEngine: 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent';
  activeAgent: AgentId;
  agents: AgentInfo[];

  // Session state
  activeSessionId: string | null;
  sessions: SessionInfo[];
  messages: OrchestratorMessage[];
  toolCalls: ToolCallDisplay[];

  // Execution state
  isRunning: boolean;
  currentIteration: number;
  maxIterations: number;
  currentRequestId: string | null;
  streamingText: string;
  /** Accumulated agent thought stream (reset on done/new message) */
  streamingThoughts: string;
  /** Cumulative session USD spend & prompt-cache savings (cloud models only) */
  sessionCostUsd: number;
  sessionCacheSavingsUsd: number;
  sessionCacheReadTokens: number;
  /** Provider-native grounded web search toggle & citations from current run */
  webSearchEnabled: boolean;
  setWebSearchEnabled: (enabled: boolean) => void;
  /** Harness-enforced read-only Plan Mode toggle */
  planMode: boolean;
  setPlanMode: (enabled: boolean) => void;
  /** Cross-model Autonomous Code Auditor toggle & latest report */
  autoAuditEnabled: boolean;
  setAutoAuditEnabled: (enabled: boolean) => void;
  latestAuditReport: AuditSummaryView | null;
  setLatestAuditReport: (report: AuditSummaryView | null) => void;
  /** Compaction-pinned `/goal` contract & Geometric Reasoner workflow config */
  activeGoalContract: import('../../main/orchestrator/goal-types').GoalContract | null;
  goalWorkflowConfig: import('../../main/orchestrator/goal-types').GoalWorkflowConfig;
  loadGoalWorkflowConfig: () => Promise<void>;
  saveGoalWorkflowConfig: (
    patch: Partial<import('../../main/orchestrator/goal-types').GoalWorkflowConfig>,
  ) => Promise<{ success: boolean; error?: string }>;
  loadGoalContract: () => Promise<void>;
  clearGoalContract: () => Promise<void>;
  /** Hoisted ParallelSessionsBar UI state (persists across AgentPanel mode switches) */
  selectedParallelSlotId: string | null;
  setSelectedParallelSlotId: (slotId: string | null) => void;
  parallelSlotPromptDraft: string;
  setParallelSlotPromptDraft: (draft: string) => void;
  parallelSlotIsolatedWorktree: boolean;
  setParallelSlotIsolatedWorktree: (isolated: boolean) => void;
  parallelSlotEngine: 'pi' | 'mythos' | 'legacy';
  setParallelSlotEngine: (engine: 'pi' | 'mythos' | 'legacy') => void;
  sessionCitations: CitationRef[];
  /** Model from model_change event, pending assignment to assistant message on done */
  pendingModel?: string;

  // Models
  availableModels: ModelInfo[];
  modelAssignments: ModelAssignment[];

  // Extensions/Skills/Templates
  loadedExtensions: ExtensionInfo[];
  loadedSkills: SkillInfo[];
  availableTemplates: PromptTemplateInfo[];

  // UI state
  showSessionBrowser: boolean;

  // Working directory
  cwd: string;
  recentProjects: string[];

  // Session tracking (for debug logging)
  /** Last logged model name for change detection */
  _lastLoggedModel?: string;
  /** Last logged agent ID for change detection */
  _lastLoggedAgent?: string;

  // ── Provider State ─────────────────────────────────────────────────────
  providers: ProviderInfo[];
  providerModels: ProviderModelData[];
  googleAccounts: GoogleAccountInfo[];
  agentModelOverrides: Record<string, { provider: string; model: string }>;
  enabledProviders: string[];
  defaultProvider: string;
  defaultModel: string;
  /** Per-agent thinking budget overrides: agentId → budget in tokens */
  agentThinkingOverrides: Record<string, number>;
  /** Per-agent hard-stop timeout overrides: agentId -> timeout in milliseconds (0 = no timeout) */
  agentTimeoutOverrides: Record<string, number>;
  /** Ollama parallel inference slots (OLLAMA_NUM_PARALLEL) */
  ollamaParallelSlots: number;
  /** KV cache quantization type for local Ollama models */
  kvCacheType: string;
  /** llama-server: reasoning format for thinking output ('none' = inline, 'separate' = extracted) */
  reasoningFormat: 'none' | 'separate' | 'auto';
  /** llama-server: pre-fill KV cache after response for faster next turn */
  prefillKvCache: boolean;
  /** llama-server: strip thinking from message history before sending */
  stripThinkingFromHistory: boolean;
  /** Show thinking/reasoning bubble in chat UI */
  showThinkingBubble: boolean;
  /** Show generation statistics (tokens/sec, duration) below messages */
  showGenerationStats: boolean;
  /** Max context budget for compaction */
  maxContextBudget: number;
  /** Who controls context compaction: harness-only, hybrid (default), or model self-compaction */
  compactionMode: 'deterministic' | 'hybrid' | 'model';
  /** Whether optimizations for local models are enabled */
  localModelMode: boolean;
  contextUsage: number;
  contextLimit: number;
  /** Whether to automatically verify output using browser */
  browserVerify: boolean;
  /** Per-run max iterations override (null = use agent default, 0 = unlimited). Set from UI input. */
  maxIterOverride: number | null;
  /** When true, all tool-approval gates are bypassed for the current run. */
  autoApprove: boolean;
  /** When true, file tools can access paths outside working directory (security risk). */
  pathJailOverride: boolean;
  /** When true (default), secrets are redacted from tool output, spill files, and stream events. */
  secretRedactionEnabled: boolean;
  showToolSteps: boolean;

  // ── Scope Drawer Settings (persisted via IPC) ──────────────────────────
  /** Dual-model tier mode: heavy plans, light executes */
  dualModelEnabled: boolean;
  /** Tier 1 (heavy) model name */
  tierModel1: string;
  /** Tier 1 (heavy) provider */
  tierProvider1: string;
  /** Tier 2 (light) model name */
  tierModel2: string;
  /** Tier 2 (light) provider */
  tierProvider2: string;
  /** Single-GPU parallel mode: load 2 models on 1 GPU via KV quant */
  singleGpuParallelEnabled: boolean;
  /** Max loaded models for Ollama (OLLAMA_MAX_LOADED_MODELS). Default 1. */
  ollamaMaxLoadedModels: number;
  /** Number of GPUs detected by nvidia-smi */
  detectedGpuCount: number;
  /** Ralph Loop: auto-continue until done */
  ralphLoopEnabled: boolean;
  /** Ultrawork: max intensity mode */
  ultraworkEnabled: boolean;
  /** GStack: golden stack directives for small models (<14B) */
  gstackEnabled: boolean;
  /** Use full (verbose) system prompt instead of condensed version (for models with large context) */
  useFullSystemPrompt: boolean;
  /** OpenMythos recursion depth (n_loops). Default: 5. */
  mythosLoopCount: number;

  // ── Agent Enable/Disable ─────────────────────────────────────────────
  /** Set of agentIds that the user has disabled (hidden from selector) */
  disabledAgents: string[];
  /** User-defined custom personas */
  customPersonas: CustomPersonaConfig[];
  /** Available undo turns (most recent first) */
  undoTurns: Array<{ turnEntryId: string; parentEntryId: string | null; fileCount: number; timestamp: number }>;
  /** Pi-style persistent memory entries */
  memoryEntries: MemoryEntryInfo[];
  /** Agent-reported task list (populated via task_update stream events) */
  tasks: TaskItem[];
  /** Debug mode toggle - enables verbose logging for troubleshooting */
  debugMode: boolean;
  /** Verbose logging toggle - captures full config details in session banners */
  verboseLogging: boolean;
  /** Debug log entries (capped at 500 to prevent memory bloat) */
  debugLogs: DebugLogEntry[];
  /** Toast notification for model changes (visible to user, not to agent) */
  modelChangeToast: { previousModel: string; newModel: string; provider?: string; timestamp: number } | null;
  // ── Derived / computed ──────────────────────────────────────────────
  /** True when the orchestrator is actively running or streaming. Use this for badges/indicators. */
  // NOTE: isOrchestratorActive is derived — use selectIsOrchestratorActive selector.
  // It is NOT a store field. Do not add it back.
  // ── Actions ────────────────────────────────────────────────────────────

  // Initialization
  initialize: () => Promise<void>;
  /** Reload agent list from main process (used after custom persona CRUD). */
  refreshAgents: () => Promise<void>;

  // Agent actions
  sendMessage: (
    text: string,
    images?: Array<{ media_type: string; data: string }>,
    attachments?: MultimodalAttachment[],
    skydive?: { id: string; speech: string },
    options?: { quietOnBusy?: boolean; expectedSessionId?: string | null },
  ) => Promise<boolean>;
  abort: () => Promise<void>;
  pendingMessages: string[];
  /** Session ID that owns pendingMessages so deferred prompts never fire into a different session. */
  pendingMessagesSessionId: string | null;
  /** Monotonic counter incremented whenever pendingMessages is explicitly cleared or invalidated. */
  pendingMessagesGeneration: number;
  /** True when the most recent sendMessage failed solely because main's runLock was still releasing. */
  lastSendWasBusy: boolean;
  /** True when the most recent sendMessage was rejected because main switched sessions first. */
  lastSendWasSessionMismatch: boolean;
  /** Monotonic counter incremented on abort() so in-flight deferred drains cannot re-queue after Stop. */
  abortEpoch: number;
  restoredInputDraft: string | null;
  /** Additional cancelled drafts kept separate when Stop interrupts mixed ordinary and /plan messages. */
  restoredDraftQueue: string[];
  /** Per-session saved cancelled draft queues so switching sessions preserves recoverable work. */
  restoredDraftQueuesBySession: Record<string, string[]>;
  enqueuePendingMessage: (msg: string) => void;
  unshiftPendingMessage: (msg: string, expectedSessionId: string | null) => void;
  removePendingMessageByText: (msg: string) => void;
  shiftPendingMessage: () => string | undefined;
  clearPendingMessages: () => string[];
  consumeRestoredInputDraft: () => string | null;
  pushRestoredDraft: (draft: string) => void;
  pushRestoredDraftForSession: (draft: string, sessionId: string | null) => void;
  consumeNextRestoredDraft: () => string | null;
  clearRestoredDraftQueue: () => void;
  /** Queued tool/path approval requests (managed in store so they survive panel unmount). */
  pendingApprovals: PendingApprovalRequest[];
  /** Latest model read (prefill) & write (decode) throughput telemetry */
  throughput: ModelThroughput | null;
  /** Latest prompt-cache liveness window telemetry */
  cacheClock: {
    status: 'warm' | 'cold' | 'local_kv' | 'unknown';
    providerId: string | null;
    model: string | null;
    expiresAt: number | null;
    remainingMs: number;
    cacheReadTokens: number;
    updatedAt: number;
  } | null;
  respondApproval: (
    approvalId: string,
    approved: boolean,
    scope?: 'once' | 'run' | 'always',
    optionId?: string,
  ) => void;
  clearPendingApprovals: () => void;
  switchAgent: (agentId: AgentId) => void;
  setActiveEngine: (engine: 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent') => void;

  // Session actions
  loadSessions: () => Promise<void>;
  loadSession: (sessionId: string) => Promise<void>;
  newSession: (cwd?: string) => Promise<void>;
  clearSessions: () => Promise<void>;
  forkSession: (entryId: string) => Promise<void>;
  loadSessionContext: () => Promise<void>;
  loadUndoTurns: () => Promise<void>;
  undoTurn: (turnEntryId: string, mode: 'conversation' | 'full') => Promise<{ success: boolean; revertedFiles?: string[]; error?: string }>;

  // Memory actions
  loadMemories: () => Promise<void>;
  addMemory: (category: MemoryCategory, content: string, pinned?: boolean) => Promise<MemoryEntryInfo | null>;
  updateMemory: (id: string, updates: { content?: string; category?: MemoryCategory; pinned?: boolean }) => Promise<boolean>;
  deleteMemory: (id: string) => Promise<boolean>;
  compileBrain: () => Promise<boolean>;
  // Model actions
  refreshModels: () => Promise<void>;

  // Extension actions
  loadExtensions: () => Promise<void>;
  reloadExtensions: () => Promise<void>;

  // Skills/Templates
  loadSkills: () => Promise<void>;
  loadTemplates: () => Promise<void>;
  expandTemplate: (name: string, args: string) => Promise<string | null>;

  // Stream event handler (called from IPC listener)
  handleStreamEvent: (event: StreamEvent) => void;

  // UI toggles
  toggleSessionBrowser: () => void;
  clearTasks: () => void;
  deleteTask: (id: string) => void;
  clearTasksByStatus: (statuses: Array<'pending' | 'in_progress' | 'completed' | 'aborted'>) => void;
  clearProjectTasks: () => void;
  toggleToolCallCollapse: (toolCallId: string) => void;
  dismissToolCall: (toolCallId: string) => void;
  setBrowserVerify: (enabled: boolean) => void;
  setMaxIterOverride: (n: number | null) => void;
  setAutoApprove: (enabled: boolean) => void;
  setPathJailOverride: (enabled: boolean) => Promise<boolean>;
  setSecretRedactionEnabled: (enabled: boolean) => Promise<boolean>;
  setShowToolSteps: (enabled: boolean) => void;

  // Debug mode actions
  setDebugMode: (enabled: boolean) => void;
  setVerboseLogging: (enabled: boolean) => void;
  addDebugLog: (category: DebugLogEntry['category'], message: string, data?: Record<string, unknown>) => void;
  clearDebugLogs: () => void;

  // Scope drawer setters
  setDualModelEnabled: (enabled: boolean) => Promise<boolean>;
  setDualModelConfig: (config: { tier1Model: string; tier2Model: string; tier1Provider?: string; tier2Provider?: string }) => Promise<boolean>;
  setSingleGpuParallelEnabled: (enabled: boolean) => Promise<boolean>;
  setOllamaMaxLoadedModels: (count: number) => Promise<boolean>;
  setRalphLoopEnabled: (enabled: boolean) => Promise<boolean>;
  setUltraworkEnabled: (enabled: boolean) => Promise<boolean>;
  setGstackEnabled: (enabled: boolean) => Promise<boolean>;
  setUseFullSystemPrompt: (enabled: boolean) => void;
  setMythosLoopCount: (count: number) => void;

  // Agent enable/disable
  toggleAgentEnabled: (agentId: string) => void;
  isAgentEnabled: (agentId: string) => boolean;

  // Custom persona actions
  loadCustomPersonas: () => Promise<void>;
  addCustomPersona: (config: CustomPersonaConfig) => Promise<{ success: boolean; error?: string }>;
  updateCustomPersona: (id: string, updates: Partial<CustomPersonaConfig>) => Promise<{ success: boolean; error?: string }>;
  deleteCustomPersona: (id: string) => Promise<{ success: boolean; error?: string }>;

  // CWD
  setCwd: (cwd: string) => Promise<void>;

  // Reset
  reset: () => void;

  // ── Provider Actions ───────────────────────────────────────────────────
  loadProviders: () => Promise<void>;
  loadProviderModels: (skipStateSync?: boolean) => Promise<void>;
  configureProvider: (providerId: string, update: Partial<ProviderConfigUpdate>) => Promise<boolean>;
  setAgentOverride: (agentId: string, providerId: string, modelId: string) => Promise<boolean>;
  removeAgentOverride: (agentId: string) => Promise<boolean>;
  setDefaultProvider: (providerId: string, modelId: string) => Promise<boolean>;
  setMaxContextBudget: (budget: number) => Promise<boolean>;
  setCompactionMode: (mode: 'deterministic' | 'hybrid' | 'model') => Promise<boolean>;
  setLocalModelMode: (enabled: boolean) => Promise<boolean>;
  getProviderSettings: () => Promise<IpcResult>;
  saveProviderSettings: (settings: Record<string, unknown>) => Promise<IpcResult>;
  setThinkingOverride: (agentId: string, budget: number) => Promise<boolean>;
  setTimeoutOverride: (agentId: string, timeoutMs: number) => void;
  setOllamaParallelSlots: (slots: number) => Promise<boolean>;
  setKvCacheType: (kvCacheType: string) => Promise<boolean>;
  setReasoningFormat: (format: 'none' | 'separate' | 'auto') => void;
  setPrefillKvCache: (enabled: boolean) => void;
  setStripThinkingFromHistory: (enabled: boolean) => void;
  setShowThinkingBubble: (enabled: boolean) => void;
  setShowGenerationStats: (enabled: boolean) => void;
  loadGoogleAccounts: () => Promise<void>;
  startGoogleAuth: (projectId?: string) => Promise<{ authUrl?: string; state?: string } | null>;
  completeGoogleAuth: (code: string, state: string) => Promise<boolean>;
  removeGoogleAccount: (email: string) => Promise<boolean>;

  // ── Benchmark State ────────────────────────────────────────────────────
  benchmarkRuns: BenchmarkRunData[];
  activeBenchmarkRun: BenchmarkRunData | null;
  benchmarkProgress: BenchmarkProgressData | null;
  isBenchmarking: boolean;

  // ── Graphify Knowledge Graph State ────────────────────────────────────
  graphifyStatus: {
    installed: boolean;
    graphBuilt: boolean;
    serverRunning: boolean;
    nodeCount: number;
    edgeCount: number;
    godNodes: string[];
  } | null;
  isGraphifyBuilding: boolean;

  // ── Graphify Actions ────────────────────────────────────────────────────
  graphifyBuild: () => Promise<void>;
  fetchGraphifyStatus: () => Promise<void>;
  graphifyStop: () => Promise<void>;
  graphifyRebuild: (backend?: 'ollama' | 'openai' | 'anthropic' | 'none') => Promise<void>;

  // ── Benchmark Actions ──────────────────────────────────────────────────
  runBenchmark: (modelIds: Array<{ provider: string; model: string }>, options?: { warmup?: boolean; useVibePreamble?: boolean; customTasks?: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> }) => Promise<boolean>;
  abortBenchmark: () => Promise<void>;
  loadBenchmarkHistory: () => Promise<void>;
  loadLatestBenchmark: () => Promise<void>;
  deleteBenchmarkRun: (runId: string) => Promise<boolean>;
  handleBenchmarkProgress: (progress: BenchmarkProgressData) => void;
  exportBenchmarkTraining: (runId: string) => Promise<{ success: boolean; jsonl?: string; rowCount?: number; error?: string }>;
  exportBenchmarkToMojodojo: (runId: string, mojoUrl?: string) => Promise<{ success: boolean; message?: string; error?: string }>;
}

// ─── Store ───────────────────────────────────────────────────────────────────

let compactionModeSeq = 0;
let compactionModeQueue: Promise<void> = Promise.resolve();

const initialState = {
  initialized: false,
  initError: null as string | null,
  activeEngine: 'pi' as const,
  activeAgent: 'sisyphus' as AgentId,
  agents: [] as AgentInfo[],
  activeSessionId: null as string | null,
  sessions: [] as SessionInfo[],
  messages: [] as OrchestratorMessage[],
  toolCalls: [] as ToolCallDisplay[],
  isRunning: false,
  currentIteration: 0,
  maxIterations: 500,
  currentRequestId: null as string | null,
  streamingText: '',
  streamingThoughts: '',
  sessionCostUsd: 0,
  sessionCacheSavingsUsd: 0,
  sessionCacheReadTokens: 0,
  webSearchEnabled: false,
  planMode: false,
  autoAuditEnabled: false,
  latestAuditReport: null as AuditSummaryView | null,
  activeGoalContract: null as import('../../main/orchestrator/goal-types').GoalContract | null,
  goalWorkflowConfig: {
    pinGoalInCompaction: true,
    autoEnrichContext: true,
    icmKickoffEnabled: false,
    strictDeterministicTools: true,
    geometricGateEnabled: true,
    deterministicVerifyFirst: true,
    maxRemediationRetries: 2,
    gateStrictness: 'balanced' as const,
    verifyCommand: '',
  },
  selectedParallelSlotId: null as string | null,
  parallelSlotPromptDraft: '',
  parallelSlotIsolatedWorktree: true,
  parallelSlotEngine: 'pi' as 'pi' | 'mythos' | 'legacy',
  sessionCitations: [] as CitationRef[],
  availableModels: [] as ModelInfo[],
  modelAssignments: [] as ModelAssignment[],
  loadedExtensions: [] as ExtensionInfo[],
  loadedSkills: [] as SkillInfo[],
  availableTemplates: [] as PromptTemplateInfo[],
  showSessionBrowser: false,
  cwd: '',
  recentProjects: [],
  // Provider state
  providers: [] as ProviderInfo[],
  providerModels: [] as ProviderModelData[],
  googleAccounts: [] as GoogleAccountInfo[],
  agentModelOverrides: {} as Record<string, { provider: string; model: string }>,
  agentThinkingOverrides: {} as Record<string, number>,
  agentTimeoutOverrides: {} as Record<string, number>,
  enabledProviders: [] as string[],
  defaultProvider: 'ollama',
  defaultModel: '',
  // Ollama parallel slots
  ollamaParallelSlots: 1,
  kvCacheType: 'f16',
  reasoningFormat: 'auto' as 'none' | 'separate' | 'auto',
  prefillKvCache: false,
  stripThinkingFromHistory: false,
  showThinkingBubble: true,
  showGenerationStats: false,
  // Agent enable/disable
  disabledAgents: [] as string[],
  // Custom personas
  customPersonas: [] as CustomPersonaConfig[],
  // Undo state
  undoTurns: [] as Array<{ turnEntryId: string; parentEntryId: string | null; fileCount: number; timestamp: number }>,
  // Memory state
  memoryEntries: [] as MemoryEntryInfo[],
  tasks: [] as TaskItem[],
  debugMode: false,
  verboseLogging: false,
  debugLogs: [] as DebugLogEntry[],
  modelChangeToast: null,
  maxContextBudget: 32000,
  compactionMode: 'hybrid' as 'deterministic' | 'hybrid' | 'model',
  localModelMode: true,
  contextUsage: 0,
  contextLimit: 32000,
  browserVerify: false,
  maxIterOverride: null as number | null,
  autoApprove: false, // Safe default: require confirmation for destructive tools
  pathJailOverride: false,
  secretRedactionEnabled: true,
  showToolSteps: false,
  // Scope drawer settings
  dualModelEnabled: false,
  tierModel1: '',
  tierProvider1: '',
  tierModel2: '',
  tierProvider2: '',
  singleGpuParallelEnabled: false,
  ollamaMaxLoadedModels: 1,
  detectedGpuCount: 0,
  ralphLoopEnabled: false,
  ultraworkEnabled: false,
  gstackEnabled: false,
    useFullSystemPrompt: false,
    mythosLoopCount: 5,
  // Benchmark state
  benchmarkRuns: [] as BenchmarkRunData[],
  activeBenchmarkRun: null as BenchmarkRunData | null,
  benchmarkProgress: null as BenchmarkProgressData | null,
  isBenchmarking: false,
  // Graphify state
  graphifyStatus: null as OrchestratorState['graphifyStatus'],
  isGraphifyBuilding: false,
  // Pending message queue (shared so App Emergency Stop & OrchestratorPanel Stop both clear it)
  pendingMessages: [] as string[],
  pendingMessagesSessionId: null as string | null,
  pendingMessagesGeneration: 0,
  lastSendWasBusy: false,
  lastSendWasSessionMismatch: false,
  abortEpoch: 0,
  restoredInputDraft: null as string | null,
  restoredDraftQueue: [] as string[],
  restoredDraftQueuesBySession: {} as Record<string, string[]>,
  // Pending approval requests (persists across panel unmount/mode switch)
  pendingApprovals: [] as PendingApprovalRequest[],
  // Latest model read/write throughput telemetry
  throughput: null as ModelThroughput | null,
  cacheClock: null,
};

function swapRestoredDraftQueue(
  s: {
    activeSessionId: string | null;
    pendingMessages?: string[];
    pendingMessagesSessionId?: string | null;
    restoredDraftQueue: string[];
    restoredDraftQueuesBySession: Record<string, string[]>;
  },
  nextSessionId: string | null,
): { restoredDraftQueue: string[]; restoredDraftQueuesBySession: Record<string, string[]> } {
  const undelivered =
    s.activeSessionId &&
    s.pendingMessages &&
    s.pendingMessages.length > 0 &&
    s.pendingMessagesSessionId === s.activeSessionId
      ? s.pendingMessages
      : [];
  if (s.activeSessionId === nextSessionId) {
    return {
      restoredDraftQueue:
        undelivered.length > 0
          ? [...s.restoredDraftQueue, ...undelivered]
          : s.restoredDraftQueue,
      restoredDraftQueuesBySession: s.restoredDraftQueuesBySession,
    };
  }
  const bySession = { ...s.restoredDraftQueuesBySession };
  if (s.activeSessionId) {
    const existingSaved = bySession[s.activeSessionId] ?? [];
    const outgoingDrafts = [...existingSaved, ...s.restoredDraftQueue, ...undelivered];
    if (outgoingDrafts.length > 0) {
      bySession[s.activeSessionId] = outgoingDrafts;
    } else {
      delete bySession[s.activeSessionId];
    }
  }
  const restored = nextSessionId ? (bySession[nextSessionId] ?? []) : [];
  if (nextSessionId) delete bySession[nextSessionId];
  return {
    restoredDraftQueue: restored,
    restoredDraftQueuesBySession: bySession,
  };
}

export const useOrchestratorStore = create<OrchestratorState>()((set, get) => {
  // ── RAF-Coalesced Streaming Buffer ────────────────────────────────────────
  // Coalesce high-frequency token deltas into at most one Zustand update per
  // animation frame (~60Hz) while flushing synchronously on structural events.
  let pendingStreamingText: string | null = null;
  let pendingStreamingThoughts: string | null = null;
  let flushHandle: number | ReturnType<typeof setTimeout> | null = null;
  let flushUsesRaf = false;

  const cancelStreamFlush = () => {
    if (flushHandle === null) return;
    if (flushUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flushHandle as number);
    } else {
      clearTimeout(flushHandle as ReturnType<typeof setTimeout>);
    }
    flushHandle = null;
  };

  const flushStreamBuffer = () => {
    cancelStreamFlush();
    if (pendingStreamingText === null && pendingStreamingThoughts === null) return;
    const patch: Partial<OrchestratorState> = {};
    if (pendingStreamingText !== null) {
      patch.streamingText = pendingStreamingText;
      pendingStreamingText = null;
    }
    if (pendingStreamingThoughts !== null) {
      patch.streamingThoughts = pendingStreamingThoughts;
      pendingStreamingThoughts = null;
    }
    set(patch);
  };

  const clearStreamBuffer = () => {
    cancelStreamFlush();
    pendingStreamingText = null;
    pendingStreamingThoughts = null;
  };

  const scheduleStreamFlush = () => {
    if (flushHandle !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      flushUsesRaf = true;
      flushHandle = requestAnimationFrame(() => {
        flushHandle = null;
        flushStreamBuffer();
      });
    } else {
      flushUsesRaf = false;
      flushHandle = setTimeout(() => {
        flushHandle = null;
        flushStreamBuffer();
      }, 16);
    }
  };

  let initPromise: Promise<void> | null = null;
  let sessionContextSeq = 0;

  return {
  ...initialState,

  // ── Initialization ───────────────────────────────────────────────────────

  initialize: async () => {
    // Idempotent: skip if already initialised, or share the in-flight promise
    // so concurrent mounts (OrchestratorBackground + OrchestratorPanel) never
    // fire duplicate startup waterfalls.
    if (get().initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        // Retry up to 8 times with 750ms backoff — the main process registers IPC
        // handlers before async work but model refresh (Ollama) can be slow.
        let stateResult: Awaited<ReturnType<typeof window.electronAPI.orchestratorState>> | null = null;
        const MAX_RETRIES = 8;
        const RETRY_MS = 750;
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          stateResult = await window.electronAPI.orchestratorState();
          if (stateResult.success && stateResult.state) break;
          if (attempt < MAX_RETRIES - 1) {
            await new Promise<void>((r) => setTimeout(r, RETRY_MS));
          }
        }
        if (!stateResult || !stateResult.success || !stateResult.state) {
          set({ initialized: false, initError: stateResult?.error ?? 'Failed to get orchestrator state' });
          return;
        }

        const s = stateResult.state;

        const [agentsResult, sessionsResult, skillsResult, templatesResult, psRes] = await Promise.all([
          window.electronAPI.orchestratorAgents(),
          window.electronAPI.orchestratorSessions(),
          window.electronAPI.orchestratorSkills(),
          window.electronAPI.orchestratorTemplates(),
          window.electronAPI.orchestratorProviderSettings?.('get').catch(() => null) ?? Promise.resolve(null),
        ]);
        const agents: AgentInfo[] = agentsResult.success ? (agentsResult.agents ?? []) : [];
        const sessions: SessionInfo[] = sessionsResult.success ? (sessionsResult.sessions ?? []) : [];
        const skills: SkillInfo[] = skillsResult.success ? (skillsResult.skills ?? []) : [];
        const templates: PromptTemplateInfo[] = templatesResult.success ? (templatesResult.templates ?? []) : [];

        const initialCwd = typeof s.cwd === 'string' ? s.cwd : get().cwd;
        const seededProjects = Array.from(
          new Set([
            ...(initialCwd ? [initialCwd] : []),
            ...sessions.map((sess) => sess.cwd).filter((p): p is string => Boolean(p && p.trim())),
            ...get().recentProjects,
          ]),
        ).slice(0, 12);

        const prefPatch: Partial<OrchestratorState> = {};
        const readJsonPref = (key: string): unknown => {
          try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : undefined;
          } catch {
            return undefined;
          }
        };
        const disabledAgentsPref = readJsonPref('vibe-disabled-agents');
        if (Array.isArray(disabledAgentsPref)) prefPatch.disabledAgents = disabledAgentsPref as string[];
        const bv = readJsonPref('vibe-browser-verify');
        if (bv !== undefined) prefPatch.browserVerify = bv === true;
        const sts = readJsonPref('vibe_showToolSteps');
        if (sts !== undefined) prefPatch.showToolSteps = sts === true;
        const stb = readJsonPref('vibe_showThinkingBubble');
        if (stb !== undefined) prefPatch.showThinkingBubble = stb === true;
        const sgs = readJsonPref('vibe_showGenerationStats');
        if (sgs !== undefined) prefPatch.showGenerationStats = sgs === true;
        const rf = readJsonPref('vibe_reasoningFormat');
        if (rf === 'none' || rf === 'separate' || rf === 'auto') prefPatch.reasoningFormat = rf;
        const pkv = readJsonPref('vibe_prefillKvCache');
        if (pkv !== undefined) prefPatch.prefillKvCache = pkv === true;
        const stfh = readJsonPref('vibe_stripThinkingFromHistory');
        if (stfh !== undefined) prefPatch.stripThinkingFromHistory = stfh === true;
        const dm = readJsonPref('vibe_debugMode');
        if (dm !== undefined) prefPatch.debugMode = dm === true;
        const vl = readJsonPref('vibe_verboseLogging');
        if (vl !== undefined) prefPatch.verboseLogging = vl === true;
        try {
          const eng = localStorage.getItem('vibe_activeEngine');
          if (eng) prefPatch.activeEngine = eng as OrchestratorEngine;
        } catch { /* ignore */ }

        const ps = psRes && 'success' in psRes && psRes.success
          ? (psRes.settings as Record<string, unknown> | undefined)
          : undefined;
        if (ps) {
          if (ps.reasoningFormat === 'none' || ps.reasoningFormat === 'separate' || ps.reasoningFormat === 'auto') {
            prefPatch.reasoningFormat = ps.reasoningFormat;
          }
          if (typeof ps.prefillKvCache === 'boolean') {
            prefPatch.prefillKvCache = ps.prefillKvCache;
          }
          if (typeof ps.stripThinkingFromHistory === 'boolean') {
            prefPatch.stripThinkingFromHistory = ps.stripThinkingFromHistory;
          }
        }

        set({
          initialized: true,
          initError: null,
          cwd: initialCwd,
          recentProjects: seededProjects,
          activeEngine: s.activeEngine as OrchestratorEngine || 'pi',
          activeAgent: (s.activeAgent as AgentId) || 'sisyphus',
          activeSessionId: s.activeSession,
          isRunning: s.isRunning,
          currentIteration: s.currentIteration,
          maxIterations: get().maxIterOverride !== null ? get().maxIterOverride! : s.maxIterations,
          availableModels: (s.availableModels ?? []).map((m) => ({
            ...m,
            isAvailable: true,
            capabilities: {
              supportsTools: m.capabilities?.supportsTools ?? false,
              supportsThinking: m.capabilities?.supportsThinking ?? false,
              contextLength: m.capabilities?.contextLength ?? 32768,
              family: m.capabilities?.family ?? '',
              parameterSize: m.capabilities?.parameterSize ?? '',
              quantization: m.capabilities?.quantization ?? '',
            },
          })),
          modelAssignments: s.modelAssignments ?? [],
          loadedExtensions: s.loadedExtensions?.map((name: string) => ({ name })) ?? [],
          loadedSkills: skills,
          availableTemplates: templates,
          agents,
          sessions,
          // Provider state from orchestrator
          enabledProviders: s.enabledProviders ?? [],
          agentModelOverrides: s.agentModelOverrides ?? {},
          agentThinkingOverrides: s.agentThinkingOverrides ?? {},
          defaultProvider: s.defaultProvider ?? 'ollama',
          defaultModel: s.defaultModel ?? '',
          maxContextBudget: s.maxContextBudget ?? 32000,
          compactionMode: s.compactionMode ?? 'hybrid',
          localModelMode: s.localModelMode ?? true,
          contextUsage: s.contextUsage || 0,
          contextLimit: s.contextLimit || 32000,
          ollamaParallelSlots: s.ollamaParallelSlots || 1,
          kvCacheType: s.kvCacheType ?? 'f16',
          dualModelEnabled: s.dualModelEnabled ?? false,
          tierModel1: s.tierModel1 ?? '',
          tierProvider1: s.tierProvider1 ?? '',
          tierModel2: s.tierModel2 ?? '',
          tierProvider2: s.tierProvider2 ?? '',
          singleGpuParallelEnabled: s.singleGpuParallelEnabled ?? false,
          ollamaMaxLoadedModels: s.ollamaMaxLoadedModels ?? 1,
          ralphLoopEnabled: s.ralphLoopEnabled ?? false,
          ultraworkEnabled: s.ultraworkEnabled ?? false,
          gstackEnabled: s.gstackEnabled ?? false,
          useFullSystemPrompt: s.useFullSystemPrompt ?? false,
          mythosLoopCount: s.mythosLoopCount ?? 5,
          // Load autoApprove from persisted provider_settings.json
          autoApprove: s.autoApprove ?? false,
          pathJailOverride: s.pathJailOverride ?? false,
          secretRedactionEnabled: s.secretRedactionEnabled ?? true,
          ...prefPatch,
        });

        if (s.activeSession) {
          void get().loadSessionContext();
        }

        // Load provider details in background (state was already fetched above)
        void get().loadProviders();
        void get().loadProviderModels(true);
        void get().loadGoogleAccounts();

        // NOTE: Stream listeners are managed by OrchestratorBackground.tsx (always
        // mounted in App.tsx) so they persist across panel navigation.

        // Load benchmark history & graphify status
        void get().loadBenchmarkHistory();
        void get().loadLatestBenchmark();
        void get().fetchGraphifyStatus();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        set({ initialized: false, initError: message });
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  },

  refreshAgents: async () => {
    try {
      const agentsResult = await window.electronAPI.orchestratorAgents();
      if (agentsResult.success && agentsResult.agents) {
        set({ agents: agentsResult.agents });
      }
    } catch (err: unknown) {
      log.error('Failed to refresh agents:', err);
    }
  },

  // ── Agent Actions ────────────────────────────────────────────────────────

  setWebSearchEnabled: (enabled: boolean) => set({ webSearchEnabled: enabled }),
  setPlanMode: (enabled: boolean) => set({ planMode: enabled }),
  setAutoAuditEnabled: (enabled: boolean) => set({ autoAuditEnabled: enabled }),
  setLatestAuditReport: (report: AuditSummaryView | null) => set({ latestAuditReport: report }),
  loadGoalWorkflowConfig: async () => {
    try {
      if (typeof window.electronAPI?.orchestratorGetGoalWorkflowConfig !== 'function') return;
      const res = await window.electronAPI.orchestratorGetGoalWorkflowConfig();
      if (res.success && res.config) {
        set({ goalWorkflowConfig: res.config });
      }
    } catch (err: unknown) {
      log.error('Failed to load goal workflow config:', err);
    }
  },
  saveGoalWorkflowConfig: async (patch) => {
    try {
      if (typeof window.electronAPI?.orchestratorSetGoalWorkflowConfig !== 'function') {
        return { success: false, error: 'Goal workflow IPC unavailable' };
      }
      const res = await window.electronAPI.orchestratorSetGoalWorkflowConfig(patch);
      if (res.config) {
        set({ goalWorkflowConfig: res.config });
      }
      return { success: Boolean(res.success), error: res.error };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('Failed to save goal workflow config:', msg);
      return { success: false, error: msg };
    }
  },
  loadGoalContract: async () => {
    try {
      if (typeof window.electronAPI?.orchestratorGetGoalContract !== 'function') return;
      const res = await window.electronAPI.orchestratorGetGoalContract();
      if (res.success) {
        set({ activeGoalContract: res.contract ?? null });
      }
    } catch (err: unknown) {
      log.error('Failed to load goal contract:', err);
    }
  },
  clearGoalContract: async () => {
    try {
      if (typeof window.electronAPI?.orchestratorClearGoalContract !== 'function') return;
      const res = await window.electronAPI.orchestratorClearGoalContract();
      if (res.success) {
        set({ activeGoalContract: null });
      }
    } catch (err: unknown) {
      log.error('Failed to clear goal contract:', err);
    }
  },
  setSelectedParallelSlotId: (slotId: string | null) => set({ selectedParallelSlotId: slotId }),
  setParallelSlotPromptDraft: (draft: string) => set({ parallelSlotPromptDraft: draft }),
  setParallelSlotIsolatedWorktree: (isolated: boolean) => set({ parallelSlotIsolatedWorktree: isolated }),
  setParallelSlotEngine: (engine: 'pi' | 'mythos' | 'legacy') => set({ parallelSlotEngine: engine }),

  sendMessage: async (
    text: string,
    images?: Array<{ media_type: string; data: string }>,
    attachments?: MultimodalAttachment[],
    skydive?: { id: string; speech: string },
    options?: { quietOnBusy?: boolean; expectedSessionId?: string | null },
  ) => {
    const { activeAgent, isRunning } = get();
    if (isRunning || (skydive && get().activeEngine !== 'pi')) return false;

    const requestId = crypto.randomUUID().slice(0, 8);

    const userMsg: OrchestratorMessage = {
      id: requestId, // Use placeholder requestId as message ID to facilitate sync in run_start
      role: 'user',
      content: text,
      ...(images && images.length
        ? { contentParts: [
            { type: 'text' as const, text },
            ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.media_type, data: im.data } })),
          ] }
        : {}),
      timestamp: Date.now(),
    };

    clearStreamBuffer();
    set((s) => ({
      isRunning: true,
      lastSendWasBusy: false,
      lastSendWasSessionMismatch: false,
      currentRequestId: requestId,
      streamingText: '',
      streamingThoughts: '',
      sessionCitations: [],
      currentIteration: 0,
      toolCalls: [],
      // Preserve <ask_user> prompt messages in chat history; only clear their awaitingUser flag
      messages: [
        ...s.messages.map((m) => (m.awaitingUser ? { ...m, awaitingUser: false } : m)),
        userMsg,
      ],
    }));

    try {
      const timeoutMs = get().agentTimeoutOverrides[activeAgent] ?? undefined;
      const override = get().maxIterOverride;
      const maxIterOverride = override !== null ? override : undefined;

      // Read active system prompt from aiStore and pass to orchestrator
      let systemPromptOverride: string | undefined;
      try {
        systemPromptOverride = useAIStore.getState().systemPrompt || undefined;
      } catch (_e: unknown) { void _e; }

      const expectedSessionId = options?.expectedSessionId || undefined;
      const extraOptions = skydive
        ? { skydive, ...(expectedSessionId ? { expectedSessionId } : {}) }
        : get().webSearchEnabled || get().planMode || get().autoAuditEnabled || (attachments && attachments.length > 0) || expectedSessionId
          ? {
              enableWebSearch: get().webSearchEnabled || undefined,
              planMode: get().planMode || undefined,
              autoAudit: get().autoAuditEnabled || undefined,
              attachments: attachments && attachments.length > 0 ? (attachments as unknown as Array<Record<string, unknown>>) : undefined,
              ...(expectedSessionId ? { expectedSessionId } : {}),
            }
          : undefined;

      const promptResult = await window.electronAPI.orchestratorPrompt(
        text,
        activeAgent,
        timeoutMs,
        maxIterOverride,
        systemPromptOverride,
        get().autoApprove,
        (get().activeEngine as 'legacy' | 'pi' | 'mythos' | undefined),
        get().useFullSystemPrompt,
        images && images.length ? images : undefined,
        extraOptions,
      );
      if (promptResult && promptResult.success === false) {
        const errMessage = promptResult.error || 'Failed to start orchestrator run';
        const isBusyRejection =
          Boolean(promptResult.busy) ||
          errMessage === 'Agent loop already running';
        const isSessionMismatch = Boolean(promptResult.sessionMismatch);
        clearStreamBuffer();
        if (options?.quietOnBusy && isBusyRejection) {
          set((s) => ({
            isRunning: false,
            lastSendWasBusy: true,
            lastSendWasSessionMismatch: false,
            currentRequestId: null,
            streamingText: '',
            streamingThoughts: '',
            messages: s.messages.filter((m) => m.id !== requestId),
          }));
          return false;
        }
        if (isSessionMismatch) {
          set((s) => ({
            isRunning: false,
            lastSendWasBusy: false,
            lastSendWasSessionMismatch: true,
            currentRequestId: null,
            streamingText: '',
            streamingThoughts: '',
            messages: s.messages.filter((m) => m.id !== requestId),
          }));
          return false;
        }
        set((s) => ({
          isRunning: false,
          lastSendWasBusy: false,
          lastSendWasSessionMismatch: false,
          currentRequestId: null,
          streamingText: '',
          streamingThoughts: '',
          messages: [
            ...s.messages,
            {
              id: crypto.randomUUID().slice(0, 8),
              role: 'system' as const,
              content: 'Error: ' + errMessage,
              timestamp: Date.now(),
            },
          ],
        }));
        return false;
      }
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      clearStreamBuffer();
      set({
        isRunning: false,
        lastSendWasBusy: false,
        currentRequestId: null,
        streamingText: '',
        streamingThoughts: '',
      });
      const errorMsg: OrchestratorMessage = {
        id: crypto.randomUUID().slice(0, 8),
        role: 'system',
        content: 'Error: ' + message,
        timestamp: Date.now(),
      };
      set((s) => ({ messages: [...s.messages, errorMsg] }));
      return false;
    }
  },

  enqueuePendingMessage: (msg: string) => {
    set((s) => {
      const sameSession = s.pendingMessages.length === 0 || s.pendingMessagesSessionId === s.activeSessionId;
      return {
        pendingMessages: sameSession ? [...s.pendingMessages, msg] : [msg],
        pendingMessagesSessionId: s.activeSessionId,
      };
    });
  },

  unshiftPendingMessage: (msg: string, expectedSessionId: string | null) => {
    set((s) => {
      if (s.activeSessionId !== expectedSessionId) return s;
      return {
        pendingMessages: [msg, ...s.pendingMessages],
        pendingMessagesSessionId: expectedSessionId,
      };
    });
  },

  removePendingMessageByText: (msg: string) => {
    set((s) => {
      const idx = s.pendingMessages.indexOf(msg);
      if (idx === -1) return s;
      const next = [
        ...s.pendingMessages.slice(0, idx),
        ...s.pendingMessages.slice(idx + 1),
      ];
      return {
        pendingMessages: next,
        pendingMessagesSessionId: next.length > 0 ? s.pendingMessagesSessionId : null,
      };
    });
  },

  shiftPendingMessage: () => {
    const current = get().pendingMessages;
    if (current.length === 0) return undefined;
    const [next, ...rest] = current;
    set({
      pendingMessages: rest,
      pendingMessagesSessionId: rest.length > 0 ? get().pendingMessagesSessionId : null,
    });
    return next;
  },

  clearPendingMessages: () => {
    const current = get().pendingMessages;
    set((s) => ({
      pendingMessages: [],
      pendingMessagesSessionId: null,
      pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
    }));
    return current;
  },

  consumeRestoredInputDraft: () => {
    const draft = get().restoredInputDraft;
    if (draft !== null) {
      set({ restoredInputDraft: null });
    }
    return draft;
  },

  pushRestoredDraft: (draft: string) => {
    if (!draft.trim()) return;
    set((s) => ({ restoredDraftQueue: [...s.restoredDraftQueue, draft] }));
  },

  pushRestoredDraftForSession: (draft: string, sessionId: string | null) => {
    if (!draft.trim()) return;
    set((s) => {
      if (!sessionId || sessionId === s.activeSessionId) {
        return { restoredDraftQueue: [...s.restoredDraftQueue, draft] };
      }
      const prev = s.restoredDraftQueuesBySession[sessionId] ?? [];
      return {
        restoredDraftQueuesBySession: {
          ...s.restoredDraftQueuesBySession,
          [sessionId]: [...prev, draft],
        },
      };
    });
  },

  consumeNextRestoredDraft: () => {
    const current = get().restoredDraftQueue;
    if (current.length === 0) return null;
    const [next, ...rest] = current;
    set({ restoredDraftQueue: rest });
    return next;
  },

  clearRestoredDraftQueue: () => {
    set({ restoredDraftQueue: [] });
  },

  respondApproval: (
    approvalId: string,
    approved: boolean,
    scope?: 'once' | 'run' | 'always',
    optionId?: string,
  ) => {
    try {
      window.electronAPI?.orchestratorApprovalResponse?.(approvalId, approved, scope, optionId);
    } catch (err: unknown) {
      log.error('Failed to send approval response:', err);
    }
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((a) => a.approvalId !== approvalId),
    }));
  },

  clearPendingApprovals: () => {
    set({ pendingApprovals: [] });
  },

  abort: async () => {
    // Bump abortEpoch and pendingMessagesGeneration synchronously so any in-flight
    // deferred-queue drain sees Stop immediately. Clear any queued follow-up messages
    // BEFORE aborting so neither the main loop nor OrchestratorPanel's auto-drain
    // effect can restart the agent after Stop.
    set((s) => {
      const nextEpoch = s.abortEpoch + 1;
      const nextQueueGen = s.pendingMessagesGeneration + 1;
      const queued = s.pendingMessages;
      if (queued.length === 0) {
        return { abortEpoch: nextEpoch, pendingMessagesGeneration: nextQueueGen };
      }
      const knownCommands = buildSlashCommandItems(s.availableTemplates, s.loadedSkills);
      const isPlan = (m: string) => isProtectedPlanInput(m, knownCommands);
      const combined = [...(s.restoredInputDraft ? [s.restoredInputDraft] : []), ...queued];
      const hasPlan = combined.some(isPlan);
      if (hasPlan && combined.length > 1) {
        // Never merge a protected /plan prompt (or alias) with another message — keep each
        // cancelled request distinct so resubmitting preserves read-only boundaries.
        const [first, ...rest] = combined;
        return {
          abortEpoch: nextEpoch,
          pendingMessagesGeneration: nextQueueGen,
          pendingMessages: [],
          pendingMessagesSessionId: null,
          restoredInputDraft: first,
          restoredDraftQueue: [...s.restoredDraftQueue, ...rest],
        };
      }
      const joined = queued.join('\n\n');
      return {
        abortEpoch: nextEpoch,
        pendingMessagesGeneration: nextQueueGen,
        pendingMessages: [],
        pendingMessagesSessionId: null,
        restoredInputDraft: s.restoredInputDraft
          ? `${s.restoredInputDraft}\n\n${joined}`
          : joined,
      };
    });
    try {
      await window.electronAPI.orchestratorClearQueuedMessages?.();
    } catch (err: unknown) {
      log.error('Failed to clear queued messages on abort:', err instanceof Error ? err.message : String(err));
    }
    try {
      await window.electronAPI.orchestratorAbort();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log.error('Failed to abort:', message);
    }
    // Guard: if nothing is running, there's nothing to wait for.
    // This prevents a dangling subscription if abort() is called twice.
    if (!get().isRunning) return;
    // Do NOT clear isRunning/streamingText here — the abort signal fires
    // asynchronously and the agent loop needs time to unwind before emitting
    // the 'done' event (which sets isRunning: false). Clearing state here
    // makes the stop button disappear while the agent is still processing.
    // Instead, set a 10-second safety timeout. If the done event fires
    // before the timeout (normal case), the state is already properly
    // cleared by the done handler. If not, force-clear as a fallback.
    const safetyTimeout = setTimeout(() => {
      log.warn('[Orchestrator] Abort safety timeout expired — forcing state clear');
      clearStreamBuffer();
      const timedOutReqId = get().currentRequestId;
      set((s) => ({
        isRunning: false,
        currentRequestId: null,
        streamingText: '',
        streamingThoughts: '',
        toolCalls: [],
        pendingApprovals: timedOutReqId
          ? s.pendingApprovals.filter((a) => a.requestId !== timedOutReqId)
          : s.pendingApprovals,
      }));
    }, 10_000);

    // Subscribe to isRunning changes so we can cancel the timeout when done fires
    const unsub = useOrchestratorStore.subscribe((state, prev) => {
      if (prev.isRunning && !state.isRunning) {
        clearTimeout(safetyTimeout);
        unsub();
      }
    });
  },

  switchAgent: (agentId: AgentId) => {
    const { agents, maxIterOverride } = get();
    const nextAgent = agents.find((a) => a.id === agentId);
    set({
      activeAgent: agentId,
      ...(maxIterOverride === null && nextAgent ? { maxIterations: nextAgent.maxIterations } : {}),
    });
    window.electronAPI.orchestratorSwitchAgent(agentId).catch((err: unknown) => {
      log.error('Failed to switch agent:', err);
    });
  },

  setActiveEngine: (engine: 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent') => {
    try { localStorage.setItem('vibe_activeEngine', engine); } catch (_e) { void _e; }
    set({ activeEngine: engine });
  },

  // ── Session Actions ──────────────────────────────────────────────────────

  loadSessions: async () => {
    try {
      const result = await window.electronAPI.orchestratorSessions();
      if (result.success) {
        set({ sessions: result.sessions ?? [] });
      }
    } catch (err: unknown) {
      log.error('Failed to load sessions:', err);
    }
  },

  loadSession: async (sessionId: string) => {
    try {
      const result = await window.electronAPI.orchestratorLoadSession(sessionId);
      if (result.success) {
        clearStreamBuffer();
        const nextCwd = typeof result.cwd === 'string' && result.cwd.trim()
          ? result.cwd.trim()
          : (get().sessions.find((s) => s.id === sessionId)?.cwd || get().cwd);
        const recentProjects = nextCwd
          ? [nextCwd, ...get().recentProjects.filter((p) => p !== nextCwd)].slice(0, 12)
          : get().recentProjects;
        const nextTemplates = Array.isArray((result as { templates?: unknown }).templates)
          ? ((result as { templates?: PromptTemplateInfo[] }).templates)
          : undefined;
        const nextSkills = Array.isArray((result as { skills?: unknown }).skills)
          ? ((result as { skills?: SkillInfo[] }).skills)
          : undefined;
        // Preserve pendingApprovals across session switches so any active wait in
        // approval-gate.ts remains answerable until resolved or cancelled by main.
        // Move undelivered pendingMessages for the outgoing session into its saved
        // draft queue so returning to the origin recovers them without leaking into
        // the newly selected session.
        set((s) => ({
          activeSessionId: sessionId,
          cwd: nextCwd,
          recentProjects,
          messages: [],
          toolCalls: [],
          streamingText: '',
          streamingThoughts: '',
          tasks: [],
          pendingMessages: [],
          pendingMessagesSessionId: null,
          pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
          ...swapRestoredDraftQueue(s, sessionId),
          ...(nextTemplates !== undefined ? { availableTemplates: nextTemplates } : {}),
          ...(nextSkills !== undefined ? { loadedSkills: nextSkills } : {}),
          sessionCostUsd: 0,
          sessionCacheSavingsUsd: 0,
          sessionCacheReadTokens: 0,
          sessionCitations: [],
          latestAuditReport: null,
          throughput: null,
        }));
        if (nextTemplates === undefined) void get().loadTemplates();
        if (nextSkills === undefined) void get().loadSkills();
        get().loadSessionContext();
      }
    } catch (err: unknown) {
      log.error('Failed to load session:', err);
    }
  },

  newSession: async (targetCwd?: string) => {
    try {
      const result = await window.electronAPI.orchestratorNewSession(targetCwd);
      if (result.success) {
        clearStreamBuffer();
        const nextCwd = typeof result.cwd === 'string' && result.cwd.trim()
          ? result.cwd.trim()
          : (targetCwd?.trim() || get().cwd);
        const recentProjects = nextCwd
          ? [nextCwd, ...get().recentProjects.filter((p) => p !== nextCwd)].slice(0, 12)
          : get().recentProjects;
        const nextSessionId = result.sessionId ?? null;
        const nextTemplates = Array.isArray((result as { templates?: unknown }).templates)
          ? ((result as { templates?: PromptTemplateInfo[] }).templates)
          : undefined;
        const nextSkills = Array.isArray((result as { skills?: unknown }).skills)
          ? ((result as { skills?: SkillInfo[] }).skills)
          : undefined;
        // Preserve pendingApprovals across newSession so open approval waits stay answerable.
        set((s) => ({
          activeSessionId: nextSessionId,
          cwd: nextCwd,
          recentProjects,
          messages: [],
          toolCalls: [],
          streamingText: '',
          streamingThoughts: '',
          currentIteration: 0,
          tasks: (result.tasks as TaskItem[]) || [],
          pendingMessages: [],
          pendingMessagesSessionId: null,
          pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
          ...swapRestoredDraftQueue(s, nextSessionId),
          ...(nextTemplates !== undefined ? { availableTemplates: nextTemplates } : {}),
          ...(nextSkills !== undefined ? { loadedSkills: nextSkills } : {}),
          sessionCostUsd: 0,
          sessionCacheSavingsUsd: 0,
          sessionCacheReadTokens: 0,
          sessionCitations: [],
          latestAuditReport: null,
          throughput: null,
        }));
        if (nextTemplates === undefined) void get().loadTemplates();
        if (nextSkills === undefined) void get().loadSkills();
        get().loadSessions();
      }
    } catch (err: unknown) {
      log.error('Failed to create session:', err);
    }
  },

  clearSessions: async () => {
    try {
      const result = await window.electronAPI.orchestratorClearSessions();
      if (result.success) {
        clearStreamBuffer();
        let nextSessionId: string | null =
          typeof (result as { sessionId?: unknown }).sessionId === 'string' &&
          (result as { sessionId?: string }).sessionId!.length > 0
            ? (result as { sessionId: string }).sessionId
            : null;
        if (!nextSessionId) {
          try {
            const stateRes = await window.electronAPI.orchestratorState?.();
            if (stateRes?.success && typeof stateRes.state?.activeSession === 'string') {
              nextSessionId = stateRes.state.activeSession;
            }
          } catch (_e: unknown) { void _e; }
        }
        // Preserve pendingApprovals so active approval waits remain answerable.
        set((s) => ({
          activeSessionId: nextSessionId,
          sessions: [],
          messages: [],
          toolCalls: [],
          streamingText: '',
          streamingThoughts: '',
          currentIteration: 0,
          tasks: [],
          pendingMessages: [],
          pendingMessagesSessionId: null,
          pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
          restoredDraftQueue: [],
          restoredDraftQueuesBySession: {},
          sessionCostUsd: 0,
          sessionCacheSavingsUsd: 0,
          sessionCacheReadTokens: 0,
          sessionCitations: [],
          latestAuditReport: null,
          throughput: null,
        }));
        // Reload to pick up the fresh session created by the backend
        await get().loadSessions();
      }
    } catch (err: unknown) {
      log.error('Failed to clear sessions:', err);
    }
  },

  forkSession: async (entryId: string) => {
    try {
      const result = await window.electronAPI.orchestratorForkSession(entryId);
      if (result.success && result.sessionId) {
        const nextSessionId = result.sessionId;
        set((s) => ({
          activeSessionId: nextSessionId,
          tasks: [],
          pendingMessages: [],
          pendingMessagesSessionId: null,
          pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
          ...swapRestoredDraftQueue(s, nextSessionId),
        }));
        // Reload both the session list and context for the new fork
        await get().loadSessions();
        await get().loadSessionContext();
      }
    } catch (err: unknown) {
      log.error('Failed to fork session:', err);
    }
  },

  loadSessionContext: async () => {
    const seq = ++sessionContextSeq;
    try {
      const result = await window.electronAPI.orchestratorSessionCtx();
      // Discard out-of-order responses from earlier requests.
      if (seq !== sessionContextSeq) return;
      if (result.success && result.context?.messages) {
        const currentlyRunning = get().isRunning;
        const hasLiveStream =
          currentlyRunning &&
          (Boolean(get().streamingText) ||
            Boolean(get().streamingThoughts) ||
            pendingStreamingText !== null ||
            pendingStreamingThoughts !== null);
        if (!hasLiveStream) {
          clearStreamBuffer();
        }
        set((s) => {
          const backendMessages = result.context!.messages!;
          const backendIds = new Set(backendMessages.map((m) => m.id));
          // Drop awaitingUser synthetic messages once the backend has content that
          // post-dates them — the user already answered and new turns are in the DB.
          const latestBackendTs = backendMessages.length > 0
            ? Math.max(...backendMessages.map((m) => m.timestamp ?? 0))
            : 0;
          // Keep a local-only message only if it is genuinely newer than all
          // backend messages. Anything older was either stored in the backend
          // under a different ID (queued injections, tool-step inline cards,
          // provider error cards) or was already answered (awaitingUser).
          // Dropping them here prevents synthetic messages from accumulating
          // at the bottom of the chat after compaction or long runs.
          const localOnlyMessages = s.messages.filter(
            (m) => !backendIds.has(m.id) && (m.timestamp ?? 0) > latestBackendTs,
          );
          const persistedToolCallIds = new Set<string>();
          for (const m of backendMessages) {
            if (Array.isArray(m.toolCalls)) {
              for (const tc of m.toolCalls) {
                if (tc.id) persistedToolCallIds.add(tc.id);
              }
            }
          }
          const remainingToolCalls = s.toolCalls.filter(
            (tc) => tc.state !== 'completed' || !persistedToolCallIds.has(tc.id),
          );
          const preserveLiveStream =
            s.isRunning && (Boolean(s.streamingText) || Boolean(s.streamingThoughts));
          const updates: Partial<OrchestratorState> = {
            messages: [...backendMessages, ...localOnlyMessages],
            ...(remainingToolCalls.length !== s.toolCalls.length ? { toolCalls: remainingToolCalls } : {}),
            ...(preserveLiveStream ? {} : { streamingText: '', streamingThoughts: '' }),
          };
          // Recover persisted tasks from session custom entries (if any).
          // Always restore if not running (e.g. after undo or fresh load),
          // otherwise only if the UI has no tasks yet.
          if (result.context!.tasks && Array.isArray(result.context!.tasks)) {
            if (!s.isRunning || s.tasks.length === 0) {
              updates.tasks = result.context!.tasks as TaskItem[];
            }
          } else if (!s.isRunning) {
            // If the backend branch has NO tasks (e.g. undid back to the beginning), clear them
            updates.tasks = [];
          }
          return updates;
        });
        if (!currentlyRunning) {
          void get().loadGoalContract();
        }
      }
    } catch (err: unknown) {
      log.error('Failed to load session context:', err);
    }
  },

  loadUndoTurns: async () => {
    try {
      const result = await window.electronAPI.orchestratorUndoTurns();
      if (result.success) {
        set({ undoTurns: result.turns as unknown as Array<{ turnEntryId: string; parentEntryId: string | null; fileCount: number; timestamp: number }> | undefined });
      }
    } catch (err: unknown) {
      log.error('Failed to load undo turns:', err);
    }
  },

  undoTurn: async (turnEntryId: string, mode: 'conversation' | 'full') => {
    try {
      const result = await window.electronAPI.orchestratorUndo(turnEntryId, mode);
      if (result.success) {
        // Reload context and undo turns after undoing
        await get().loadSessionContext();
        await get().loadUndoTurns();
      }
      return result;
    } catch (err: unknown) {
      log.error('Failed to undo turn:', err);
      return { success: false, error: String(err) };
    }
  },

  // ── Memory Actions ──────────────────────────────────────────────────────

  loadMemories: async () => {
    try {
      const result = await window.electronAPI.orchestratorMemories();
      if (result.success) {
        set({ memoryEntries: result.entries });
      }
    } catch (err: unknown) {
      log.error('Failed to load memories:', err);
    }
  },

  addMemory: async (category: MemoryCategory, content: string, pinned = false) => {
    try {
      const result = await window.electronAPI.orchestratorAddMemory({ category, content, pinned });
      if (result.success && result.entry) {
        set({ memoryEntries: [result.entry, ...get().memoryEntries] });
        return result.entry;
      }
      return null;
    } catch (err: unknown) {
      log.error('Failed to add memory:', err);
      return null;
    }
  },

  updateMemory: async (id: string, updates: { content?: string; category?: MemoryCategory; pinned?: boolean }) => {
    try {
      // Map renderer 'category' to main process 'type' (MemoryEntry.category is deprecated)
      const mapped: { content?: string; type?: string; pinned?: boolean } = {};
      if (updates.content !== undefined) mapped.content = updates.content;
      if (updates.category !== undefined) mapped.type = updates.category;
      if (updates.pinned !== undefined) mapped.pinned = updates.pinned;
      const result = await window.electronAPI.orchestratorUpdateMemory(id, mapped);
      if (result.success && result.entry) {
        set({
          memoryEntries: get().memoryEntries.map(e => e.id === id ? result.entry! : e),
        });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to update memory:', err);
      return false;
    }
  },

  deleteMemory: async (id: string) => {
    try {
      const result = await window.electronAPI.orchestratorDeleteMemory(id);
      if (result.success) {
        set({ memoryEntries: get().memoryEntries.filter(e => e.id !== id) });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to delete memory:', err);
      return false;
    }
  },

  compileBrain: async () => {
    try {
      const result = await window.electronAPI.orchestratorCompileBrain();
      return result.success;
    } catch (err: unknown) {
      log.error('Failed to compile brain:', err);
      return false;
    }
  },

  // ── Model Actions ────────────────────────────────────────────────────────

  refreshModels: async () => {
    try {
      const result = await window.electronAPI.orchestratorRefreshModels();
      if (result.success) {
        const stateResult = await window.electronAPI.orchestratorState();
        if (stateResult.success && stateResult.state) {
          set({
            availableModels: (stateResult.state.availableModels ?? []).map((m) => ({
              ...m,
              isAvailable: true,
              capabilities: {
                supportsTools: m.capabilities?.supportsTools ?? false,
                supportsThinking: m.capabilities?.supportsThinking ?? false,
                contextLength: m.capabilities?.contextLength ?? 32768,
                family: m.capabilities?.family ?? '',
                parameterSize: m.capabilities?.parameterSize ?? '',
                quantization: m.capabilities?.quantization ?? '',
              },
            })),
            modelAssignments: stateResult.state.modelAssignments ?? [],
            enabledProviders: stateResult.state.enabledProviders ?? [],
            agentModelOverrides: stateResult.state.agentModelOverrides ?? {},
            agentThinkingOverrides: stateResult.state.agentThinkingOverrides ?? {},
            defaultProvider: stateResult.state.defaultProvider ?? 'ollama',
            defaultModel: stateResult.state.defaultModel ?? '',
            ...(stateResult.state.contextLimit ? { contextLimit: stateResult.state.contextLimit } : {}),
          });
        }
        // Also refresh provider model list
        get().loadProviderModels();
      }
    } catch (err: unknown) {
      log.error('Failed to refresh models:', err);
    }
  },

  // ── Extension Actions ────────────────────────────────────────────────────

  loadExtensions: async () => {
    try {
      const result = await window.electronAPI.orchestratorExtensions();
      if (result.success) {
        set({ loadedExtensions: (result.extensions ?? []).map((name: string) => ({ name })) });
      }
    } catch (err: unknown) {
      log.error('Failed to load extensions:', err);
    }
  },

  reloadExtensions: async () => {
    try {
      const result = await window.electronAPI.orchestratorReloadExts();
      if (result.success) {
        set({ loadedExtensions: (result.extensions ?? []).map((name: string) => ({ name })) });
      }
    } catch (err: unknown) {
      log.error('Failed to reload extensions:', err);
    }
  },

  // ── Skills/Templates ─────────────────────────────────────────────────────

  loadSkills: async () => {
    try {
      const result = await window.electronAPI?.orchestratorSkills?.();
      if (result?.success) {
        set({ loadedSkills: result.skills ?? [] });
      }
    } catch (err: unknown) {
      log.error('Failed to load skills:', err);
    }
  },

  loadTemplates: async () => {
    try {
      const result = await window.electronAPI?.orchestratorTemplates?.();
      if (result?.success) {
        set({ availableTemplates: result.templates ?? [] });
      }
    } catch (err: unknown) {
      log.error('Failed to load templates:', err);
    }
  },

  expandTemplate: async (name: string, args: string) => {
    try {
      const result = await window.electronAPI.orchestratorExpandTpl(name, args);
      if (result.success) {
        return result.content ?? null;
      }
      return null;
    } catch (err: unknown) {
      log.error('Failed to expand template:', err);
      return null;
    }
  },

  // ── Stream Event Handler ─────────────────────────────────────────────────

  handleStreamEvent: (event: StreamEvent) => {
    const isForeignRequest = (): boolean => {
      const curReqId = get().currentRequestId;
      return Boolean(curReqId && event.requestId && event.requestId !== curReqId);
    };

    switch (event.type) {
      case 'text': {
        if (isForeignRequest()) break;
        if (typeof event.delta === 'string') {
          const base = pendingStreamingText !== null ? pendingStreamingText : get().streamingText;
          pendingStreamingText = base + event.delta;
        } else if (typeof event.accumulated === 'string') {
          pendingStreamingText = event.accumulated;
        } else {
          pendingStreamingText = '';
        }
        scheduleStreamFlush();
        break;
      }

      case 'thought_delta': {
        if (isForeignRequest()) break;
        if (typeof event.delta === 'string') {
          const base = pendingStreamingThoughts !== null ? pendingStreamingThoughts : get().streamingThoughts;
          pendingStreamingThoughts = base + event.delta;
        } else if (typeof event.accumulated === 'string') {
          pendingStreamingThoughts = event.accumulated;
        } else {
          pendingStreamingThoughts = '';
        }
        scheduleStreamFlush();
        break;
      }

      case 'tool_calls': {
        if (isForeignRequest()) break;
        flushStreamBuffer();
        const incoming = event.toolCalls;
        if (!Array.isArray(incoming) || incoming.length === 0) break;
        set((s) => {
          const existingIds = new Set(s.toolCalls.map((tc) => tc.id));
          const added: ToolCallDisplay[] = [];
          for (const raw of incoming) {
            const id = raw.id;
            if (!id || existingIds.has(id)) continue;
            const rawArgs = raw.function?.arguments;
            let input: Record<string, unknown> = {};
            if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
              input = rawArgs as Record<string, unknown>;
            } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
              try {
                const parsed = JSON.parse(rawArgs);
                input = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { input: rawArgs };
              } catch {
                input = { input: rawArgs };
              }
            }
            added.push({
              id,
              toolId: raw.function?.name || 'tool',
              input,
              state: 'running',
              startedAt: Date.now(),
              collapsed: false,
            });
            existingIds.add(id);
          }
          return added.length > 0 ? { toolCalls: [...s.toolCalls, ...added] } : {};
        });
        break;
      }

      case 'tool_call_start': {
        if (isForeignRequest()) break;
        flushStreamBuffer();
        const id = event.toolCall?.id ?? event.toolCallId;
        const toolId = event.toolCall?.toolId ?? event.toolId;
        if (!id && !toolId) break;
        const resolvedId = id ?? crypto.randomUUID().slice(0, 8);
        const resolvedToolId = toolId ?? 'tool';
        const resolvedInput = event.toolCall?.input ?? event.input ?? {};
        set((s) => {
          const idx = s.toolCalls.findIndex((existing) => existing.id === resolvedId);
          if (idx >= 0) {
            const next = [...s.toolCalls];
            const prev = next[idx];
            next[idx] = {
              ...prev,
              toolId: resolvedToolId || prev.toolId,
              input: Object.keys(resolvedInput).length > 0 ? resolvedInput : prev.input,
              state: 'running',
              startedAt: prev.startedAt ?? Date.now(),
            };
            return { toolCalls: next };
          }
          const tc: ToolCallDisplay = {
            ...(event.toolCall ?? {
              id: resolvedId,
              toolId: resolvedToolId,
              input: resolvedInput,
              state: 'running' as const,
              startedAt: Date.now(),
            }),
            id: resolvedId,
            toolId: resolvedToolId,
            input: resolvedInput,
            state: 'running',
            collapsed: false,
          };
          return { toolCalls: [...s.toolCalls, tc] };
        });
        break;
      }

      case 'tool_call_end': {
        if (isForeignRequest()) break;
        if (!event.toolCallId) break;
        set((s) => {
          const matchedTc = s.toolCalls.find((tc) => tc.id === event.toolCallId);
          const updatedCalls = s.toolCalls.map((tc) => {
            if (tc.id === event.toolCallId) {
              return {
                ...tc,
                state: (event.result?.error ? 'error' : 'completed') as ToolCallDisplay['state'],
                output: event.result?.output,
                error: event.result?.error,
                completedAt: Date.now(),
              };
            }
            return tc;
          });
          // When showToolSteps is enabled, add completed tool calls as inline messages
          if (s.showToolSteps && matchedTc) {
            const output = event.result?.output ?? '';
            const toolMsg: OrchestratorMessage = {
              id: crypto.randomUUID().slice(0, 8),
              role: 'tool',
              content: !isCompletion(matchedTc.toolId) && output.length > 500
                ? output.slice(0, 500) + '\n[... truncated]' : output,
              toolName: matchedTc.toolId,
              timestamp: Date.now(),
            };
            return { toolCalls: updatedCalls, messages: [...s.messages, toolMsg] };
          }
          return { toolCalls: updatedCalls };
        });
        break;
      }

      case 'iteration': {
        // Sub-agents (metis, junior, librarian, etc.) share the window and emit their
        // own iteration events with their smaller maxIterations (e.g. 25). Without a
        // requestId filter these events clobber the parent run's displayed max.
        // Filter: ignore events whose requestId doesn't match the current run.
        if (isForeignRequest()) break;
        const isNextIteration = (event.current ?? 0) > 1;
        if (isNextIteration) {
          // Clear the completed iteration's visible stream and pending buffers synchronously
          // at the iteration boundary so loadSessionContext() won't preserve stale text,
          // while tokens arriving after this boundary are retained as the new iteration's stream.
          clearStreamBuffer();
        } else {
          flushStreamBuffer();
        }
        // event.max from agent-loop already resolves maxIterOverride vs agent.maxIterations,
        // so it reflects the actual enforced limit. Always trust it for display.
        // Also track context usage in real-time for visibility.
        const updates: Partial<OrchestratorState> = {
          currentIteration: event.current ?? get().currentIteration,
          maxIterations: event.max ?? get().maxIterations,
          ...(isNextIteration ? { streamingText: '', streamingThoughts: '' } : {}),
        };
        if (event.contextUsage !== undefined) updates.contextUsage = event.contextUsage;
        if (event.contextLimit !== undefined) updates.contextLimit = event.contextLimit;
        set(updates);
        
        // Sync context on iteration > 1 to pick up persisted tool/assistant turns
        // from the prior iteration without adding an extra IPC round-trip on Turn 1.
        if (isNextIteration) {
          void get().loadSessionContext();
        }
        break;
      }

      case 'model_change': {
        flushStreamBuffer();
        // 1. Track the model being used for the current response
        if (event.model) {
          set((s) => {
            if (s.isRunning && s.streamingText) {
              return { pendingModel: event.model as string };
            }
            const msgs = s.messages;
            if (msgs.length > 0) {
              const last = msgs[msgs.length - 1];
              if (last.role === 'assistant' && !last.model) {
                return { messages: [...msgs.slice(0, -1), { ...last, model: event.model as string }] };
              }
            }
            return {};
          });
        }

        // 2. Log model change mid-session for debug tracking
        if (!isForeignRequest()) {
          const lastModel = get()._lastLoggedModel;
          if (event.model && event.model !== lastModel) {
            get().addDebugLog('session', '───────────────────────────────────────────────────────────────', {});
            get().addDebugLog('session', `MODEL CHANGE: ${lastModel || 'unknown'} → ${event.model}${event.provider ? ` (${event.provider})` : ''}`, {
              previousModel: lastModel,
              newModel: event.model,
              provider: event.provider,
              timestamp: new Date().toISOString(),
            });
            get().addDebugLog('session', '───────────────────────────────────────────────────────────────', {});

            // Set toast notification for UI
            const toastTs = Date.now();
            set({
              _lastLoggedModel: event.model,
              modelChangeToast: {
                previousModel: lastModel || 'initial',
                newModel: event.model,
                provider: event.provider,
                timestamp: toastTs,
              },
            });

            // Auto-clear toast after 5 seconds
            setTimeout(() => {
              const current = get().modelChangeToast;
              if (current && current.timestamp === toastTs) {
                set({ modelChangeToast: null });
              }
            }, 5000);
          }
        }
        break;
      }

      case 'run_start': {
        // Sync the authoritative requestId from the main process. The renderer
        // generates a placeholder in sendMessage, but the main process generates
        // the real one used in all stream events. This sync ensures subsequent
        // filters (done, task_update) can distinguish parent vs sub-agent events.
        if (event.requestId) {
          const oldId = get().currentRequestId;
          set({ currentRequestId: event.requestId as string });

          // CRITICAL: Update the placeholder user message ID to match the real
          // requestId. Without this, loadSessionContext() sees different IDs for
          // the same user message (placeholder vs backend genId()) and adds it
          // twice — causing the double-echo bug.
          if (oldId && oldId !== event.requestId) {
            set((s) => {
              const msgs = s.messages;
              if (msgs.length > 0) {
                const last = msgs[msgs.length - 1];
                // Check if last message matches the placeholder ID we're replacing
                if (last.role === 'user' && last.id === oldId) {
                  return { messages: [...msgs.slice(0, -1), { ...last, id: event.requestId as string }] };
                }
              }
              return {};
            });
          }

          get().addDebugLog('request_id', `run_start synced requestId`, {
            oldId,
            newId: event.requestId,
            placeholderId: get().messages[get().messages.length - 1]?.id,
          });
        }

        // Log session banner with model/agent/framework info
        const sessionState = get();
        const sessionBanner: Record<string, unknown> = {
          requestId: event.requestId,
          agentId: event.agentId || sessionState.activeAgent,
          framework: sessionState.activeEngine || 'pi',
          timestamp: new Date().toISOString(),
        };

        // Include model info if available from event
        if (event.model) {
          sessionBanner.model = event.model;
        }

        // If verbose logging is enabled, capture full config details
        if (sessionState.verboseLogging) {
          sessionBanner.config = {
            autoApprove: sessionState.autoApprove,
            debugMode: sessionState.debugMode,
            verboseLogging: sessionState.verboseLogging,
            dualModelEnabled: sessionState.dualModelEnabled,
            singleGpuParallelEnabled: sessionState.singleGpuParallelEnabled,
            ralphLoopEnabled: sessionState.ralphLoopEnabled,
            ultraworkEnabled: sessionState.ultraworkEnabled,
            gstackEnabled: sessionState.gstackEnabled,
            localModelMode: sessionState.localModelMode,
            contextUsage: sessionState.contextUsage,
            contextLimit: sessionState.contextLimit,
          };
        }

        get().addDebugLog('session', '═══════════════════════════════════════════════════════════════', sessionBanner);
        get().addDebugLog('session', `SESSION START: Agent=${sessionBanner.agentId}, Framework=${sessionBanner.framework}${event.model ? `, Model=${event.model}` : ''}`, sessionBanner);
        get().addDebugLog('session', '═══════════════════════════════════════════════════════════════', {});

        // Store last logged model/agent for change detection
        set({ _lastLoggedModel: event.model, _lastLoggedAgent: sessionBanner.agentId as string });
        break;
      }

      case 'agent_change':
        if (event.agentId) {
          const curReqId = get().currentRequestId;
          if (!curReqId || !event.requestId || event.requestId === curReqId) {
            set({ activeAgent: event.agentId as AgentId });
          }
        }
        break;
      case 'error': {
        if (isForeignRequest()) break;
        flushStreamBuffer();
        const errText = 'Error: ' + (event.error ?? 'Unknown error');
        // Retry errors (fetch failed, HTTP 5xx) contain "(retry N/M" in their
        // text. Collapse consecutive retries by replacing the previous system
        // message instead of appending a new one — prevents the chat from
        // filling with dozens of identical fetch-failed lines.
        const isRetryErr = errText.includes('(retry ');
        set((s) => {
          const prev = s.messages.at(-1);
          const prevIsRetry = prev?.role === 'system' && prev.content.includes('(retry ');
          if (isRetryErr && prevIsRetry && prev) {
            const updated = [...s.messages];
            updated[updated.length - 1] = { ...prev, content: errText, timestamp: Date.now() };
            return { streamingThoughts: '', messages: updated };
          }
          const errorMsg: OrchestratorMessage = {
            id: crypto.randomUUID().slice(0, 8),
            role: 'system',
            content: errText,
            timestamp: Date.now(),
          };
          // Do NOT set isRunning: false here — the agent loop may still be
          // running (e.g. retrying after empty responses or provider errors).
          // The 'done' event is the authoritative signal that the run ended.
          return { streamingThoughts: '', messages: [...s.messages, errorMsg] };
        });
        break;
      }

      case 'citations': {
        const incoming = (event as StreamEvent & { citations?: CitationRef[] }).citations;
        if (Array.isArray(incoming) && incoming.length > 0) {
          set((s) => {
            const seen = new Set(s.sessionCitations.map((c) => c.url));
            const merged = [...s.sessionCitations];
            for (const c of incoming) {
              if (c?.url && !seen.has(c.url)) {
                seen.add(c.url);
                merged.push(c);
              }
            }
            return { sessionCitations: merged };
          });
        }
        break;
      }

      case 'audit_report': {
        const incomingReport = (event as StreamEvent & { report?: AuditSummaryView }).report;
        if (incomingReport) {
          set({ latestAuditReport: incomingReport });
        }
        break;
      }

      case 'goal_update': {
        const incomingGoal = (event as StreamEvent & {
          contract?: import('../../main/orchestrator/goal-types').GoalContract | null;
        }).contract;
        if (incomingGoal !== undefined) {
          set({ activeGoalContract: incomingGoal });
        }
        break;
      }

      case 'done': {
        flushStreamBuffer();
        // Ignore sub-agent done events: when the delegate tool spawns a sub-agent
        // AgentLoop, it shares the same BrowserWindow and emits 'done' on completion.
        // Only the parent's done event (matching currentRequestId) should stop the UI.
        const currentReqId = get().currentRequestId;
        if (currentReqId && event.requestId && event.requestId !== currentReqId) {
          // Sub-agent finished. Sync the UI so its messages appear!
          get().loadSessionContext();
          break;
        }
        const doneEvent = event as StreamEventDone;
        set((s) => {
          const updates: Record<string, unknown> = {
            isRunning: false,
            currentRequestId: null,
            streamingText: '',
            streamingThoughts: '',
            pendingModel: undefined,
          };

          if (doneEvent.usage) {
            const u = doneEvent.usage;
            const modelName = s.pendingModel || s._lastLoggedModel || '';
            const rates = /claude.*opus/i.test(modelName)
              ? [15, 75, 1.5, 18.75]
              : /claude.*sonnet/i.test(modelName)
                ? [3, 15, 0.3, 3.75]
                : /claude.*haiku/i.test(modelName)
                  ? [0.8, 4, 0.08, 1]
                  : /^(o3|gpt-5|gpt-4\.1$|gpt-4o)/i.test(modelName)
                    ? [2, 8, 0.5, 2]
                    : /^(o4-mini|codex-mini)/i.test(modelName)
                      ? [1.1, 4.4, 0.275, 1.1]
                      : /gemini-.*pro/i.test(modelName)
                        ? [1.25, 10, 0.3125, 1.25]
                        : /gemini-.*flash/i.test(modelName)
                          ? [0.15, 0.6, 0.0375, 0.15]
                          : null;
            const cacheRead = Math.max(0, u.cacheReadTokens ?? 0);
            const cacheWrite = Math.max(0, u.cacheCreationTokens ?? 0);
            // Providers emit promptTokens inclusive of cached tokens; subtract cached
            // read/write tokens (clamped at 0) so uncached input tokens aren't double-billed.
            const uncachedPrompt = Math.max(0, (u.promptTokens ?? 0) - cacheRead - cacheWrite);
            updates.sessionCacheReadTokens = s.sessionCacheReadTokens + cacheRead;
            if (rates) {
              const [inp, out, cr, cw] = rates;
              const turnCost =
                (uncachedPrompt / 1e6) * inp +
                ((u.completionTokens ?? 0) / 1e6) * out +
                (cacheRead / 1e6) * cr +
                (cacheWrite / 1e6) * cw;
              const turnSavings = Math.max(0, (cacheRead / 1e6) * (inp - cr));
              updates.sessionCostUsd = s.sessionCostUsd + turnCost;
              updates.sessionCacheSavingsUsd = s.sessionCacheSavingsUsd + turnSavings;
            }
          }

          // Apply pendingModel to the last assistant message if available
          if (s.pendingModel && s.messages.length > 0) {
            const msgs = [...s.messages];
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (msgs[i].role === 'assistant' && !msgs[i].model) {
                msgs[i] = { ...msgs[i], model: s.pendingModel };
                break;
              }
            }
            updates.messages = msgs;
          }

          // Trim messages array to prevent unbounded memory growth (lag/crash fix)
          const currentMsgs = (updates.messages as OrchestratorMessage[]) || s.messages;
          if (currentMsgs.length > MAX_RENDERER_MESSAGES) {
            updates.messages = currentMsgs.slice(-MAX_RENDERER_MESSAGES);
          }

          const keepToolCalls = event.doneReason === 'error' && s.toolCalls.length > 0;
          updates.toolCalls = keepToolCalls ? s.toolCalls : [];

          // Agent yielded for user input via <ask_user>. Store the plain question
          // without emoji or wrapper — those are UI presentation concerns only.
          // Storing emoji/wrapper in session history causes llama.cpp SSE parse errors
          // when the context is replayed (multi-byte UTF-8 chunk splitting).
          if (event.doneReason === 'awaiting_user' && event.question) {
            const baseMsgs = (updates.messages as OrchestratorMessage[]) || s.messages;
            updates.messages = [...baseMsgs, {
              id: `ask-${Date.now()}`,
              role: 'assistant' as const,
              content: event.question,
              awaitingUser: true,
              agentId: get().activeAgent,
              timestamp: Date.now(),
            } as OrchestratorMessage];
          }

          if (event.contextUsage !== undefined) updates.contextUsage = event.contextUsage;
          if (event.contextLimit !== undefined) updates.contextLimit = event.contextLimit;
          return updates;
        });
        
        // Sync context to load the final messages from the database
        get().loadSessionContext();
        // Refresh undo turns after run completes
        get().loadUndoTurns();
        break;
      }

      case 'task_update': {
        const taskReqId = get().currentRequestId;
        get().addDebugLog('task_list', `Received task_update event`, {
          eventRequestId: event.requestId,
          currentRequestId: taskReqId,
          taskCount: event.tasks?.length ?? 0,
          eventAgentId: event.agentId,
        });

        if (!event.tasks || event.tasks.length === 0) {
          get().addDebugLog('task_list', `Ignored - empty tasks array`);
          break;
        }

        const isSubAgent = event.agentId &&
          !['sisyphus', 'atlas', 'prometheus', 'junior', 'coder', 'manus', 'build'].includes(event.agentId) &&
          event.agentId !== get().activeAgent;

        if (isSubAgent && taskReqId && event.requestId && event.requestId !== taskReqId) {
          get().addDebugLog('task_list', `Filtered out sub-agent task_update`, {
            eventRequestId: event.requestId,
            currentRequestId: taskReqId,
            agentId: event.agentId,
          });
          break;
        }

        get().addDebugLog('task_list', `Setting ${event.tasks.length} tasks in UI`, {
          tasks: event.tasks.map(t => ({ id: t.id, status: t.status, content: t.content.slice(0, 50) })),
          agentId: event.agentId,
          model: event.model,
        });
        const enrichedTasks = event.tasks.map(t => ({
          ...t,
          agentId: event.agentId ?? get().activeAgent,
          model: event.model,
        }));
        set({ tasks: enrichedTasks });
        break;
      }

      case 'compaction': {
        // Filter sub-agent compaction events so they don't update the parent run's display.
        // Sub-agents use different models with different context limits; letting their
        // events through causes the displayed context window to flicker between model sizes.
        if (isForeignRequest()) break;
        get().loadSessionContext();
        if (event.contextUsage !== undefined) {
          set({ contextUsage: event.contextUsage });
        }
        // contextLimit is NOT updated from compaction events: compaction.ts intentionally
        // omits it because callers pass fractional targets (50%/60%) as the limit argument.
        // The correct limit is already in the store from iteration/done events.
        break;
      }

      case 'custom': {
        const data = (event as unknown as { data?: Record<string, unknown> }).data;
        if (data?.subType === 'approval_request' && typeof data.approvalId === 'string') {
          const options = Array.isArray(data.options)
            ? (data.options as unknown[]).filter(
                (o): o is { id: string; label: string } =>
                  !!o &&
                  typeof (o as { id?: unknown }).id === 'string' &&
                  typeof (o as { label?: unknown }).label === 'string',
              )
            : [];
          const req: PendingApprovalRequest = {
            approvalId: data.approvalId,
            requestId: typeof event.requestId === 'string' ? event.requestId : undefined,
            toolName: typeof data.toolName === 'string' ? data.toolName : 'tool',
            args: (data.args && typeof data.args === 'object' ? (data.args as Record<string, unknown>) : {}),
            kind: data.kind === 'path' ? 'path' : 'tool',
            path: typeof data.path === 'string' ? data.path : undefined,
            access: data.access === 'write' ? 'write' : 'read',
            reason: typeof data.reason === 'string' ? data.reason : undefined,
            warning: typeof data.warning === 'string' ? data.warning : undefined,
            options,
            supportsScopes: data.supportsScopes === true,
            autoReleasable: data.autoReleasable !== false,
          };
          set((s) => {
            if (s.pendingApprovals.some((a) => a.approvalId === req.approvalId)) return s;
            return { pendingApprovals: [...s.pendingApprovals, req] };
          });
        } else if (data?.subType === 'approval_cancelled' && typeof data.approvalId === 'string') {
          const cancelledId = data.approvalId;
          set((s) => ({
            pendingApprovals: s.pendingApprovals.filter((a) => a.approvalId !== cancelledId),
          }));
        } else if (data?.subType === 'queued_message_injected') {
          if (typeof data.message === 'string') {
            get().removePendingMessageByText(data.message);
          }
          // The engine appended the message to the backend session BEFORE emitting
          // this event, so loadSessionContext() will fetch it with the correct ID.
          get().loadSessionContext();
        } else if (data?.subType === 'attempt_reset' && !isForeignRequest()) {
          clearStreamBuffer();
          set({ streamingText: '', streamingThoughts: '' });
        } else if (data?.subType === 'models_refreshed') {
          get().loadProviderModels();
        } else if (data?.subType === 'throughput' && !isForeignRequest()) {
          const readTps = typeof data.readTokensPerSecond === 'number' && Number.isFinite(data.readTokensPerSecond) && data.readTokensPerSecond > 0
            ? data.readTokensPerSecond
            : undefined;
          const writeTps = typeof data.writeTokensPerSecond === 'number' && Number.isFinite(data.writeTokensPerSecond) && data.writeTokensPerSecond > 0
            ? data.writeTokensPerSecond
            : undefined;
          if (readTps !== undefined || writeTps !== undefined) {
            set({
              throughput: {
                ...(readTps !== undefined ? { readTokensPerSecond: readTps } : {}),
                ...(writeTps !== undefined ? { writeTokensPerSecond: writeTps } : {}),
                source: data.source === 'server' ? 'server' : 'client',
                ...(typeof data.promptTokens === 'number' && data.promptTokens > 0 ? { promptTokens: data.promptTokens } : {}),
                ...(typeof data.completionTokens === 'number' && data.completionTokens > 0 ? { completionTokens: data.completionTokens } : {}),
                ...(typeof data.cacheReadTokens === 'number' && data.cacheReadTokens > 0 ? { cacheReadTokens: data.cacheReadTokens } : {}),
                ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
                updatedAt: Date.now(),
              },
            });
          }
        }
        break;
      }

      case 'cache_clock': {
        if (!isForeignRequest()) {
          const ev = event as {
            status?: 'warm' | 'cold' | 'local_kv' | 'unknown';
            providerId?: string | null;
            model?: string | null;
            expiresAt?: number | null;
            remainingMs?: number;
            cacheReadTokens?: number;
          };
          set({
            cacheClock: {
              status: ev.status ?? 'unknown',
              providerId: ev.providerId ?? null,
              model: ev.model ?? null,
              expiresAt: typeof ev.expiresAt === 'number' ? ev.expiresAt : null,
              remainingMs: typeof ev.remainingMs === 'number' ? ev.remainingMs : 0,
              cacheReadTokens: typeof ev.cacheReadTokens === 'number' ? ev.cacheReadTokens : 0,
              updatedAt: Date.now(),
            },
          });
        }
        break;
      }

      case 'provider_fallback': {
        if (!isForeignRequest()) {
          const ev = event as {
            fromProvider?: string;
            fromModel?: string;
            toProvider?: string;
            toModel?: string;
            reason?: string;
            keyRotated?: boolean;
          };
          const note = ev.keyRotated
            ? `Rotated API key on ${ev.toProvider ?? 'provider'} (${ev.toModel ?? ''}) after: ${ev.reason ?? 'error'}`
            : `Switched provider: ${ev.fromProvider ?? ''}/${ev.fromModel ?? ''} → ${ev.toProvider ?? ''}/${ev.toModel ?? ''} (${ev.reason ?? 'failover'})`;
          set((s) => ({
            messages: [
              ...s.messages,
              {
                id: `fallback-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                role: 'system',
                content: `⚡ ${note}`,
                timestamp: Date.now(),
              },
            ],
          }));
        }
        break;
      }

      default:
        // Silently ignore unknown event types to prevent future additions from causing errors
        break;
    }
  },

  // ── UI Toggles ───────────────────────────────────────────────────────────

  toggleSessionBrowser: () => {
    set({ showSessionBrowser: !get().showSessionBrowser });
  },

  clearTasks: () => {
    set({ tasks: [] });
    window.electronAPI.orchestratorClearTasks().catch((err: unknown) => {
      console.error('[clearTasks] Failed to clear persisted task file:', err);
    });
  },

  deleteTask: (id: string) => {
    const remaining = get().tasks.filter((t) => t.id !== id);
    set({ tasks: remaining });
    window.electronAPI.orchestratorUpdateTasks(remaining as unknown as Array<Record<string, unknown>>).catch((err: unknown) => {
      console.error('[deleteTask] Failed to persist task list:', err);
    });
  },

  clearTasksByStatus: (statuses) => {
    const remaining = get().tasks.filter((t) => !statuses.includes(t.status));
    set({ tasks: remaining });
    window.electronAPI.orchestratorUpdateTasks(remaining as unknown as Array<Record<string, unknown>>).catch((err: unknown) => {
      console.error('[clearTasksByStatus] Failed to persist task list:', err);
    });
  },

  clearProjectTasks: () => {
    set({ tasks: [] });
    window.electronAPI.orchestratorClearProjectTasks().catch((err: unknown) => {
      console.error('[clearProjectTasks] Failed to clear project task files:', err);
    });
  },

  toggleToolCallCollapse: (toolCallId: string) => {
    const updated = get().toolCalls.map((tc) => {
      if (tc.id === toolCallId) {
        return { ...tc, collapsed: !tc.collapsed };
      }
      return tc;
    });
    set({ toolCalls: updated });
  },

  dismissToolCall: (toolCallId: string) => {
    set({ toolCalls: get().toolCalls.filter((tc) => tc.id !== toolCallId) });
  },

  setBrowserVerify: (enabled: boolean) => {
    set({ browserVerify: enabled });
    try { localStorage.setItem('vibe-browser-verify', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
    window.electronAPI.orchestratorSetBrowserVerify(enabled).catch(() => {});
  },

  setMaxIterOverride: (n: number | null) => {
    if (n === null || !Number.isFinite(n) || n < 0) {
      const active = get().agents.find((a) => a.id === get().activeAgent);
      set({
        maxIterOverride: null,
        maxIterations: active?.maxIterations ?? 500,
      });
      return;
    }
    const normalized = n === 0 ? 0 : Math.max(1, Math.floor(n));
    set({ maxIterOverride: normalized, maxIterations: normalized });
  },

  setAutoApprove: (enabled: boolean) => {
    set({ autoApprove: enabled });
    try { window.electronAPI.orchestratorSetAutoApprove(enabled); } catch {}
  },

  setPathJailOverride: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetPathJailOverride(enabled);
      if (result.success) {
        set({ pathJailOverride: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set path jail override:', err);
      return false;
    }
  },

  setSecretRedactionEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetSecretRedaction(enabled);
      if (result.success) {
        set({ secretRedactionEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set secret redaction:', err);
      return false;
    }
  },

  setShowToolSteps: (enabled: boolean) => {
    set({ showToolSteps: enabled });
    try { localStorage.setItem('vibe_showToolSteps', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
  },

  // ── Debug Mode Actions ─────────────────────────────────────────────────

  setDebugMode: (enabled: boolean) => {
    set({ debugMode: enabled });
    try { localStorage.setItem('vibe_debugMode', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
  },

  setVerboseLogging: (enabled: boolean) => {
    set({ verboseLogging: enabled });
    try { localStorage.setItem('vibe_verboseLogging', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
  },

  addDebugLog: (category: DebugLogEntry['category'], message: string, data?: Record<string, unknown>) => {
    const state = get();
    if (!state.debugMode) return; // Skip logging when debug mode is off

    const entry: DebugLogEntry = {
      timestamp: Date.now(),
      category,
      message,
      data,
    };

    set((s) => {
      const newLogs = [...s.debugLogs, entry];
      // Cap at 500 entries to prevent memory bloat
      if (newLogs.length > 500) {
        newLogs.splice(0, newLogs.length - 500);
      }
      return { debugLogs: newLogs };
    });

    // Also log to console when debug mode is on
    log.info(`[DEBUG:${category}]`, message, data ?? '');
  },

  clearDebugLogs: () => {
    set({ debugLogs: [] });
  },

  // ── Scope Drawer Setters ──────────────────────────────────────────────

  setDualModelEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetDualModel(enabled);
      if (result.success) {
        set({ dualModelEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set dual model:', err);
      return false;
    }
  },

  setDualModelConfig: async (config: { tier1Model: string; tier2Model: string; tier1Provider?: string; tier2Provider?: string }) => {
    try {
      const result = await window.electronAPI.orchestratorSetDualModelConfig(config);
      if (result.success) {
        set((s) => ({
          tierModel1: config.tier1Model,
          tierModel2: config.tier2Model,
          ...(config.tier1Provider !== undefined ? { tierProvider1: config.tier1Provider } : !config.tier1Model ? { tierProvider1: '' } : { tierProvider1: s.tierProvider1 }),
          ...(config.tier2Provider !== undefined ? { tierProvider2: config.tier2Provider } : !config.tier2Model ? { tierProvider2: '' } : { tierProvider2: s.tierProvider2 }),
        }));
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set dual model config:', err);
      return false;
    }
  },

  setSingleGpuParallelEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetSingleGpuParallel(enabled);
      if (result.success) {
        set({ singleGpuParallelEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set single GPU parallel:', err);
      return false;
    }
  },

  setOllamaMaxLoadedModels: async (count: number) => {
    try {
      const result = await window.electronAPI.orchestratorSetMaxLoadedModels(count);
      if (result.success) {
        set({ ollamaMaxLoadedModels: count });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set max loaded models:', err);
      return false;
    }
  },

  setRalphLoopEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetRalphLoop(enabled);
      if (result.success) {
        set({ ralphLoopEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set ralph loop:', err);
      return false;
    }
  },

  setUltraworkEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetUltrawork(enabled);
      if (result.success) {
        set({ ultraworkEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set ultrawork:', err);
      return false;
    }
  },

  setGstackEnabled: async (enabled: boolean) => {
    try {
      const result = await window.electronAPI.orchestratorSetGstack(enabled);
      if (result.success) {
        set({ gstackEnabled: enabled });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set gstack:', err);
      return false;
    }
  },

  setUseFullSystemPrompt: (enabled: boolean) => {
    set({ useFullSystemPrompt: enabled });
    window.electronAPI.orchestratorSetUseFullPrompt(enabled).catch(() => {});
  },

  setMythosLoopCount: (count: number) => {
    const clamped = Math.max(1, Math.min(50, Math.round(count)));
    set({ mythosLoopCount: clamped });
    window.electronAPI.orchestratorSetMythosLoopCount(clamped).catch(() => {});
  },

  // ── Agent Enable/Disable ──────────────────────────────────────────────

  toggleAgentEnabled: (agentId: string) => {
    const { disabledAgents } = get();
    const isCurrentlyDisabled = disabledAgents.includes(agentId);
    const updated = isCurrentlyDisabled
      ? disabledAgents.filter((id) => id !== agentId)
      : [...disabledAgents, agentId];
    set({ disabledAgents: updated });
    // Persist to localStorage
    try {
      localStorage.setItem('vibe-disabled-agents', JSON.stringify(updated));
    } catch (_e: unknown) {
      void _e;
    }
  },

  isAgentEnabled: (agentId: string) => {
    return !get().disabledAgents.includes(agentId);
  },

  // ── Custom Personas ──────────────────────────────────────────────────────────

  loadCustomPersonas: async () => {
    try {
      const result = await window.electronAPI.orchestratorCustomPersonas();
      if (result.success && result.personas) {
        set({ customPersonas: result.personas });
      }
    } catch (err: unknown) {
      log.error('Failed to load custom personas:', err);
    }
  },

  addCustomPersona: async (config: CustomPersonaConfig) => {
    try {
      const result = await window.electronAPI.orchestratorAddCustomPersona(config);
      if (result.success) {
        // Reload the list to stay in sync
        await get().loadCustomPersonas();
        // Also refresh agents list since custom personas appear there
        await get().refreshAgents();
        return { success: true };
      }
      return { success: false, error: result.error };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  },

  updateCustomPersona: async (id: string, updates: Partial<CustomPersonaConfig>) => {
    try {
      const result = await window.electronAPI.orchestratorUpdateCustomPersona(id, updates);
      if (result.success) {
        await get().loadCustomPersonas();
        await get().refreshAgents();
        return { success: true };
      }
      return { success: false, error: result.error };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  },

  deleteCustomPersona: async (id: string) => {
    try {
      const result = await window.electronAPI.orchestratorDeleteCustomPersona(id);
      if (result.success) {
        await get().loadCustomPersonas();
        await get().refreshAgents();
        return { success: true };
      }
      return { success: false, error: result.error };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  },

  // ── CWD ──────────────────────────────────────────────────────────────────────

  setCwd: async (cwd: string) => {
    try {
      const result = await window.electronAPI.orchestratorSetCwd(cwd);
      if (result.success) {
        const resolved = (result as { cwd?: string }).cwd || cwd;
        const recentProjects = resolved
          ? [resolved, ...get().recentProjects.filter((p) => p !== resolved)].slice(0, 12)
          : get().recentProjects;
        const sessionId = (result as { sessionId?: string }).sessionId;
        const nextTemplates = Array.isArray((result as { templates?: unknown }).templates)
          ? ((result as { templates?: PromptTemplateInfo[] }).templates)
          : undefined;
        const nextSkills = Array.isArray((result as { skills?: unknown }).skills)
          ? ((result as { skills?: SkillInfo[] }).skills)
          : undefined;
        set((s) => ({
          cwd: resolved,
          recentProjects,
          ...(sessionId
            ? {
                activeSessionId: sessionId,
                pendingMessages: [],
                pendingMessagesSessionId: null,
                pendingMessagesGeneration: s.pendingMessagesGeneration + 1,
                ...swapRestoredDraftQueue(s, sessionId),
              }
            : {}),
          ...(nextTemplates !== undefined ? { availableTemplates: nextTemplates } : {}),
          ...(nextSkills !== undefined ? { loadedSkills: nextSkills } : {}),
        }));
        if (nextTemplates === undefined) void get().loadTemplates();
        if (nextSkills === undefined) void get().loadSkills();
      }
    } catch (err: unknown) {
      log.error('Failed to set cwd:', err);
    }
  },

  // ── Reset ────────────────────────────────────────────────────────────────

  reset: () => {
    clearStreamBuffer();
    initPromise = null;
    set(initialState);
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Provider Actions
  // ═══════════════════════════════════════════════════════════════════════════

  loadProviders: async () => {
    try {
      const result = await window.electronAPI.orchestratorProviders();
      if (result.success && result.providers) {
        set({ providers: result.providers });
      }
    } catch (err: unknown) {
      log.error('Failed to load providers:', err);
    }
  },

  loadProviderModels: async (skipStateSync = false) => {
    try {
      const result = await window.electronAPI.orchestratorModels();
      if (result.success) {
        const models = result.models ?? [];
        const updates: Partial<OrchestratorState> = {
          providerModels: models,
          modelAssignments: result.assignments ?? [],
          availableModels: models.map((m) => ({
            name: m.id,
            capabilities: {
              supportsTools: m.supportsTools ?? false,
              supportsThinking: m.supportsThinking ?? false,
              contextLength: m.contextLength ?? 32768,
              family: m.family ?? '',
              parameterSize: m.metadata?.parameterSize ?? '',
              quantization: m.metadata?.quantization ?? '',
            },
            isAvailable: true,
          })),
        };
        if (!skipStateSync) {
          try {
            const stateResult = await window.electronAPI.orchestratorState?.();
            if (stateResult?.success && stateResult.state) {
              if (stateResult.state.contextLimit) {
                updates.contextLimit = stateResult.state.contextLimit;
              }
              if (stateResult.state.defaultProvider !== undefined) {
                updates.defaultProvider = stateResult.state.defaultProvider;
              }
              if (stateResult.state.defaultModel !== undefined) {
                updates.defaultModel = stateResult.state.defaultModel;
              }
              if (stateResult.state.agentModelOverrides !== undefined) {
                updates.agentModelOverrides = stateResult.state.agentModelOverrides;
              }
            }
          } catch (_stateErr: unknown) {
            // Keep existing state fields if state fetch fails
          }
        }
        set(updates);
      }
    } catch (err: unknown) {
      log.error('Failed to load provider models:', err);
    }
  },

  configureProvider: async (providerId: string, update: Partial<ProviderConfigUpdate>) => {
    try {
      const result = await window.electronAPI.orchestratorConfigureProvider(providerId, update);
      if (result.success) {
        // Refresh providers and models after config change
        await get().loadProviders();
        await get().loadProviderModels();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to configure provider:', err);
      return false;
    }
  },

  setAgentOverride: async (agentId: string, providerId: string, modelId: string) => {
    try {
      const result = await window.electronAPI.orchestratorSetAgentOverride(agentId, providerId, modelId);
      if (result.success) {
        const overrides = { ...get().agentModelOverrides };
        overrides[agentId] = { provider: providerId, model: modelId };
        set({ agentModelOverrides: overrides });
        await get().loadProviderModels();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set agent override:', err);
      return false;
    }
  },

  removeAgentOverride: async (agentId: string) => {
    try {
      const result = await window.electronAPI.orchestratorRemoveAgentOverride(agentId);
      if (result.success) {
        const overrides = { ...get().agentModelOverrides };
        delete overrides[agentId];
        set({ agentModelOverrides: overrides });
        await get().loadProviderModels();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to remove agent override:', err);
      return false;
    }
  },

  setThinkingOverride: async (agentId: string, budget: number) => {
    try {
      const result = await window.electronAPI.orchestratorSetThinkingOverride(agentId, budget);
      if (result.success) {
        const overrides = { ...get().agentThinkingOverrides };
        if (budget === 0) {
          delete overrides[agentId];
        } else {
          overrides[agentId] = budget;
        }
        set({ agentThinkingOverrides: overrides });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set thinking override:', err);
      return false;
    }
  },

  setTimeoutOverride: (agentId: string, timeoutMs: number) => {
    const overrides = { ...get().agentTimeoutOverrides };
    if (timeoutMs <= 0) {
      delete overrides[agentId];
    } else {
      overrides[agentId] = timeoutMs;
    }
    set({ agentTimeoutOverrides: overrides });
  },

  setOllamaParallelSlots: async (slots: number) => {
    try {
      const result = await window.electronAPI.orchestratorSetParallelSlots(slots);
      if (result.success) {
        set({ ollamaParallelSlots: slots });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set parallel slots:', err);
      return false;
    }
  },

  setKvCacheType: async (kvCacheType: string) => {
    try {
      const result = await window.electronAPI.orchestratorSetKvCacheType(kvCacheType);
      if (result.success) {
        set({ kvCacheType });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set KV cache type:', err);
      return false;
    }
  },

  setReasoningFormat: (format: 'none' | 'separate' | 'auto') => {
    set({ reasoningFormat: format });
    try { localStorage.setItem('vibe_reasoningFormat', JSON.stringify(format)); } catch (_e: unknown) { void _e; }
    void (async () => {
      try {
        const res = await window.electronAPI.orchestratorProviderSettings?.('get');
        if (res?.success && res.settings) {
          await window.electronAPI.orchestratorProviderSettings('save', { ...res.settings, reasoningFormat: format });
        }
      } catch (err: unknown) {
        log.error('Failed to persist reasoningFormat to provider_settings.json:', err);
      }
    })();
  },

  setPrefillKvCache: (enabled: boolean) => {
    set({ prefillKvCache: enabled });
    try { localStorage.setItem('vibe_prefillKvCache', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
    void (async () => {
      try {
        const res = await window.electronAPI.orchestratorProviderSettings?.('get');
        if (res?.success && res.settings) {
          await window.electronAPI.orchestratorProviderSettings('save', { ...res.settings, prefillKvCache: enabled });
        }
      } catch (err: unknown) {
        log.error('Failed to persist prefillKvCache to provider_settings.json:', err);
      }
    })();
  },

  setStripThinkingFromHistory: (enabled: boolean) => {
    set({ stripThinkingFromHistory: enabled });
    try { localStorage.setItem('vibe_stripThinkingFromHistory', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
    void (async () => {
      try {
        const res = await window.electronAPI.orchestratorProviderSettings?.('get');
        if (res?.success && res.settings) {
          await window.electronAPI.orchestratorProviderSettings('save', { ...res.settings, stripThinkingFromHistory: enabled });
        }
      } catch (err: unknown) {
        log.error('Failed to persist stripThinkingFromHistory to provider_settings.json:', err);
      }
    })();
  },

  setShowThinkingBubble: (enabled: boolean) => {
    set({ showThinkingBubble: enabled });
    try { localStorage.setItem('vibe_showThinkingBubble', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
  },

  setShowGenerationStats: (enabled: boolean) => {
    set({ showGenerationStats: enabled });
    try { localStorage.setItem('vibe_showGenerationStats', JSON.stringify(enabled)); } catch (_e: unknown) { void _e; }
  },

  setDefaultProvider: async (providerId: string, modelId: string) => {
    try {
      const result = await window.electronAPI.orchestratorSetDefaultProvider(providerId, modelId);
      if (result.success) {
        set({ defaultProvider: providerId, defaultModel: modelId });
        await get().loadProviderModels();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set default provider:', err);
      return false;
    }
  },

  setMaxContextBudget: async (budget: number) => {
    try {
      const settingsResult = await window.electronAPI.orchestratorProviderSettings('get');
      if (settingsResult.success && settingsResult.settings) {
        const settings = settingsResult.settings;
        settings.maxContextBudget = budget;
        const saveResult = await window.electronAPI.orchestratorProviderSettings('save', settings);
        if (saveResult.success) {
          let updatedLimit: number | undefined;
          try {
            const stateResult = await window.electronAPI.orchestratorState?.();
            if (stateResult?.success && stateResult.state?.contextLimit) {
              updatedLimit = stateResult.state.contextLimit;
            }
          } catch (_stateErr: unknown) {
            // Fall through to optimistic update
          }
          set({
            maxContextBudget: budget,
            ...(updatedLimit ? { contextLimit: updatedLimit } : {}),
          });
          return true;
        }
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set max context budget:', err);
      return false;
    }
  },

  setCompactionMode: async (mode: 'deterministic' | 'hybrid' | 'model') => {
    const seq = ++compactionModeSeq;
    const prev = get().compactionMode;
    set({ compactionMode: mode });

    const run = async (): Promise<boolean> => {
      try {
        const res = await window.electronAPI.orchestratorSetCompactionMode(mode);
        if (res?.success) {
          return true;
        }
      } catch (err: unknown) {
        log.error('Failed to set compaction mode:', err);
      }

      // Only reconcile UI if no newer request has superseded this one
      if (seq === compactionModeSeq) {
        try {
          const stateRes = await window.electronAPI.orchestratorState?.();
          const backendMode = stateRes?.success ? stateRes.state?.compactionMode : undefined;
          if (seq === compactionModeSeq) {
            set({ compactionMode: backendMode ?? prev });
          }
        } catch {
          if (seq === compactionModeSeq) {
            set({ compactionMode: prev });
          }
        }
      }
      return false;
    };

    const next = compactionModeQueue.then(run, run);
    compactionModeQueue = next.then(() => undefined, () => undefined);
    return next;
  },

  setLocalModelMode: async (enabled: boolean) => {
    try {
      const settingsResult = await window.electronAPI.orchestratorProviderSettings('get');
      if (settingsResult.success && settingsResult.settings) {
        const settings = settingsResult.settings;
        settings.localModelMode = enabled;
        const saveResult = await window.electronAPI.orchestratorProviderSettings('save', settings);
        if (saveResult.success) {
          set({ localModelMode: enabled });
          return true;
        }
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to set local model mode:', err);
      return false;
    }
  },

  getProviderSettings: async () => {
    try {
      return await window.electronAPI.orchestratorProviderSettings('get');
    } catch (err: unknown) {
      log.error('Failed to get provider settings:', err);
      return { success: false, error: String(err) };
    }
  },

  saveProviderSettings: async (settings: Record<string, unknown>) => {
    try {
      return await window.electronAPI.orchestratorProviderSettings('save', settings);
    } catch (err: unknown) {
      log.error('Failed to save provider settings:', err);
      return { success: false, error: String(err) };
    }
  },

  loadGoogleAccounts: async () => {
    try {
      const result = await window.electronAPI.orchestratorGoogleAccounts();
      if (result.success && result.accounts) {
        set({ googleAccounts: (result.accounts as unknown) as GoogleAccountInfo[] });
      }
    } catch (err: unknown) {
      log.error('Failed to load Google accounts:', err);
    }
  },

  startGoogleAuth: async (projectId?: string) => {
    try {
      const result = await window.electronAPI.orchestratorGoogleAuthUrl(projectId);
      if (result.success) {
        return { authUrl: result.authUrl, state: result.state };
      }
      return null;
    } catch (err: unknown) {
      log.error('Failed to start Google auth:', err);
      return null;
    }
  },

  completeGoogleAuth: async (code: string, state: string) => {
    try {
      const result = await window.electronAPI.orchestratorGoogleAuthCallback(code, state);
      if (result.success) {
        await get().loadGoogleAccounts();
        await get().loadProviders();
        await get().loadProviderModels();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to complete Google auth:', err);
      return false;
    }
  },

  removeGoogleAccount: async (email: string) => {
    try {
      const result = await window.electronAPI.orchestratorGoogleRemoveAccount(email);
      if (result.success) {
        set({
          googleAccounts: get().googleAccounts.filter((a) => a.email !== email),
        });
        await get().loadProviders();
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to remove Google account:', err);
      return false;
    }
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Graphify Actions
  // ═══════════════════════════════════════════════════════════════════════════

  graphifyBuild: async () => {
    try {
      set({ isGraphifyBuilding: true });
      const result = await window.electronAPI.graphifyBuild();
      if (result.success) {
        const statusResult = await window.electronAPI.graphifyStatus();
        if (statusResult.success && statusResult.graphifyStatus) {
          set({ graphifyStatus: statusResult.graphifyStatus, isGraphifyBuilding: false });
        } else {
          set({ isGraphifyBuilding: false });
        }
      } else {
        set({ isGraphifyBuilding: false });
      }
    } catch (err: unknown) {
      log.error('Failed to build graphify knowledge graph:', err);
      set({ isGraphifyBuilding: false });
    }
  },

  fetchGraphifyStatus: async () => {
    try {
      const result = await window.electronAPI.graphifyStatus();
      if (result.success && result.graphifyStatus) {
        set({ graphifyStatus: result.graphifyStatus });
      }
    } catch (err: unknown) {
      log.error('Failed to fetch graphify status:', err);
    }
  },

  graphifyStop: async () => {
    try {
      await window.electronAPI.graphifyStop();
      const statusResult = await window.electronAPI.graphifyStatus();
      if (statusResult.success && statusResult.graphifyStatus) {
        set({ graphifyStatus: statusResult.graphifyStatus });
      }
    } catch (err: unknown) {
      log.error('Failed to stop graphify server:', err);
    }
  },

  graphifyRebuild: async (backend?: 'ollama' | 'openai' | 'anthropic' | 'none') => {
    try {
      set({ isGraphifyBuilding: true });
      const result = await window.electronAPI.graphifyRebuild(backend);
      if (result.success) {
        const statusResult = await window.electronAPI.graphifyStatus();
        if (statusResult.success && statusResult.graphifyStatus) {
          set({ graphifyStatus: statusResult.graphifyStatus, isGraphifyBuilding: false });
        } else {
          set({ isGraphifyBuilding: false });
        }
      } else {
        set({ isGraphifyBuilding: false });
      }
    } catch (err: unknown) {
      log.error('Failed to rebuild graphify knowledge graph:', err);
      set({ isGraphifyBuilding: false });
    }
  },

  // ═══════════════════════════════════════════════════════════════════════════
  // Benchmark Actions
  // ═══════════════════════════════════════════════════════════════════════════

  runBenchmark: async (modelIds: Array<{ provider: string; model: string }>, options?: { warmup?: boolean; useVibePreamble?: boolean; customTasks?: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> }) => {
    try {
      set({ isBenchmarking: true, benchmarkProgress: null });
      const result = await window.electronAPI.orchestratorBenchmarkRun(modelIds, options);
      if (result.success) {
        // Progress events will update state via handleBenchmarkProgress
        return true;
      }
      set({ isBenchmarking: false });
      return false;
    } catch (err: unknown) {
      log.error('Failed to run benchmark:', err);
      set({ isBenchmarking: false });
      return false;
    }
  },

  abortBenchmark: async () => {
    try {
      await window.electronAPI.orchestratorBenchmarkAbort();
      set({ isBenchmarking: false, benchmarkProgress: null });
    } catch (err: unknown) {
      log.error('Failed to abort benchmark:', err);
    }
  },

  loadBenchmarkHistory: async () => {
    try {
      const result = await window.electronAPI.orchestratorBenchmarkHistory();
      if (result.success && result.runs) {
        set({ benchmarkRuns: result.runs });
      }
    } catch (err: unknown) {
      log.error('Failed to load benchmark history:', err);
    }
  },

  loadLatestBenchmark: async () => {
    try {
      const result = await window.electronAPI.orchestratorBenchmarkLatest();
      if (result.success) {
        set({ activeBenchmarkRun: result.run || null });
      }
    } catch (err: unknown) {
      log.error('Failed to load latest benchmark:', err);
    }
  },

  deleteBenchmarkRun: async (runId: string) => {
    try {
      const result = await window.electronAPI.orchestratorBenchmarkDelete(runId);
      if (result.success) {
        set({
          benchmarkRuns: get().benchmarkRuns.filter((r) => r.id !== runId),
          activeBenchmarkRun: get().activeBenchmarkRun?.id === runId ? null : get().activeBenchmarkRun,
        });
        return true;
      }
      return false;
    } catch (err: unknown) {
      log.error('Failed to delete benchmark run:', err);
      return false;
    }
  },

  handleBenchmarkProgress: (progress: BenchmarkProgressData) => {
    set({ benchmarkProgress: progress });
    if (progress.status === 'completed' || progress.status === 'cancelled' || progress.status === 'error') {
      set({ isBenchmarking: false });
      get().loadLatestBenchmark();
      get().loadBenchmarkHistory();
    }
  },

  exportBenchmarkTraining: async (runId: string) => {
    try {
      return await window.electronAPI.orchestratorBenchmarkExportTraining(runId);
    } catch (err: unknown) {
      log.error('Failed to export training data:', err);
      return { success: false, error: String(err) };
    }
  },

  exportBenchmarkToMojodojo: async (runId: string, mojoUrl?: string) => {
    try {
      return await window.electronAPI.orchestratorBenchmarkExportMojodojo(runId, mojoUrl);
    } catch (err: unknown) {
      log.error('Failed to export to mojodojo:', err);
      return { success: false, error: String(err) };
    }
  },
  };
});

/**
 * Reactive selector: true when the orchestrator is actively running, streaming,
 * or benchmarking. Use in components via:
 *   `const isActive = useOrchestratorStore(selectIsOrchestratorActive);`
 */
export const selectIsOrchestratorActive = (s: OrchestratorState): boolean =>
  s.isRunning || s.streamingText.length > 0 || s.isBenchmarking;
