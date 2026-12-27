/**
 * Anthropic Provider — Claude model inference via Anthropic Messages API.
 *
 * Streaming: Server-Sent Events (SSE)
 * Tools: Native tool_use content blocks with input_json_delta accumulation
 * Thinking: Extended thinking via thinking content blocks
 *
 * Uses raw fetch + SSE parsing (no SDK dependency).
 */

import { credentialTransportError } from './endpoint-validation';
import { describeError } from './error-detail';
import log from 'electron-log';
import type {
  AIProvider,
  CitationRef,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  ProviderToolCall,
  UnifiedToolDef,
} from './types';
import { providerEndpoint, ANTHROPIC_API_URL, ANTHROPIC_API_VERSION } from './types';
import { ANTHROPIC_FALLBACK_MODELS, ThinkingMemory, anthropicErrorText, fetchAnthropicModels, thinkingPlan, type ThinkingBlock } from './anthropic-models';

// ─── Anthropic API Types ─────────────────────────────────────────────────────

/** Tool definition in Anthropic's native format */
interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
  };
  cache_control?: { type: 'ephemeral' };
}

/** Content block types for Anthropic request messages */
interface AnthropicTextContent {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
}

interface AnthropicToolUseContent {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface AnthropicToolResultContent {
  type: 'tool_result';
  tool_use_id: string;
  content: string | Array<AnthropicTextContent | AnthropicImageContent>;
  is_error?: boolean;
  cache_control?: { type: 'ephemeral' };
}

interface AnthropicImageContent {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
  cache_control?: { type: 'ephemeral' };
}

interface AnthropicDocumentContent {
  type: 'document';
  source: { type: 'base64'; media_type: 'application/pdf'; data: string };
  cache_control?: { type: 'ephemeral' };
}

type AnthropicRequestContent =
  | ThinkingBlock
  | AnthropicTextContent
  | AnthropicToolUseContent
  | AnthropicToolResultContent
  | AnthropicImageContent
  | AnthropicDocumentContent;

interface AnthropicRequestMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicRequestContent[];
}

// ─── SSE Event Data Types ────────────────────────────────────────────────────

interface SSEMessageStartData {
  type: 'message_start';
  message: {
    id: string;
    type: string;
    role: string;
    model: string;
    usage: { input_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  };
}

interface SSEContentBlockStartData {
  type: 'content_block_start';
  index: number;
  content_block: {
    type: 'text' | 'tool_use' | 'thinking' | 'redacted_thinking' | 'web_search_tool_result' | 'server_tool_use';
    id?: string;
    name?: string;
    thinking?: string;
    signature?: string;
    data?: string;
    content?: Array<{
      type?: string;
      title?: string;
      url?: string;
    }>;
  };
}

interface SSEContentBlockDeltaData {
  type: 'content_block_delta';
  index: number;
  delta: {
    type: 'text_delta' | 'input_json_delta' | 'thinking_delta' | 'signature_delta';
    text?: string;
    partial_json?: string;
    thinking?: string;
    signature?: string;
  };
}

interface SSEContentBlockStopData {
  type: 'content_block_stop';
  index: number;
}

interface SSEMessageDeltaData {
  type: 'message_delta';
  delta: { stop_reason: string };
  usage: { output_tokens: number };
}

interface SSEErrorData {
  type: 'error';
  error: { type: string; message: string };
}

/** Accumulates partial JSON fragments for an in-progress tool_use block */
interface ActiveToolUseBlock {
  id: string;
  name: string;
  jsonFragments: string[];
}

/** Default max output tokens when not specified in request */
const DEFAULT_MAX_TOKENS = 8192;

/** Default thinking budget in tokens */
const DEFAULT_THINKING_BUDGET = 10000;

/** Synthetic tool name used to emulate JSON Schema structured output on Anthropic */
const STRUCTURED_OUTPUT_TOOL = '__vibe_structured_output';

// ─── AnthropicProvider ───────────────────────────────────────────────────────

export class AnthropicProvider implements AIProvider {
  readonly id = 'anthropic' as const;
  readonly displayName = 'Anthropic (Claude)';

