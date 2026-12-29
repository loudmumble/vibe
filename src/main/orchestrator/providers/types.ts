/**
 * Provider Abstraction Types — unified interfaces for multi-provider AI support.
 *
 * All providers (Ollama, Anthropic, OpenAI, Google/Antigravity, OpenRouter)
 * implement the AIProvider interface. Streaming output is normalized to
 * ProviderStreamChunk so the agent loop doesn't need provider-specific logic.
 *
 * Tool definitions use a unified format (OpenAI/Ollama-compatible JSON Schema).
 * Each provider translates to its native format internally.
 */

// ─── Provider Identity ──────────────────────────────────────────────────────

export type ProviderId =
  | 'ollama'
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'openrouter'
  | 'llamacpp'
  | 'local_endpoint';

export const ALL_PROVIDER_IDS: readonly ProviderId[] = [
  'ollama', 'anthropic', 'openai', 'google', 'openrouter', 'llamacpp', 'local_endpoint',
] as const;

export const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  ollama: 'Ollama (Local)',
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (GPT)',
  google: 'Google (Gemini / Antigravity)',
  openrouter: 'OpenRouter (Multi-Model)',
  llamacpp: 'llama.cpp (Local)',
  local_endpoint: 'Local Endpoints (Multi-Device)',
};

// ─── Named Multi-Device Local Endpoints ─────────────────────────────────────

export type LocalEndpointProtocol = 'llamacpp' | 'ollama';

export interface LocalEndpointConfig {
  /** Stable unique identifier (lowercase slug, e.g. "mac-studio", "gpu-rig-2") */
  id: string;

  /** Human-friendly label shown in model pickers (e.g. "Mac Studio M4", "RTX 5090 Box") */
  name: string;

  /** Wire protocol: 'llamacpp' (llama-server / OpenAI-compatible) or 'ollama' */
  protocol: LocalEndpointProtocol;

  /** Server base URL (e.g. "http://192.168.1.50:9931" or "http://127.0.0.1:8081") */
  baseUrl: string;

  /** Optional API key / Bearer token */
  apiKey?: string;

  /** Whether this endpoint is active */
  enabled: boolean;

  /** Optional context window override in tokens */
  contextSize?: number;

  /** Optional default model ID on this endpoint */
  defaultModel?: string;
}

// ─── Provider Configuration ─────────────────────────────────────────────────

export interface ProviderConfig {
  id: ProviderId;
  enabled: boolean;

  /** Provider API key, optional for local servers. */
  apiKey?: string;

  /** Optional additional API keys for automatic short-cooldown rotation on 429/auth errors */
  apiKeys?: string[];

  /** Base URL override (Ollama URL, OpenRouter base, etc.) */
  baseUrl?: string;

  /** Google Antigravity OAuth state */
  google?: GoogleProviderConfig;

  /** llama.cpp specific configuration */
  llamacpp?: LlamaCppConfig;

  /** Additional named local endpoints (stored on providers.local_endpoint) */
  localEndpoints?: LocalEndpointConfig[];
}

export interface GoogleProviderConfig {
  /** Stored OAuth accounts (multi-account rotation) */
  accounts: GoogleOAuthAccount[];

  /** Which endpoint style to use */
  endpointStyle: 'antigravity' | 'gemini-cli';

  /** Optional endpoint override URL */
  endpointOverride?: string;

  /** Whether to use Antigravity (free tier) or standard Gemini API key */
  useAntigravity: boolean;

  /** Standard Gemini API key (when not using Antigravity OAuth) */
  geminiApiKey?: string;
}

export type LlamaCppTier = 'tier1' | 'tier2' | 'tier3';

export interface LlamaCppConfig {
  /** Mode: 'binary' (local subprocess) or 'server' (remote HTTP) */
  mode?: 'binary' | 'server';

  /** Path to llama.cpp binary (e.g., /usr/local/bin/llama-cli) */
  binaryPath: string;

  /** Base URL for remote llama.cpp server (e.g., http://192.168.1.100:11435) */
  baseUrl?: string;

  /** Additional arguments to pass to llama.cpp */
  args: string[];

  /** Working directory for llama.cpp execution */
  cwd?: string;

  /** Custom models directory to scan for GGUF files */
  modelsDir?: string;

