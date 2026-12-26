// ─── Provider Types (re-exported from providers/) ───────────────────────────
import type { ProviderId } from './providers/types';
export type {
  ProviderId,
  ProviderConfig,
  ProviderSettings,
  AgentModelOverride,
  ProviderModelInfo,
  AIProvider,
  ProviderRequest,
  ProviderMessage,
  ProviderStreamChunk,
  ProviderToolCall,
  UnifiedToolDef,
  GoogleOAuthAccount,
  GoogleProviderConfig,
  ApprovalMode,
  CitationRef,
} from './providers/types';
import type { AuditSummaryReport } from './auditor-types';

// ─── Agent Types ────────────────────────────────────────────────────────────

export type AgentId =
  | 'build'
  | 'plan'
  | 'security'
  | 'explore'
  | 'compaction'
  | 'title'
  | 'sisyphus'
  | 'atlas'
  | 'prometheus'
  | 'metis'
  | 'momus'
  | 'oracle'
  | 'junior'
  | 'librarian'
  | 'looker'
  | 'tutor'
  | 'coder'
  | 'manus'
  | 'daedalus'
  | 'verifier'
  | 'claude-code'
  | 'qwen-code'
  | `custom-${string}`;

export type AgentMode = 'primary' | 'subagent' | 'hidden';
export type AgentFramework = 'Native' | 'OMO' | 'Manus';

export interface AgentPermissions {
  canRead: boolean;
  canWrite: boolean;
  canExecute: boolean;
  canSearch: boolean;
  canAnalyzeBinary: boolean;
  canGit: boolean;
  /** Tool IDs that require user confirmation before execution */
  requireConfirmation: ToolId[];
  allowedTools: string[];
  deniedTools: string[];
}

export interface AgentDefinition {
  id: AgentId;
  name: string;
  description: string;
  mode: AgentMode;
  framework: AgentFramework;
  systemPrompt: string;
  model?: string;
  tools: ToolId[];
  maxIterations: number;
  temperature: number;
  topP: number;
  permissions: AgentPermissions;
  color?: string;
  thinkingBudget?: number;
  maxTokens?: number;
  defaultModel?: string;
  blockedTools?: string[];
  skills?: string[];
  hidden?: boolean;
  /** Two-tier per-phase model routing config (R4) */
  tierRouting?: TierRoutingConfig;
}

// ─── Two-Tier Model Routing ──────────────────────────────────────────────────

/** Model tiers for adaptive per-phase routing */
export type ModelTier = 1 | 2;

/** Execution phase within a Plan/Build/Review/Revise loop */
export type ExecutionPhase = 'plan' | 'build' | 'review' | 'revise';

/**
 * Phase-aware model routing configuration on an agent.
 * When set, the agent loop can switch models mid-run based on the detected phase.
 * Tier 1 = heavy/reasoning model, Tier 2 = fast/cheap model.
 */
export interface TierRoutingConfig {
  /** Enable two-tier per-phase routing for this agent */
  enabled: boolean;
  /** Map each phase to a preferred tier. Defaults: plan=1, build=2, review=2, revise=1 */
  phaseMap: Record<ExecutionPhase, ModelTier>;
  /** Number of consecutive revise failures before escalating Tier 2 → Tier 1 */
  escalationThreshold: number;
}

// ─── Tool Types ─────────────────────────────────────────────────────────────

export type BuiltinToolId =
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'bash'
  | 'search_code'
  | 'glob'
  | 'list_dir'
  | 'binary_analyze'
  | 'git_status'
  | 'git_diff'
  | 'git_log'
  | 'git_stage'
  | 'git_commit'
  | 'git_fetch'
  | 'git_pull'
  | 'git_push'
  | 'decompile'
  | 'mona_pattern_create'
  | 'mona_pattern_offset'
  | 'mona_badchars'
  | 'mona_xor_encode'
  | 'semantic_search'
  | 'browser_navigate'
  | 'browser_screenshot'
  | 'browser_click'
  | 'browser_type'
  | 'browser_inspect'
  | 'delegate'
  | 'youtube_transcript'
  | 'attack_path_generate'
  | 'exploit_guidance_get'
  | 'athena_ingest'
  | 'atlas_matrix_get'
  | 'probe_payload_select'
  | 'evasion_mutate'
  | 'task_complete'
  | 'update_task_list'
  | 'wiki_search'
  | 'wiki_read'
  | 'wiki_write'
  | 'wiki_lint'
  | 'graphify_query'
  | 'graphify_path'
  | 'graphify_explain'
  | 'email_list'
  | 'email_read'
  | 'email_send'
  | 'calendar_list'
  | 'calendar_create'
  | 'calendar_delete'
  | 'compile_brain'
  | 'tool_search'
  | 'get_diagnostics'
  | 'find_references'
  | 'go_to_definition'
  | 'read_skill_resource'
  | 'icm_install_tools'
  | 'icm_validate'
  | 'icm_stage_check'
  | 'icm_instantiate_template'
  | 'run_fresh_review'
  | 'write_handoff_doc'
  | 'land_side_branch_pr';

