/**
 * OpenAI Provider — GPT models via the OpenAI Chat Completions API.
 *
 * Streaming: SSE (Server-Sent Events) with `data: {json}` lines and `data: [DONE]` sentinel
 * Tools: OpenAI function calling format (tool calls streamed incrementally across chunks)
 * Model list: Curated set of GPT-4.1 / o3 / o4 models
 */

import { describeError } from './error-detail';
import { ChatStreamReader, SseLines, chatErrorText, fetchOpenAiModels, openAiFields } from './openai-compat';
import * as crypto from 'crypto';
import log from 'electron-log';
import type {
  AIProvider,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  ProviderToolCall,
  TokenUsage,
  UnifiedToolDef,
} from './types';
import { providerEndpoint, OPENAI_API_URL } from './types';

// ─── OpenAI API Types ────────────────────────────────────────────────────────

interface OpenAIToolDef {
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

/** Returns true when a model requires OpenAI's Responses API (e.g. Codex models). */
export function isResponsesApiModel(model: string): boolean {
  return /\bcodex\b/i.test(model);
}

// ─── Curated Model List ──────────────────────────────────────────────────────

const OPENAI_MODELS: ProviderModelInfo[] = [
  {
    id: 'gpt-4.1',
    displayName: 'GPT-4.1',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: false,
    contextLength: 128_000,
    family: 'gpt-4.1',
    isFree: false,
    metadata: {},
  },
  {
    id: 'gpt-4.1-mini',
    displayName: 'GPT-4.1 Mini',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: false,
    contextLength: 128_000,
    family: 'gpt-4.1',
    isFree: false,
    metadata: {},
  },
  {
    id: 'gpt-4.1-nano',
    displayName: 'GPT-4.1 Nano',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: false,
    contextLength: 128_000,
    family: 'gpt-4.1',
    isFree: false,
    metadata: {},
  },
  {
    id: 'o3',
    displayName: 'o3',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: true,
    contextLength: 200_000,
    family: 'o3',
    isFree: false,
    metadata: {},
  },
  {
    id: 'o4-mini',
    displayName: 'o4-mini',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: true,
    contextLength: 200_000,
    family: 'o4',
    isFree: false,
    metadata: {},
  },
  {
    id: 'codex-mini-latest',
    displayName: 'Codex Mini',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: true,
    contextLength: 200_000,
    family: 'codex',
    isFree: false,
    metadata: { apiMode: 'responses' },
  },
  {
    id: 'gpt-5-codex',
    displayName: 'GPT-5 Codex',
    provider: 'openai',
    supportsTools: true,
    supportsThinking: true,
    contextLength: 200_000,
    family: 'gpt-5',
    isFree: false,
    metadata: { apiMode: 'responses' },
  },
];

// ─── OpenAIProvider ──────────────────────────────────────────────────────────

export class OpenAIProvider implements AIProvider {
  readonly id = 'openai' as const;
  readonly displayName = 'OpenAI (GPT)';

  private apiKey: string = '';
  private baseUrl: string = OPENAI_API_URL;
  private discoveryRevision = 0;
  private enabled: boolean = false;
  /** The models this key can use, as last read from the API. */
  private models: ProviderModelInfo[] | null = null;
  private modelsReadAt = 0;

  isConfigured(): boolean {
    return this.enabled && this.apiKey.length > 0;
  }

  configure(config: ProviderConfig): void {
    this.enabled = config.enabled;
    const key = config.apiKey?.trim() ?? '';
    const url = providerEndpoint(config.baseUrl, OPENAI_API_URL, 'chat/completions');
    if (key !== this.apiKey || url !== this.baseUrl) {
      this.discoveryRevision++;
      this.models = null;
    }
    this.apiKey = key;
    this.baseUrl = url;
  }

  dispose(): void {
    this.apiKey = '';
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  /**
   * The chat models this key can use, read from the API and remembered for ten minutes.
   * The built-in list is what is shown when that cannot be done; it goes out of date, so
   * the live list is always preferred.
   */
  async listModels(): Promise<ProviderModelInfo[]> {
    const revision = this.discoveryRevision;
    if (this.models && Date.now() - this.modelsReadAt < 10 * 60_000) return this.models;
    if (!this.apiKey) return OPENAI_MODELS;
    try {
      const models = await fetchOpenAiModels(this.baseUrl, this.apiKey, OPENAI_MODELS);
      if (revision !== this.discoveryRevision) return [];
      if (models.length > 0) {
        this.models = models;
        this.modelsReadAt = Date.now();
        return models;
      }
    } catch (err: unknown) {
      log.warn(`[OpenAIProvider] Could not read the model list: ${describeError(err)}`);
    }
    return this.models ?? OPENAI_MODELS;
  }

  // ── Streaming Chat Completion ───────────────────────────────────────────

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    if (this.baseUrl.endsWith('/responses') || isResponsesApiModel(request.model) || request.enableWebSearch) {
      yield* this.streamViaResponsesApi(request);
      return;
    }

    const messages = this.buildMessages(request);
    const tools = request.tools ? this.formatToolsForProvider(request.tools) : undefined;

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      stream: true,
    };