  private apiKey: string = '';
  private messagesUrl = ANTHROPIC_API_URL;
  private endpointError?: string;
  private discoveryRevision = 0;
  private enabled: boolean = false;
  /** The models this key can use, as last read from the Models API. */
  private models: ProviderModelInfo[] | null = null;
  private modelsReadAt = 0;
  private readonly thinkingMemory = new ThinkingMemory();

  isConfigured(): boolean {
    return this.enabled && this.apiKey.length > 0;
  }

  configure(config: ProviderConfig): void {
    this.endpointError = config.baseUrl?.trim() ? credentialTransportError(config.baseUrl) : undefined;
    this.enabled = config.enabled;
    const key = config.apiKey?.trim() ?? '';
    const url = providerEndpoint(config.baseUrl, ANTHROPIC_API_URL, 'messages');
    if (url !== this.messagesUrl || key !== this.apiKey) {
      this.discoveryRevision++;
      this.models = null;
    }
    this.messagesUrl = url;
    this.apiKey = key;
  }

  dispose(): void {
    // No persistent connections to clean up
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  /**
   * The models this key can use, read from Anthropic and remembered for ten minutes. When
   * that cannot be done (no key yet, no network) the current models are listed from a
   * built-in list, so there is still something to pick.
   */
  async listModels(): Promise<ProviderModelInfo[]> {
    if (this.endpointError) throw new Error(this.endpointError);
    const revision = this.discoveryRevision;
    if (this.models && Date.now() - this.modelsReadAt < 10 * 60_000) return this.models;
    if (!this.apiKey) return ANTHROPIC_FALLBACK_MODELS;
    try {
      const models = await fetchAnthropicModels(this.apiKey, ANTHROPIC_API_VERSION, undefined, this.messagesUrl.replace(/\/messages$/, '') + '/models');
      if (revision !== this.discoveryRevision) return [];
      if (models.length > 0) {
        this.models = models;
        this.modelsReadAt = Date.now();
        return models;
      }
    } catch (err: unknown) {
      log.warn(`[AnthropicProvider] Could not read the model list: ${describeError(err)}`);
    }
    return this.models ?? ANTHROPIC_FALLBACK_MODELS;
  }

  // ── Streaming Chat Completion ───────────────────────────────────────────

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    if (this.endpointError) {
      yield { type: 'error', error: this.endpointError };
      return;
    }
    const { systemPrompt, messages } = this.buildMessages(request);
    const tools = request.tools ? this.formatToolsForProvider(request.tools) : undefined;
    const cachingEnabled = request.enablePromptCaching !== false;

    if (cachingEnabled && messages.length >= 2) {
      // Breakpoint 3: attach an ephemeral cache breakpoint to the last user message
      // before the final message so prior turns hit cache immediately.
      for (let i = messages.length - 2; i >= 0; i--) {
        const msg = messages[i];
        if (msg.role !== 'user') continue;
        if (typeof msg.content === 'string') {
          msg.content = [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }];
        } else if (Array.isArray(msg.content) && msg.content.length > 0) {
          const lastBlock = msg.content[msg.content.length - 1];
          if (lastBlock.type === 'text' || lastBlock.type === 'tool_result' || lastBlock.type === 'image' || lastBlock.type === 'document') {
            lastBlock.cache_control = { type: 'ephemeral' };
          }
        }
        break;
      }

      // Breakpoint 4 (Anthropic allows up to 4): when the final message is a user
      // Breakpoint 4: When the final message in a multi-turn tool loop (or carrying
      // substantial/multiple tool_result blocks) is a user tool_result turn, cache it
      // on Turn T so Turn T+1 reads the tool outputs from cache instead of re-prefilling
      // them one turn late (avoiding cache-write overhead on tiny single-turn results).
      const finalMsg = messages[messages.length - 1];
      if (
        finalMsg.role === 'user' &&
        Array.isArray(finalMsg.content) &&
        finalMsg.content.length > 0
      ) {
        let toolResultCount = 0;
        let toolResultChars = 0;
        for (const b of finalMsg.content) {
          if (b.type === 'tool_result') {
            toolResultCount++;
            if (typeof b.content === 'string') {
              toolResultChars += b.content.length;
            } else if (Array.isArray(b.content)) {
              toolResultChars += 256;
            }
          }
        }
        if (toolResultCount > 0 && (messages.length >= 4 || toolResultCount >= 2 || toolResultChars >= 128)) {
          const lastBlock = finalMsg.content[finalMsg.content.length - 1];
          if (lastBlock.type === 'text' || lastBlock.type === 'tool_result' || lastBlock.type === 'image' || lastBlock.type === 'document') {
            lastBlock.cache_control = { type: 'ephemeral' };
          }
        }
      }
    }

    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream: true,
    };

