import { reservedServer } from '../skydive';
/**
 * LlamaCpp Provider — local model inference via llama.cpp binary.
 *
 * Streaming: Subprocess stdout with JSON lines
 * Tools: Prompt template injection (llama.cpp doesn't have native tool_calls)
 * Model discovery: Scan GGUF files in models directory
 *
 * This provider runs the llama.cpp CLI binary directly, unlike OllamaProvider
 * which uses the HTTP REST API.
 */

import { describeError } from './error-detail';
import { spawn, type SpawnOptions } from 'child_process';
import { readdirSync, existsSync, statSync } from 'fs';
import { join, dirname } from 'path';
import log from 'electron-log';
import { stripLoneSurrogates } from '../compaction';
import { countImageParts } from '../image-parts';
import type {
  AIProvider,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  ProviderToolCall,
  UnifiedToolDef,
  ProviderMessage,
  ContentPart,
  TokenUsage,
} from './types';
import type { LlamaCppConfig } from './types';

/** 'send' = images as OpenAI image parts; 'note' = the server cannot take images, say so in the text. */
type ImageMode = 'send' | 'note';

/**
 * The OpenAI-style `content` for a message that may carry pasted images:
 * plain text when it has none; text + image_url parts when the server takes
 * images; otherwise the text plus a note the model can pass on to the user.
 */