    // Sampling, length and reasoning differ by model and by server: see openai-compat.ts.
    Object.assign(body, openAiFields(request.model, request, /(^|\.)openai\.com$/i.test(hostOf(this.baseUrl))));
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

    // Request usage data in streaming mode
    body.stream_options = { include_usage: true };

    let res: Response;
    try {
      res = await fetch(this.baseUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      const msg = describeError(err);
      log.error(`[OpenAIProvider] Request failed: ${msg}`);
      yield {
        type: 'error',
        error: `OpenAI request failed: ${msg}`,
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
        error: chatErrorText('OpenAI', res.status, errText),
        statusCode: res.status,
        isRateLimit,
        ...(rateLimitReason ? { rateLimitReason } : {}),
      };
      return;
    }

    const reader = res.body;
    if (!reader) {
      yield { type: 'error', error: 'No response body from OpenAI' };
      return;
    }

    const stream = new ChatStreamReader('OpenAI', () => crypto.randomUUID().slice(0, 8));
    const lines = new SseLines();
    const decoder = new TextDecoder();
    let cacheReadTokens: number | undefined;
    const inspectCachedTokens = (payload: string): void => {
      if (!payload || payload === '[DONE]' || !payload.includes('cached_tokens')) return;
      try {
        const parsed = JSON.parse(payload) as { usage?: { prompt_tokens_details?: { cached_tokens?: number } } };
        const cached = parsed.usage?.prompt_tokens_details?.cached_tokens;
        if (typeof cached === 'number') cacheReadTokens = cached;
      } catch {
        // Ignore malformed SSE payload; ChatStreamReader handles parsing
      }
    };
    for await (const chunk of reader as AsyncIterable<Uint8Array>) {
      if (request.signal?.aborted) break;
      for (const payload of lines.push(decoder.decode(chunk, { stream: true }))) {
        inspectCachedTokens(payload);
        yield* stream.data(payload);
      }
    }
    for (const payload of lines.rest()) {
      inspectCachedTokens(payload);
      yield* stream.data(payload);
    }
    for (const outChunk of stream.end(!!request.signal?.aborted)) {
      if (outChunk.type === 'done' && outChunk.usage && cacheReadTokens !== undefined) {
        yield { ...outChunk, usage: { ...outChunk.usage, cacheReadTokens } };
      } else {
        yield outChunk;
      }
    }
  }

  // ── Streaming via OpenAI Responses API (/v1/responses) ──────────────────

  private async *streamViaResponsesApi(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    const { instructions, input } = this.buildResponsesInput(request);

    const body: Record<string, unknown> = {
      model: request.model,
      input,
      stream: true,
    };

    if (instructions) {
      body.instructions = instructions;
    }

    const tools: Array<Record<string, unknown>> = [];
    if (request.tools && request.tools.length > 0) {
      for (const tool of request.tools) {
        tools.push({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: {
            type: 'object',
            properties: this.buildProperties(tool.parameters.properties),
            required: tool.parameters.required,
          },
        });
      }
    }
    if (request.enableWebSearch) {
      tools.push({ type: 'web_search_preview' });
    }
    if (tools.length > 0) {
      body.tools = tools;
    }

    if (request.enableThinking) {
      body.reasoning = { effort: request.reasoningEffort ?? 'high' };
    }
    if (request.previousResponseId) {
      body.previous_response_id = request.previousResponseId;
    }
    if (request.maxTokens !== undefined) {
      body.max_output_tokens = request.maxTokens;
    }
    // Forward sampling parameters on non-reasoning models (D-30)
    const isReasoning = /^(?:o[134]|gpt-5)/i.test(request.model);
    if (!isReasoning) {
      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.topP !== undefined) body.top_p = request.topP;
    }
    // Forward structured output format in Responses API (D-30)
    if (request.format === 'json') {
      body.text = { format: { type: 'json_object' } };
    } else if (request.format && typeof request.format === 'object') {
      body.text = {
        format: {
          type: 'json_schema',
          name: 'vibe_structured',
          strict: true,
          schema: request.format,
        },
      };
    }

    const responsesUrl = this.baseUrl.endsWith('/responses')
      ? this.baseUrl
      : `${this.baseUrl.replace(/\/chat\/completions\/?$/, '')}/responses`;