export type ToolId = BuiltinToolId | (string & {});

export type ToolParameterType = 'string' | 'number' | 'boolean' | 'string[]';

export interface ToolParameter {
  name: string;
  type: ToolParameterType;
  description: string;
  required: boolean;
  default?: string | number | boolean | unknown[];
}

export interface ToolContext {
  sessionId: SessionId;
  messageId: string;
  agentId: AgentId;
  abort: AbortSignal;
  cwd: string;
  /** When true, file tools can access paths outside working directory (security risk). */
  pathJailOverride?: boolean;
  /** Callback for the delegate tool — spawns a sub-agent and returns its response. */
  onDelegate?: (agentId: string, task: string) => Promise<string>;
  onResumeSubAgent?: (subagentId: string, followUp?: string) => Promise<string>;
  /** Remaining context budget in characters, for budget-aware tools (read_file).
   * Undefined/0 = unknown; the tool falls back to its own fixed cap. */
  contextBudgetChars?: number;
  /** Per-request sanitized environment variables (avoids mutating global process.env). */
  env?: Record<string, string>;
  /** Effective approval mode of the initiating run so engine-launching tools never escalate approval. */
  approvalMode?: import('./providers/types').ApprovalMode;
  /** Whether the initiating run follows the live Auto-approve toggle. */
  approvalFollowsToggle?: boolean;
  /** True for autonomous/unattended runs (AutoResearch, BatchRunner, Meta-Harness): blocks shipping code. */
  unattended?: boolean;
}

export interface ToolResult {
  success?: boolean;
  output: string;
  metadata?: Record<string, unknown>;
  truncated?: boolean;
  error?: string;
  fullOutputPath?: string;
  diff?: string;
  terminate?: boolean;
}