    if (systemPrompt) {
      body.system = cachingEnabled
        ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
        : systemPrompt;
    }

    if (tools && Array.isArray(tools) && tools.length > 0) {
      if (cachingEnabled) {
        tools[tools.length - 1].cache_control = { type: 'ephemeral' };
      }
      body.tools = tools;
    } else if (request.format && typeof request.format === 'object') {
      const structuredTool: Record<string, unknown> = {
        name: STRUCTURED_OUTPUT_TOOL,
        description: 'Return the final response matching the required JSON schema.',
        input_schema: request.format,
      };
      if (cachingEnabled) {
        structuredTool.cache_control = { type: 'ephemeral' };
      }
      body.tools = [structuredTool];
      body.tool_choice = { type: 'tool', name: STRUCTURED_OUTPUT_TOOL };
    }

    if (request.enableWebSearch) {
      const webSearchTool = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
      if (Array.isArray(body.tools)) {
        (body.tools as unknown[]).push(webSearchTool);
      } else {
        body.tools = [webSearchTool];
      }
    }

    // How this model is asked to think differs by model: see anthropic-models.ts.
    // Anthropic rejects combining extended thinking with forced tool_choice (type: 'tool') (D-30).
    const hasForcedToolChoice = Boolean(
      body.tool_choice && typeof body.tool_choice === 'object' && (body.tool_choice as { type?: string }).type === 'tool',
    );
    const info = this.models?.find((m) => m.id === request.model) ?? null;
    const plan = thinkingPlan(
      request.model,
      info,
      !!request.enableThinking && !hasForcedToolChoice,
      request.thinkingBudget ?? DEFAULT_THINKING_BUDGET,
    );
    if (plan.thinking) body.thinking = plan.thinking;
    if (plan.minMaxTokens && (body.max_tokens as number) < plan.minMaxTokens) body.max_tokens = plan.minMaxTokens;
    if (!plan.dropSampling) {
      if (request.temperature !== undefined) body.temperature = request.temperature;
      if (request.topP !== undefined) body.top_p = request.topP;
    }
    // Never ask for more than the model may write.
    const mostOutput = Number(info?.metadata?.maxOutputTokens ?? 0);
    if (mostOutput > 0 && (body.max_tokens as number) > mostOutput) body.max_tokens = mostOutput;

    log.info(
      `[AnthropicProvider] Streaming ${request.model} (tools=${tools ? tools.length : 0}, thinking=${!!request.enableThinking})`,
    );

