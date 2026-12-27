/**
 * Ollama Provider — local model inference via Ollama REST API.
 *
 * Streaming: NDJSON (newline-delimited JSON)
 * Tools: Native tool_calls (Ollama sends them in a single chunk when model is done)
 * Model discovery: /api/tags + /api/show per model
 *
 * Extracted from agent-loop.ts callOllama + model-manager.ts detectCapabilities.
 */

import log from 'electron-log';
import type {
  AIProvider,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  ProviderToolCall,
  UnifiedToolDef,
  JsonSchemaProperty,
  TokenUsage,
} from './types';
import { getProviderKeyPool } from '../provider-failover';
import { fetchOllama } from './ollama-fetch';
import { DEFAULT_OLLAMA_URL, isLoopbackEndpoint, normalizeOllamaEndpoint } from './types';
import { stripLoneSurrogates } from '../compaction';
import type { GPUPoolRouter } from './gpu-pool-router';

// ─── Ollama API Types ───────────────────────────────────────────────────────

interface OllamaTagEntry {
  name: string;
  model: string;
  modified_at: string;
  size: number;
  digest: string;
}

interface OllamaTagsResponse {
  models: OllamaTagEntry[];
}

interface OllamaModelDetails {
  parent_model: string;
  format: string;
  family: string;
  families: string[] | null;
  parameter_size: string;
  quantization_level: string;
}

interface OllamaShowResponse {
  modelfile: string;
  parameters: string;
  template: string;
  details: OllamaModelDetails;
  model_info: Record<string, unknown>;
  /** Present on current Ollama servers, e.g. ["completion", "tools", "thinking", "vision"]. */
  capabilities?: string[];
}

interface OllamaStreamChunk {
  message?: {
    role?: string;
    content?: string;
    /** Reasoning trace. Current Ollama streams it here instead of inline <think> tags. */
    thinking?: string;
    tool_calls?: Array<{
      function: { name: string; arguments: Record<string, unknown> };
    }>;
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

function buildOllamaUsage(chunk: OllamaStreamChunk): TokenUsage | undefined {
  if (chunk.prompt_eval_count === undefined && chunk.eval_count === undefined) {
    return undefined;
  }
  const promptTokens = chunk.prompt_eval_count ?? 0;
  const completionTokens = chunk.eval_count ?? 0;
  const promptTokensPerSecond =
    typeof chunk.prompt_eval_count === 'number' &&
    chunk.prompt_eval_count > 0 &&
    typeof chunk.prompt_eval_duration === 'number' &&
    chunk.prompt_eval_duration > 0
      ? chunk.prompt_eval_count / (chunk.prompt_eval_duration / 1e9)
      : undefined;
  const completionTokensPerSecond =
    typeof chunk.eval_count === 'number' &&
    chunk.eval_count > 0 &&
    typeof chunk.eval_duration === 'number' &&
    chunk.eval_duration > 0
      ? chunk.eval_count / (chunk.eval_duration / 1e9)
      : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(promptTokensPerSecond !== undefined ? { promptTokensPerSecond } : {}),
    ...(completionTokensPerSecond !== undefined ? { completionTokensPerSecond } : {}),
  };
}

interface OllamaToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
  };
}

// ─── Tool-Capable Families ──────────────────────────────────────────────────

/**
 * Ollama uses internal Go renderers for tool formatting that are NOT reflected
 * in the template string. Models with raw `{{ .Prompt }}` templates still support
 * native tool_calls because Ollama handles it at a lower level.
 *
 * This allowlist is based on empirical testing with Ollama 0.9+.
 */
const TOOL_CAPABLE_FAMILIES = new Set([
  'qwen2', 'qwen25', 'qwen25moe',
  'qwen3', 'qwen3moe', 'qwen3next', 'qwen35', 'qwen35moe',
  'qwen4', 'qwen4moe', 'qwen4_moe',
  'mistral3', 'devstral', 'magistral',
  'deepseek2', 'deepseek3',
  'gemma2', 'gemma3',
  'llama', 'llama4',
  'command-r', 'command-a',
  'phi3', 'phi4',
  'granite',
  'glm4', 'glm5', // ChatGLM4+ supports native tool_calls via Ollama
]);

// ─── Per-Model-Family Default Parameters ────────────────────────────────────

interface ModelFamilyDefaults {
  temperature: number;
  top_p: number;
  top_k: number;
  repeat_penalty: number;
  stop?: string[];
}

const MODEL_FAMILY_PARAMS: Record<string, ModelFamilyDefaults> = {
  // ── Major families ───────────────────────────────────────────────────────
  qwen4:     { temperature: 1.0, top_p: 0.95, top_k: 20, repeat_penalty: 1.0,  stop: ['<|im_start|>', '<|im_end|>'] },
  qwen3:     { temperature: 0.7, top_p: 0.8,  top_k: 20, repeat_penalty: 1.05, stop: ['<|im_start|>', '<|im_end|>'] },
  qwen2:     { temperature: 0.1, top_p: 0.9,  top_k: 40, repeat_penalty: 1.1,  stop: ['<|im_start|>', '<|im_end|>'] },
  llama:     { temperature: 0.6, top_p: 0.9, top_k: 40, repeat_penalty: 1.1,  stop: ['<|eot_id|>'] },
  gemma:     { temperature: 0.7, top_p: 0.9, top_k: 40, repeat_penalty: 1.0,  stop: ['<end_of_turn>'] },
  deepseek:  { temperature: 0.0, top_p: 0.95, top_k: 40, repeat_penalty: 1.05 },
  codellama: { temperature: 0.1, top_p: 0.9, top_k: 10, repeat_penalty: 1.1 },
  mistral:   { temperature: 0.3, top_p: 0.9, top_k: 40, repeat_penalty: 1.1 },
  phi:       { temperature: 0.3, top_p: 0.9, top_k: 40, repeat_penalty: 1.05 },
  glm:       { temperature: 0.3, top_p: 0.8, top_k: 40, repeat_penalty: 1.1, stop: ['<|endoftext|>', '<|user|>', '<|observation|>'] },
  // ── Additional families (discovered on user's Ollama server) ─────────────
  lfm2:      { temperature: 0.5, top_p: 0.9, top_k: 40, repeat_penalty: 1.05 },
  gptoss:    { temperature: 0.6, top_p: 0.9, top_k: 40, repeat_penalty: 1.05 },
  olmo:      { temperature: 0.5, top_p: 0.9, top_k: 40, repeat_penalty: 1.1 },
  falcon:    { temperature: 0.6, top_p: 0.9, top_k: 50, repeat_penalty: 1.1 },
  smollm:    { temperature: 0.3, top_p: 0.8, top_k: 20, repeat_penalty: 1.0 },
  tinyllama: { temperature: 0.4, top_p: 0.85, top_k: 30, repeat_penalty: 1.05 },
};

// ─── OllamaProvider ─────────────────────────────────────────────────────────

/** Bytes per element for each KV cache quantization type. */
const KV_QUANT_BYTES: Record<string, number> = {
  'f16': 2.0,
  'q8_0': 1.0,
  'q4_0': 0.5,
};

/**
 * Quality ceiling multiplier: max effective tokens ≈ paramB * this factor.
 * Derived from empirical testing — smaller models lose coherence at lower
 * context ratios despite technically supporting longer sequences.
 * Conservative: better to cap too low (fast, correct) than too high (empty responses).
 */
const QUALITY_TOKENS_PER_PARAM_B = 2500;

/** Minimum context floor — never go below this regardless of calculations. */
const MIN_CONTEXT_LENGTH = 4096;

/** VRAM safety buffer in bytes — reserved for compute graph, CUDA overhead, etc. */
const VRAM_SAFETY_BUFFER_BYTES = 1.5 * 1024 * 1024 * 1024; // 1.5 GiB