export interface ToolDefinition {
  id: string;
  description: string;
  parameters: ToolParameter[];
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

export type ToolCallState = 'pending' | 'running' | 'completed' | 'error' | 'denied';

export interface ToolCall {
  id: string;
  toolId: string;
  input: Record<string, unknown>;
  state: ToolCallState;
  output?: string;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

// ─── Message Types (aligned with Ollama API) ────────────────────────────────

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCallRef {
  id: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; name: string; source: { type: 'base64'; media_type: 'application/pdf'; data: string } }
  | { type: 'media'; name: string; source: { type: 'base64' | 'file_uri'; media_type: string; data: string } };

export interface OrchestratorMessage {
  id: string;
  role: MessageRole;
  content: string;
  /** Multimodal content parts — when present, providers convert these to their native format.
   *  Falls back to `content` string for text-only models. */
  contentParts?: ContentPart[];
  /** Thinking/reasoning content from models like Qwen, Claude with thinking */
  thinking?: string;
  toolCalls?: ToolCallRef[];
  toolName?: string;
  toolCallId?: string;
  agentId?: AgentId;
  timestamp: number;
  /** Session entry ID — used for forking from this point */
  entryId?: string;
  /** Agent yielded for user input — UI adds visual flair but content stays clean for LLM context */
  awaitingUser?: boolean;
}

// ─── Session Types ──────────────────────────────────────────────────────────

export type SessionId = string;

export type SessionEntryType =
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'model_change'
  | 'agent_change'
  | 'compaction'
  | 'branch_summary'
  | 'thinking_level'
  | 'custom'
  | 'label';

interface SessionEntryBase {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: SessionEntryType;
}

export interface SessionMessageEntry extends SessionEntryBase {
  type: 'message';
  message: OrchestratorMessage;
}

export interface SessionToolCallEntry extends SessionEntryBase {
  type: 'tool_call';
  toolCall: ToolCall;
}

export interface SessionToolResultEntry extends SessionEntryBase {
  type: 'tool_result';
  toolCallId: string;
  output: string;
  metadata?: Record<string, unknown>;
}

export interface SessionCompactionEntry extends SessionEntryBase {
  type: 'compaction';
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
}

export interface SessionBranchSummaryEntry extends SessionEntryBase {
  type: 'branch_summary';
  fromId: string;
  summary: string;
}

export interface SessionModelChangeEntry extends SessionEntryBase {
  type: 'model_change';
  provider: string;
  modelId: string;
}

export interface SessionAgentChangeEntry extends SessionEntryBase {
  type: 'agent_change';
  agentId: AgentId;
}

export interface SessionThinkingLevelEntry extends SessionEntryBase {
  type: 'thinking_level';
  level: string;
}

export interface SessionCustomEntry extends SessionEntryBase {
  type: 'custom';
  customType: string;
  data?: unknown;
}

export interface SessionLabelEntry extends SessionEntryBase {
  type: 'label';
  targetId: string;
  label: string | undefined;
}

export type SessionEntry =
  | SessionMessageEntry
  | SessionToolCallEntry
  | SessionToolResultEntry
  | SessionCompactionEntry
  | SessionBranchSummaryEntry
  | SessionModelChangeEntry
  | SessionAgentChangeEntry
  | SessionThinkingLevelEntry
  | SessionCustomEntry
  | SessionLabelEntry;

export interface SessionHeader {
  type: 'session';
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface SessionInfo {
  id: SessionId;
  cwd: string;
  name?: string;
  parentSessionId?: SessionId;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
}

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
}

export interface SessionContext {
  messages: OrchestratorMessage[];
  agentId: AgentId;
  model: { provider: string; modelId: string } | null;
}

export type SessionPersistenceMode = 'jsonl' | 'memory';

export type BranchMode = 'linear' | 'tree';

// ─── Extension Types ────────────────────────────────────────────────────────

export type ExtensionId = string;

export interface ExtensionManifest {
  name: string;
  version: string;
  description: string;
  author?: string;
  dependencies?: Record<string, string>;
}

export type ExtensionEvent =
  | 'message_start'
  | 'message_end'
  | 'tool_call_start'
  | 'tool_call_end'
  | 'agent_change'
  | 'session_start'
  | 'session_end';

export type ExtensionEventHandler = (event: ExtensionEvent, data: unknown) => void | Promise<void>;

export interface ExtensionAPI {
  registerTool: (tool: ToolDefinition) => void;
  registerCommand: (command: RegisteredCommand) => void;
  on: (event: ExtensionEvent, handler: ExtensionEventHandler) => void;
  getConfig: () => Record<string, unknown>;
  log: (message: string) => void;
}

export interface Extension {
  name: string;
  version?: string;
  dispose?: () => void;
}

export type ExtensionFactory = (api: ExtensionAPI) => Extension | Promise<Extension>;

export interface RegisteredCommand {
  name: string;
  description: string;
  execute: (args: string[]) => Promise<string>;
}

export interface LoadExtensionsResult {
  extensions: Extension[];
  errors: Array<{ path: string; error: string }>;
}

// ─── Skill Types ────────────────────────────────────────────────────────────

export type SkillCategory = 'builtin' | 'speckit' | 'icm' | 'design' | 'review' | 'git' | 'custom';

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  'disable-model-invocation'?: boolean;
  category?: SkillCategory;
  'composer-button'?: boolean;
  hotkey?: string;
  aliases?: string[];
}

export interface Skill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  /** Canonical realpath of baseDir recorded at discovery time for containment checks. */
  realBaseDir?: string;
  source: 'user' | 'project' | 'path' | 'builtin';
  disableModelInvocation: boolean;
  content: string;
  category?: SkillCategory;
  composerButton?: boolean;
  hotkey?: string;
  aliases?: string[];
  /** Relative paths of companion resource files inside baseDir (e.g. references/*.md, assets/templates/*) */
  resources?: string[];
}

export interface SkillDiagnostic {
  type: 'warning' | 'error' | 'collision';
  message: string;
  path: string;
}

export interface LoadSkillsResult {
  skills: Skill[];
  diagnostics: SkillDiagnostic[];
}

// ─── Prompt Template Types ──────────────────────────────────────────────────