  /** Default context size in tokens */
  contextSize?: number;

  /** Default model to use */
  defaultModel?: string;

  /** Enable Flash Attention (default: true) */
  flashAttention?: boolean;

  /** KV cache quantization (q8_0, q4_0, q4_1, etc.) - default: none (f16) */
  kvCacheType?: string;

  /** Number of parallel slots for multi-model loading */
  parallelSlots?: number;

  /** ========== 3-TIER MODEL SUPPORT ========== */

  /** Tier 1 (small/fast) model for quick tasks - e.g., 3B-7B models */
  tier1Model?: string;

  /** Tier 2 (medium) model for coding tasks - e.g., 9B-14B models */
  tier2Model?: string;

  /** Tier 3 (large/reasoning) model for complex tasks - e.g., 14B-35B+ models */
  tier3Model?: string;

  /** Enable automatic tier routing (tier1 → tier2 → tier3 based on complexity) */
  tierRoutingEnabled?: boolean;

  /**
   * When true, local EmbeddingService does NOT inherit this llama.cpp chat endpoint
   * (e.g., when chat points at a remote Google Colab GPU) and uses `embeddingBaseUrl`
   * / `embeddingApiKey` instead across restarts and ordinary settings saves.
   */
  embeddingDecoupled?: boolean;

  /** Separate llama.cpp server URL used for embeddings when `embeddingDecoupled` is true. */
  embeddingBaseUrl?: string;

  /** Separate llama.cpp API key used for embeddings when `embeddingDecoupled` is true. */
  embeddingApiKey?: string;
}

export interface GoogleOAuthAccount {
  /** User's email (display only) */
  email: string;

  /** OAuth refresh token */
  refreshToken: string;

  /** Google Cloud project ID for Antigravity */
  projectId: string;

  /** Managed project ID (if applicable) */
  managedProjectId?: string;

  /** Cached access token */
  accessToken?: string;

  /** Access token expiry (epoch ms) */
  tokenExpiresAt?: number;

  /** Rate limit state per model family */
  rateLimits: Record<string, RateLimitState>;

  /** Whether this account is healthy (not revoked/expired) */
  healthy: boolean;
}

export interface RateLimitState {
  /** Timestamp when rate limit backoff expires (epoch ms) */
  backoffUntil: number;

  /** Number of consecutive rate limit hits */
  consecutiveHits: number;

  /** Last rate limit reason */
  lastReason?: RateLimitReason;
}

export type RateLimitReason =
  | 'RATE_LIMIT_EXCEEDED'
  | 'QUOTA_EXHAUSTED'
  | 'MODEL_CAPACITY_EXHAUSTED'
  | 'SERVER_ERROR'
  | 'UNKNOWN';

/**
 * Tool approval mode for agent tool call gating.
 *  - 'autoApproveAll'        — execute all tools without any confirmation (full YOLO)
 *  - 'destructiveReqConfirm' — only destructive tools (bash, write_file) require confirmation
 *  - 'allReqApproval'        — every tool call requires explicit user confirmation
 */
export type ApprovalMode = 'autoApproveAll' | 'destructiveReqConfirm' | 'allReqApproval';

export type CompactionMode = 'deterministic' | 'hybrid' | 'model';

export const DESTRUCTIVE_TOOLS = new Set([
  'bash', 'write_file', 'edit_file', 'git_commit', 'git_stage', 'email_send', 'calendar_create', 'calendar_delete',
  'autoresearch_start', 'autoresearch_stop', 'autoresearch_program_write',
  'library_add_page', 'library_add_wikipedia', 'library_add_file',
  'benchmark_run', 'benchmark_stop', 'benchmark_generate_tasks',
  'mojodojo_evaluate',
]);

// ─── All-Provider Settings (persisted in config) ────────────────────────────

export interface ProviderSettings {
  providers: Record<ProviderId, ProviderConfig>;

  /** Per-agent model override: agentId → { provider, model } */
  agentModelOverrides: Record<string, AgentModelOverride>;

  /** Default provider when no override is set */
  defaultProvider: ProviderId;

  /** Default model on the default provider */
  defaultModel: string;

  /** Per-agent thinking budget override: agentId → budget in tokens (0 = disabled) */
  agentThinkingOverrides: Record<string, number>;