    let res: Response;
    try {
      res = await fetch(this.messagesUrl, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': ANTHROPIC_API_VERSION,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      const msg = describeError(err);
      log.error(`[AnthropicProvider] Request failed: ${msg}`);
      yield { type: 'error', error: `Anthropic request failed: ${msg}`, isRateLimit: false };
      return;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      log.error(`[AnthropicProvider] HTTP ${res.status}: ${errText.slice(0, 500)}`);

      const isRateLimit = res.status === 429;
      const isOverloaded = res.status === 529;

      const rateLimitReason = isRateLimit
        ? ('RATE_LIMIT_EXCEEDED' as const)
        : isOverloaded
          ? ('MODEL_CAPACITY_EXHAUSTED' as const)
          : res.status >= 500
            ? ('SERVER_ERROR' as const)
            : undefined;

      yield {
        type: 'error',
        error: anthropicErrorText(res.status, errText),
        statusCode: res.status,
        isRateLimit: isRateLimit || isOverloaded || undefined,
        rateLimitReason,
      };
      return;
    }

    const responseBody = res.body;
    if (!responseBody) {
      yield { type: 'error', error: 'No response body from Anthropic' };
      return;
    }

    // SSE parsing state
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;
    let cacheCreationTokens: number | undefined;
    let stopReason = 'end_turn';
    const activeToolBlocks = new Map<number, ActiveToolUseBlock>();
    // Thinking blocks of this reply, whole, to hand back with its tool calls next time.
    const thinkingBlocks = new Map<number, ThinkingBlock>();
    const toolCallIds: string[] = [];
    let finished = false;

    const decoder = new TextDecoder();
    let buffer = '';

    for await (const chunk of responseBody as AsyncIterable<Uint8Array>) {
      if (request.signal?.aborted) break;

      buffer += decoder.decode(chunk, { stream: true });

      // Process complete SSE events (separated by double newlines)
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        if (!part.trim()) continue;

        const lines = part.split('\n');
        let eventType = '';
        const dataLines: string[] = [];

        for (const line of lines) {
          if (line.startsWith('event: ')) {
            eventType = line.slice(7).trim();
          } else if (line.startsWith('data: ')) {
            dataLines.push(line.slice(6));
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5));
          }
        }

        if (dataLines.length === 0) continue;
        if (eventType === 'ping') continue;

        const dataStr = dataLines.join('\n');

        // Handle SSE error events
        if (eventType === 'error') {
          try {
            const errorData = JSON.parse(dataStr) as SSEErrorData;
            const isStreamOverloaded = errorData.error.type === 'overloaded_error';
            yield {
              type: 'error',
              error: `Anthropic stream error: ${errorData.error.message}`,
              isRateLimit: isStreamOverloaded || undefined,
              rateLimitReason: isStreamOverloaded
                ? ('MODEL_CAPACITY_EXHAUSTED' as const)
                : undefined,
            };
          } catch (_e: unknown) {
            yield { type: 'error', error: `Anthropic stream error: ${dataStr}` };
          }
          continue;
        }

        let data: Record<string, unknown>;
        try {
          data = JSON.parse(dataStr) as Record<string, unknown>;
        } catch (_e: unknown) {
          log.warn('[AnthropicProvider] Failed to parse SSE data:', dataStr.slice(0, 200));
          continue;
        }