export interface PromptTemplate {
  name: string;
  description: string;
  content: string;
  source: 'user' | 'project' | 'builtin';
  filePath: string;
  category?: SkillCategory;
  composerButton?: boolean;
  hotkey?: string;
  aliases?: string[];
}

export type PromptTemplateArgs = string[];

// ─── Model Types ────────────────────────────────────────────────────────────

export interface ModelCapabilities {
  supportsTools: boolean;
  supportsThinking: boolean;
  contextLength: number;
  family: string;
  parameterSize: string;
  quantization: string;
}

export interface ModelAssignment {
  agentId: AgentId;
  provider: string;
  modelName: string;
  reason: string;
}

export interface ModelInfo {
  name: string;
  capabilities: ModelCapabilities;
  isAvailable: boolean;
}

/**
 * Orchestrator engine type.
 *
 * ─────────────────────────────────────────────────────────────────────
 * ENGINE DISCLOSURE — READ THIS BEFORE CHANGING ANYTHING
 * ─────────────────────────────────────────────────────────────────────
 * 'legacy' → LegacyAgentLoop (DEPRECATED, backward compat only)
 * 'pi'     → PiAgentLoop (DEFAULT — primary production engine)
 * 'mythos' → MythosAgentLoop (OpenMythos recurrence reasoning)
 * 'claude_code', 'qwen_code', 'hermes_agent' → CLI bridge engines
 * ─────────────────────────────────────────────────────────────────────
 */
export type OrchestratorEngine = 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent';

// ─── Unified Engine Run Options ──────────────────────────────────────────────
// Superset of all fields accepted by any orchestrator engine's run() method.
// Each engine only reads the fields it recognizes; unknown fields are silently ignored.
// This interface eliminates the need for `as any` casts at IPC call sites.

export interface EngineRunOptions {
  /** Main-process only. Finalize the already-prefilled local model, never route or retry it. */
  localDictation?: (signal: AbortSignal) => Promise<{ text: string; reused: number }>;
  // ── Core (all engines) ──────────────────────────────────────────────
  requestId: string;
  agentId: AgentId;
  userMessage: string;
  /** Optional images (base64) to attach to the initial user message for vision models. */
  userImages?: Array<{ media_type: string; data: string }>;
  /** Optional rich multimodal attachments (images, PDFs, audio/video) for the initial user message. */
  attachments?: ContentPart[];
  /** Enable provider-native web search grounding when supported. */
  enableWebSearch?: boolean;
  signal?: AbortSignal;

  // ── Approval (Legacy/Pi/Mythos/CLI bridges) ────────────────────────
  /** Three-mode approval: autoApproveAll, destructiveReqConfirm, allReqApproval */
  approvalMode?: import('./providers/types').ApprovalMode;
  /**
   * The approval mode came from the chat's "Auto-approve tools" toggle: re-read
   * the toggle at every tool call so flipping it mid-run takes effect at once.
   */
  approvalFollowsToggle?: boolean;
  /** @deprecated Use approvalMode instead. Accepted for backwards compat. */
  autoApprove?: boolean;
  /** Optional per-run agent parameter/tool overrides (avoids mutating shared AGENT_DEFINITIONS). */
  agentOverride?: Partial<AgentDefinition>;

  // ── Prompt control (Legacy/Pi/Mythos/CLI bridges) ──────────────────
  /** Override auto-detection: force full (verbose) system prompt regardless of context size */
  forceFullPrompt?: boolean;
  /** User-configured system prompt overlay from Settings presets (AgentLoop) */
  systemPromptOverride?: string;

  // ── Iteration limits (Pi/AgentLoop/Legacy) ─────────────────────────
  /** Per-run max iterations override (Pi/AgentLoop) */
  maxIterOverride?: number;
  /** Legacy max iterations field (LegacyAgentLoop) */
  maxIterations?: number;

  // ── Timeout (AgentLoop) ────────────────────────────────────────────
  /** Hard-stop timeout in milliseconds */
  timeoutMs?: number;

  // ── Ralph-Loop (Legacy/Pi/Mythos) ──────────────────────────────────
  /** Auto-continue until the model outputs a completion promise */
  ralphLoop?: boolean;
  /** Max Ralph-Loop iterations before giving up */
  ralphMaxIterations?: number;