    let res: Response;
    try {
      res = await fetch(responsesUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      const msg = describeError(err);
      log.error(`[OpenAIProvider] Responses API request failed: ${msg}`);
      yield {
        type: 'error',
        error: `OpenAI request failed: ${msg}`,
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
        error: chatErrorText('OpenAI', res.status, errText),
        statusCode: res.status,
        isRateLimit,
        ...(rateLimitReason ? { rateLimitReason } : {}),
      };
      return;
    }

    const reader = res.body;
    if (!reader) {
      yield { type: 'error', error: 'No response body from OpenAI' };
      return;
    }

    interface ActiveResponsesFnCall {
      callId: string;
      name: string;
      arguments: string;
    }

    const activeFnCalls = new Map<string, ActiveResponsesFnCall>();
    const lines = new SseLines();
    const decoder = new TextDecoder();
    let finished = false;

    const processPayload = (payload: string): ProviderStreamChunk[] => {
      if (!payload || payload === '[DONE]') return [];
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return [];
      }

      const type = evt.type;
      if (type === 'response.output_text.delta') {
        const delta = evt.delta;
        if (typeof delta === 'string' && delta.length > 0) {
          return [{ type: 'text', text: delta }];
        }
        return [];
      }

      if (type === 'response.reasoning_summary_text.delta') {
        const delta = evt.delta;
        if (typeof delta === 'string' && delta.length > 0) {
          return [{ type: 'thinking', text: delta }];
        }
        return [];
      }

      if (type === 'response.output_item.added') {
        const item = evt.item as { type?: string; id?: string; call_id?: string; name?: string; arguments?: string } | undefined;
        if (item?.type === 'function_call') {
          const entry: ActiveResponsesFnCall = {
            callId: item.call_id || item.id || crypto.randomUUID().slice(0, 8),
            name: item.name ?? '',
            arguments: typeof item.arguments === 'string' ? item.arguments : '',
          };
          if (item.id) activeFnCalls.set(item.id, entry);
          if (typeof evt.output_index === 'number') activeFnCalls.set(`idx:${evt.output_index}`, entry);
        }
        return [];
      }

      if (type === 'response.function_call_arguments.delta') {
        const delta = typeof evt.delta === 'string' ? evt.delta : '';
        if (delta) {
          const entry = (typeof evt.item_id === 'string' ? activeFnCalls.get(evt.item_id) : undefined)
            ?? (typeof evt.output_index === 'number' ? activeFnCalls.get(`idx:${evt.output_index}`) : undefined);
          if (entry) entry.arguments += delta;
        }
        return [];
      }

      if (type === 'response.output_item.done') {
        const item = evt.item as { type?: string; id?: string; call_id?: string; name?: string; arguments?: string } | undefined;
        if (item?.type === 'function_call') {
          const entry = (item.id ? activeFnCalls.get(item.id) : undefined)
            ?? (typeof evt.output_index === 'number' ? activeFnCalls.get(`idx:${evt.output_index}`) : undefined);
          if (item.id) activeFnCalls.delete(item.id);
          if (typeof evt.output_index === 'number') activeFnCalls.delete(`idx:${evt.output_index}`);

          const callId = entry?.callId || item.call_id || item.id || crypto.randomUUID().slice(0, 8);
          const name = entry?.name || item.name || '';
          const rawArgs = (entry?.arguments && entry.arguments.trim().length > 0)
            ? entry.arguments
            : (typeof item.arguments === 'string' ? item.arguments : '');

          let args: Record<string, unknown> = {};
          if (rawArgs.trim()) {
            try {
              args = JSON.parse(rawArgs) as Record<string, unknown>;
            } catch {
              return [{
                type: 'error',
                error: `OpenAI sent arguments for the tool "${name}" that are not valid JSON: ${rawArgs.slice(0, 200)}`,
              }];
            }
          }
          const toolCall: ProviderToolCall = { id: callId, name, arguments: args };
          return [{ type: 'tool_calls', toolCalls: [toolCall] }];
        }
        return [];
      }

      if (type === 'response.output_text.annotation.added') {
        const annotation = evt.annotation as { type?: string; title?: string; url?: string } | undefined;
        if (annotation?.type === 'url_citation' && annotation.url) {
          return [{
            type: 'citations',
            citations: [{ title: annotation.title || annotation.url, url: annotation.url }],
          }];
        }
        return [];
      }

      if (type === 'response.completed') {
        finished = true;
        const response = evt.response as {
          id?: string;
          status?: string;
          incomplete_details?: { reason?: string } | null;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            total_tokens?: number;
            input_tokens_details?: { cached_tokens?: number };
          };
        } | undefined;

        const doneReason = response?.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens'
          ? 'length'
          : 'stop';

        let usage: TokenUsage | undefined;
        if (response?.usage) {
          const promptTokens = response.usage.input_tokens ?? 0;
          const completionTokens = response.usage.output_tokens ?? 0;
          const totalTokens = response.usage.total_tokens ?? (promptTokens + completionTokens);
          const cached = response.usage.input_tokens_details?.cached_tokens;
          usage = {
            promptTokens,
            completionTokens,
            totalTokens,
            ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}),
          };
        }