  /** Default reasoning effort for thinking models: o3, o4-mini ('low' | 'medium' | 'high') */
  defaultReasoningEffort: 'low' | 'medium' | 'high';

  /** llama-server: reasoning format for thinking output ('none' = inline, 'separate' = extracted, 'auto' = default) */
  reasoningFormat?: 'none' | 'separate' | 'auto';

  /** llama-server: pre-fill KV cache after response for faster next turn */
  prefillKvCache?: boolean;

  /** llama-server: strip thinking from message history before sending */
  stripThinkingFromHistory?: boolean;

  /** Ollama parallel inference slot count (OLLAMA_NUM_PARALLEL). Default 1 */
  ollamaParallelSlots: number;

  /** Maximum context characters for compaction (min of model limit and user budget) */
  maxContextBudget: number;

  /** Whether local model optimizations are enabled */
  localModelMode: boolean;

  /** GPU Pool: route requests across multiple Ollama instances (home lab load balancing) */
  gpuPool?: {
    enabled: boolean;
    endpoints: Array<{ name: string; url: string; enabled: boolean }>;
  };

  /**
   * KV cache quantization preference for local Ollama inference.
   * This is a server-level setting (env var OLLAMA_KV_CACHE_TYPE), not per-request.
   * Tracked here so the UI can show the correct env var command.
   * Default: 'f16' (no quantization).
   */
  kvCacheType?: KvCacheType;

  /** Single-GPU parallel mode — load 2 models on 1 GPU via KV quant. */
  singleGpuParallelEnabled?: boolean;

  /** Max loaded models for Ollama (OLLAMA_MAX_LOADED_MODELS). Default 1. */
  ollamaMaxLoadedModels?: number;

  /** Whether dual-model tier routing is enabled globally. Default: false. */
  dualModelEnabled?: boolean;

  /** Tier 1 model override (high-capability model for planning/review phases). */
  tierModel1?: string;

  /** Tier 1 provider override. */
  tierProvider1?: ProviderId;

  /** Tier 2 model override (fast model for build/execute phases). */
  tierModel2?: string;

  /** Tier 2 provider override. */
  tierProvider2?: ProviderId;

  /** Ralph-loop auto-continue mode. Default: false. */
  ralphLoopEnabled?: boolean;

  /**
   * Context compaction strategy:
   *  - 'deterministic' — harness-only (Layer 1 observation masking + cache-aware micro-compaction, zero LLM summarization calls)
   *  - 'hybrid'        — deterministic Layer 1 first, automatic Layer 2 LLM summarization only if needed (default)
   *  - 'model'         — model self-compaction via the `compact_context` tool (harness stays hands-off until >= 90% hard safety guard)
   */
  compactionMode?: CompactionMode;

  /** Browser-verify: when false, browser tools are stripped from agent tool lists. Default: false. */
  browserVerifyEnabled?: boolean;

  /** Ultrawork maximum-intensity directive injection. Default: false. */
  ultraworkEnabled?: boolean;

  /** gstack Garry Tan AI factory directives. Default: false. */
  gstackEnabled?: boolean;

  /** Use full verbose system prompt, overriding auto-detection. Auto-detection uses condensed prompts when contextLength < 100K. */
  useFullSystemPrompt?: boolean;

  /** OpenMythos recursion depth (n_loops). Default: 5. */
  mythosLoopCount?: number;

  /** Per-agent timeout overrides in ms. Keys are AgentId strings. */
  agentTimeoutOverrides?: Record<string, number>;

  /**
   * Tool approval mode. Controls how tool calls are gated for user confirmation.
   *  - 'autoApproveAll'       — execute every tool without confirmation (full YOLO)
   *  - 'destructiveReqConfirm' — only destructive tools (bash, write_file) require confirmation (default)
   *  - 'allReqApproval'       — every tool call requires explicit user confirmation
   * Replaces the old boolean `autoApprove`.
   */
  approvalMode?: ApprovalMode;

  /**
   * Path jail override — disable working directory restrictions on file tools.
   * WARNING: Security risk — allows agents to read/write files outside the project directory.
   * Only enable for trusted environments. Default: false (path jail enforced).
   */
  pathJailOverride?: boolean;