  // ── System prompt modifiers (Pi/AgentLoop) ─────────────────────────
  /** Inject maximum-intensity directive into the system prompt */
  ultraworkEnabled?: boolean;
  /** Inject Garry Tan's AI software factory directives (tier-aware) */
  gstackEnabled?: boolean;

  // ── Browser verification (AgentLoop) ───────────────────────────────
  /** When false, browser tools are stripped from the agent's tool list */
  browserVerify?: boolean;

  // ── Mythos-specific (MythosAgentLoop) ──────────────────────────────
  /** Number of internal recurrence reasoning passes (alias for n_loops) */
  mythosLoopCount?: number;
  /** @deprecated Use mythosLoopCount instead */
  n_loops?: number;

  // ── Compaction-pinned /goal workflow (All engines) ──────────────────
  /** Active session /goal contract pinned into prompts and compactions */
  goalContract?: import('./goal-contract').GoalContract;
  /** Normalized Goal Workflow & Geometric Reasoner configuration */
  goalWorkflowConfig?: import('./goal-contract').GoalWorkflowConfig;
  /** Pre-computed deterministic workspace enrichment bundle for kickoff/research */
  goalEnrichmentBlock?: string;

  // ── Ticket system (AgentLoop internal) ─────────────────────────────
  /** Ticket ID for task completion tracking */
  ticketId?: string;

  // ── Harness-enforced Plan Mode ─────────────────────────────────────
  /** Read-only Plan Mode: deterministically blocks mutating tools in the harness */
  planMode?: boolean;

  // ── Cross-Model Autonomous Code Auditor ────────────────────────────
  /** Run a distinct-model read-only audit + remediation pass after the turn */
  autoAudit?: boolean;

  // ── Unattended / Autonomous Turn Guardrail ─────────────────────────
  /** True for autonomous runs (AutoResearch, BatchRunner, Meta-Harness): blocks shipping code. */
  unattended?: boolean;

  // ── ICM Stage-Scoped Execution ("Prevent, Don't Compress") ─────────
  /** Optional active ICM stage contract + tight context bundle + tool narrowing. */
  icmStageContext?: import('./icm-types').IcmStageRunContext;
}

// ─── Orchestrator State (for renderer) ──────────────────────────────────────

export interface OrchestratorState {
  activeEngine: OrchestratorEngine;
  activeAgent: AgentId;
  activeSession: SessionId | null;
  cwd?: string;
  compactionMode?: 'deterministic' | 'hybrid' | 'model';
  isRunning: boolean;
  currentIteration: number;
  maxIterations: number;
  loadedExtensions: ExtensionId[];
  loadedSkills: string[];
  availableModels: ModelInfo[];
  modelAssignments: ModelAssignment[];
  /** Enabled provider IDs */
  enabledProviders: string[];
  /** Per-agent model overrides (agentId -> { provider, model }) */
  agentModelOverrides: Record<string, { provider: string; model: string }>;
  /** Per-agent thinking budget overrides (agentId -> budget in tokens) */
  agentThinkingOverrides: Record<string, number>;
  /** Default provider ID */
  defaultProvider: string;
  /** Default model ID */
  defaultModel: string;
  /** Max context budget for compaction */
  maxContextBudget: number;
  /** Whether optimizations for local models are enabled */
  localModelMode: boolean;
  /** Ollama parallel inference slots */
  ollamaParallelSlots?: number;
  /** Current session context usage in tokens */
  contextUsage?: number;
  /** Resolved context limit for current model/budget */
  contextLimit?: number;
  ralphLoopEnabled?: boolean;
  ultraworkEnabled?: boolean;
  gstackEnabled?: boolean;
  useFullSystemPrompt?: boolean;
  /** OpenMythos recursion depth */
  mythosLoopCount?: number;
  kvCacheType?: string;
  dualModelEnabled?: boolean;
  tierModel1?: string;
  tierProvider1?: string;
  tierModel2?: string;
  tierProvider2?: string;
  autoApprove?: boolean;
  pathJailOverride?: boolean;
  /** Pervasive secret redaction (default true; can be toggled off for local security/RE sessions). */
  secretRedactionEnabled?: boolean;
  fallbackProviders?: Array<{ provider: ProviderId; model: string }>;
  idleCompactAfterSeconds?: number;
  /** Tool approval mode — supersedes autoApprove */
  approvalMode?: import('./providers/types').ApprovalMode;
  maxIterOverride?: number;
  agentTimeoutOverrides?: Record<string, number>;
  temperatureOverride?: number;
  maxTokensOverride?: number;
  /** Single-GPU parallel mode: load 2 models on 1 GPU via KV quant. */
  singleGpuParallelEnabled?: boolean;
  /** Max loaded models for Ollama (OLLAMA_MAX_LOADED_MODELS). Default 1. */
  ollamaMaxLoadedModels?: number;
  /** Number of GPUs detected via nvidia-smi. 0 = none/failed. */
  detectedGpuCount?: number;
  /** Mythos n_loops: number of internal recurrence reasoning passes. Default 3. */
  mythosNLoops?: number;
}