/** Timeout for /api/tags and /api/show so an unreachable endpoint fails fast instead of hanging discovery. */
const OLLAMA_DISCOVERY_TIMEOUT_MS = 10_000;
const OLLAMA_PS_CACHE_TTL_MS = 15_000;

export class OllamaProvider implements AIProvider {
  readonly id = 'ollama' as const;
  readonly displayName = 'Ollama (Local)';

  private baseUrl: string = DEFAULT_OLLAMA_URL;
  private apiKey = '';
  private discoveryRevision = 0;

  private fetchServer(url: string, init: RequestInit): Promise<Response> {
    return fetchOllama(url, init, { baseUrl: this.baseUrl, apiKey: this.apiKey });
  }
  private enabled: boolean = true;
  private poolRouter: GPUPoolRouter | null = null;
  /** When true, allow multiple models to coexist on a single GPU (skip safety net rewrite). */
  private _singleGpuParallelEnabled = false;
  /** Tracks num_ctx of currently loaded model to prevent unnecessary reloads from context size mismatches. */
  private _loadedModelCtx: { model: string; numCtx: number } | null = null;
  /** Short-TTL cache confirming a model is already resident on a given Ollama endpoint (avoids serial /api/ps every turn). */
  private _psResidentCache: { baseUrl: string; model: string; numCtx: number; at: number } | null = null;
  /** Context lengths actually reported by /api/ps for currently loaded models. */
  private _psLoadedContext = new Map<string, number>();
  /** KV cache quantization type from user settings — affects VRAM-based context calculation. */
  private _kvCacheType: string = 'f16';
  /** Models whose /api/show reports the "thinking" capability — only these get an explicit `think` flag. */
  private _thinkCapableModels = new Set<string>();
  /**
   * VRAM of the machine that runs the models, in bytes (0 = unknown → the VRAM
   * limit is skipped). Derived by applyVramSource(): nvidia-smi on this machine
   * when the endpoint is local, otherwise what the inference host's /api/ps shows.
   */
  private _gpuTotalVram: number = 0;
  /** nvidia-smi total for THIS machine. Only describes the inference host while the endpoint is local. */
  private _localGpuVram: number = 0;
  /**
   * What a remote inference host has shown through /api/ps.
   *  - saturatedBytes: GPU bytes in use while a model was only partly offloaded —
   *    the GPU was full, so this is its usable capacity.
   *  - lowerBoundBytes: most GPU bytes ever seen in use — capacity is at least this.
   */
  private _hostVram: { saturatedBytes: number; lowerBoundBytes: number } = { saturatedBytes: 0, lowerBoundBytes: 0 };

  isConfigured(): boolean {
    return this.enabled && this.baseUrl.length > 0;
  }

  configure(config: ProviderConfig): void {
    this.discoveryRevision++;
    this._psResidentCache = null;
    this.enabled = config.enabled;
    const requested = config.baseUrl?.trim();
    const normalized = normalizeOllamaEndpoint(requested);
    if (requested && !normalized) {
      log.warn(`[OllamaProvider] Ignoring invalid endpoint "${requested}" — using ${DEFAULT_OLLAMA_URL}`);
    }
    this.apiKey = normalized || !requested ? getProviderKeyPool(config)[0] ?? '' : '';
    const previousUrl = this.baseUrl;
    this.baseUrl = normalized ?? DEFAULT_OLLAMA_URL;
    if (this.baseUrl !== previousUrl) {
      // A different server: nothing learned about the old one applies to it.
      this._loadedModelCtx = null;
      this._psLoadedContext.clear();
      this._thinkCapableModels.clear();
      this._hostVram = { saturatedBytes: 0, lowerBoundBytes: 0 };
    }
    this.applyVramSource();
  }

  /** Clear cached num_ctx so the next request applies an updated user context budget. */
  resetLoadedContext(): void {
    this._loadedModelCtx = null;
    this._psResidentCache = null;
  }

  setPoolRouter(router: GPUPoolRouter): void {
    this.poolRouter = router;
  }

  setSingleGpuParallel(enabled: boolean): void {
    this._singleGpuParallelEnabled = enabled;
  }

  /** Set the KV cache quantization type from user settings (affects context calculation). */
  setKvCacheType(kvType: string): void {
    this._kvCacheType = kvType;
  }

  /**
   * Record this machine's GPU VRAM from nvidia-smi (called during init after GPU
   * detection). It is applied only while the Ollama endpoint is local — for a
   * remote endpoint it describes the wrong machine and is ignored.
   */
  setGpuTotalVram(bytes: number): void {
    this._localGpuVram = bytes;
    this.applyVramSource();
    const gib = (bytes / (1024 * 1024 * 1024)).toFixed(1);
    if (isLoopbackEndpoint(this.baseUrl)) {
      log.info('[OllamaProvider] GPU VRAM set from local nvidia-smi: ' + gib + ' GiB');
    } else {
      log.info('[OllamaProvider] Ignoring local GPU VRAM (' + gib + ' GiB) — models run on ' + this.baseUrl +
        '; VRAM is read from that server instead');
    }
  }

  /** Choose the VRAM figure that describes the machine actually running the models. */
  private applyVramSource(): void {
    if (isLoopbackEndpoint(this.baseUrl)) {
      this._gpuTotalVram = this._localGpuVram;
      return;
    }
    // Remote host: only a saturation measurement is a capacity. A lower bound is
    // not — using it as a cap would shrink the context to whatever happens to be
    // loaded. If more has since been seen on the GPU than the "saturated" figure,
    // that figure was taken while something else held VRAM; discard it.
    const { saturatedBytes, lowerBoundBytes } = this._hostVram;
    this._gpuTotalVram = saturatedBytes > 0 && saturatedBytes >= lowerBoundBytes ? saturatedBytes : 0;
  }