  /**
   * Pervasive secret redaction across tool outputs, spill files, reasoning traces,
   * approval previews, and exports. Default: true. Can be toggled off for local
   * security/RE workflows where raw token/key inspection is intentional.
   */
  secretRedactionEnabled?: boolean;

  /** Ordered fallback provider/model chain tried automatically on 429/auth/transient errors. */
  fallbackProviders?: Array<{ provider: ProviderId; model: string }>;

  /** Opt-in idle cold-cache compaction delay in seconds (0 = disabled, default: 0). */
  idleCompactAfterSeconds?: number;

  /**
   * Opt-in background Meta-Harness optimization triggered by PassiveOptimizer after
   * accumulating execution traces. Default: false (Meta-Harness runs only when the
   * user starts it explicitly).
   */
  passiveOptimizationEnabled?: boolean;

  /**
   * Opt-in background LLM-assisted memory extraction after assistant responses.
   * Default: false (fast local heuristic extraction still runs with zero LLM calls).
   */
  llmMemoryExtractionEnabled?: boolean;

  /** @deprecated Use approvalMode instead. Retained for backwards-compatibility on settings load. */
  autoApprove?: boolean;

  /** Custom max iterations override (0 = unlimited, undefined = use agent default). */
  maxIterOverride?: number;

  /**
   * Schema version for maxIterOverride semantics:
   *  - absent / 1 (legacy): 0 meant "use agent default"
   *  - 2 (current): 0 means "unlimited", undefined means "use agent default"
   */
  maxIterOverrideVersion?: number;

  /** Hard per-session USD spend cap (0 or undefined = unlimited) (D-13). */
  maxSessionSpendUsd?: number;

  /** Global temperature override for orchestrator agents. undefined = use agent default. */
  temperatureOverride?: number;

  /** Global maxTokens override for orchestrator agents. undefined = use agent default. */
  maxTokensOverride?: number;

  /** Mythos n_loops: number of internal recurrence reasoning passes per turn. Range 2-10. Default 3. */
  mythosNLoops?: number;

  /** Retry on provider errors — OFF by default. When enabled, retries transient failures up to maxRetryAttempts. */
  retryEnabled?: boolean;

  /** Maximum retry attempts for transient provider errors (HTTP 500, 503, fetch failed). Default: 3. */
  maxRetryAttempts?: number;

  /** Delay between retry attempts in ms. Default: 3000. */
  retryDelayMs?: number;

  /**
   * Graphify knowledge graph extraction backend.
   * - 'ollama': use local Ollama for semantic extraction (fully offline)
   * - 'openai': use OpenAI API for semantic extraction
   * - 'anthropic': use Anthropic API for semantic extraction
   * - 'none': code-only extraction via tree-sitter (no semantic analysis)
   * Default: 'ollama'
   */
  graphifyBackend?: 'ollama' | 'openai' | 'anthropic' | 'none';
}

export interface AgentModelOverride {
  provider: ProviderId;
  model: string;
}

// ─── Provider Model Info ────────────────────────────────────────────────────

export interface ProviderModelInfo {
  /** Model ID as sent to the API (e.g. "qwen3.5:35b", "claude-sonnet-4-20250514") */
  id: string;

  /** Human-friendly display name */
  displayName: string;

  /** Which provider serves this model */
  provider: ProviderId;

  /** Whether this model supports tool/function calling */
  supportsTools: boolean;

  /** Whether this model supports thinking/reasoning mode */
  supportsThinking: boolean;

  /** Whether this model supports vision/multimodal image input */
  supportsVision?: boolean;

  /** Context window size in tokens */
  contextLength: number;

  /** Model family (for grouping in UI) */
  family: string;

  /** Whether the model is free (OpenRouter free models, Antigravity) */
  isFree: boolean;

  /** Additional metadata (parameter size, quantization, etc.) */
  metadata: Record<string, string>;

  /** Named local endpoint ID when served by the `local_endpoint` provider */
  endpointId?: string;

  /** Named local endpoint display label when served by the `local_endpoint` provider */
  endpointName?: string;
}

// ─── Unified Tool Definition ────────────────────────────────────────────────

/**
 * Canonical tool definition format. Matches OpenAI/Ollama function calling spec.
 * Each provider translates this to its native format in formatToolsForProvider().
 */
export interface UnifiedToolDef {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required: string[];
}