function openAiMessageContent(m: ProviderMessage, text: string, imageMode: ImageMode): string | Array<Record<string, unknown>> {
  const images = (m.contentParts ?? []).filter(
    (p): p is Extract<ContentPart, { type: 'image' }> => p.type === 'image',
  );
  if (images.length === 0) return text;
  if (imageMode === 'note') {
    const many = images.length > 1;
    return `${text}\n\n[${images.length} image${many ? 's were' : ' was'} attached, but this llama.cpp server has no vision ` +
      `support loaded (llama-server needs --mmproj <projector.gguf>), so ${many ? 'they' : 'it'} could not be shown to you. ` +
      `Tell the user you cannot see ${many ? 'them' : 'it'}.]`;
  }
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...images.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.source.media_type};base64,${p.source.data}` } })),
  ];
}
import { DEFAULT_LLAMACPP_URL, llamaCppAuthHeaders, normalizeLlamaCppUrl, normalizeToolDef } from './types';

const MODEL_CONTEXT_DEFAULTS: Record<string, number> = {
  '1b': 4096, '2b': 4096, '3b': 8192,
  '7b': 16384, '8b': 16384,
  '14b': 32768, '22b': 32768,
  '35b': 32768, '70b': 32768,
  '405b': 128000,
};

function detectContextFromName(modelName: string): number {
  const name = modelName.toLowerCase();
  for (const [size, ctx] of Object.entries(MODEL_CONTEXT_DEFAULTS)) {
    if (name.includes(size) || name.includes(size.replace('b', 'b'))) {
      return ctx;
    }
  }
  return 32768;
}

interface LlamaCppStreamChunk {
  content: string;
  done: boolean;
  model: string;
  tokens_evaluated: number;
  tokens_predicted: number;
  prompt_eval_count?: number;
  eval_count?: number;
  generation_settings?: Record<string, unknown>;
  model_info?: Record<string, unknown>;
}

const TOOL_CAPABLE_FAMILIES = new Set([
  'qwen2', 'qwen25', 'qwen3', 'qwen3moe', 'qwen35', 'qwen35moe', 'qwen4', 'qwen4moe', 'qwen4_moe',
  'mistral', 'devstral', 'magistral',
  'deepseek2', 'deepseek3',
  'gemma2', 'gemma3',
  'llama', 'llama4',
  'command-r', 'command-a',
  'phi3', 'phi4',
  'granite',
]);

interface ModelFamilyDefaults {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p?: number;
  presence_penalty?: number;
  repeat_penalty: number;
  stop?: string[];
}

export function isQwen4Model(modelName: string): boolean {
  return /qwen[-_\s]?4/i.test(modelName);
}

const MODEL_SIZE_MAP: Record<string, number> = {
  '405b': 405,
  '70b': 70,
  '35b': 35,
  '22b': 22,
  '14b': 14,
  '9b': 9,
  '8b': 8,
  '7b': 7,
  '3b': 3,
  '2b': 2,
  '1b': 1,
};

const ROLE_MODEL_THRESHOLDS: Record<string, number> = {
  quick: 10,
  coding: 15,
  reasoning: 20,
  security: 15,
};

export function selectLlamaCppModelForRole(models: ProviderModelInfo[], role: string): string | null {
  const threshold = ROLE_MODEL_THRESHOLDS[role] ?? 10;
  const candidates = models
    .filter(m => {
      const size = detectModelSize(m.id);
      return size <= threshold;
    })
    .sort((a, b) => detectModelSize(b.id) - detectModelSize(a.id));
  return candidates[0]?.id ?? null;
}

export function detectModelSize(modelName: string): number {
  const name = modelName.toLowerCase();
  // Match largest / longest parameter token first so MoE names like
  // "Qwen4-35B-A3B" resolve to 35B rather than matching "3b" from "A3B".
  for (const [size, num] of Object.entries(MODEL_SIZE_MAP)) {
    if (new RegExp(`(?:^|[^a-z0-9])${size}(?:$|[^a-z0-9])`).test(name)) return num;
  }
  for (const [size, num] of Object.entries(MODEL_SIZE_MAP)) {
    if (name.includes(size)) return num;
  }
  return 999;
}

const MODEL_FAMILY_PARAMS: Record<string, ModelFamilyDefaults> = {
  // Official Qwen4 / Unsloth hybrid-thinking defaults (thinking ON: temp 1.0, top_p 0.95, top_k 20, min_p 0.0, presence_penalty 0.0, repeat_penalty 1.0)
  qwen4:     { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0, presence_penalty: 0.0, repeat_penalty: 1.0, stop: ['<|im_start|>', '<|im_end|>'] },
  qwen3:     { temperature: 0.7, top_p: 0.8,  top_k: 20, repeat_penalty: 1.05, stop: ['<|im_start|>', '<|im_end|>'] },
  qwen2:     { temperature: 0.1, top_p: 0.9,  top_k: 40, repeat_penalty: 1.1,  stop: ['<|im_start|>', '<|im_end|>'] },
  llama:     { temperature: 0.6, top_p: 0.9,  top_k: 40, repeat_penalty: 1.1,  stop: ['<|eot_id|>'] },
  gemma:     { temperature: 0.7, top_p: 0.9,  top_k: 40, repeat_penalty: 1.0,  stop: ['<end_of_turn>'] },
  deepseek:  { temperature: 0.0, top_p: 0.95, top_k: 40, repeat_penalty: 1.05 },
  mistral:   { temperature: 0.3, top_p: 0.9,  top_k: 40, repeat_penalty: 1.1 },
  phi:       { temperature: 0.3, top_p: 0.9,  top_k: 40, repeat_penalty: 1.05 },
  default:   { temperature: 0.7, top_p: 0.9,  top_k: 40, repeat_penalty: 1.1 },
};

export function getModelFamilyParams(modelName: string, thinkingEnabled?: boolean): ModelFamilyDefaults {
  const name = modelName.toLowerCase();
  if (isQwen4Model(name)) {
    if (thinkingEnabled === false) {
      // Official Qwen4 / Unsloth non-thinking mode sampling settings
      return {
        temperature: 0.7,
        top_p: 0.80,
        top_k: 20,
        min_p: 0.0,
        presence_penalty: 1.5,
        repeat_penalty: 1.0,
        stop: ['<|im_start|>', '<|im_end|>'],
      };
    }
    return MODEL_FAMILY_PARAMS.qwen4;
  }
  const families = Object.keys(MODEL_FAMILY_PARAMS).sort((a, b) => b.length - a.length);
  for (const family of families) {
    if (name.includes(family)) {
      return MODEL_FAMILY_PARAMS[family];
    }
  }
  return MODEL_FAMILY_PARAMS.default;
}

export class LlamaCppProvider implements AIProvider {
  readonly id = 'llamacpp' as const;
  readonly displayName = 'llama.cpp (Local)';
  private config: LlamaCppConfig | null = null;
  private outerBaseUrl: string | null = null;
  /** Key for a server started with `--api-key`; empty when the server is open. */
  private apiKey: string = '';
  /** Why the last server call was refused, for a message the user can act on. */
  private lastAuthFailure: string | null = null;
  /**
   * Whether this server accepts OpenAI-style `tools`. A llama-server whose chat
   * template handles tool calls (it is started with --jinja and the model's
   * template has a tool section) parses the model's own tool-call syntax —
   * whatever that is for the model it runs — into structured `tool_calls`.
   * true/false once known (from /props, or from a refused request); null = untested.
   */
  private nativeTools: boolean | null = null;
  /**
   * Whether the server can take images: llama-server started with a vision
   * projector (--mmproj) reports `modalities.vision` in /props.
   * true/false once known; null = not asked yet.
   */
  private vision: boolean | null = null;
  private enabled: boolean = false;
  private _loadedModel: string | null = null;
  private _loadedModelCtx: { model: string; numCtx: number } | null = null;
  private _gpuTotalVramBytes: number = 0;
  /** Last requested model we warned about as a server-mode mismatch (dedup). */
  private _lastMismatchWarned: string | null = null;

  private tier1Process: ReturnType<typeof spawn> | null = null;
  private tier2Process: ReturnType<typeof spawn> | null = null;
  private tier3Process: ReturnType<typeof spawn> | null = null;
  private tier1Active: boolean = false;
  private tier2Active: boolean = false;
  private tier3Active: boolean = false;

  isConfigured(): boolean {
    const enabled = this.enabled;
    const hasConfig = !!this.config;
    const serverMode = this.isServerMode();
    const effectiveBaseUrl = this.getServerBaseUrl();
    const hasBinaryPath = !!(this.config?.binaryPath);

    // In server mode, we just need a base URL (which always has a default)
    // In binary mode, we must have a binary path
    const configured = enabled && hasConfig && (serverMode || hasBinaryPath);
    
    if (!configured) {
      log.warn(`[LlamaCppProvider] NOT CONFIGURED: enabled=${enabled}, hasConfig=${hasConfig}, serverMode=${serverMode}, baseUrl=${effectiveBaseUrl}, hasBinaryPath=${hasBinaryPath}`);
    } else {
      const modeStr = serverMode ? `SERVER (${effectiveBaseUrl})` : `BINARY (${this.config?.binaryPath})`;
      log.info(`[LlamaCppProvider] Provider is ACTIVE: mode=${modeStr}`);
    }

    return configured;
  }

  configure(config: ProviderConfig): void {
    log.info(`[LlamaCppProvider] Configuring: enabled=${config.enabled}, outerBaseUrl=${config.baseUrl}`);
    this.enabled = config.enabled;
    this.outerBaseUrl = config.baseUrl ?? null;
    this.apiKey = (config.apiKey ?? '').trim();
    this.lastAuthFailure = null;
    this.nativeTools = null; // possibly a different server — learn it again
    this.vision = null;
    this.config = config.llamacpp ?? null;
    
    if (this.config) {
      const mode = this.config.mode ?? 'binary';
      if (mode === 'server') {
        log.info('[LlamaCppProvider] Server mode enabled. Base URL: ' + this.getServerBaseUrl());
      }
    } else if (this.enabled) {
      log.warn('[LlamaCppProvider] Enabled but missing nested llamacpp config object. Synthesizing from outer settings.');
      // Synthesize a config if missing but provider is enabled
      this.config = {
        mode: 'server',
        baseUrl: this.outerBaseUrl || 'http://localhost:11435',
        binaryPath: '',
        args: [],
        contextSize: 32768
      };
    }
  }

  isServerMode(): boolean {
    return this.config?.mode === 'server';
  }

  private getServerBaseUrl(): string {
    const nestedBaseUrl = this.config?.baseUrl; // config is already LlamaCppConfig
    const outerBaseUrl = this.outerBaseUrl;

    // Accepts a bare host, host:port or a full URL; no trailing slash, no trailing /v1.
    const cleanUrl = normalizeLlamaCppUrl(nestedBaseUrl) ?? normalizeLlamaCppUrl(outerBaseUrl) ?? DEFAULT_LLAMACPP_URL;
    log.debug(`[LlamaCppProvider] Resolved server base URL: ${cleanUrl}`);
    return cleanUrl;
  }

  /** Headers for any request to the server — carries the API key when one is set. */
  private serverHeaders(extra?: Record<string, string>): Record<string, string> {
    return llamaCppAuthHeaders(this.apiKey, extra);
  }

  /** Message for a 401/403 from the server, worded for whoever has to fix it. */
  private describeAuthFailure(status: number): string {
    const baseUrl = this.getServerBaseUrl();
    return this.apiKey
      ? `llama.cpp server at ${baseUrl} rejected the configured API key (HTTP ${status}). Check the key in Settings → Providers → llama.cpp.`
      : `llama.cpp server at ${baseUrl} requires an API key (HTTP ${status}). Enter it in Settings → Providers → llama.cpp.`;
  }

  /** Why the server last refused us, or null when the last call was accepted. */
  getLastAuthFailure(): string | null {
    return this.lastAuthFailure;
  }

  dispose(): void {
    this._loadedModel = null;
    this._loadedModelCtx = null;
    this.killTier1();
    this.killTier2();
    this.killTier3();
  }

  /** Feed GPU VRAM for dynamic context calculation */
  setGpuTotalVram(totalVramBytes: number): void {
    this._gpuTotalVramBytes = totalVramBytes;
    log.info(`[LlamaCppProvider] GPU VRAM set: ${(totalVramBytes / 1024 / 1024).toFixed(0)} MB`);
  }

  /**
   * Learn which model the server has loaded, and its context size. A
   * llama-server serves the model(s) it was started with, so this is the model
   * list plus /props — the same calls listModelsServer() makes. (The /slots
   * endpoint is not used: it is off unless the server is started with --slots,
   * and it does not name the model.)
   */
  async seedLoadedModelFromPs(): Promise<void> {
    if (!this.isServerMode()) return;
    await this.listModelsServer();
  }

  async warmupDual(): Promise<void> {
    if (!this.config?.tierRoutingEnabled) return;
    if (this.config.tier1Model && !this.tier1Active) {
      log.info('[LlamaCppProvider] Warming up tier1: ' + this.config.tier1Model);
    }
    if (this.config.tier2Model && !this.tier2Active) {
      log.info('[LlamaCppProvider] Warming up tier2: ' + this.config.tier2Model);
    }
    if (this.config.tier3Model && !this.tier3Active) {
      log.info('[LlamaCppProvider] Warming up tier3: ' + this.config.tier3Model);
    }
  }

  private killTier1(): void {
    if (this.tier1Process) {
      try { this.tier1Process.kill('SIGTERM'); } catch (_e: unknown) { void _e; }
      this.tier1Process = null;
      this.tier1Active = false;
    }
  }

  private killTier2(): void {
    if (this.tier2Process) {
      try { this.tier2Process.kill('SIGTERM'); } catch (_e: unknown) { void _e; }
      this.tier2Process = null;
      this.tier2Active = false;
    }
  }

  private killTier3(): void {
    if (this.tier3Process) {
      try { this.tier3Process.kill('SIGTERM'); } catch (_e: unknown) { void _e; }
      this.tier3Process = null;
      this.tier3Active = false;
    }
  }

  private selectTier(request: ProviderRequest): 'tier1' | 'tier2' | 'tier3' | 'default' {
    if (!this.config?.tierRoutingEnabled) return 'default';

    const content = request.messages.map(m => m.content).join(' ').toLowerCase();

    const tier3Keywords = [
      'debug', 'debugging', 'exploit', 'vulnerability', 'architect', 'architecture',
      'design', 'refactor', 'security', 'pentest', 'penetration', 'rop', 'heap',
      'understand', 'review', 'evaluate', 'assess', 'plan', 'strategy',
    ];
    const tier2Keywords = [
      'implement', 'create', 'write', 'build', 'fix', 'error', 'bug',
      'analyze', 'analysis', 'complex', 'algorithm', 'optimize', 'performance',
    ];
    const tier1Keywords = [
      'list', 'find', 'search', 'grep', 'read', 'cat', 'show', 'get', 'fetch',
      'simple', 'quick', 'fast', 'just', 'what', 'where', 'is', 'are',
    ];

    for (const k of tier3Keywords) {
      if (content.includes(k)) return 'tier3';
    }
    for (const k of tier2Keywords) {
      if (content.includes(k)) return 'tier2';
    }
    return 'tier1';
  }

  private getModelForTier(tier: 'tier1' | 'tier2' | 'tier3'): string {
    if (tier === 'tier1') return this.config?.tier1Model ?? '';
    if (tier === 'tier2') return this.config?.tier2Model ?? '';
    return this.config?.tier3Model ?? '';
  }

  estimateTripleVram(t1: number, t2: number, t3: number, c1: number, c2: number, c3: number): number {
    const kvB = 0.000488;
    const t1k = 2 * 32 * 32 * 128 * kvB * c1;
    const t2k = 2 * 35 * 32 * 128 * kvB * c2;
    const t3k = 2 * 40 * 32 * 128 * kvB * c3;
    return t1 * 1e9 * 0.5 + t2 * 1e9 * 0.5 + t3 * 1e9 * 0.5 + t1k + t2k + t3k;
  }

  async listModels(): Promise<ProviderModelInfo[]> {
    if (this.isServerMode()) {
      const baseUrl = this.getServerBaseUrl();
      if (baseUrl) {
        log.info(`[LlamaCppProvider] Listing models from server: ${baseUrl}`);
        return this.listModelsServer();
      }
    }
    log.info('[LlamaCppProvider] Scanning local directories for models...');
    const models: ProviderModelInfo[] = [];

    if (!this.config) {
      return models;
    }

    const modelDirs = [
      this.config?.modelsDir,
      this.config?.cwd ? join(this.config.cwd, 'models') : '',
      join(dirname(this.config?.binaryPath ?? ''), 'models'),
      join(dirname(this.config?.binaryPath ?? ''), '..', 'models'),
      process.env.HOME ? join(process.env.HOME, '.cache', 'llama.cpp', 'models') : '',
      '/usr/local/share/llama.cpp/models',
    ].filter((d) => d && existsSync(d)) as string[];

    const scannedModels = new Set<string>();

    for (const dir of modelDirs) {
      try {
        const files = readdirSync(dir);
        for (const file of files) {
          if (file.toLowerCase().endsWith('.gguf') && !scannedModels.has(file)) {
            scannedModels.add(file);
            const filePath = join(dir, file);
            let size = 0;
            try {
              size = statSync(filePath).size;
            } catch (_e: unknown) {
              void _e;
            }
            const modelName = file.replace(/\.gguf$/i, '').replace(/[-_]/g, ' ').replace(/\s+/g, '-').toLowerCase();
            const detectedCtx = detectContextFromName(modelName);
            models.push({
              id: modelName,
              displayName: modelName,
              provider: 'llamacpp' as const,
              supportsTools: TOOL_CAPABLE_FAMILIES.has(detectModelFamily(modelName)),
              supportsThinking: modelName.includes('think') || modelName.includes('reasoning'),
              contextLength: this.config?.contextSize ?? detectedCtx,
              family: detectModelFamily(modelName),
              isFree: true,
              metadata: {
                parameterSize: inferParamSize(modelName),
                quantization: inferQuantization(modelName),
                nativeContextLength: String(detectedCtx),
              },
            });
          }
        }
      } catch (_e: unknown) {
        log.debug('[LlamaCppProvider] Failed to scan directory ' + dir + ': ' + _e);
      }
    }

    if (models.length === 0) {
      log.warn('[LlamaCppProvider] No models found. Ensure GGUF files are in the models directory.');
    } else {
      log.info('[LlamaCppProvider] Found ' + models.length + ' models');
    }

    return models;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    const mode = this.config?.mode ?? 'binary';
    if (mode === 'server' && reservedServer(this.getServerBaseUrl())) {
      throw new Error('Local slot reserved by Skydive.');
    }
    log.info(`[LlamaCppProvider] Starting stream request (mode=${mode}, model=${request.model})`);
    
    try {
      if (mode === 'server') {
        // HTTP API mode (like Ollama)
        yield* this.streamServer(request);
      } else {
        // Direct subprocess mode
        yield* this.streamBinary(request);
      }
    } catch (err: unknown) {
      const msg = describeError(err);
      log.error(`[LlamaCppProvider] Stream failed: ${msg}`);
      yield { type: 'error', error: msg };
    }
  }

  private async *streamBinary(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    if (!this.config?.binaryPath) {
      yield { type: 'error', error: 'LlamaCppProvider binary mode not configured' };
      return;
    }

    let modelToUse = request.model;
    if (this.config.tierRoutingEnabled) {
      const tier = this.selectTier(request);
      modelToUse = tier === 'default' ? request.model : this.getModelForTier(tier);
      if (tier !== 'default') {
        log.debug('[LlamaCppProvider] Binary 3-tier routing: ' + tier + ' <- ' + request.model);
      }
    }

    const binaryPath = this.config.binaryPath;
    const modelPath = await findModelPath(modelToUse, this.config);

    if (!modelPath || !existsSync(modelPath)) {
      yield { type: 'error', error: 'Model not found: ' + modelToUse };
      return;
    }

    const prompt = this.buildPrompt(request);
    const args = this.buildArgs(request, modelPath);

    if (request.signal?.aborted) {
      yield { type: 'error', error: 'Request aborted before starting' };
      return;
    }

    const result = await this.runSubprocessWithInput(binaryPath, args, prompt, request.signal);

    if (result.error) {
      yield { type: 'error', error: result.error };
      return;
    }

    if (result.chunks) {
      for (const chunk of result.chunks) {
        if (chunk.content) {
          yield { type: 'text', text: chunk.content };
        }
        if (chunk.done) {
          yield {
            type: 'done',
            doneReason: 'stop',
            usage: chunk.tokens_predicted !== undefined ? {
              promptTokens: chunk.prompt_eval_count ?? 0,
              completionTokens: chunk.tokens_predicted ?? 0,
              totalTokens: (chunk.prompt_eval_count ?? 0) + (chunk.tokens_predicted ?? 0),
            } : undefined,
          };
        }
      }
    }
  }

  private async *streamServer(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    const baseUrl = this.getServerBaseUrl();

    // Keep every retry bound to the endpoint and key selected before the first await.
    const requestKey = this.apiKey;

    // Honest-scoping (Part 4): a single llama-server instance serves only its one
    // loaded model and ignores the request's `model` field — there is no hot-swap.
    // If tier routing (sub-agent / Legacy) asked for a model that is NOT the loaded
    // one, surface it instead of silently serving the wrong model. We do NOT swap
    // (that would require a server restart and risk VRAM eviction) — the loaded
    // model is served, which is the VRAM-safe behavior. Deduped to avoid log spam.
    if (
      this._loadedModel &&
      request.model &&
      request.model !== this._loadedModel &&
      request.model.split(':')[0] !== this._loadedModel.split(':')[0] &&
      this._lastMismatchWarned !== request.model
    ) {
      this._lastMismatchWarned = request.model;
      log.warn(
        `[LlamaCppProvider] Server-mode model mismatch: requested "${request.model}" but ` +
        `"${this._loadedModel}" is loaded. llama-server has no hot-swap — serving the loaded ` +
        `model. (Tier routing across models on server-mode llama.cpp requires separate ` +
        `server instances; or use Ollama for on-demand swapping.)`,
      );
    }

    try {
      const hasTools = !!request.tools && request.tools.length > 0;
      // Native tool calling unless this server is known not to support it.
      let useNativeTools = hasTools && this.nativeTools !== false;
      // Pasted images: send them when the server has a vision projector; when it
      // has none, tell the model in the text so it can say so instead of guessing.
      const imageCount = request.messages.reduce((n, m) => n + countImageParts(m), 0);
      let imageMode: ImageMode = 'send';
      if (imageCount > 0 && (await this.probeVision(baseUrl)) === false) {
        imageMode = 'note';
        log.warn(`[LlamaCppProvider] ${imageCount} image(s) attached, but this server reports no vision support ` +
          '(start llama-server with --mmproj) — sending a note instead of the image(s)');
      }
      const messages = useNativeTools ? this.buildNativeToolMessages(request, imageMode) : this.buildTextToolMessages(request, imageMode);

      const familyParams = getModelFamilyParams(request.model, request.enableThinking);

      const payload: Record<string, unknown> = {
        model: request.model,
        messages,
        stream: true,
        ...(useNativeTools && request.tools ? { tools: this.toOpenAiTools(request.tools) } : {}),
        temperature: request.temperature ?? familyParams.temperature ?? 0.7,
        top_p: request.topP ?? familyParams.top_p,
        top_k: familyParams.top_k,
        ...(familyParams.min_p !== undefined ? { min_p: familyParams.min_p } : {}),
        ...(familyParams.presence_penalty !== undefined ? { presence_penalty: familyParams.presence_penalty } : {}),
        frequency_penalty: familyParams.repeat_penalty > 1.0 ? (familyParams.repeat_penalty - 1.0) : 0,
        max_tokens: request.maxTokens ?? 8192,
      };

      if (familyParams.stop && familyParams.stop.length > 0) {
        payload.stop = familyParams.stop;
      }

      if (request.format) {
        if (request.format === 'json') {
          payload.response_format = { type: 'json_object' };
        } else if (typeof request.format === 'object') {
          payload.response_format = {
            type: 'json_schema',
            json_schema: {
              schema: request.format,
            },
          };
        }
      }

      // Qwen4 hybrid-thinking toggle via llama-server chat_template_kwargs
      if (isQwen4Model(request.model) && request.enableThinking !== undefined) {
        payload.chat_template_kwargs = { enable_thinking: request.enableThinking };
      }

      // llama-server reasoning_format: 'none' returns thinking inline, 'separate' extracts to reasoning_content
      if (request.reasoningFormat !== undefined && request.reasoningFormat !== 'auto') {
        payload.reasoning_format = request.reasoningFormat;
      }

      // llama-server cache_prompt: pre-fill KV cache after response for faster next turn
      if (request.prefillKvCache === true) {
        payload.cache_prompt = true;
      }

      const url = `${baseUrl}/v1/chat/completions`;
      log.debug(`[LlamaCppProvider] Server request to ${url} with model ${request.model}`);

      const send = (body: Record<string, unknown>): Promise<Response> => fetch(url, {
        method: 'POST',
        redirect: requestKey ? 'error' : 'follow',
        headers: llamaCppAuthHeaders(requestKey, {
          'Content-Type': 'application/json',
          'Accept': 'text/event-stream',
          'User-Agent': 'Vibe/1.0.0',
        }),
        body: JSON.stringify(body),
        signal: request.signal,
      });

      // Retry once quickly for transient network-level failures (e.g. server
      // still binding on first request) before surfacing to providerFailover.
      // HTTP errors are NOT retried here.
      let streamingResponse!: Response;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          streamingResponse = await send(payload);
          break;
        } catch (fetchErr) {
          if (request.signal?.aborted || attempt === 1) throw fetchErr;
          const delay = 500;
          log.warn(`[LlamaCppProvider] fetch attempt ${attempt + 1}/2 failed, retrying in ${delay}ms: ${fetchErr}`);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, delay);
            request.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
          if (request.signal?.aborted) throw fetchErr;
        }
      }

      // A 400 with response_format usually means this server build cannot do
      // structured JSON output — try once more without it before giving up.
      if (streamingResponse.status === 400 && payload.response_format !== undefined) {
        const firstError = await streamingResponse.text();
        log.warn('[LlamaCppProvider] 400 with response_format — retrying without JSON mode: ' + firstError.slice(0, 300));
        const { response_format: _dropped, ...noFormatPayload } = payload;
        void _dropped;
        streamingResponse = await send(noFormatPayload);
      }

      // A server without a vision projector refuses image parts (older builds do
      // not report modalities). Remember that and resend with a note instead.
      if (imageCount > 0 && imageMode === 'send' && (streamingResponse.status === 400 || streamingResponse.status === 500)) {
        const imageError = await streamingResponse.clone().text();
        if (/image|multimodal|mmproj|vision|media/i.test(imageError)) {
          log.warn('[LlamaCppProvider] Server refused the image(s) (' + streamingResponse.status + ': ' +
            imageError.slice(0, 200) + ') — resending with a note. Start llama-server with --mmproj for vision.');
          this.vision = false;
          imageMode = 'note';
          payload.messages = useNativeTools ? this.buildNativeToolMessages(request, imageMode) : this.buildTextToolMessages(request, imageMode);
          streamingResponse = await send(payload);
        }
      }

      if (streamingResponse.status === 401 || streamingResponse.status === 403) {
        this.lastAuthFailure = this.describeAuthFailure(streamingResponse.status);
        log.error('[LlamaCppProvider] ' + this.lastAuthFailure);
        yield { type: 'error', error: this.lastAuthFailure };
        return;
      }

      // A server that cannot do native tool calls (no --jinja, or a template
      // without a tool section) rejects `tools`. Remember that for this server
      // and fall back to describing the tools in the prompt.
      if (useNativeTools && !streamingResponse.ok && (streamingResponse.status === 400 || streamingResponse.status === 500)) {
        const errorText = await streamingResponse.text();
        // "tools param requires --jinja", template errors, or a tool schema the
        // server's grammar compiler cannot handle.
        if (/\btools?\b|tool_call|jinja|template|json schema|grammar/i.test(errorText)) {
          log.warn('[LlamaCppProvider] Server refused native tools (' + streamingResponse.status + ': ' +
            errorText.slice(0, 200) + ') — using prompt-described tools for this server from now on. ' +
            'Start llama-server with --jinja for native tool calling.');
          this.nativeTools = false;
          useNativeTools = false;
          const { tools: _droppedTools, ...textPayload } = payload;
          void _droppedTools;
          textPayload.messages = this.buildTextToolMessages(request, imageMode);
          streamingResponse = await send(textPayload);
        } else {
          log.error(`[LlamaCppProvider] Server returned error ${streamingResponse.status}: ${errorText}`);
          yield { type: 'error', error: `llama.cpp server error (${streamingResponse.status}): ${errorText}` };
          return;
        }
      }

      if (!streamingResponse.ok) {
        const errorText = await streamingResponse.text();
        log.error(`[LlamaCppProvider] Server returned error ${streamingResponse.status}: ${errorText}`);
        yield { type: 'error', error: `llama.cpp server error (${streamingResponse.status}): ${errorText}` };
        return;
      }

      this.lastAuthFailure = null;
      if (useNativeTools) this.nativeTools = true;
      log.info(`[LlamaCppProvider] Connected to server at ${url}. Status: ${streamingResponse.status}` +
        (hasTools ? ` (tools: ${useNativeTools ? 'native' : 'described in prompt'})` : ''));

      const reader = streamingResponse.body?.getReader();
      if (!reader) {
        log.error('[LlamaCppProvider] Server response has no body');
        yield { type: 'error', error: 'llama.cpp server response has no body' };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      const toolCallAccumulators = new Map<number, { id: string; name: string; arguments: string }>();
      // The server reports why it stopped ('length' = output budget exhausted) and
      // token counts on the last chunks; the agent loop needs both.
      let finishReason = 'stop';
      let usage: TokenUsage | undefined;
      const doneChunk = (): ProviderStreamChunk => ({
        type: 'done',
        doneReason: finishReason === 'length' ? 'length' : 'stop',
        ...(usage ? { usage } : {}),
      });

      const onAbortRead = () => {
        void reader.cancel().catch(() => {});
      };
      if (request.signal) {
        if (request.signal.aborted) onAbortRead();
        else request.signal.addEventListener('abort', onAbortRead, { once: true });
      }

      try {
        while (true) {
          if (request.signal?.aborted) break;
          const { done, value } = await reader.read();
          if (done || request.signal?.aborted) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.slice(6);
              if (data === '[DONE]') {
                if (toolCallAccumulators.size > 0) {
                  const toolCalls = [];
                  for (const acc of toolCallAccumulators.values()) {
                    try {
                      toolCalls.push({
                        id: acc.id,
                        name: acc.name,
                        arguments: parseToolArguments(acc.arguments)
                      });
                    } catch (e) {
                      log.warn('[LlamaCppProvider] Failed to parse tool call arguments: ' + acc.arguments);
                    }
                  }
                  if (toolCalls.length > 0) {
                    yield { type: 'tool_calls', toolCalls };
                  }
                }
                yield doneChunk();
                return;
              }
              try {
                const json = JSON.parse(data);
                // A failure after the stream has started arrives as an error event.
                if (json.error) {
                  const errMessage = typeof json.error === 'string' ? json.error : (json.error.message ?? JSON.stringify(json.error));
                  log.error('[LlamaCppProvider] Server reported an error mid-stream: ' + errMessage);
                  yield { type: 'error', error: 'llama.cpp server error: ' + errMessage };
                  return;
                }
                const reportedFinish = json.choices?.[0]?.finish_reason;
                if (typeof reportedFinish === 'string' && reportedFinish) finishReason = reportedFinish;
                // OpenAI-style `usage`, and/or llama.cpp's own `timings` on the final chunk(s).
                const promptTokens = json.usage?.prompt_tokens ?? json.timings?.prompt_n;
                const completionTokens = json.usage?.completion_tokens ?? json.timings?.predicted_n;
                const t = json.timings as
                  | {
                      prompt_n?: number;
                      prompt_ms?: number;
                      prompt_per_second?: number;
                      predicted_n?: number;
                      predicted_ms?: number;
                      predicted_per_second?: number;
                      cache_n?: number;
                    }
                  | undefined;
                const promptTps =
                  typeof t?.prompt_per_second === 'number' && Number.isFinite(t.prompt_per_second) && t.prompt_per_second > 0
                    ? t.prompt_per_second
                    : typeof t?.prompt_n === 'number' && typeof t?.prompt_ms === 'number' && t.prompt_ms > 0
                      ? (t.prompt_n / t.prompt_ms) * 1000
                      : undefined;
                const completionTps =
                  typeof t?.predicted_per_second === 'number' && Number.isFinite(t.predicted_per_second) && t.predicted_per_second > 0
                    ? t.predicted_per_second
                    : typeof t?.predicted_n === 'number' && typeof t?.predicted_ms === 'number' && t.predicted_ms > 0
                      ? (t.predicted_n / t.predicted_ms) * 1000
                      : undefined;
                const cacheReadTokens =
                  typeof json.usage?.prompt_tokens_details?.cached_tokens === 'number'
                    ? json.usage.prompt_tokens_details.cached_tokens
                    : typeof t?.cache_n === 'number'
                      ? t.cache_n
                      : undefined;
                if (
                  (typeof promptTokens === 'number' && typeof completionTokens === 'number') ||
                  promptTps !== undefined ||
                  completionTps !== undefined
                ) {
                  const pt = typeof promptTokens === 'number' ? promptTokens : (usage?.promptTokens ?? 0);
                  const ct = typeof completionTokens === 'number' ? completionTokens : (usage?.completionTokens ?? 0);
                  usage = {
                    ...(usage ?? { promptTokens: pt, completionTokens: ct, totalTokens: pt + ct }),
                    promptTokens: pt,
                    completionTokens: ct,
                    totalTokens: pt + ct,
                    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                    ...(promptTps !== undefined ? { promptTokensPerSecond: promptTps } : {}),
                    ...(completionTps !== undefined ? { completionTokensPerSecond: completionTps } : {}),
                  };
                }
                const delta = json.choices?.[0]?.delta;
                const content = delta?.content;
                const reasoning = delta?.reasoning_content;

                if (reasoning) {
                  yield { type: 'thinking', text: reasoning };
                }
                if (content) {
                  yield { type: 'text', text: content };
                }
                // Accumulate tool_calls if emitted natively
                const toolCalls = json.choices?.[0]?.delta?.tool_calls;
                if (toolCalls && Array.isArray(toolCalls)) {
                  for (const tc of toolCalls) {
                    const index = tc.index ?? 0;
                    const existing = toolCallAccumulators.get(index);
                    if (existing) {
                      if (tc.function?.arguments) {
                        existing.arguments += tc.function.arguments;
                      }
                    } else {
                      toolCallAccumulators.set(index, {
                        id: tc.id ?? crypto.randomUUID().slice(0, 8),
                        name: tc.function?.name ?? '',
                        arguments: tc.function?.arguments ?? '',
                      });
                    }
                  }
                }
              } catch (_e: unknown) { void _e; }
            }
          }
        }
        if (request.signal?.aborted) {
          log.info('[LlamaCppProvider] Stream cancelled (run stopped)');
          return;
        }
        if (toolCallAccumulators.size > 0) {
          const toolCalls = [];
          for (const acc of toolCallAccumulators.values()) {
            try {
              toolCalls.push({
                id: acc.id,
                name: acc.name,
                arguments: parseToolArguments(acc.arguments)
              });
            } catch (e) {
              log.warn('[LlamaCppProvider] Failed to parse tool call arguments on finalize: ' + acc.arguments);
            }
          }
          if (toolCalls.length > 0) {
            yield { type: 'tool_calls', toolCalls };
          }
        }
        // Stream ended without [DONE] — emit done so the agent loop continues
        yield doneChunk();
      } finally {
        request.signal?.removeEventListener('abort', onAbortRead);
        reader.releaseLock();
      }
    } catch (err: unknown) {
      if (request.signal?.aborted) {
        // Stopped by the user — the caller already knows; reporting it as a
        // server failure would show a misleading error in the chat.
        log.info('[LlamaCppProvider] Request cancelled (run stopped)');
        return;
      }
      const msg = describeError(err);
      yield { type: 'error', error: 'llama.cpp server error: ' + msg };
    }
  }

  /** Tool definitions in the OpenAI shape llama-server expects. */
  private toOpenAiTools(tools: UnifiedToolDef[]): Array<Record<string, unknown>> {
    // The server compiles each schema into a grammar and fails the whole request
    // on one invalid type, so schemas are normalised here whatever their source.
    return tools.map(normalizeToolDef).map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }

  /**
   * History for native tool calling: assistant turns keep their `tool_calls` and
   * results go back as `tool` messages, so the server's chat template renders
   * both in the exact syntax the model was trained on. A result whose call is not
   * in the history (trimmed by compaction) would break the template, so it is
   * sent as a plain observation instead.
   */
  private buildNativeToolMessages(request: ProviderRequest, imageMode: ImageMode = 'send'): Array<Record<string, unknown>> {
    const knownCallIds = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const m of request.messages) {
      const content = stripLoneSurrogates(m.content ?? '');
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) knownCallIds.add(tc.id);
        out.push({
          role: 'assistant',
          content,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
          })),
        });
      } else if (m.role === 'tool') {
        if (m.toolCallId && knownCallIds.has(m.toolCallId)) {
          out.push({ role: 'tool', tool_call_id: m.toolCallId, content });
        } else {
          out.push({ role: 'user', content: `[Observation${m.toolName ? ' from ' + m.toolName : ''}] ${content}` });
        }
        // Forward tool-captured screenshots (e.g. computer_use / browser_screenshot)
        // when the llama-server was started with --mmproj (such as Qwen4-35B-A3B).
        if (imageMode === 'send' && countImageParts(m) > 0) {
          out.push({
            role: 'user',
            content: openAiMessageContent(m, `[Screenshot from ${m.toolName ?? 'tool'}]`, imageMode),
          });
        }
      } else {
        const { toolCalls: _tc, toolName: _tn, thinking: _th, toolCallId: _tid, contentParts: _cp, ...rest } = m;
        void _tc; void _tn; void _th; void _tid; void _cp;
        out.push({ ...rest, content: openAiMessageContent(m, content, imageMode) });
      }
    }
    return out;
  }

  /**
   * History for servers without native tool calling: the tools are described in
   * the system prompt, earlier calls are written back as XML text and results
   * are user messages with an [Observation] prefix.
   */
  private buildTextToolMessages(request: ProviderRequest, imageMode: ImageMode = 'send'): Array<Record<string, unknown>> {
    return request.messages.map((m) => {
      if (m.role === 'system' && request.tools && request.tools.length > 0) {
        const toolsFormatted = this.formatToolsForProvider(request.tools) as string;
        if (toolsFormatted) {
          return { role: 'system', content: m.content ? `${m.content}\n\n${toolsFormatted}` : toolsFormatted };
        }
      }
      if (m.role === 'tool') {
        return { role: 'user', content: `[Observation] ${m.content}` };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        const toolXml = m.toolCalls.map(tc => {
          const argsXml = Object.entries(tc.arguments || {})
            .map(([k, v]) => `  <${k}>${typeof v === 'string' ? v : JSON.stringify(v)}</${k}>`)
            .join('\n');
          return `<${tc.name}>\n${argsXml}\n</${tc.name}>`;
        }).join('\n');

        const content = m.content || '';
        // Avoid doubling: only append if the tool name isn't already used as a tag in the content
        const toolNames = m.toolCalls.map(tc => tc.name);
        const needsAppend = toolNames.some(name => !content.includes(`<${name}`));

        return { role: 'assistant', content: needsAppend ? (content ? `${content}\n${toolXml}` : toolXml) : content };
      }
      // Remove unsupported fields; pasted images become OpenAI image parts.
      const { toolCalls: _tc, toolName: _tn, thinking: _th, contentParts: _cp, ...rest } = m;
      void _tc; void _tn; void _th; void _cp;
      return countImageParts(m) > 0
        ? { ...rest, content: openAiMessageContent(m, stripLoneSurrogates(m.content ?? ''), imageMode) }
        : rest;
    })
    // Strip orphaned UTF-16 surrogates (e.g. from history slicing) so the
    // serialized body can't trip llama.cpp's strict JSON parser → HTTP 500.
    .map((m) => {
      const c = (m as { content?: string }).content;
      return typeof c === 'string' ? { ...m, content: stripLoneSurrogates(c) } : m;
    });
  }

  /** Ask /props once whether the server takes images (see `vision`). */
  private async probeVision(baseUrl: string): Promise<boolean | null> {
    if (this.vision !== null) return this.vision;
    try {
      const res = await fetch(`${baseUrl}/props`, { headers: this.serverHeaders(), redirect: this.apiKey ? 'error' : 'follow', signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const props = await res.json() as { modalities?: { vision?: boolean } };
        if (typeof props.modalities?.vision === 'boolean') this.vision = props.modalities.vision;
      }
    } catch (err: unknown) {
      log.debug(`[LlamaCppProvider] /props unreachable while checking vision support: ${describeError(err)}`);
    }
    return this.vision;
  }

  async listModelsServer(): Promise<ProviderModelInfo[]> {
    const models: ProviderModelInfo[] = [];
    const baseUrl = this.getServerBaseUrl();
    const modelsUrl = `${baseUrl}/v1/models`;
    const headers = this.serverHeaders();
    const redirect = headers.Authorization ? 'error' : 'follow';

    try {
      const response = await fetch(modelsUrl, {
        headers, redirect,
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401 || response.status === 403) {
        // A server started with --api-key refuses even model discovery without
        // the key. Say so plainly — otherwise this looks like "no models".
        this.lastAuthFailure = this.describeAuthFailure(response.status);
        log.warn('[LlamaCppProvider] ' + this.lastAuthFailure);
        return models;
      }
      if (!response.ok) {
        log.warn(`[LlamaCppProvider] ${modelsUrl} returned ${response.status}`);
        return models;
      }
      this.lastAuthFailure = null;

      interface LlamaCppModelEntry {
        id?: string;
        name?: string;
        model?: string;
        meta?: { n_ctx_train?: number };
        status?: { args?: string[] };
      }
      interface LlamaCppModelsResponse { data?: LlamaCppModelEntry[]; models?: LlamaCppModelEntry[] }
      interface LlamaCppProps {
        default_generation_settings?: { n_ctx?: number };
        /** Reported by builds that render the model's own chat template (--jinja). */
        chat_template_caps?: { supports_tools?: boolean; supports_tool_calls?: boolean };
        /** Builds with multimodal support report what the loaded projector can take. */
        modalities?: { vision?: boolean };
      }
      const data = await response.json() as LlamaCppModelsResponse;
      const modelList = data.data || data.models || [];

      const parseCtxFromArgs = (args?: string[]): number => {
        if (!Array.isArray(args)) return 0;
        for (let i = 0; i < args.length; i++) {
          const arg = args[i];
          if ((arg === '-c' || arg === '--ctx-size') && i + 1 < args.length) {
            const parsed = parseInt(args[i + 1], 10);
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
          } else if (arg.startsWith('--ctx-size=')) {
            const parsed = parseInt(arg.slice('--ctx-size='.length), 10);
            if (Number.isFinite(parsed) && parsed > 0) return parsed;
          }
        }
        return 0;
      };

      let detectedCtx = this.config?.contextSize ?? 32768;
      let rootServerCtx = 0;
      let serverToolSupport: boolean | null = null;
      try {
        const propsRes = await fetch(`${baseUrl}/props`, {
          headers, redirect,
          signal: AbortSignal.timeout(3000),
        });
        if (propsRes.ok) {
          const props = await propsRes.json() as LlamaCppProps;
          if (typeof props.modalities?.vision === 'boolean') this.vision = props.modalities.vision;
          const caps = props.chat_template_caps;
          if (caps && typeof caps.supports_tools === 'boolean') {
            serverToolSupport = caps.supports_tools && caps.supports_tool_calls !== false;
            this.nativeTools = serverToolSupport;
            log.info('[LlamaCppProvider] Server chat template ' + (serverToolSupport ? 'supports' : 'does not support') + ' native tool calls');
          }
          if (props.default_generation_settings?.n_ctx && props.default_generation_settings.n_ctx > 0) {
            rootServerCtx = props.default_generation_settings.n_ctx;
            detectedCtx = rootServerCtx;
            log.info(`[LlamaCppProvider] /props reports n_ctx=${detectedCtx}`);
          }
        } else {
          log.debug(`[LlamaCppProvider] /props returned ${propsRes.status}, using default context ${detectedCtx}`);
        }
      } catch (_err) {
        log.debug(`[LlamaCppProvider] /props unreachable, using default context ${detectedCtx}`);
      }

      const configuredCtx = this.config?.contextSize ?? 32768;
      const needsPerModelProbe = (m: typeof modelList[number]) =>
        Boolean(m.id || m.name || m.model) &&
        (modelList.length > 1 || rootServerCtx === 0 || (rootServerCtx <= 4096 && configuredCtx > 4096));
      const perModelCtxMap = new Map<string, number>();
      const probeQueue = modelList
        .filter(needsPerModelProbe)
        .map((m) => m.id || m.name || m.model || '')
        .filter(Boolean);
      const PROBE_CONCURRENCY = 4;
      for (let idx = 0; idx < probeQueue.length; idx += PROBE_CONCURRENCY) {
        const batch = probeQueue.slice(idx, idx + PROBE_CONCURRENCY);
        await Promise.all(
          batch.map(async (modelName) => {
            try {
              const perModelRes = await fetch(`${baseUrl}/props?model=${encodeURIComponent(modelName)}`, {
                headers, redirect,
                signal: AbortSignal.timeout(2000),
              });
              if (perModelRes.ok) {
                const perProps = await perModelRes.json() as LlamaCppProps;
                const perCtx = perProps.default_generation_settings?.n_ctx ?? 0;
                if (perCtx > 0) {
                  perModelCtxMap.set(modelName, perCtx);
                  log.info(`[LlamaCppProvider] /props?model=${modelName} reports n_ctx=${perCtx}`);
                }
              }
            } catch (_perErr) {
              // Router endpoint may not support ?model= or model is not yet loaded
            }
          }),
        );
      }

      for (const m of modelList) {
        const modelName = m.id || m.name || m.model || '';
        if (!modelName) continue;
        const family = detectModelFamily(modelName);
        let modelServerCtx = perModelCtxMap.get(modelName) ?? rootServerCtx;

        if (modelServerCtx === 0 || (modelServerCtx <= 4096 && configuredCtx > 4096)) {
          const argCtx = parseCtxFromArgs(m.status?.args);
          if (argCtx > 0) modelServerCtx = argCtx;
        }

        const nativeTrainCtx = typeof m.meta?.n_ctx_train === 'number' && m.meta.n_ctx_train > 0
          ? m.meta.n_ctx_train
          : 0;
        const modelCtx = modelServerCtx > 0 ? modelServerCtx : detectedCtx;
        const metadata: Record<string, string> = {
          parameterSize: inferParamSize(modelName),
          quantization: inferQuantization(modelName),
        };
        if (modelServerCtx > 0) {
          metadata.serverContextLength = String(modelServerCtx);
        }
        if (nativeTrainCtx > 0) {
          metadata.nativeContextLength = String(nativeTrainCtx);
        }

        models.push({
          id: modelName,
          displayName: modelName,
          provider: 'llamacpp',
          // What the server says about its template beats guessing from the name.
          supportsTools: serverToolSupport ?? TOOL_CAPABLE_FAMILIES.has(family),
          ...(this.vision !== null ? { supportsVision: this.vision } : {}),
          supportsThinking: modelName.includes('think') || modelName.includes('reasoning') || modelName.includes('thought'),
          contextLength: modelCtx,
          family,
          isFree: true,
          metadata,
        });
      }

      // One model listed means that is the model this server has loaded.
      if (models.length === 1) {
        this._loadedModel = models[0].id;
        this._loadedModelCtx = { model: models[0].id, numCtx: models[0].contextLength };
      }
    } catch (listErr: unknown) {
      log.warn(`[LlamaCppProvider] Could not list models from ${modelsUrl}: ${describeError(listErr)}`);
    }

    return models;
  }

  formatToolsForProvider(tools: UnifiedToolDef[]): unknown {
    if (tools.length === 0) return '';

    const toolDefs = tools.map((t) => {
      const params = Object.entries(t.parameters.properties || {})
        .map(([k, v]) => `  - ${k}: ${v.description}`)
        .join('\n');
      return `## ${t.name}\n${t.description}\nParameters:\n${params}`;
    }).join('\n\n');

    return `\n_available_functions_\n${toolDefs}\n\nYou may call a function. Use XML formatting matching the tool and parameter names. Example:\n<read_file>\n  <path>test.txt</path>\n</read_file>\nDo not wrap the tool calls in any other formatting.`;
  }

  private buildPrompt(request: ProviderRequest): string {
    const parts: string[] = [];

    for (const msg of request.messages) {
      let content = msg.content;

      if (msg.role === 'system' && request.tools && request.tools.length > 0) {
        const toolsFormatted = this.formatToolsForProvider(request.tools) as string;
        if (toolsFormatted) {
          content = content + '\n\n' + toolsFormatted;
        }
      }

      const role = msg.role === 'system' ? 'system' : msg.role === 'assistant' ? 'assistant' : msg.role === 'tool' ? 'tool' : 'user';
      parts.push(`[${role}]${content}`);
    }

    return parts.join('\n');
  }

  buildBinaryArgs(request: ProviderRequest, modelPath: string): string[] {
    const familyParams = getModelFamilyParams(request.model, request.enableThinking);
    const extraArgs = Array.isArray(this.config?.args)
      ? this.config.args.filter((a): a is string => typeof a === 'string' && a.length > 0)
      : [];

    const args = [
      '-m', modelPath,
      '-c', String(request.contextLength ?? this.config?.contextSize ?? 32768),
      '--temp', String(request.temperature ?? familyParams.temperature),
      '--top-p', String(request.topP ?? familyParams.top_p),
      '--top-k', String(familyParams.top_k),
      '--repeat-penalty', String(familyParams.repeat_penalty),
      '-n', String(request.maxTokens ?? 8192),
      '--json',
      '--log-disable',
    ];

    if (familyParams.stop && familyParams.stop.length > 0) {
      for (const s of familyParams.stop) {
        args.push('--stop', s);
      }
    }

    const userSpecifiesFlashAttn = extraArgs.some(
      (a) => a === '--flash-attn' || a.startsWith('--flash-attn=') || a === '-fa',
    );
    const flashEnabled = this.config?.flashAttention ?? true;
    if (flashEnabled && !userSpecifiesFlashAttn) {
      args.push('--flash-attn');
    }

    const kvType = this.config?.kvCacheType;
    if (kvType && kvType !== 'f16') {
      args.push('--kv-cache-quantization', kvType);
    }

    if (request.enableThinking) {
      args.push('--no-callback');
    }

    if (extraArgs.length > 0) {
      args.push(...extraArgs);
    }

    return args;
  }

  private buildArgs(request: ProviderRequest, modelPath: string): string[] {
    return this.buildBinaryArgs(request, modelPath);
  }

  private async runSubprocessWithInput(
    binaryPath: string,
    args: string[],
    prompt: string,
    signal?: AbortSignal,
  ): Promise<{ chunks: LlamaCppStreamChunk[]; error?: string }> {
    return new Promise((resolve) => {
      const chunks: LlamaCppStreamChunk[] = [];
      let stdout = '';
      let stderr = '';
      let killed = false;

      const options: SpawnOptions = {
        cwd: this.config?.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      };

      const proc = spawn(binaryPath, args, options);

      const cleanup = () => {
        if (!killed) {
          killed = true;
          try {
            proc.kill('SIGTERM');
          } catch (_e: unknown) {
            void _e;
          }
        }
      };

      const abortHandler = () => {
        cleanup();
        resolve({ chunks, error: 'Aborted' });
      };

      if (signal) {
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }

        if (killed) {
          resolve({ chunks, error: 'Aborted' });
          return;
        }

        if (code !== 0 && stderr) {
          log.warn('[LlamaCppProvider] stderr: ' + stderr.slice(0, 500));
        }

        const lines = stdout.split('\n').filter((l) => l.trim());
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as LlamaCppStreamChunk;
            if (parsed.content !== undefined || parsed.done) {
              chunks.push(parsed);
            }
          } catch (_e: unknown) {
            log.debug('[LlamaCppProvider] Failed to parse JSON line: ' + _e);
          }
        }

        if (code !== 0 && chunks.length === 0) {
          resolve({ chunks: [], error: `llama.cpp exited with code ${code}: ${stderr.slice(0, 200)}` });
        } else {
          resolve({ chunks });
        }
      });

      proc.on('error', (err) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        resolve({ chunks: [], error: 'Failed to spawn llama.cpp: ' + err.message });
      });

      proc.stdin?.write(prompt + '\n');
      proc.stdin?.end();
    });
  }

  private async runSubprocess(
    binaryPath: string,
    args: string[],
    signal?: AbortSignal,
  ): Promise<{ chunks: LlamaCppStreamChunk[]; error?: string }> {
    return new Promise((resolve) => {
      const chunks: LlamaCppStreamChunk[] = [];
      let stdout = '';
      let stderr = '';
      let killed = false;

      const options: SpawnOptions = {
        cwd: this.config?.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      };

      const proc = spawn(binaryPath, args, options);

      const cleanup = () => {
        if (!killed) {
          killed = true;
          try {
            proc.kill('SIGTERM');
          } catch (_e: unknown) {
            void _e;
          }
        }
      };

      const abortHandler = () => {
        cleanup();
        resolve({ chunks, error: 'Aborted' });
      };

      if (signal) {
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      proc.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      proc.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }

        if (killed) {
          resolve({ chunks, error: 'Aborted' });
          return;
        }

        if (code !== 0 && stderr) {
          log.warn('[LlamaCppProvider] stderr: ' + stderr.slice(0, 500));
        }

        const lines = stdout.split('\n').filter((l) => l.trim());
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as LlamaCppStreamChunk;
            if (parsed.content !== undefined || parsed.done) {
              chunks.push(parsed);
            }
          } catch (_e: unknown) {
            log.debug('[LlamaCppProvider] Failed to parse JSON line: ' + _e);
          }
        }

        if (code !== 0 && chunks.length === 0) {
          resolve({ chunks: [], error: `llama.cpp exited with code ${code}: ${stderr.slice(0, 200)}` });
        } else {
          resolve({ chunks });
        }
      });

      proc.on('error', (err) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        resolve({ chunks: [], error: 'Failed to spawn llama.cpp: ' + err.message });
      });