        switch (eventType) {
          case 'message_start': {
            const msgData = data as unknown as SSEMessageStartData;
            // What was read from the cache is input too; without it the count runs low.
            const u = msgData.message.usage;
            inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
            if (u.cache_read_input_tokens !== undefined) cacheReadTokens = u.cache_read_input_tokens;
            if (u.cache_creation_input_tokens !== undefined) cacheCreationTokens = u.cache_creation_input_tokens;
            break;
          }

          case 'content_block_start': {
            const blockData = data as unknown as SSEContentBlockStartData;
            if (blockData.content_block.type === 'tool_use') {
              activeToolBlocks.set(blockData.index, {
                id: blockData.content_block.id ?? '',
                name: blockData.content_block.name ?? '',
                jsonFragments: [],
              });
            } else if (blockData.content_block.type === 'thinking') {
              thinkingBlocks.set(blockData.index, { type: 'thinking', thinking: blockData.content_block.thinking ?? '', signature: blockData.content_block.signature ?? '' });
            } else if (blockData.content_block.type === 'redacted_thinking') {
              thinkingBlocks.set(blockData.index, { type: 'redacted_thinking', data: blockData.content_block.data ?? '' });
            } else if (blockData.content_block.type === 'web_search_tool_result' && Array.isArray(blockData.content_block.content)) {
              const citations: CitationRef[] = [];
              for (const entry of blockData.content_block.content) {
                if (entry.type === 'web_search_result' && entry.url) {
                  citations.push({ title: entry.title || entry.url, url: entry.url });
                }
              }
              if (citations.length > 0) {
                yield { type: 'citations', citations };
              }
            }
            break;
          }

          case 'content_block_delta': {
            const deltaData = data as unknown as SSEContentBlockDeltaData;

            switch (deltaData.delta.type) {
              case 'text_delta': {
                if (deltaData.delta.text) {
                  yield { type: 'text', text: deltaData.delta.text };
                }
                break;
              }
              case 'input_json_delta': {
                const toolBlock = activeToolBlocks.get(deltaData.index);
                if (toolBlock && deltaData.delta.partial_json !== undefined) {
                  toolBlock.jsonFragments.push(deltaData.delta.partial_json);
                }
                break;
              }
              case 'thinking_delta': {
                const block = thinkingBlocks.get(deltaData.index);
                if (block?.type === 'thinking') block.thinking += deltaData.delta.thinking ?? '';
                if (deltaData.delta.thinking) {
                  yield { type: 'thinking', text: deltaData.delta.thinking };
                }
                break;
              }
              case 'signature_delta': {
                const block = thinkingBlocks.get(deltaData.index);
                if (block?.type === 'thinking') block.signature += deltaData.delta.signature ?? '';
                break;
              }
            }
            break;
          }

          case 'content_block_stop': {
            const stopData = data as unknown as SSEContentBlockStopData;
            const toolBlock = activeToolBlocks.get(stopData.index);
            if (toolBlock) {
              const fullJson = toolBlock.jsonFragments.join('');
              let args: Record<string, unknown> = {};
              let parseError = false;
              if (fullJson.length > 0) {
                try {
                  args = JSON.parse(fullJson) as Record<string, unknown>;
                } catch (_e: unknown) {
                  parseError = true;
                  log.error(
                    `[AnthropicProvider] Failed to parse tool arguments for ${toolBlock.name}:`,
                    fullJson.slice(0, 200),
                  );
                }
              }

              if (parseError) {
                // Yield error instead of silently executing with empty/invalid args
                yield {
                  type: 'error',
                  error: `Failed to parse tool arguments for "${toolBlock.name}". Raw JSON: ${fullJson.slice(0, 200)}`,
                };
              } else if (toolBlock.name === STRUCTURED_OUTPUT_TOOL) {
                yield { type: 'text', text: JSON.stringify(args) };
              } else {
                const toolCall: ProviderToolCall = {
                  id: toolBlock.id,
                  name: toolBlock.name,
                  arguments: args,
                };
                toolCallIds.push(toolCall.id);
                yield { type: 'tool_calls', toolCalls: [toolCall] };
              }
              activeToolBlocks.delete(stopData.index);
            }
            break;
          }

          case 'message_delta': {
            const msgDelta = data as unknown as SSEMessageDeltaData;
            stopReason = msgDelta.delta.stop_reason;
            outputTokens = msgDelta.usage.output_tokens;
            break;
          }

          case 'message_stop': {
            finished = true;
            this.thinkingMemory.remember(toolCallIds, [...thinkingBlocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
            yield {
              type: 'done',
              doneReason: stopReason,
              usage: {
                promptTokens: inputTokens,
                completionTokens: outputTokens,
                totalTokens: inputTokens + outputTokens,
                ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
              },
            };
            break;
          }

          default:
            log.debug(`[AnthropicProvider] Unhandled SSE event: ${eventType}`);
            break;
        }
      }
    }

