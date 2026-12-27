/**
 * OpenRouter Provider — multi-model access via OpenAI-compatible API.
 *
 * Streaming: SSE (Server-Sent Events) identical to OpenAI format
 * Tools: OpenAI function calling format (streamed incrementally)
 * Model list: Fetched dynamically from OpenRouter /api/v1/models endpoint
 *
 * Differences from OpenAI:
 * - Base URL: https://openrouter.ai/api/v1/chat/completions
 * - Extra headers: HTTP-Referer, X-Title
 * - Model IDs use provider/model-name format (e.g. google/gemini-2.5-flash-preview-05-20)
 * - Free models identified by pricing.prompt === "0"
 */

import { credentialTransportError } from './endpoint-validation';
import { describeError } from './error-detail';
import { ChatStreamReader, SseLines, chatErrorText } from './openai-compat';
import * as crypto from 'crypto';
import log from 'electron-log';
import type {
  AIProvider,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  UnifiedToolDef,
} from './types';
import { providerEndpoint, OPENROUTER_API_URL } from './types';

// ─── OpenRouter API Types ────────────────────────────────────────────────────

interface OpenRouterToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

interface OpenRouterModelEntry {
  id: string;
  name: string;
  context_length: number;
  pricing: {
    prompt: string;
    completion: string;
  };
  top_provider?: {
    max_completion_tokens?: number;
  };
  /** What a request to this model may carry, e.g. "tools", "reasoning". */
  supported_parameters?: string[];
  architecture?: {
    input_modalities?: string[];
    modality?: string;
    tokenizer?: string;
    instruct_type?: string | null;
  };
}

interface OpenRouterModelsResponse {
  data: OpenRouterModelEntry[];
}

// ─── Known tool-capable model patterns ───────────────────────────────────────

const TOOL_CAPABLE_PATTERNS = [
  /^openai\//,
  /^anthropic\//,
  /^google\//,
  /^mistralai\//,
  /^meta-llama\/llama-4/,
  /^meta-llama\/llama-3\.[1-3]/,
  /^cohere\//,
  /^deepseek\//,
  /^qwen\//,
];

const THINKING_CAPABLE_PATTERNS = [
  /\bo[34]-mini\b/,
  /\bo3\b/,
  /\bo1\b/,
  /thinking/i,
  /deepseek-r1/i,
  /qwq/i,
];

// ─── OpenRouterProvider ──────────────────────────────────────────────────────

export class OpenRouterProvider implements AIProvider {
  readonly id = 'openrouter' as const;
  readonly displayName = 'OpenRouter (Multi-Model)';

  private apiKey: string = '';
  private baseUrl: string = OPENROUTER_API_URL;
  private enabled: boolean = false;
  private modelsCache: { key: string; models: ProviderModelInfo[]; expiresAt: number } | null = null;

  isConfigured(): boolean {
    return this.enabled && this.apiKey.length > 0;
  }

  configure(config: ProviderConfig): void {
    this.enabled = config.enabled;
    this.apiKey = config.apiKey?.trim() ?? '';
    this.baseUrl = providerEndpoint(config.baseUrl, OPENROUTER_API_URL, 'chat/completions');
    this.modelsCache = null;
  }