export interface JsonSchemaProperty {
  type: string;
  description: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

// ─── Provider Messages (unified input) ──────────────────────────────────────

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'document'; name: string; source: { type: 'base64'; media_type: 'application/pdf'; data: string } }
  | { type: 'media'; name: string; source: { type: 'base64' | 'file_uri'; media_type: string; data: string } };

export interface CitationRef {
  title: string;
  url: string;
  snippet?: string;
}

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;

  /** Multimodal content parts. When present alongside text content, providers
   *  convert these to their native format. Falls back to `content` for text-only models. */
  contentParts?: ContentPart[];

  /** Tool calls made by assistant (for multi-turn tool use) */
  toolCalls?: ProviderToolCall[];

  /** Tool result: which tool call this result responds to */
  toolCallId?: string;

  /** Tool result: name of the tool that was called */
  toolName?: string;

  /** Thinking/reasoning content from the model (for reasoning models) */
  thinking?: string;
}

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

// ─── Provider Request ───────────────────────────────────────────────────────

/** KV cache quantization type for local inference (Ollama/llama.cpp). */
export type KvCacheType = 'f16' | 'q8_0' | 'q4_0';

export interface ProviderRequest {
  model: string;
  messages: ProviderMessage[];
  tools?: UnifiedToolDef[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  signal?: AbortSignal;

  /** Enable thinking/reasoning mode (for models that support it) */
  enableThinking?: boolean;

  /** Thinking budget in tokens (for models that support it) */
  thinkingBudget?: number;

  /** Reasoning effort for thinking models ('low' | 'medium' | 'high') — o3, o4-mini, etc. */
  reasoningEffort?: 'low' | 'medium' | 'high';

  /** llama-server: reasoning_format for thinking output ('none' = inline, 'separate' = extracted field) */
  reasoningFormat?: 'none' | 'separate' | 'auto';

  /** llama-server: pre-fill KV cache after response for faster next turn */
  prefillKvCache?: boolean;

  /** llama-server: strip thinking from message history before sending */
  stripThinkingFromHistory?: boolean;

  /** Context window size in tokens — passed as num_ctx to Ollama */
  contextLength?: number;

  /** Ollama structured output: 'json' for loose JSON, or a JSON Schema object for constrained generation */
  format?: 'json' | Record<string, unknown>;

  /** Enable provider prompt caching (e.g. Anthropic cache_control breakpoints). Defaults to true when omitted. */
  enablePromptCaching?: boolean;

  /** Enable provider-native web search grounding when supported. */
  enableWebSearch?: boolean;

  /** Previous response ID for multi-turn chaining on stateful APIs (e.g. OpenAI Responses API). */
  previousResponseId?: string;

}

// ─── Provider Stream Chunks (unified output) ────────────────────────────────

/**
 * Normalized streaming output. All providers translate their native streaming
 * format into these chunks so the agent loop has a single code path.
 */
export type ProviderStreamChunk =
  | ProviderTextChunk
  | ProviderToolCallsChunk
  | ProviderThinkingChunk
  | ProviderCitationsChunk
  | ProviderDoneChunk
  | ProviderErrorChunk;

export interface ProviderTextChunk {
  type: 'text';
  /** The incremental text delta (NOT accumulated) */
  text: string;
}

export interface ProviderToolCallsChunk {
  type: 'tool_calls';
  toolCalls: ProviderToolCall[];
}

export interface ProviderThinkingChunk {
  type: 'thinking';
  text: string;
}

export interface ProviderCitationsChunk {
  type: 'citations';
  citations: CitationRef[];
}

export interface ProviderDoneChunk {
  type: 'done';
  doneReason: string;

  /** Token usage stats (if provider reports them) */
  usage?: TokenUsage;

  /** Provider response ID for stateful continuation (e.g. OpenAI Responses API). */
  responseId?: string;
}

export interface ProviderErrorChunk {
  type: 'error';
  error: string;
  statusCode?: number;