        return [{
          type: 'done',
          doneReason,
          ...(response?.id ? { responseId: response.id } : {}),
          ...(usage ? { usage } : {}),
        }];
      }

      if (type === 'error' || type === 'response.failed') {
        finished = true;
        const errObj = (evt.error ?? (evt.response as { error?: unknown } | undefined)?.error) as { message?: string } | string | undefined;
        const message = typeof errObj === 'string' ? errObj : errObj?.message ?? 'Unknown Responses API error';
        return [{ type: 'error', error: `OpenAI stream error: ${message}` }];
      }

      return [];
    };

    for await (const chunk of reader as AsyncIterable<Uint8Array>) {
      if (request.signal?.aborted) break;
      for (const payload of lines.push(decoder.decode(chunk, { stream: true }))) {
        for (const out of processPayload(payload)) {
          yield out;
        }
      }
    }
    for (const payload of lines.rest()) {
      for (const out of processPayload(payload)) {
        yield out;
      }
    }

    if (request.signal?.aborted) {
      if (!finished) yield { type: 'done', doneReason: 'abort' };
    } else if (!finished) {
      yield {
        type: 'error',
        error: 'The connection to OpenAI closed before the reply was complete.',
        rateLimitReason: 'SERVER_ERROR',
      };
    }
  }

  private buildResponsesInput(
    request: ProviderRequest,
  ): { instructions: string | undefined; input: Array<Record<string, unknown>> } {
    const systemParts: string[] = [];
    const input: Array<Record<string, unknown>> = [];

    for (const msg of request.messages) {
      if (msg.role === 'system') {
        if (msg.content) systemParts.push(msg.content);
        continue;
      }

      if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId ?? '',
          output: msg.content,
        });
        if (msg.contentParts && msg.contentParts.length > 0) {
          const imageParts: Array<Record<string, unknown>> = [];
          for (const part of msg.contentParts) {
            if (part.type === 'image' && part.source.data) {
              imageParts.push({
                type: 'input_image',
                image_url: `data:${part.source.media_type};base64,${part.source.data}`,
              });
            }
          }
          if (imageParts.length > 0) {
            input.push({
              role: 'user',
              content: imageParts,
            });
          }
        }
        continue;
      }

      if (msg.role === 'assistant') {
        if (msg.content) {
          input.push({ role: 'assistant', content: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            input.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            });
          }
        }
        continue;
      }

      // User message
      if (msg.contentParts && msg.contentParts.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        for (const part of msg.contentParts) {
          if (part.type === 'text') {
            parts.push({ type: 'input_text', text: part.text });
          } else if (part.type === 'image') {
            parts.push({
              type: 'input_image',
              image_url: `data:${part.source.media_type};base64,${part.source.data}`,
            });
          } else if (part.type === 'document') {
            parts.push({
              type: 'input_file',
              filename: part.name,
              file_data: `data:${part.source.media_type};base64,${part.source.data}`,
            });
          } else if (part.type === 'media') {
            if (part.source.type === 'base64') {
              parts.push({
                type: 'input_file',
                filename: part.name,
                file_data: `data:${part.source.media_type};base64,${part.source.data}`,
              });
            } else {
              parts.push({
                type: 'input_text',
                text: `[Attached media: ${part.name} (${part.source.data})]`,
              });
            }
          }
        }
        input.push({ role: 'user', content: parts });
      } else {
        input.push({ role: 'user', content: msg.content });
      }
    }

    return {
      instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
      input,
    };
  }

  // ── Tool Format Translation ─────────────────────────────────────────────

  formatToolsForProvider(tools: UnifiedToolDef[]): OpenAIToolDef[] {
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
        // Tool result messages use OpenAI's tool result format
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
        const parts: Array<Record<string, unknown>> = [];
        for (const part of msg.contentParts) {
          if (part.type === 'text') {
            parts.push({ type: 'text', text: part.text });
          } else if (part.type === 'image') {
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` },
            });
          } else if (part.type === 'document') {
            parts.push({
              type: 'file',
              file: {
                filename: part.name,
                file_data: `data:${part.source.media_type};base64,${part.source.data}`,
              },
            });
          } else if (part.type === 'media') {
            parts.push({
              type: 'text',
              text: `[Attached media: ${part.name} (${part.source.media_type})]`,
            });
          }
        }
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

  // ── Private: Finalize accumulated tool calls ────────────────────────────

}

/** The host of an address, or '' when it is not one. */
function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}