  dispose(): void {
    this.apiKey = '';
    this.modelsCache = null;
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  async listModels(): Promise<ProviderModelInfo[]> {
    const error = credentialTransportError(this.baseUrl);
    if (error) throw new Error(error);
    const cacheKey = `${this.baseUrl}|${this.apiKey}`;
    const now = Date.now();
    if (this.modelsCache && this.modelsCache.key === cacheKey && now < this.modelsCache.expiresAt) {
      return this.modelsCache.models;
    }
    try {
      const response = await fetch(this.baseUrl.replace(/\/chat\/completions$/, '') + '/models', {
        redirect: 'error',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'HTTP-Referer': 'https://vibeide.app',
          'X-Title': 'Vibe',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        log.warn(`[OpenRouterProvider] /api/v1/models returned ${response.status}`);
        return [];
      }

      const data = (await response.json()) as OpenRouterModelsResponse;
      if (!data.data || !Array.isArray(data.data)) {
        log.warn('[OpenRouterProvider] Unexpected models response format');
        return [];
      }

      const models: ProviderModelInfo[] = data.data.map((entry) => {
        const isFree = entry.pricing.prompt === '0' && entry.pricing.completion === '0';
        const family = this.extractFamily(entry.id);
        // OpenRouter says what each model accepts; the name is only a fallback.
        const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : null;
        const supportsTools = params ? params.includes('tools') : TOOL_CAPABLE_PATTERNS.some((p) => p.test(entry.id));
        const supportsThinking = params ? params.includes('reasoning') || params.includes('include_reasoning') : THINKING_CAPABLE_PATTERNS.some((p) => p.test(entry.id));
        const inputs = entry.architecture?.input_modalities;
        const supportsVision = Array.isArray(inputs) ? inputs.includes('image') : /image/.test(entry.architecture?.modality ?? '');

        return {
          id: entry.id,
          displayName: entry.name,
          provider: 'openrouter' as const,
          supportsTools,
          supportsThinking,
          supportsVision,
          contextLength: entry.context_length,
          family,
          isFree,
          metadata: {
            promptPricing: entry.pricing.prompt,
            completionPricing: entry.pricing.completion,
          },
        };
      });

      log.info(`[OpenRouterProvider] Fetched ${models.length} models from OpenRouter`);
      this.modelsCache = { key: cacheKey, models, expiresAt: Date.now() + 10 * 60_000 };
      return models;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[OpenRouterProvider] Failed to fetch models: ${msg}`);
      return [];
    }
  }

  // ── Streaming Chat Completion ───────────────────────────────────────────

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    const error = credentialTransportError(this.baseUrl);
    if (error) {
      yield { type: 'error', error };
      return;
    }
    const messages = this.buildMessages(request);
    const tools = request.tools ? this.formatToolsForProvider(request.tools) : undefined;

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      stream: true,
    };

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.topP !== undefined) {
      body.top_p = request.topP;
    }
    if (request.maxTokens !== undefined) {
      body.max_tokens = request.maxTokens;
    }
    if (tools && Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
    }
    if (request.format === 'json') {
      body.response_format = { type: 'json_object' };
    } else if (request.format && typeof request.format === 'object') {
      body.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'vibe_structured',
          strict: true,
          schema: request.format,
        },
      };
    }
    if (request.enableWebSearch) {
      body.plugins = [{ id: 'web' }];
    }
    // OpenRouter has one way to ask any model to reason: `reasoning`. It turns that into
    // whatever the model behind it wants (an effort, or a budget of tokens).
    if (request.reasoningEffort !== undefined) {
      body.reasoning = { effort: request.reasoningEffort };
    } else if (request.enableThinking) {
      body.reasoning = request.thinkingBudget && request.thinkingBudget > 0 ? { max_tokens: request.thinkingBudget } : { effort: 'high' };
      const currentMax = body.max_tokens as number | undefined;
      // The answer needs room after the thinking.
      if (currentMax !== undefined && request.thinkingBudget && currentMax < request.thinkingBudget + 4096) {
        body.max_tokens = request.thinkingBudget + 4096;
      }
    }

    // Request usage data in streaming mode
    body.stream_options = { include_usage: true };

    let res: Response;
    try {
      res = await fetch(this.baseUrl, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://vibeide.app',
          'X-Title': 'Vibe',
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      const msg = describeError(err);
      log.error(`[OpenRouterProvider] Request failed: ${msg}`);
      yield {
        type: 'error',
        error: `OpenRouter request failed: ${msg}`,
        isRateLimit: false,
      };
      return;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const isRateLimit = res.status === 429 || res.status === 503 || res.status === 529;
      const rateLimitReason = res.status === 429 ? 'RATE_LIMIT_EXCEEDED' as const
        : (res.status === 503 || res.status === 529) ? 'SERVER_ERROR' as const
        : undefined;
      yield {
        type: 'error',
        error: chatErrorText('OpenRouter', res.status, errText),
        statusCode: res.status,
        isRateLimit,
        ...(rateLimitReason ? { rateLimitReason } : {}),
      };
      return;
    }

    const reader = res.body;
    if (!reader) {
      yield { type: 'error', error: 'No response body from OpenRouter' };
      return;
    }

    const stream = new ChatStreamReader('OpenRouter', () => crypto.randomUUID().slice(0, 8));
    const lines = new SseLines();
    const decoder = new TextDecoder();
    for await (const chunk of reader as AsyncIterable<Uint8Array>) {
      if (request.signal?.aborted) break;
      for (const payload of lines.push(decoder.decode(chunk, { stream: true }))) yield* stream.data(payload);
    }
    for (const payload of lines.rest()) yield* stream.data(payload);
    yield* stream.end(!!request.signal?.aborted);
  }

  // ── Tool Format Translation ─────────────────────────────────────────────

  formatToolsForProvider(tools: UnifiedToolDef[]): OpenRouterToolDef[] {
    return tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: 'object' as const,
          properties: this.buildProperties(tool.parameters.properties),
          required: tool.parameters.required,
        },
      },
    }));
  }

  // ── Private: Message Building ───────────────────────────────────────────

  private buildMessages(
    request: ProviderRequest,
  ): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];
    let pendingToolImages: Array<Record<string, unknown>> = [];
    const flushPendingToolImages = (): void => {
      if (pendingToolImages.length === 0) return;
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: '[Tool screenshot attachment]' },
          ...pendingToolImages,
        ],
      });
      pendingToolImages = [];
    };

    for (const msg of request.messages) {
      if (msg.role === 'tool') {
        // Tool result messages use OpenAI-compatible tool result format
        messages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId ?? '',
          content: msg.content,
        });
        if (msg.contentParts && msg.contentParts.length > 0) {
          for (const part of msg.contentParts) {
            if (part.type === 'image' && part.source.data) {
              pendingToolImages.push({
                type: 'image_url',
                image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
              });
            }
          }
        }
        continue;
      }

      flushPendingToolImages();

      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        // Assistant message with tool calls
        messages.push({
          role: 'assistant',
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          })),
        });
        continue;
      }

      // System, user, or plain assistant messages
      if (msg.contentParts && msg.contentParts.length > 0 && msg.role === 'user') {
        const parts = msg.contentParts.map((part) => {
          if (part.type === 'text') return { type: 'text' as const, text: part.text };
          if (part.type === 'image') {
            return {
              type: 'image_url' as const,
              image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
            };
          }
          if (part.type === 'document') {
            return {
              type: 'text' as const,
              text: `[Attached document: ${part.name} (${part.source.media_type})]`,
            };
          }
          return {
            type: 'text' as const,
            text: `[Attached media: ${part.name} (${part.source.media_type})]`,
          };
        });
        messages.push({ role: msg.role, content: parts });
      } else {
        messages.push({
          role: msg.role,
          content: msg.content,
        });
      }
    }

    flushPendingToolImages();

    return messages;
  }

  // ── Private: Build JSON Schema properties for tool parameters ───────────

  private buildProperties(
    props: Record<string, { type: string; description: string; enum?: string[]; items?: unknown; properties?: Record<string, unknown>; required?: string[] }>,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [name, prop] of Object.entries(props)) {
      const entry: Record<string, unknown> = {
        type: prop.type,
        description: prop.description,
      };
      if (prop.enum) {
        entry.enum = prop.enum;
      }
      if (prop.items) {
        entry.items = prop.items;
      }
      if (prop.properties) {
        entry.properties = prop.properties;
      }
      if (prop.required) {
        entry.required = prop.required;
      }
      result[name] = entry;
    }

    return result;
  }

  // ── Private: Extract model family from provider/model-name ID ───────────

  private extractFamily(modelId: string): string {
    // Model IDs are like "google/gemini-2.5-flash", "meta-llama/llama-4-maverick"
    const parts = modelId.split('/');
    if (parts.length >= 2) {
      // Use the model name part, take first segment before version numbers
      const modelName = parts[1];
      const familyMatch = /^([a-zA-Z][\w-]*?)(?:-\d|$)/.exec(modelName);
      if (familyMatch) return familyMatch[1];
      return modelName;
    }
    return modelId;
  }

  // ── Private: Finalize accumulated tool calls ────────────────────────────

}