  /** Whether this is a rate limit error (triggers backoff) */
  isRateLimit?: boolean;
  rateLimitReason?: RateLimitReason;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** Prompt evaluation (prefill / read) speed in tokens/sec reported by the server. */
  promptTokensPerSecond?: number;
  /** Completion (decode / write) speed in tokens/sec reported by the server. */
  completionTokensPerSecond?: number;
}

// ─── Provider Interface ─────────────────────────────────────────────────────

/**
 * Core interface that all providers implement. Handles:
 * - Configuration and lifecycle
 * - Model discovery
 * - Chat completion streaming
 * - Tool format translation
 */
export interface AIProvider {
  readonly id: ProviderId;
  readonly displayName: string;

  /** Whether this provider is currently configured and ready to use */
  isConfigured(): boolean;

  /** Initialize/re-initialize the provider with new config */
  configure(config: ProviderConfig): void;

  /** Clean up resources (cancel pending requests, close connections) */
  dispose(): void;

  /**
   * Discover available models from this provider.
   * For Ollama: probes /api/tags + /api/show
   * For cloud providers: returns a curated list (some probe the API)
   */
  listModels(): Promise<ProviderModelInfo[]>;

  /**
   * Stream a chat completion. Yields normalized ProviderStreamChunks.
   * The agent loop accumulates text and detects tool calls uniformly.
   *
   * @param request - Unified request with messages, tools, and options
   * @yields ProviderStreamChunk - Text deltas, tool calls, thinking, done, or error
   */
  stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk>;

  /**
   * Translate unified tool definitions to this provider's native format.
   * Used by the agent loop to inspect what will be sent (logging/debug).
   *
   * @param tools - Canonical tool definitions
   * @returns Provider-specific tool format (opaque to caller)
   */
  formatToolsForProvider(tools: UnifiedToolDef[]): unknown;
}

// ─── Google OAuth Types ─────────────────────────────────────────────────────

export interface GoogleOAuthAuthorization {
  /** Authorization URL to open in browser */
  authUrl: string;

  /** PKCE code verifier (stored for token exchange) */
  codeVerifier: string;

  /** State parameter (includes verifier + project ID) */
  state: string;
}

export interface GoogleOAuthTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
}

export interface GoogleUserInfo {
  email: string;
  name?: string;
  picture?: string;
}

// ─── Rate Limit / Backoff Constants ─────────────────────────────────────────

/** Backoff durations for quota exhaustion (escalating) */
export const QUOTA_EXHAUSTED_BACKOFFS = [60_000, 300_000, 1_800_000, 7_200_000] as const;

/** Backoff for per-minute rate limit exceeded */
export const RATE_LIMIT_EXCEEDED_BACKOFF = 30_000;

/** Backoff for model capacity exhausted (+ jitter) */
export const MODEL_CAPACITY_EXHAUSTED_BASE_BACKOFF = 45_000;

/** Backoff for server errors (500) */
export const SERVER_ERROR_BACKOFF = 20_000;

// ─── Google Antigravity Constants ───────────────────────────────────────────

/** Google OAuth client ID for Antigravity (Cloud Code Assist) */
export const ANTIGRAVITY_CLIENT_ID = process.env.ANTIGRAVITY_CLIENT_ID ??
  'YOUR_GOOGLE_OAUTH_CLIENT_ID';

/** Google OAuth client secret for Antigravity */
export const ANTIGRAVITY_CLIENT_SECRET = process.env.ANTIGRAVITY_CLIENT_SECRET ??
  'YOUR_GOOGLE_OAUTH_CLIENT_SECRET';

/** Local redirect URI for OAuth callback */
export const ANTIGRAVITY_REDIRECT_URI = 'http://localhost:51121/oauth-callback';

/** OAuth scopes required for Antigravity access */
export const ANTIGRAVITY_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
] as const;

/** Antigravity API endpoints (daily sandbox) */
export const ANTIGRAVITY_ENDPOINT_DAILY =
  'https://daily-cloudcode-pa.sandbox.googleapis.com';
export const ANTIGRAVITY_ENDPOINT_AUTOPUSH =
  'https://autopush-cloudcode-pa.sandbox.googleapis.com';
export const ANTIGRAVITY_ENDPOINT_PROD =
  'https://cloudcode-pa.googleapis.com';

/** Primary Antigravity endpoint */
export const ANTIGRAVITY_ENDPOINT = ANTIGRAVITY_ENDPOINT_DAILY;

/** Gemini CLI endpoint (production) */
export const GEMINI_CLI_ENDPOINT = ANTIGRAVITY_ENDPOINT_PROD;