// ─── Stream Events (IPC main → renderer) ────────────────────────────────────

export interface StreamEventText {
  type: 'text';
  requestId: string;
  /** Full accumulated text (optional when delta is sent). */
  accumulated?: string;
  /** Incremental text delta (O(1) IPC payload per token). */
  delta?: string;
}

export interface StreamEventToolCallStart {
  type: 'tool_call_start';
  requestId: string;
  toolCall?: ToolCall;
  toolCallId?: string;
  toolId?: string;
}

export interface StreamEventToolCallEnd {
  type: 'tool_call_end';
  requestId: string;
  toolCallId: string;
  result: ToolResult;
}

export interface StreamEventToolCalls {
  type: 'tool_calls';
  requestId: string;
  toolCalls: ToolCallRef[];
}

export interface StreamEventAgentChange {
  type: 'agent_change';
  requestId: string;
  agentId: AgentId;
}

export interface StreamEventIteration {
  type: 'iteration';
  requestId: string;
  current: number;
  max: number;
  contextUsage?: number;
  contextLimit?: number;
}

export interface StreamEventError {
  type: 'error';
  requestId: string;
  error: string;
}

export interface StreamEventDone {
  type: 'done';
  requestId: string;
  doneReason: string;
  /** When doneReason === 'awaiting_user', the question the agent is asking the
   *  user (extracted from an <ask_user>...</ask_user> control tag). The raw tag
   *  is stripped from displayed text; this carries the clean question for the UI. */
  question?: string;
  /** Current session token usage estimate after this run */
  contextUsage?: number;
  /** Resolved context limit for the model used in this run */
  contextLimit?: number;
  /** Generation duration in milliseconds */
  durationMs?: number;
  /** Token usage from the provider (if available) */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface StreamEventCompaction {
  type: 'compaction';
  requestId: string;
  summary: string;
  contextUsage?: number;
  contextLimit?: number;
}

export interface StreamEventThinkingDelta {
  type: 'thought_delta';
  requestId: string;
  /** Accumulated thought text so far (optional when delta is sent). */
  accumulated?: string;
  /** Incremental thought delta (O(1) IPC payload per token). */
  delta?: string;
}
export interface StreamEventCustom {
  type: 'custom';
  requestId: string;
  data: Record<string, unknown>;
}

/** Lifecycle status of an agent todo-list task. `aborted` is a terminal state
 *  set when a run is stopped/errors while a task is still in_progress. */
export type TaskItemStatus = 'pending' | 'in_progress' | 'completed' | 'aborted';

export interface StreamEventTaskUpdate {
  type: 'task_update';
  sessionId?: string;
  /** Display only. Never attach provisional tasks to tickets. */
  preview?: boolean;
  requestId: string;
  /** Agent ID that created/handled these tasks */
  agentId?: string;
  /** Model name used when these tasks were created/updated */
  model?: string;
  tasks: Array<{ id: string; content: string; status: TaskItemStatus; priority?: 'high' | 'medium' | 'low' }>;
}

export interface StreamEventRunStart {
  type: 'run_start';
  requestId: string;
  agentId?: string;
  model?: string;
  contextUsage?: number;
  contextLimit?: number;
}

export interface StreamEventToolResult {
  type: 'tool_result';
  requestId: string;
  toolCallId: string;
  output: string;
  error?: string;
}

export interface StreamEventThoughts {
  type: 'thoughts';
  requestId: string;
  thoughts: string;
}

export interface StreamEventModelChange {
  type: 'model_change';
  requestId: string;
  model: string;
  provider?: string;
  previousModel?: string;
}

export interface StreamEventCitations {
  type: 'citations';
  requestId: string;
  citations: import('./providers/types').CitationRef[];
}

export interface StreamEventAuditReport {
  type: 'audit_report';
  requestId: string;
  report: AuditSummaryReport;
}

export interface StreamEventCacheClock {
  type: 'cache_clock';
  requestId: string;
  sessionId: string;
  status: 'warm' | 'cold' | 'local_kv' | 'unknown';
  providerId: ProviderId | null;
  model: string | null;
  expiresAt: number | null;
  remainingMs: number;
  cacheReadTokens: number;
}

export interface StreamEventProviderFallback {
  type: 'provider_fallback';
  requestId: string;
  fromProvider: ProviderId;
  fromModel: string;
  toProvider: ProviderId;
  toModel: string;
  reason: string;
  keyRotated: boolean;
}

export interface StreamEventGoalUpdate {
  type: 'goal_update';
  requestId: string;
  contract: import('./goal-contract').GoalContract | null;
  verdict?: import('./goal-contract').GeometricReasonerVerdict;
}

export type OrchestratorStreamEvent =
  | StreamEventRunStart
  | StreamEventText
  | StreamEventThinkingDelta
  | StreamEventToolCallStart
  | StreamEventToolCallEnd
  | StreamEventToolCalls
  | StreamEventAgentChange
  | StreamEventModelChange
  | StreamEventIteration
  | StreamEventError
  | StreamEventDone
  | StreamEventCompaction
  | StreamEventCustom
  | StreamEventTaskUpdate
  | StreamEventToolResult
  | StreamEventThoughts
  | StreamEventCitations
  | StreamEventAuditReport
  | StreamEventCacheClock
  | StreamEventProviderFallback
  | StreamEventGoalUpdate;

// ─── Benchmark Types ────────────────────────────────────────────────────────

export type BenchmarkCategory =
  | 'code_generation'
  | 'bug_fixing'
  | 'tool_use'
  | 'instruction_following'
  | 'code_explanation'
  | 'security_reasoning';

export const BENCHMARK_CATEGORY_LABELS: Record<BenchmarkCategory, string> = {
  code_generation: 'Code Generation',
  bug_fixing: 'Bug Fixing',
  tool_use: 'Tool Use',
  instruction_following: 'Instruction Following',
  code_explanation: 'Code Explanation',
  security_reasoning: 'Security Reasoning',
};

export const BENCHMARK_CATEGORY_WEIGHTS: Record<BenchmarkCategory, number> = {
  code_generation: 0.25,
  bug_fixing: 0.20,
  tool_use: 0.20,
  instruction_following: 0.15,
  code_explanation: 0.10,
  security_reasoning: 0.10,
};

export interface BenchmarkScorerExactMatch {
  type: 'exact_match';
  expected: string;
  caseSensitive: boolean;
}

export interface BenchmarkScorerContainsKeywords {
  type: 'contains_keywords';
  keywords: string[];
  minMatches: number;
}

export interface BenchmarkScorerJsonFields {
  type: 'json_fields';
  expectedFields: Record<string, unknown>;
  fieldWeights: Record<string, number>;
}

export interface BenchmarkConstraint {
  id: string;
  description: string;
  type: 'max_lines' | 'contains_keyword' | 'no_keyword' | 'regex_match' | 'json_parseable' | 'function_name';
  value?: string | number;
  pattern?: string;
}

export interface BenchmarkScorerConstraintCheck {
  type: 'constraint_check';
  constraints: BenchmarkConstraint[];
}

export interface BenchmarkScorerComposite {
  type: 'composite';
  scorers: BenchmarkScorer[];
  weights: number[];
}

export interface BenchmarkScorerCodeExecution {
  type: 'code_execution';
  /** Code template to execute — {{response}} is replaced with the model's output */
  codeTemplate: string;
  /** Expected stdout output (exact match or regex) */
  expectedOutput: string;
  /** Whether expectedOutput is a regex pattern */
  isRegex?: boolean;
  /** Language: 'javascript' or 'python' */
  language: 'javascript' | 'python';
  /** Timeout in ms (default: 10000) */
  timeoutMs?: number;
}

export type BenchmarkScorer =
  | BenchmarkScorerExactMatch
  | BenchmarkScorerContainsKeywords
  | BenchmarkScorerJsonFields
  | BenchmarkScorerConstraintCheck
  | BenchmarkScorerComposite
  | BenchmarkScorerCodeExecution;

export interface BenchmarkTask {
  id: string;
  category: BenchmarkCategory;
  name: string;
  description: string;
  prompt: string;
  timeoutMs: number;
  scorer: BenchmarkScorer;
}

export interface BenchmarkMetrics {
  ttftMs: number;
  totalLatencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
}

export interface BenchmarkTaskResult {
  taskId: string;
  category: BenchmarkCategory;
  modelId: string;
  provider: string;
  response: string;
  score: number;
  maxScore: number;
  scoreDetails: Record<string, unknown>;
  metrics: BenchmarkMetrics;
  error?: string;
  /** Original task prompt — populated for training data export */
  prompt?: string;
}

export interface BenchmarkModelResult {
  modelId: string;
  provider: string;
  displayName: string;
  isLocal: boolean;
  overallScore: number;
  categoryScores: Record<string, number>;
  avgTtftMs: number;
  avgTokensPerSecond: number;
  totalLatencyMs: number;
  estimatedTotalCostUsd: number | null;
  taskResults: BenchmarkTaskResult[];
  completedAt: string;
}

export interface BenchmarkRun {
  id: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  modelResults: BenchmarkModelResult[];
  warmup: boolean;
  useVibePreamble: boolean;
  error?: string;
}

export interface BenchmarkProgress {
  runId: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  currentModel: string;
  currentTask: string;
  completedTasks: number;
  totalTasks: number;
  completedModels: number;
  totalModels: number;
  isWarming?: boolean;
}

// ─── Calibration Types (RC4-3) ───────────────────────────────────────────────

/** Calibration status for UI display */
export type CalibrationStatus = 'none' | 'fresh' | 'stale' | 'loading';

/** Per-phase model recommendation from benchmark calibration */
export interface PhaseCalibration {
  phase: ExecutionPhase;
  recommendedModel: string;
  recommendedProvider: string;
  score: number;
  benchmarkSuite: string;
  calibratedAt: string;
}

/** Full calibration data stored in routing-calibration.json */
export interface RoutingCalibrationData {
  version: number;
  timestamp: string;
  mojoDojoVersion: string;
  benchmarkSuite: string;
  phaseCalibrations: PhaseCalibration[];
  modelScores: Record<string, {
    overallScore: number;
    suggestedRole: string;
    calibratedAt: string;
  }>;
}

/** Staleness threshold for calibration data (24 hours in ms) */
export const CALIBRATION_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
// ─── Security Types (HOG & Athena Integration) ─────────────────────────────

export interface AttackPathNode {
  id: string;
  type: 'host' | 'vulnerability' | 'credential' | 'action';
  label: string;
  metadata: Record<string, unknown>;
  severity?: 'low' | 'medium' | 'high' | 'critical';
}

export interface AttackPathEdge {
  from: string;
  to: string;
  label: string;
  type: 'exploits' | 'leads_to' | 'uses' | 'reveals';
}

export interface AttackPathGraph {
  nodes: AttackPathNode[];
  edges: AttackPathEdge[];
  summary: string;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
}

export interface ExploitGuidance {
  cveId: string;
  vulnerabilityName: string;
  impact: string;
  reproductionSteps: string[];
  exploitCommands: string[];
  remediation: string;
  metasploitModule?: string;
}

export interface AthenaFragment {
  id: string;
  title: string;
  content: string;
  sourceUrl: string;
  tags: string[];
  category: 'code_snippet' | 'command' | 'payload' | 'technique' | 'lotl_usage';
  metadata: {
    author?: string;
    lastUpdated?: string;
    language?: string;
  };
}

// ─── ATLAS & Mastery ─────────────────────────────────────────────────────────

export interface AtlasTechnique {
  id: string;
  name: string;
  description?: string;
  subTechniques?: AtlasTechnique[];
}

export interface AtlasTactic {
  id: string;
  name: string;
  techniques: AtlasTechnique[];
}

export interface RedTeamPayload {
  id: string;
  category: string;
  subcategory?: string;
  technique: string;
  payload: string;
  targetModels?: string[];
  successRate?: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  owaspCategory?: string;
  notes?: string;
}

export interface EvasionMutation {
  originalTechnique: string;
  mutatedTechnique: string;
  defenseBypassed: string;
  confidenceScore: number;
}