  /**
   * Read GPU memory from the inference host. Ollama's API has no "total VRAM"
   * field, so this uses what /api/ps does report for loaded models: `size` (bytes
   * the model needs) and `size_vram` (bytes of it on the GPU). When a model is
   * only partly on the GPU, the GPU is full and the bytes in use are its
   * capacity. No-op for a local endpoint, where nvidia-smi is authoritative.
   *
   * Never throws; an unreachable server leaves the previous figure in place.
   */
  async refreshHostVram(): Promise<void> {
    let loaded: Array<{ name?: string; model?: string; size?: number; size_vram?: number; context_length?: number }>;
    try {
      const res = await this.fetchServer(`${this.baseUrl}/api/ps`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return;
      const data = await res.json() as { models?: Array<{ name?: string; model?: string; size?: number; size_vram?: number; context_length?: number }> };
      loaded = data.models ?? [];
    } catch (psErr: unknown) {
      log.debug('[OllamaProvider] refreshHostVram: /api/ps unreachable on ' + this.baseUrl + ': ' +
        (psErr instanceof Error ? psErr.message : String(psErr)));
      return;
    }

    this._psLoadedContext.clear();
    for (const m of loaded) {
      const ctx = typeof m.context_length === 'number' && m.context_length > 0 ? m.context_length : 0;
      if (ctx > 0) {
        if (m.name) this._psLoadedContext.set(m.name, ctx);
        if (m.model) this._psLoadedContext.set(m.model, ctx);
      }
    }

    if (isLoopbackEndpoint(this.baseUrl)) return;
    if (loaded.length === 0) return; // nothing loaded — nothing to measure, keep what we know

    let onGpu = 0;
    let spilled = false;
    for (const m of loaded) {
      const size = typeof m.size === 'number' ? m.size : 0;
      const sizeVram = typeof m.size_vram === 'number' ? m.size_vram : 0;
      onGpu += sizeVram;
      // 2% tolerance: a fully offloaded model can report size_vram a hair under size.
      if (sizeVram > 0 && size > 0 && sizeVram < size * 0.98) spilled = true;
    }
    if (onGpu <= 0) return; // CPU-only host: there is no VRAM limit to apply

    const before = this._gpuTotalVram;
    if (onGpu > this._hostVram.lowerBoundBytes) this._hostVram.lowerBoundBytes = onGpu;
    if (spilled) this._hostVram.saturatedBytes = onGpu;
    this.applyVramSource();

    if (this._gpuTotalVram !== before) {
      const gib = (n: number): string => (n / (1024 ** 3)).toFixed(1) + ' GiB';
      if (this._gpuTotalVram > 0) {
        log.warn('[OllamaProvider] ' + this.baseUrl + ' has a model only partly on its GPU — the GPU is full at ' +
          gib(this._gpuTotalVram) + '. Context sizes will be capped to fit from the next model refresh.');
      } else {
        log.info('[OllamaProvider] ' + this.baseUrl + ' now holds ' + gib(onGpu) +
          ' on its GPU, more than the earlier capacity estimate — VRAM cap cleared.');
      }
    }
  }

  /**
   * Query /api/ps on startup and seed _loadedModelCtx so the very first
   * streaming request knows what num_ctx Ollama already has the model loaded with.
   * Without this, the first request uses whatever contextLength the agent wants
   * (or the 32768 fallback), which may differ from Ollama's loaded num_ctx — causing
   * an expensive model reload even though the model is already resident.
   *
   * Called during init (after configure). Safe to call multiple times.
   */
  async seedLoadedModelFromPs(): Promise<void> {
    if (this._loadedModelCtx) return; // already seeded
    try {
      const psRes = await this.fetchServer(`${this.baseUrl}/api/ps`, { signal: AbortSignal.timeout(5000) });
      if (!psRes.ok) return;
      const psData = await psRes.json() as { models?: Array<{ name: string; model: string; size?: number; size_vram?: number }> };
      const loadedModels = psData.models ?? [];
      if (loadedModels.length === 0) return;

      // Take the first loaded model (most common: single-GPU with one model loaded)
      const loaded = loadedModels[0];
      const loadedName = loaded.name || loaded.model;
      if (!loadedName) return;

      // We can't directly get num_ctx from /api/ps, but we CAN mark the model
      // as loaded with numCtx=0 as a sentinel. When the first request comes in
      // for this model, we'll use ITS requested num_ctx as the baseline (since
      // we don't know the actual value). The key insight: by knowing the model
      // NAME is loaded, we avoid the warmup and set the baseline on first use.
      // However, a better approach: query /api/show to get the model's default
      // num_ctx from its Modelfile, which is what Ollama uses when loading.
      let seedNumCtx = 0;
      try {
        const showRes = await this.fetchServer(`${this.baseUrl}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // `model` is the current field; `name` is kept for pre-0.1.3x servers.
          body: JSON.stringify({ model: loadedName, name: loadedName }),
          signal: AbortSignal.timeout(5000),
        });
        if (showRes.ok) {
          const showData = await showRes.json() as OllamaShowResponse;
          // Extract num_ctx from the Modelfile parameters (what Ollama loaded with)
          const params = showData.parameters ?? '';
          const ctxMatch = /num_ctx\s+(\d+)/i.exec(params);
          if (ctxMatch) {
            seedNumCtx = parseInt(ctxMatch[1], 10);
          }
        }
      } catch (_showErr: unknown) {
        // /api/show failed — will use 0 sentinel
      }

      if (seedNumCtx > 0) {
        this._loadedModelCtx = { model: loadedName, numCtx: seedNumCtx };
        log.info(
          '[OllamaProvider] Seeded loaded model from /api/ps: model="' + loadedName +
          '", num_ctx=' + seedNumCtx + ' (from Modelfile parameters)',
        );
      } else {
        // Sentinel: model is loaded but we don't know its num_ctx.
        // First request for this model will establish the baseline.
        this._loadedModelCtx = { model: loadedName, numCtx: 0 };
        log.info(
          '[OllamaProvider] Seeded loaded model from /api/ps: model="' + loadedName +
          '", num_ctx=unknown (will use first request as baseline)',
        );
      }
    } catch (_psErr: unknown) {
      log.debug('[OllamaProvider] seedLoadedModelFromPs: /api/ps unreachable — will seed on first request');
    }
  }

  dispose(): void {
    // No persistent connections to clean up
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  async listModels(): Promise<ProviderModelInfo[]> {
    // Measure the inference host before probing, so context sizes below are
    // computed against the machine that will actually hold the model.
    const revision = this.discoveryRevision;
    await this.refreshHostVram();
    if (revision !== this.discoveryRevision) return [];
    const tagList = await this.fetchTags();
    if (revision !== this.discoveryRevision) return [];

    if (this.poolRouter) {
      const statuses = this.poolRouter.getStatuses();
      for (const status of statuses) {
        if (revision !== this.discoveryRevision) return [];
        if (!status.online || normalizeOllamaEndpoint(status.endpoint.url) === this.baseUrl) continue;
        try {
          const res = await this.fetchServer(status.endpoint.url.replace(/\/+$/, '') + '/api/tags', { signal: AbortSignal.timeout(5000) });
          if (res.ok) {
            const data = await res.json() as { models?: Array<{ name: string; size: number; details?: Record<string, unknown> }> };
            for (const m of data.models || []) {
              if (!tagList.some(t => t.name === m.name)) {
                tagList.push({ name: m.name, model: m.name, modified_at: '', size: m.size || 0, digest: '' });
              }
            }
          }
        } catch (_e: unknown) { void _e; }
      }
    }

    if (tagList.length === 0) return [];

    const CONCURRENCY = 4;
    const probed: Array<ProviderModelInfo | null> = new Array(tagList.length).fill(null);
    let nextIdx = 0;

    const worker = async (): Promise<void> => {
      while (revision === this.discoveryRevision && nextIdx < tagList.length) {
        const idx = nextIdx++;
        const entry = tagList[idx];
        try {
          probed[idx] = await this.probeModel(entry.name, entry.size);
        } catch (reason: unknown) {
          log.warn('[OllamaProvider] Failed to probe model:', reason);
        }
      }
    };

    const workerCount = Math.min(CONCURRENCY, tagList.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    const models = probed.filter((m): m is ProviderModelInfo => m !== null);

    log.info(`[OllamaProvider] Discovered ${models.length} models from ${this.baseUrl}`);
    return models;
  }

  // ── Streaming Chat Completion ───────────────────────────────────────────

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    // Keep every pre-flight and retry request bound to the endpoint and key
    // selected before the first await (matches LlamaCppProvider.streamServer).
    const requestBaseUrl = this.baseUrl;
    const requestApiKey = this.apiKey;
    const fetchReq = (url: string, init: RequestInit): Promise<Response> =>
      fetchOllama(url, init, { baseUrl: requestBaseUrl, apiKey: requestApiKey });

    let requestUrl = requestBaseUrl;
    if (this.poolRouter) {
      const poolUrl = await this.poolRouter.resolveEndpoint(request.model);
      if (poolUrl) requestUrl = poolUrl;
    }

    // Strip orphaned UTF-16 surrogates (e.g. from history slicing) so the serialized
    // body can't trip Ollama's strict JSON parser and abort the session.
    const ollamaMessages = this.buildMessages(request).map((m) => ({ ...m, content: stripLoneSurrogates(m.content) }));
    const ollamaTools = request.tools ? this.formatToolsForProvider(request.tools) : undefined;

    const familyParams = this.getModelFamilyParams(request.model);

    const body: Record<string, unknown> = {
      model: request.model,
      messages: ollamaMessages,
      stream: true,
      keep_alive: -1,   // keep model + KV-cache loaded indefinitely between turns
      options: {
        // Per-family defaults (overridden by agent-level settings below)
        ...familyParams,
        // Agent-level temperature/topP override family defaults
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.topP !== undefined ? { top_p: request.topP } : {}),
        // Context window: use probed value or generous default (Ollama defaults to 2048 without this)
        num_ctx: request.contextLength || 32768,
        // Output token limit: use agent's maxTokens or sensible default
        num_predict: request.maxTokens || 8192,
        // Protect system prompt from context-shift eviction.
        // Per-family tokenizer rates: Qwen tokenizes denser (~1.5 chars/token),
        // Llama/Mistral are closer to 3-4 chars/token. Use family-specific rates
        // to avoid under/over-protecting the system prompt.
        ...(ollamaMessages.length > 0 && ollamaMessages[0].role === 'system'
          ? { num_keep: Math.min(
              Math.ceil((ollamaMessages[0].content as string).length / this.getTokenizerRate(request.model)) + 16,
              Math.floor((request.contextLength || 32768) * 0.30),
            ) }
          : {}),
      },
    };

    // Structured output: enforce JSON mode or JSON Schema constrained generation
    // String 'json' = loose JSON, object = full JSON Schema enforcement
    if (request.format !== undefined) {
      body.format = request.format;
    }

    // llama-server reasoning_format: controls how thinking/reasoning is returned
    // 'none' = inline (thinking in content), 'separate' = extracted field, 'auto' = default
    if (request.reasoningFormat !== undefined && request.reasoningFormat !== 'auto') {
      body.options = body.options || {};
      (body.options as Record<string, unknown>).reasoning_format = request.reasoningFormat;
    }

    // llama-server KV cache pre-fill: re-submit conversation after response to warm cache
    if (request.prefillKvCache === true) {
      body.options = body.options || {};
      (body.options as Record<string, unknown>).cache_prompt = true;
    }

    if (ollamaTools && Array.isArray(ollamaTools) && ollamaTools.length > 0) {
      body.tools = ollamaTools;
    }

    // Ollama turns thinking ON by default for thinking-capable models. Vibe only wants
    // it when the agent has a thinking budget, so say so explicitly — otherwise the model
    // can reason for minutes before the first visible token. Only sent for models the
    // server reported as thinking-capable (others may reject the field).
    if (this._thinkCapableModels.has(request.model)) {
      body.think = request.enableThinking === true;
    }

    const timeoutSignal = AbortSignal.timeout(600_000);
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    // Pre-flight warmup: only needed when model is NOT already loaded.
    // Reuse a short-TTL resident confirmation from the last 15s (since keep_alive=-1
    // keeps the model resident across consecutive tool-loop iterations) to avoid
    // paying a serial /api/ps round-trip on every single turn.
    //
    // Single-GPU safety net: if a DIFFERENT model is already loaded and only
    // one model fits in VRAM, rewrite the request to use the loaded model
    // instead of evicting it (which costs 1-3 minutes for reload).
    let modelAlreadyLoaded = false;
    /** Context the server actually loaded the model with, when /api/ps reports it. */
    let loadedCtxFromPs = 0;
    const requestedNumCtx = request.contextLength || 32768;
    const cachedResident =
      this._singleGpuParallelEnabled &&
      this._psResidentCache &&
      this._psResidentCache.baseUrl === requestUrl &&
      this._psResidentCache.model === request.model &&
      Date.now() - this._psResidentCache.at < OLLAMA_PS_CACHE_TTL_MS
        ? this._psResidentCache
        : null;

    if (cachedResident) {
      modelAlreadyLoaded = true;
      loadedCtxFromPs = cachedResident.numCtx;
    } else {
      try {
        const psTimeout = AbortSignal.timeout(3000);
        const psSignal = request.signal
          ? AbortSignal.any([request.signal, psTimeout])
          : psTimeout;
        const psRes = await fetchReq(`${requestUrl}/api/ps`, { signal: psSignal });
        if (psRes.status === 401 || psRes.status === 403) {
          this._psResidentCache = null;
          const errText = await psRes.text().catch(() => '');
          yield {
            type: 'error',
            error: `Ollama HTTP ${psRes.status}: ${errText || 'Authentication failed'}`,
            statusCode: psRes.status,
          };
          return;
        }
        if (psRes.ok) {
          const psData = await psRes.json() as { models?: Array<{ name: string; model: string; context_length?: number }> };
          const loadedModels = psData.models ?? [];
          const reqBase = request.model.split(':')[0];
          const loadedEntry = loadedModels.find((m) => m.name === request.model || m.model === request.model);
          if (loadedEntry && typeof loadedEntry.context_length === 'number' && loadedEntry.context_length > 0) {
            loadedCtxFromPs = loadedEntry.context_length;
          }
          // EXACT match only: different tags (qwen3.5:latest vs qwen3.5:9b) are
          // different models that require a warmup/swap. Base-name matching previously
          // caused the warmup to be skipped, leaving Ollama to swap mid-request.
          modelAlreadyLoaded = loadedModels.some(
            (m) => m.name === request.model || m.model === request.model,
          );

          // Single-GPU safety net: if exactly 1 model is loaded and it's NOT the
          // requested model, rewrite to use the loaded model to avoid VRAM eviction.
          // This catches edge cases that slip past the ModelManager consolidation
          // (per-agent overrides, race conditions, sub-agent delegation mismatches).
          // Skip when single-GPU parallel mode is enabled — user explicitly wants
          // two models coexisting via KV cache quantization + OLLAMA_MAX_LOADED_MODELS.
          // Also skip when the loaded model shares the same base name (e.g. qwen3.5:latest
          // vs qwen3.5:9b) — these are tags of the same model family. The user's explicit
          // tag choice should be respected; Ollama will handle the swap efficiently.
          if (!modelAlreadyLoaded && loadedModels.length === 1 && !this._singleGpuParallelEnabled) {
            const loadedName = loadedModels[0].name || loadedModels[0].model;
            const loadedBase = loadedName?.split(':')[0] ?? '';
            const sameFamily = loadedBase === reqBase;
            if (loadedName && !sameFamily) {
              log.warn(
                '[OllamaProvider] Single-GPU safety net: request wants "' + request.model +
                '" but "' + loadedName + '" is already loaded — using loaded model to avoid VRAM eviction',
              );
              body.model = loadedName;
              modelAlreadyLoaded = true;
            } else if (loadedName && sameFamily) {
              log.debug(
                '[OllamaProvider] Loaded model "' + loadedName + '" shares base name with requested "' +
                request.model + '" — respecting user tag choice (will swap)',
              );
            }
          }
          if (modelAlreadyLoaded) {
            this._psResidentCache = {
              baseUrl: requestUrl,
              model: body.model as string,
              numCtx: loadedCtxFromPs,
              at: Date.now(),
            };
          }
        }
      } catch (psErr: unknown) {
        if (request.signal?.aborted) return;
        const psMsg = psErr instanceof Error ? psErr.message : String(psErr);
        // Never swallow credential-transport rejections into warmup/chat retries.
        if (/HTTPS|credentials/i.test(psMsg)) {
          yield { type: 'error', error: psMsg };
          return;
        }
        // /api/ps failed — proceed directly to /api/chat rather than stalling on
        // a 180s warmup ping against a potentially unreachable server.
        modelAlreadyLoaded = true;
      }
    }
    if (request.signal?.aborted) return;

    // ── Context size stabilization ──────────────────────────────────────
    // Ollama reloads the model whenever num_ctx changes (costs 60-120s).
    // Once a model is loaded with a specific num_ctx, ALL subsequent requests
    // for that exact model MUST use the same value — regardless of what the
    // agent's contextLength says. This prevents different agents (with different
    // probed/fallback context lengths) from causing reload ping-pong.
    //
    // Three cases:
    //   A) _loadedModelCtx matches model AND has a real numCtx (>0) → reuse it
    //   B) _loadedModelCtx matches model but numCtx=0 (sentinel from seed) → adopt requested value as baseline
    //   C) _loadedModelCtx is null or for a different model → use requested value (new model load)
    let effectiveNumCtx = requestedNumCtx;
    const bodyModelName = body.model as string;
    if (this._loadedModelCtx && this._loadedModelCtx.model === bodyModelName) {
      if (this._loadedModelCtx.numCtx > MIN_CONTEXT_LENGTH) {
        // Case A: reuse the established num_ctx, even if a different agent wants something else
        if (this._loadedModelCtx.numCtx !== requestedNumCtx) {
          log.info(
            '[OllamaProvider] CONTEXT STABILIZED: using cached num_ctx=' + this._loadedModelCtx.numCtx +
            ' (requested ' + requestedNumCtx + ') for model="' + bodyModelName + '"',
          );
        }
        effectiveNumCtx = this._loadedModelCtx.numCtx;
      } else if (this._loadedModelCtx.numCtx > 0 && requestedNumCtx <= this._loadedModelCtx.numCtx) {
        effectiveNumCtx = this._loadedModelCtx.numCtx;
      } else {
        // Case B: sentinel — the model was loaded by something else (another client, or a
        // request that carried no num_ctx), so its context is whatever that request got —
        // typically Ollama's small default. Omitting num_ctx here used to "avoid a reload",
        // but it left agent prompts (system prompt + tool schemas run to several thousand
        // tokens) running in e.g. a 4096-token context: the prompt was truncated and there
        // was no room left to generate, so the chat produced nothing.
        // Keep the loaded context only if the server reports it and it is big enough;
        // otherwise send ours and accept one reload.
        if (loadedCtxFromPs >= requestedNumCtx) {
          effectiveNumCtx = loadedCtxFromPs;
          log.info(
            '[OllamaProvider] CONTEXT REUSED: model="' + bodyModelName + '" is loaded with num_ctx=' +
            loadedCtxFromPs + ' (>= requested ' + requestedNumCtx + ') — no reload needed',
          );
        } else {
          effectiveNumCtx = requestedNumCtx;
          log.info(
            '[OllamaProvider] CONTEXT RESIZE: model="' + bodyModelName + '" is loaded with num_ctx=' +
            (loadedCtxFromPs > 0 ? String(loadedCtxFromPs) : 'unknown') + ' — sending num_ctx=' +
            requestedNumCtx + ' (Ollama will reload the model once)',
          );
        }
        this._loadedModelCtx = { model: bodyModelName, numCtx: effectiveNumCtx };
      }
    }
    // Case C: _loadedModelCtx is null or for a different model — effectiveNumCtx stays as requestedNumCtx
    // Update body options with the stabilized num_ctx (skip if deferred to Ollama)
    if (effectiveNumCtx > 0) {
      (body.options as Record<string, unknown>).num_ctx = effectiveNumCtx;
    } else {
      // Deferred: don't send num_ctx — let Ollama keep its auto-calculated value
      delete (body.options as Record<string, unknown>).num_ctx;
    }

    if (!modelAlreadyLoaded) {
      log.info(`[OllamaProvider] Model "${request.model}" not loaded — sending warmup ping`);
      try {
        // Use the same options as the main request so Ollama initializes
        // the KV cache and model parameters identically — avoids partial
        // re-initialization when the real /api/chat request arrives.
        const warmupOptions: Record<string, unknown> = {
          num_ctx: effectiveNumCtx,
          num_predict: request.maxTokens || 8192,
        };
        const warmupTimeout = AbortSignal.timeout(180_000);
        const warmupSignal = request.signal
          ? AbortSignal.any([request.signal, warmupTimeout])
          : warmupTimeout;
        const warmupRes = await fetchReq(`${requestUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: request.model,
            prompt: '',
            stream: false,
            keep_alive: -1,
            options: warmupOptions,
          }),
          signal: warmupSignal,
        });
        if (warmupRes.status === 401 || warmupRes.status === 403) {
          this._psResidentCache = null;
          const warmupErr = await warmupRes.text().catch(() => '');
          yield {
            type: 'error',
            error: `Ollama HTTP ${warmupRes.status}: ${warmupErr || 'Authentication failed'}`,
            statusCode: warmupRes.status,
          };
          return;
        }
        if (!warmupRes.ok) {
          const warmupErr = await warmupRes.text().catch(() => '');
          const isLoadFailure = warmupErr.includes('failed to load') || warmupErr.includes('resource limitation') || warmupErr.includes('out of memory');
          if (warmupRes.status === 500 && isLoadFailure) {
            yield {
              type: 'error',
              error: `Ollama model "${request.model}" failed to load (resource limitation). ` +
                `Try a smaller model (e.g. qwen2.5:3b) or free VRAM. Details: ${warmupErr.slice(0, 200)}`,
            };
            return;
          }
          log.warn(`[OllamaProvider] Warmup ping returned ${warmupRes.status} for model ${request.model}: ${warmupErr.slice(0, 100)}`);
        }
      } catch (warmupErr) {
        if (request.signal?.aborted) {
          return;
        }
        log.warn(`[OllamaProvider] Warmup ping failed (will attempt main request anyway): ${warmupErr}`);
      }
      if (request.signal?.aborted) {
        return;
      }
      // Cache the num_ctx we loaded with so subsequent requests reuse it.
      // This is authoritative: all future requests for this model will use this value.
      this._loadedModelCtx = { model: bodyModelName, numCtx: effectiveNumCtx };
      log.info(
        '[OllamaProvider] CONTEXT LOCKED after warmup: model="' + bodyModelName +
        '", num_ctx=' + effectiveNumCtx,
      );
      // Refresh host VRAM observation in the background so it never delays /api/chat TTFT.
      if (requestUrl === requestBaseUrl) void this.refreshHostVram();
    } else {
      log.debug(`[OllamaProvider] Model "${bodyModelName}" already loaded — skipping warmup`);
      // If we deferred num_ctx (sentinel case), capture Ollama's actual value now.
      // We need to set _loadedModelCtx so subsequent requests stabilize.
      if (effectiveNumCtx <= 0 && this._loadedModelCtx?.model === bodyModelName) {
        // We omitted num_ctx — Ollama used its own value. We don't know what it is
        // exactly, but we know any future request should also omit it to stay consistent.
        // Use the VRAM-based default from Ollama's /api/generate response (Ollama echoes
        // the context in its load logs but not in the response). Best we can do: use our
        // quality ceiling as an approximation and lock it — this won't trigger a reload
        // since Ollama already has its own value and we won't send num_ctx next time either.
        this._loadedModelCtx = { model: bodyModelName, numCtx: requestedNumCtx };
        log.info(
          '[OllamaProvider] CONTEXT CAPTURED (deferred): model="' + bodyModelName +
          '", using quality-ceiling=' + requestedNumCtx + ' for future stabilization',
        );
      }
      // If _loadedModelCtx wasn't already set (no seed, no stabilization), lock it now
      if (!this._loadedModelCtx || this._loadedModelCtx.model !== bodyModelName) {
        this._loadedModelCtx = { model: bodyModelName, numCtx: effectiveNumCtx > 0 ? effectiveNumCtx : requestedNumCtx };
        log.info(
          '[OllamaProvider] CONTEXT LOCKED (pre-loaded model): model="' + bodyModelName +
          '", num_ctx=' + effectiveNumCtx,
        );
      }
    }