/** Google OAuth URLs */
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';

// ─── Provider API Endpoints ─────────────────────────────────────────────────

export const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_API_VERSION = '2023-06-01';

// Accept a server root, versioned API base, or an existing full operation URL.
export function providerEndpoint(input: string | undefined, fallback: string, operation: string): string {
  const base = input?.trim().replace(/\/+$/, '');
  if (!base) return fallback;
  if (base.endsWith('/' + operation) || base.endsWith('/responses')) return base;
  let path: string;
  try { path = new URL(base).pathname; }
  catch { return base; } // An invalid override must not fall back to a public service.
  if (path === '/' || path === '/api') return base + '/v1/' + operation;
  return /\/v[0-9]+$/.test(path) ? base + '/' + operation : base;
}

export const OPENAI_API_URL = 'https://api.openai.com/v1/chat/completions';

export const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

const FALLBACK_OLLAMA_URL = 'http://localhost:11434';
const OLLAMA_DEFAULT_PORT = '11434';

/**
 * Turn whatever the user typed for an Ollama endpoint into a base URL that
 * fetch() accepts. Accepts a bare host ("192.168.1.20"), host:port
 * ("127.0.0.1:11434", "0.0.0.0:11434", "[::1]:11434"), a domain
 * ("ollama.lan"), or a full URL with scheme and optional path
 * ("https://ollama.example.com/proxy").
 *
 * Rules:
 *  - no scheme  → http:// is assumed, and port 11434 is added if none was given
 *  - scheme set → used as typed (an https reverse proxy keeps its own port)
 *  - trailing slashes and a trailing "/api" are dropped (callers append /api/...)
 *
 * Returns null when the input is empty or cannot be parsed as a host.
 */
export function normalizeOllamaEndpoint(input: string | null | undefined): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const candidate = hasScheme ? raw : 'http://' + raw;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch (_e: unknown) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;

  if (!hasScheme && !parsed.port) parsed.port = OLLAMA_DEFAULT_PORT;

  const pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/api$/i, '');
  const auth = parsed.username
    ? parsed.username + (parsed.password ? ':' + parsed.password : '') + '@'
    : '';
  return parsed.protocol + '//' + auth + parsed.host + pathname;
}

/**
 * True when an endpoint points at this machine (loopback, or the unspecified
 * address a server binds to). Decides whether local hardware probes such as
 * nvidia-smi describe the inference host at all.
 */