proc.stdin?.write('\n');
    proc.stdin?.end();
    });
  }
}

async function findModelPath(modelName: string, config: LlamaCppConfig): Promise<string | null> {
  if (!config.binaryPath) return null;

  const searchDirs = [
    config.modelsDir ?? '',
    config.cwd ? join(config.cwd, 'models') : '',
    join(dirname(config.binaryPath), 'models'),
    join(dirname(config.binaryPath), '..', 'models'),
  ].filter((d) => d && existsSync(d));

  for (const dir of searchDirs) {
    try {
      const files = readdirSync(dir);
      for (const file of files) {
        if (file.toLowerCase().endsWith('.gguf')) {
          const candidate = file.replace(/\.gguf$/i, '').replace(/[-_]/g, ' ');
          if (candidate.toLowerCase().includes(modelName.toLowerCase())) {
            return join(dir, file);
          }
        }
      }
    } catch (_e: unknown) {
      void _e;
    }
  }

  if (existsSync(modelName) && modelName.toLowerCase().endsWith('.gguf')) {
    return modelName;
  }

  return null;
}

/**
 * Arguments of a streamed tool call. A tool with no parameters arrives as an
 * empty string, which is a valid call with no arguments, not a parse failure.
 */
function parseToolArguments(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed: unknown = JSON.parse(trimmed);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

export function detectModelFamily(modelName: string): string {
  const name = modelName.toLowerCase();
  if (isQwen4Model(name)) return 'qwen4';
  const families = [
    'qwen35', 'qwen3', 'qwen25', 'qwen2',
    'mistral', 'devstral', 'magistral',
    'deepseek', 'gemma', 'llama',
    'command-r', 'phi', 'granite',
  ];
  for (const family of families) {
    if (name.includes(family)) return family;
  }
  return 'unknown';
}

export function inferParamSize(modelName: string): string {
  const name = modelName.toLowerCase();
  // Match largest / longest parameter token first so MoE names like
  // "Qwen4-35B-A3B" resolve to "35b" instead of "3b".
  const sizes = ['405b', '70b', '35b', '22b', '14b', '9b', '8b', '7b', '3b', '2b', '1b'];
  for (const size of sizes) {
    if (new RegExp(`(?:^|[^a-z0-9])${size}(?:$|[^a-z0-9])`).test(name)) return size;
  }
  for (const size of sizes) {
    if (name.includes(size)) return size;
  }
  return 'unknown';
}

export function inferQuantization(modelName: string): string {
  const name = modelName.toLowerCase();
  const quants = [
    'ud-q8_k_xl', 'q8_k_xl', 'q8_0',
    'ud-q6_k_xl', 'q6_k_xl', 'q6_k',
    'ud-q5_k_xl', 'q5_k_xl', 'q5_k', 'q5_1',
    'ud-q4_k_xl', 'q4_k_xl', 'q4_k', 'iq4_xs', 'iq4_nl', 'q4_1',
    'ud-q3_k_xl', 'q3_k_xl', 'q3_k', 'iq3_xxs', 'iq3_m',
    'ud-iq2_xxs', 'iq2_xxs', 'q2_k', 'ud-iq1_m', 'ud-iq1_s',
  ];
  for (const q of quants) {
    if (name.includes(q)) return q;
  }
  return 'q4_1';
}