    // Retry main request once on transient HTTP 500 before surfacing to providerFailover
    const MAX_RETRIES = 2;
    let res: Response | undefined;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        const backoffMs = 1000;
        log.info(`[OllamaProvider] Retrying after HTTP 500 (attempt ${attempt + 1}/${MAX_RETRIES}, backoff ${backoffMs}ms)`);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, backoffMs);
          request.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
      }

      if (request.signal?.aborted) return;

      res = await fetchReq(`${requestUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });

      if (res.ok) break;
      if (res.status !== 500) break; // non-500 errors don't benefit from retry
      const errText = await res.text().catch(() => '');
      log.warn(`[OllamaProvider] HTTP 500 on attempt ${attempt + 1}: ${errText.slice(0, 200)}`);
      const isPermanentLoadError = /failed to load|out of memory|resource limitation|not found/i.test(errText);
      if (isPermanentLoadError || attempt === MAX_RETRIES - 1) {
        this._psResidentCache = null;
        if (this.poolRouter && requestUrl !== requestBaseUrl) this.poolRouter.recordFailure(requestUrl);
        yield {
          type: 'error',
          error: isPermanentLoadError
            ? `Ollama HTTP 500: ${errText}`
            : `Ollama HTTP 500 after ${MAX_RETRIES} attempts: ${errText}`,
          statusCode: 500,
          isRateLimit: !isPermanentLoadError,
          ...(!isPermanentLoadError ? { rateLimitReason: 'SERVER_ERROR' as const } : {}),
        };
        return;
      }
    }

    if (!res || !res.ok) {
      this._psResidentCache = null;
      const errText = await res?.text().catch(() => '') ?? '';
      if (this.poolRouter && requestUrl !== requestBaseUrl) {
        this.poolRouter.recordFailure(requestUrl);
      }
      const status = res?.status ?? 0;
      const isOverloaded = status === 503 || status === 429;
      yield {
        type: 'error',
        error: `Ollama HTTP ${status || 'unknown'}: ${errText}`,
        statusCode: status,
        isRateLimit: isOverloaded,
        ...(isOverloaded ? { rateLimitReason: 'SERVER_ERROR' as const } : {}),
      };
      return;
    }

    // Confirm residency for the next 15s (keep_alive: -1 keeps model resident)
    this._psResidentCache = {
      baseUrl: requestUrl,
      model: bodyModelName,
      numCtx: effectiveNumCtx > 0 ? effectiveNumCtx : requestedNumCtx,
      at: Date.now(),
    };

    // Pool feedback: endpoint successfully accepted the request
    if (this.poolRouter && requestUrl !== requestBaseUrl) {
      this.poolRouter.recordSuccess(request.model, requestUrl);
    }

    const reader = res.body;
    if (!reader) {
      yield { type: 'error', error: 'No response body from Ollama' };
      return;
    }

    const decoder = new TextDecoder();

    // Stateful <think> parser — buffers across chunks so split tags don't leak
    let thinkBuffer = '';
    let insideThink = false;

    // Buffer for incomplete NDJSON lines split across TCP chunks
    let ndjsonBuffer = '';

    for await (const chunk of reader as AsyncIterable<Uint8Array>) {
      if (request.signal?.aborted) break;

      const text = decoder.decode(chunk, { stream: true });
      ndjsonBuffer += text;
      const lines = ndjsonBuffer.split('\n');
      // Keep the last potentially-incomplete line in the buffer
      ndjsonBuffer = lines.pop() ?? '';
      const completeLines = lines.filter((l) => l.trim());

      for (const line of completeLines) {
        try {
          const parsed: OllamaStreamChunk = JSON.parse(line);

          // Reasoning arrives in its own field on current Ollama (not as <think> tags
          // in content). Surface it so the UI shows progress instead of dropping it.
          if (parsed.message?.thinking) {
            yield { type: 'thinking', text: parsed.message.thinking };
          }

          if (parsed.message?.content) {
            let content = parsed.message.content;

            if (insideThink) {
              thinkBuffer += content;
              const closeIdx = thinkBuffer.indexOf('</think>');
              if (closeIdx !== -1) {
                yield { type: 'thinking', text: thinkBuffer.slice(0, closeIdx) };
                insideThink = false;
                content = thinkBuffer.slice(closeIdx + 8);
                thinkBuffer = '';
              } else {
                content = '';
              }
            }

            // Process remaining content: may contain complete or opening <think> tags
            while (content.length > 0) {
              const openIdx = content.indexOf('<think>');
              if (openIdx === -1) {
                yield { type: 'text', text: content };
                break;
              }

              if (openIdx > 0) {
                yield { type: 'text', text: content.slice(0, openIdx) };
              }

              const afterOpen = content.slice(openIdx + 7);
              const closeIdx = afterOpen.indexOf('</think>');

              if (closeIdx !== -1) {
                yield { type: 'thinking', text: afterOpen.slice(0, closeIdx) };
                content = afterOpen.slice(closeIdx + 8);
              } else {
                thinkBuffer = afterOpen;
                insideThink = true;
                break;
              }
            }
          }

          // Tool calls (Ollama sends them in a single chunk when the model is done)
          if (parsed.message?.tool_calls && parsed.message.tool_calls.length > 0) {
            const toolCalls: ProviderToolCall[] = parsed.message.tool_calls.map((tc) => ({
              id: crypto.randomUUID().slice(0, 8),
              name: tc.function.name,
              arguments: tc.function.arguments,
            }));
            yield { type: 'tool_calls', toolCalls };
          }

          // Stream completion
          if (parsed.done) {
            yield {
              type: 'done',
              doneReason: parsed.done_reason || 'stop',
              usage: buildOllamaUsage(parsed),
            };
          }
        } catch (_parseErr: unknown) {
          // Partial JSON line — expected with NDJSON chunking
          void _parseErr;
        }
      }
    }

    // Flush pending think buffer if stream ended mid-think (model sent <think> but no </think>)
    if (insideThink && thinkBuffer) {
      yield { type: 'thinking', text: thinkBuffer };
    }

    // Flush any remaining content in the NDJSON buffer (stream ended without trailing newline)
    if (ndjsonBuffer.trim()) {
      try {
        const finalChunk: OllamaStreamChunk = JSON.parse(ndjsonBuffer);
        if (finalChunk.message?.content) {
          yield { type: 'text', text: finalChunk.message.content };
        }
        if (finalChunk.done) {
          yield {
            type: 'done',
            doneReason: finalChunk.done_reason || 'stop',
            usage: buildOllamaUsage(finalChunk),
          };
        }
      } catch (_e: unknown) {
        void _e;
      }
    }

    // If the stream was aborted, yield a done event so the orchestrator knows
    if (request.signal?.aborted) {
      yield { type: 'done', doneReason: 'abort' };
    }
  }

  // ── Tool Format Translation ─────────────────────────────────────────────

  formatToolsForProvider(tools: UnifiedToolDef[]): OllamaToolDef[] {
    return tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: 'object' as const,
          properties: this.flattenProperties(tool.parameters.properties),
          required: tool.parameters.required,
        },
      },
    }));
  }

  // ── Private: Message Building ───────────────────────────────────────────

  private buildMessages(
    request: ProviderRequest,
  ): Array<{ role: string; content: string; images?: string[]; tool_calls?: unknown[] }> {
    const messages: Array<{ role: string; content: string; images?: string[]; tool_calls?: unknown[] }> = [];

    for (const msg of request.messages) {
      const entry: { role: string; content: string; images?: string[]; tool_calls?: unknown[] } = {
        role: msg.role,
        content: msg.content,
      };

      if (msg.contentParts && msg.contentParts.length > 0) {
        const images = msg.contentParts
          .filter((p): p is { type: 'image'; source: { type: 'base64'; media_type: string; data: string } } => p.type === 'image')
          .map((p) => p.source.data);
        if (images.length > 0) {
          entry.images = images;
        }
      }

      // Attach tool_calls on assistant messages for multi-turn tool-use context
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: tc.arguments,
          },
        }));
      }

      messages.push(entry);
    }

    return messages;
  }

  // ── Private: Flatten nested JSON Schema to Ollama-compatible properties ──

  private flattenProperties(
    props: Record<string, JsonSchemaProperty>,
  ): Record<string, Record<string, unknown>> {
    const flat: Record<string, Record<string, unknown>> = {};

    for (const [name, prop] of Object.entries(props)) {
      const entry: Record<string, unknown> = {
        type: prop.type,
        description: prop.description,
      };
      if (prop.enum) {
        entry.enum = prop.enum;
      }
      // Preserve array item schema so Ollama can validate array contents
      const propAny = prop as unknown as Record<string, unknown>;
      if (prop.type === 'array' && propAny.items) {
        entry.items = propAny.items;
      }
      // Recursively preserve nested object schemas
      if (prop.type === 'object' && propAny.properties) {
        const nested = propAny.properties as Record<string, JsonSchemaProperty>;
        entry.properties = this.flattenProperties(nested);
        if (propAny.required) {
          entry.required = propAny.required;
        }
      }
      flat[name] = entry;
    }

    return flat;
  }

  // ── Private: Model Family Detection ─────────────────────────────────────

  private getModelFamilyParams(modelName: string): Partial<ModelFamilyDefaults> {
    const name = modelName.toLowerCase();
    const families = Object.keys(MODEL_FAMILY_PARAMS).sort((a, b) => b.length - a.length);

    for (const family of families) {
      if (name.includes(family)) {
        return { ...MODEL_FAMILY_PARAMS[family] };
      }
    }

    return {};
  }

  /**
   * Get the approximate chars-per-token rate for a model family.
   * Used for num_keep calculation to protect system prompts.
   * Lower values = denser tokenization = more tokens per char = larger num_keep.
   */
  private getTokenizerRate(modelName: string): number {
    const name = modelName.toLowerCase();
    // Qwen family tokenizers are very dense (~1.5 chars/token for English)
    if (name.includes('qwen')) return 1.5;
    // Mistral/Devstral tokenizers are moderate (~2.5 chars/token)
    if (name.includes('mistral') || name.includes('devstral') || name.includes('magistral')) return 2.5;
    // Llama tokenizers average ~3 chars/token
    if (name.includes('llama')) return 3;
    // GLM/DeepSeek ~2 chars/token
    if (name.includes('glm') || name.includes('deepseek')) return 2;
    // Phi/Gemma ~3 chars/token
    if (name.includes('phi') || name.includes('gemma')) return 3;
    // Default: conservative 3 chars/token (original heuristic)
    return 3;
  }

  // ── Private: Model Probing ──────────────────────────────────────────────

  private async probeModel(modelName: string, diskSizeBytes?: number): Promise<ProviderModelInfo | null> {
    let showData: OllamaShowResponse;
    try {
      showData = await this.fetchShow(modelName);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[OllamaProvider] /api/show failed for "${modelName}": ${msg}`);
      return null;
    }

    const details = showData.details;
    const family = showData.details?.family || '';
    const families = details?.families ?? [];
    const parameterSize = details?.parameter_size ?? 'unknown';
    const quantization = details?.quantization_level ?? 'unknown';

    // Tool support: family-based allowlist + template heuristics
    const familySupportsTools = TOOL_CAPABLE_FAMILIES.has(family) ||
      families.some((f: string) => TOOL_CAPABLE_FAMILIES.has(f));

    const template = showData.template ?? '';
    const templateSupportsTools =
      /TOOL_CALLS/i.test(template) ||
      /AVAILABLE_TOOLS/i.test(template) ||
      /tool_call/i.test(template) ||
      /\.Tools\b/.test(template) ||
      /\.ToolCalls\b/.test(template) ||
      /\{%\s*if\s+tools\b/.test(template) ||
      /<tools>/.test(template);

    // Current Ollama reports capabilities directly; older servers omit the field,
    // so the family/template heuristics stay as the fallback.
    const capabilities = Array.isArray(showData.capabilities) ? showData.capabilities : [];

    const supportsTools = capabilities.includes('tools') || familySupportsTools || templateSupportsTools;

    // Thinking support
    if (capabilities.includes('thinking')) this._thinkCapableModels.add(modelName);
    else this._thinkCapableModels.delete(modelName);

    const supportsThinking = capabilities.includes('thinking') ||
      family.startsWith('qwen') ||
      /\.Thinking\b/.test(template) ||
      /IsThinkSet/.test(template) ||
      /\/think\b/.test(template) ||
      /\/no_think\b/.test(template) ||
      /budget_tokens/i.test(template) ||
      /<think>/.test(template);

    const { effectiveCtx: contextLength, reportedCtx, loadedCtx } = this.extractContextLength(
      showData,
      modelName,
      diskSizeBytes,
    );

    log.info(
      `[OllamaProvider] ${modelName}: family=${family}, tools=${supportsTools}, thinking=${supportsThinking}, ctx=${contextLength} (native=${reportedCtx}${loadedCtx > 0 ? `, ps=${loadedCtx}` : ''})`,
    );

    const metadata: Record<string, string> = {
      parameterSize,
      quantization,
      nativeContextLength: String(reportedCtx),
    };
    if (loadedCtx > 0) {
      metadata.loadedContextLength = String(loadedCtx);
    }

    return {
      id: modelName,
      displayName: modelName,
      provider: 'ollama',
      supportsTools,
      supportsThinking,
      ...(capabilities.includes('vision') ? { supportsVision: true } : {}),
      contextLength,
      family,
      isFree: true, // Ollama is always free (local)
      metadata,
    };
  }

  /**
   * Dynamically calculate the optimal context window for a model.
   *
   * Uses three independent limits and takes the minimum:
   *   1. Reported context (from model metadata / Modelfile)
   *   2. VRAM-based limit (calculated from architecture + GPU memory)
   *   3. Quality-based limit (smaller models lose coherence at high context)
   *
   * Also preserves `reportedCtx` (native trained max) and `loadedCtx` (from /api/ps)
   * so explicit user Context Budget settings (e.g. 88K) can scale up to `reportedCtx`
   * without being trapped by conservative VRAM estimates.
   */
  private extractContextLength(
    showData: OllamaShowResponse,
    modelId = '',
    diskSizeBytes?: number,
  ): { effectiveCtx: number; reportedCtx: number; loadedCtx: number } {
    const modelInfo = showData.model_info ?? {};
    const modelName = showData.details?.family ?? 'unknown';

    // ── 1. Reported context from model metadata ──
    let reportedCtx = 0;
    for (const key of Object.keys(modelInfo)) {
      if (key.endsWith('.context_length') || key === 'context_length') {
        const val = modelInfo[key];
        if (typeof val === 'number' && val > 0) { reportedCtx = val; break; }
      }
    }
    if (reportedCtx === 0) {
      const params = showData.parameters ?? '';
      const ctxMatch = /num_ctx\s+(\d+)/i.exec(params);
      if (ctxMatch) {
        const parsed = parseInt(ctxMatch[1], 10);
        if (parsed > 0) reportedCtx = parsed;
      }
    }
    if (reportedCtx === 0) reportedCtx = 32768; // conservative default

    const loadedCtx = (modelId && this._psLoadedContext.get(modelId)) || 0;

    // ── Extract model architecture parameters ──
    const paramSizeStr = showData.details?.parameter_size ?? '';
    const sizeMatch = paramSizeStr.match(/^([\d.]+)\s*[bB]/);
    const paramCountRaw = modelInfo['general.parameter_count'];
    const paramB = sizeMatch
      ? parseFloat(sizeMatch[1])
      : (typeof paramCountRaw === 'number' && paramCountRaw > 0 ? paramCountRaw / 1e9 : 7);

    // Architecture params from model_info (Ollama exposes these with family-prefixed keys)
    const numLayers = this.extractModelInfoInt(modelInfo, 'block_count', 32);
    const fullAttnInterval = this.extractModelInfoInt(modelInfo, 'full_attention_interval', 1);
    const kvLayers = fullAttnInterval > 1 ? Math.ceil(numLayers / fullAttnInterval) : numLayers;
    const hiddenSize = this.extractModelInfoInt(modelInfo, 'embedding_length', 4096);
    const numAttnHeads = this.extractModelInfoInt(modelInfo, 'attention.head_count', 32);
    const numKvHeads = this.extractModelInfoInt(modelInfo, 'attention.head_count_kv', numAttnHeads);
    const keyLength = this.extractModelInfoInt(modelInfo, 'attention.key_length', 0);
    const valueLength = this.extractModelInfoInt(modelInfo, 'attention.value_length', keyLength);
    const headDim = keyLength > 0
      ? Math.ceil((keyLength + (valueLength || keyLength)) / 2)
      : (numAttnHeads > 0 ? Math.ceil(hiddenSize / numAttnHeads) : 128);

    // ── 2. VRAM-based context limit ──
    let vramCtx = Infinity;
    if (this._gpuTotalVram > 0) {
      const kvBytesPerElement = KV_QUANT_BYTES[this._kvCacheType] ?? KV_QUANT_BYTES['f16'];
      // KV cache per token = 2 (K+V) * kv_layers * num_kv_heads * head_dim * bytes_per_element
      const kvBytesPerToken = 2 * kvLayers * numKvHeads * headDim * kvBytesPerElement;

      // Prefer real on-disk file size from /api/tags when available; otherwise estimate from param count
      const quantLevel = (showData.details?.quantization_level ?? '').toUpperCase();
      let bitsPerParam = 4.5; // default Q4_K_M estimate
      if (quantLevel.includes('Q8')) bitsPerParam = 8;
      else if (quantLevel.includes('Q6')) bitsPerParam = 6;
      else if (quantLevel.includes('Q5')) bitsPerParam = 5;
      else if (quantLevel.includes('Q4')) bitsPerParam = 4.5;
      else if (quantLevel.includes('Q3')) bitsPerParam = 3.5;
      else if (quantLevel.includes('Q2')) bitsPerParam = 2.5;
      else if (quantLevel.includes('F16')) bitsPerParam = 16;
      else if (quantLevel.includes('F32') || quantLevel.includes('FP32')) bitsPerParam = 32;
      const modelWeightBytes = (typeof diskSizeBytes === 'number' && diskSizeBytes > 0)
        ? diskSizeBytes
        : (paramB * 1e9 * bitsPerParam / 8);

      const availableForKv = this._gpuTotalVram - modelWeightBytes - VRAM_SAFETY_BUFFER_BYTES;
      if (availableForKv > 0 && kvBytesPerToken > 0) {
        const estimated = Math.floor(Math.floor(availableForKv / kvBytesPerToken) / 1024) * 1024;
        // Avoid the tight-VRAM cliff: when weights nearly fill the GPU, Ollama spills
        // layers to system RAM (just like when availableForKv <= 0). Don't slam a
        // 32K–256K model down to 4096 just because single-GPU headroom is narrow.
        if (estimated >= 8192 || reportedCtx < 16384) {
          vramCtx = estimated;
        }
      }

      log.info(
        `[OllamaProvider] VRAM context calc for ${paramSizeStr || modelId}: ` +
        `gpu=${(this._gpuTotalVram / (1024 ** 3)).toFixed(1)}GiB, ` +
        `weights=${(modelWeightBytes / (1024 ** 3)).toFixed(1)}GiB (${quantLevel || 'Q4_K_M est'}), ` +
        `kvPerToken=${kvBytesPerToken}B (${this._kvCacheType}, ${kvLayers}/${numLayers}L×${numKvHeads}KVH×${headDim}HD), ` +
        `availForKv=${(availableForKv / (1024 ** 3)).toFixed(1)}GiB → vramCtx=${vramCtx === Infinity ? 'N/A' : vramCtx}`,
      );
    } else {
      log.info('[OllamaProvider] No GPU VRAM data — skipping VRAM-based context calculation');
    }

    // ── 3. Quality-based context limit ──
    // Smaller models lose attention quality at high context ratios.
    // Empirical ceiling: ~2500 tokens per billion parameters.
    // e.g., 9B → 22500, 14B → 35000, 30B → 75000, 3B → 7500
    const qualityCtx = Math.floor(paramB * QUALITY_TOKENS_PER_PARAM_B);

    // ── Take the minimum of all three limits, never below what /api/ps already loaded ──
    let effectiveCtx = Math.max(
      MIN_CONTEXT_LENGTH,
      Math.min(reportedCtx, vramCtx, qualityCtx),
    );
    if (loadedCtx > effectiveCtx) {
      effectiveCtx = Math.min(reportedCtx, loadedCtx);
    }

    // Determine which limit was binding for the log message
    let bindingReason = 'reported';
    if (loadedCtx > 0 && effectiveCtx === Math.min(reportedCtx, loadedCtx)) bindingReason = 'ps_loaded';
    else if (effectiveCtx === qualityCtx && qualityCtx <= vramCtx && qualityCtx <= reportedCtx) bindingReason = 'quality';
    else if (effectiveCtx === vramCtx && vramCtx <= reportedCtx) bindingReason = 'vram';
    else if (effectiveCtx <= MIN_CONTEXT_LENGTH) bindingReason = 'floor';

    log.info(
      `[OllamaProvider] Context for ${paramSizeStr || modelId} ${modelName}: ` +
      `reported=${reportedCtx}, vram=${vramCtx === Infinity ? 'N/A' : vramCtx}, ` +
      `quality=${qualityCtx}${loadedCtx > 0 ? `, ps=${loadedCtx}` : ''} → effective=${effectiveCtx} (binding: ${bindingReason})`,
    );

    return { effectiveCtx, reportedCtx, loadedCtx };
  }

  /**
   * Extract an integer value from model_info, trying family-prefixed and bare key names.
   * Ollama uses keys like "qwen35.attention.head_count" or just "attention.head_count".
   */
  private extractModelInfoInt(
    modelInfo: Record<string, unknown>,
    keySuffix: string,
    fallback: number,
  ): number {
    for (const key of Object.keys(modelInfo)) {
      if (key === keySuffix || key.endsWith('.' + keySuffix)) {
        const val = modelInfo[key];
        if (typeof val === 'number' && val > 0) return val;
      }
    }
    return fallback;
  }

  // ── Private: Ollama API Calls ───────────────────────────────────────────

  private async fetchTags(): Promise<OllamaTagEntry[]> {
    try {
      const response = await this.fetchServer(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS) });
      if (!response.ok) {
        log.warn(`[OllamaProvider] /api/tags returned ${response.status}`);
        return [];
      }
      const data = (await response.json()) as OllamaTagsResponse;
      return data.models ?? [];
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[OllamaProvider] Failed to fetch /api/tags from ${this.baseUrl}: ${msg}`);
      return [];
    }
  }

  private async fetchShow(modelName: string): Promise<OllamaShowResponse> {
    const response = await this.fetchServer(`${this.baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // `model` is the current field; `name` is kept for pre-0.1.3x servers.
      body: JSON.stringify({ model: modelName, name: modelName }),
      signal: AbortSignal.timeout(OLLAMA_DISCOVERY_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`/api/show returned ${response.status} for "${modelName}"`);
    }

    return (await response.json()) as OllamaShowResponse;
  }
}