export function isLoopbackEndpoint(url: string | null | undefined): boolean {
  const normalized = normalizeOllamaEndpoint(url);
  if (!normalized) return false;
  let hostname: string;
  try {
    hostname = new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch (_e: unknown) {
    return false;
  }
  return hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(hostname) ||
    hostname === '0.0.0.0' || hostname === '::1' || hostname === '::';
}

// OLLAMA_HOST is usually set without a scheme (e.g. "0.0.0.0:11434"), so it
// has to go through the same normalisation as a hand-typed endpoint.
export const DEFAULT_OLLAMA_URL =
  normalizeOllamaEndpoint(process.env.OLLAMA_HOST) ?? FALLBACK_OLLAMA_URL;

// ─── llama.cpp server endpoint ──────────────────────────────────────────────

/** Where a llama-server is assumed to listen when nothing is configured. */
export const DEFAULT_LLAMACPP_URL = 'http://localhost:11435';

/**
 * Turn what a user typed for a llama.cpp server — a bare host, `host:port`, or a
 * full URL — into a base URL with no trailing slash. A trailing `/v1` is dropped
 * because callers append the full API path themselves. Returns null for input
 * that cannot be a server address.
 */
export function normalizeLlamaCppUrl(input: string | null | undefined): string | null {
  const trimmed = (input ?? '').trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'http://' + trimmed;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch (_e: unknown) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const pathPrefix = parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return parsed.protocol + '//' + parsed.host + pathPrefix;
}

/**
 * Request headers for a llama.cpp server. A server started with `--api-key`
 * answers 401 to every request that lacks the key, including model discovery,
 * so every call site must build its headers through this.
 */
export function llamaCppAuthHeaders(
  apiKey: string | null | undefined,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const key = (apiKey ?? '').trim();
  if (key) headers['Authorization'] = 'Bearer ' + key;
  return headers;
}

/** A llama.cpp server as the rest of the app should address it. */
export interface LlamaCppServer {
  baseUrl: string;
  apiKey: string;
}

/**
 * Resolve the llama.cpp server from its provider config. The URL lives in two
 * places for historical reasons — `llamacpp.baseUrl` (what the settings UI
 * writes) and the outer `baseUrl` — and the nested one wins, matching
 * LlamaCppProvider. The key is the provider's `apiKey`.
 */
export function resolveLlamaCppServer(config: ProviderConfig | null | undefined): LlamaCppServer {
  return {
    baseUrl: normalizeLlamaCppUrl(config?.llamacpp?.baseUrl) ?? normalizeLlamaCppUrl(config?.baseUrl) ?? DEFAULT_LLAMACPP_URL,
    apiKey: (config?.apiKey ?? '').trim(),
  };
}

/**
 * Resolve the llama.cpp endpoint used specifically for local workspace embeddings.
 * When `llamacpp.embeddingDecoupled` is true (e.g. remote Colab GPU chat), embeddings
 * remain bound to the separate local `embeddingBaseUrl` rather than following the chat URL.
 */
export function resolveLlamaCppEmbeddingServer(config: ProviderConfig | null | undefined): LlamaCppServer {
  if (config?.llamacpp?.embeddingDecoupled) {
    return {
      baseUrl: normalizeLlamaCppUrl(config.llamacpp.embeddingBaseUrl) ?? DEFAULT_LLAMACPP_URL,
      apiKey: (config.llamacpp.embeddingApiKey ?? '').trim(),
    };
  }
  return resolveLlamaCppServer(config);
}

// ─── Tool parameter schemas ─────────────────────────────────────────────────

/**
 * JSON Schema for one tool parameter. Vibe's own parameter types include the
 * shorthand `string[]`, which is not a JSON Schema type: every backend that
 * validates tool schemas (llama-server's grammar compiler, OpenAI, Anthropic,
 * Google) rejects it. Always convert through here.
 */
export function toolParameterSchema(type: string, description: string): JsonSchemaProperty {
  const t = (type || '').trim().toLowerCase();
  const arrayOf = /^(.+)\[\]$/.exec(t);
  if (arrayOf) {
    return { type: 'array', description, items: toolParameterSchema(arrayOf[1], description) };
  }
  switch (t) {
    case 'string': case 'str': case 'text': return { type: 'string', description };
    case 'number': case 'float': case 'double': return { type: 'number', description };
    case 'integer': case 'int': return { type: 'integer', description };
    case 'boolean': case 'bool': return { type: 'boolean', description };
    case 'array': case 'list': return { type: 'array', description };
    case 'object': case 'dict': return { type: 'object', description };
    case 'null': return { type: 'null', description };
    // Unknown types are passed to the model as free text rather than failing the request.
    default: return { type: 'string', description };
  }
}

/** Repair one property of an already-built schema (from an extension, MCP server, …). */
function normalizeSchemaProperty(prop: JsonSchemaProperty): JsonSchemaProperty {
  const base = toolParameterSchema(prop.type, prop.description ?? '');
  const out: JsonSchemaProperty = { ...prop, type: base.type, description: prop.description ?? '' };
  if (base.type === 'array') {
    const items = prop.items ?? base.items;
    if (items) out.items = normalizeSchemaProperty(items);
  } else {
    delete out.items;
  }
  if (out.properties) {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]) => [k, normalizeSchemaProperty(v)]),
    );
  }
  return out;
}

/** A tool definition whose schema every JSON-Schema-validating backend accepts. */
export function normalizeToolDef(def: UnifiedToolDef): UnifiedToolDef {
  const properties = def.parameters?.properties ?? {};
  const desc =
    typeof def.description === 'string' && def.description.length > 240
      ? (() => {
          const collapsed = def.description.replace(/\s+/g, ' ').trim();
          return collapsed.length <= 600 ? collapsed : collapsed.slice(0, 599).trimEnd() + '…';
        })()
      : def.description;
  return {
    ...def,
    description: desc,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, normalizeSchemaProperty(v)])),
      // `required` may only name properties that exist.
      required: (def.parameters?.required ?? []).filter((r) => r in properties),
    },
  };
}