    // If the stream was aborted without a message_stop event, yield done
    if (request.signal?.aborted) {
      if (!finished) yield { type: 'done', doneReason: 'abort' };
    } else if (!finished) {
      // The connection closed before the reply was complete. Saying nothing would leave
      // the caller waiting for an end that never comes.
      yield { type: 'error', error: 'The connection to Anthropic closed before the reply was complete.', rateLimitReason: 'SERVER_ERROR' as const };
    }
  }

  // ── Tool Format Translation ─────────────────────────────────────────────

  formatToolsForProvider(tools: UnifiedToolDef[]): AnthropicToolDef[] {
    return tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: {
        type: 'object' as const,
        properties: tool.parameters.properties as Record<string, unknown>,
        required: tool.parameters.required,
      },
    }));
  }

  // ── Private: Message Building ───────────────────────────────────────────

  private buildMessages(
    request: ProviderRequest,
  ): { systemPrompt: string | undefined; messages: AnthropicRequestMessage[] } {
    const systemParts: string[] = [];
    const messages: AnthropicRequestMessage[] = [];

    for (const msg of request.messages) {
      switch (msg.role) {
        case 'system': {
          // Anthropic takes system prompt as a top-level field, not in messages.
          // Concatenate multiple system messages (base prompt + workspace context + memories) (D-08).
          if (msg.content) {
            systemParts.push(msg.content);
          }
          break;
        }

        case 'user': {
          if (msg.contentParts && msg.contentParts.length > 0) {
            const content: AnthropicRequestContent[] = [];
            for (const part of msg.contentParts) {
              if (part.type === 'text') {
                content.push({ type: 'text', text: part.text });
              } else if (part.type === 'image') {
                content.push({ type: 'image', source: part.source });
              } else if (part.type === 'document') {
                content.push({ type: 'document', source: part.source });
              } else if (part.type === 'media') {
                content.push({ type: 'text', text: `[Attached media: ${part.name} (${part.source.media_type})]` });
              }
            }
            messages.push({ role: 'user', content });
          } else {
            messages.push({ role: 'user', content: msg.content });
          }
          break;
        }

        case 'assistant': {
          if (msg.toolCalls && msg.toolCalls.length > 0) {
            // Assistant message with tool calls needs content block array
            // The thinking that came with these tool calls goes back first, unchanged.
            const content: AnthropicRequestContent[] = [...this.thinkingMemory.recall(msg.toolCalls.map((tc) => tc.id))];
            if (msg.content) {
              content.push({ type: 'text', text: msg.content });
            }
            for (const tc of msg.toolCalls) {
              content.push({
                type: 'tool_use',
                id: tc.id,
                name: tc.name,
                input: tc.arguments,
              });
            }
            messages.push({ role: 'assistant', content });
          } else if (msg.content.trim()) {
            // An assistant turn with no words and no tool call is refused, so it is left out.
            messages.push({ role: 'assistant', content: msg.content });
          }
          break;
        }

        case 'tool': {
          // Tool results become user messages with tool_result content blocks.
          // When image contentParts are present (e.g. computer_use / browser_screenshot),
          // send an array of text + image blocks so vision models actually see the viewport.
          const imageParts = (msg.contentParts ?? []).filter(
            (p): p is Extract<NonNullable<typeof msg.contentParts>[number], { type: 'image' }> =>
              p.type === 'image' && typeof p.source?.data === 'string' && p.source.data.length > 0,
          );
          const toolContent: AnthropicToolResultContent['content'] =
            imageParts.length > 0
              ? [
                  ...(msg.content ? [{ type: 'text' as const, text: msg.content }] : []),
                  ...imageParts.map((img) => ({
                    type: 'image' as const,
                    source: {
                      type: 'base64' as const,
                      media_type: img.source.media_type,
                      data: img.source.data,
                    },
                  })),
                ]
              : msg.content;

          const toolResultBlock: AnthropicToolResultContent = {
            type: 'tool_result',
            tool_use_id: msg.toolCallId ?? '',
            content: toolContent,
          };

          // Merge consecutive tool results into a single user message
          const prev = messages.length > 0 ? messages[messages.length - 1] : undefined;
          if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
            prev.content.push(toolResultBlock);
          } else {
            messages.push({ role: 'user', content: [toolResultBlock] });
          }
          break;
        }
      }
    }

    return {
      systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
      messages,
    };
  }
}
