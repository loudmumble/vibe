import { describe, it, expect, afterEach } from 'vitest';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider } from './openai';
import { GoogleProvider, sanitizeGeminiSchema } from './google';
import type { ProviderRequest, ProviderStreamChunk, UnifiedToolDef } from './types';

type FetchCall = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
};

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(
  replies: Array<{ status?: number; sse?: string[]; json?: unknown; text?: string }>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  let idx = 0;
  globalThis.fetch = (async (
    url: unknown,
    init?: { headers?: Record<string, string>; body?: string },
  ) => {
    calls.push({
      url: String(url),
      headers: init?.headers ?? {},
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    const reply = replies[Math.min(idx++, replies.length - 1)];
    const status = reply.status ?? 200;
    const text = reply.text ?? (reply.json !== undefined ? JSON.stringify(reply.json) : '');
    const chunks = (reply.sse ?? []).map((s) => new TextEncoder().encode(s));
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text),
      body: reply.sse
        ? (async function* () {
            for (const c of chunks) yield c;
          })()
        : null,
    };
  }) as unknown as typeof fetch;
  return calls;
}

async function collect(stream: AsyncGenerator<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const out: ProviderStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const anthropicSse = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const openaiData = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const TOOL_A: UnifiedToolDef = {
  name: 'read_file',
  description: 'Reads a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path' } },
    required: ['path'],
  },
};

const TOOL_B: UnifiedToolDef = {
  name: 'write_file',
  description: 'Writes a file',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path' },
      content: { type: 'string', description: 'File content' },
    },
    required: ['path', 'content'],
  },
};

describe('Phase F1-A: Anthropic prompt caching and structured output', () => {
  it('attaches ephemeral cache_control breakpoints to system, last tool, and conversation history, and parses cache usage', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'test-key' });

    const ssePayload = [
      anthropicSse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 1500,
            cache_creation_input_tokens: 300,
          },
        },
      }),
      anthropicSse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      anthropicSse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Cached reply' },
      }),
      anthropicSse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      anthropicSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 25 },
      }),
      anthropicSse('message_stop', { type: 'message_stop' }),
    ].join('');

    const calls = mockFetch([{ sse: [ssePayload] }]);

    const req: ProviderRequest = {
      model: 'claude-sonnet-4-6',
      tools: [TOOL_A, TOOL_B],
      messages: [
        { role: 'system', content: 'You are a helpful coding assistant.' },
        { role: 'user', content: 'First turn question' },
        { role: 'assistant', content: 'First turn answer' },
        { role: 'user', content: 'Follow-up question' },
      ],
    };

    const chunks = await collect(provider.stream(req));
    const body = calls[0].body!;

    // 1. System prompt formatted as cached text block
    expect(body.system).toEqual([
      {
        type: 'text',
        text: 'You are a helpful coding assistant.',
        cache_control: { type: 'ephemeral' },
      },
    ]);

    // 2. Last tool has cache_control; earlier tool does not
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(2);
    expect(tools[0].cache_control).toBeUndefined();
    expect(tools[1].cache_control).toEqual({ type: 'ephemeral' });

    // 3. Last user message before the final message gets cache_control
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages).toHaveLength(3);
    expect(messages[0].content).toEqual([
      { type: 'text', text: 'First turn question', cache_control: { type: 'ephemeral' } },
    ]);
    expect(messages[2].content).toBe('Follow-up question');

    // 4. SSE cache token usage propagated to done chunk
    const done = chunks.find((c) => c.type === 'done');
    expect(done).toEqual({
      type: 'done',
      doneReason: 'end_turn',
      usage: {
        promptTokens: 1920,
        completionTokens: 25,
        totalTokens: 1945,
        cacheReadTokens: 1500,
        cacheCreationTokens: 300,
      },
    });
  });

  it('respects enablePromptCaching: false by omitting cache_control breakpoints', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'test-key' });

    const ssePayload = [
      anthropicSse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 10 },
        },
      }),
      anthropicSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 5 },
      }),
      anthropicSse('message_stop', { type: 'message_stop' }),
    ].join('');

    const calls = mockFetch([{ sse: [ssePayload] }]);

    await collect(
      provider.stream({
        model: 'claude-sonnet-4-6',
        enablePromptCaching: false,
        tools: [TOOL_A],
        messages: [
          { role: 'system', content: 'Plain system' },
          { role: 'user', content: 'Turn 1' },
          { role: 'assistant', content: 'Reply 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      }),
    );

    const body = calls[0].body!;
    expect(body.system).toBe('Plain system');
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0].cache_control).toBeUndefined();
    const messages = body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0].content).toBe('Turn 1');
  });

  it('emulates JSON Schema structured output via synthetic __vibe_structured_output tool and yields text chunk', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'test-key' });

    const schema = {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        score: { type: 'number' },
      },
      required: ['summary', 'score'],
    };

    const ssePayload = [
      anthropicSse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_struct',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 40 },
        },
      }),
      anthropicSse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_struct_1',
          name: '__vibe_structured_output',
        },
      }),
      anthropicSse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"summary":"ok",' },
      }),
      anthropicSse('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '"score":99}' },
      }),
      anthropicSse('content_block_stop', { type: 'content_block_stop', index: 0 }),
      anthropicSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 12 },
      }),
      anthropicSse('message_stop', { type: 'message_stop' }),
    ].join('');

    const calls = mockFetch([{ sse: [ssePayload] }]);

    const chunks = await collect(
      provider.stream({
        model: 'claude-sonnet-4-6',
        format: schema,
        messages: [{ role: 'user', content: 'Score this' }],
      }),
    );

    const body = calls[0].body!;
    expect(body.tool_choice).toEqual({ type: 'tool', name: '__vibe_structured_output' });
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('__vibe_structured_output');
    expect(tools[0].input_schema).toEqual(schema);

    // Must yield text chunk with JSON string, NOT tool_calls
    expect(chunks.some((c) => c.type === 'tool_calls')).toBe(false);
    const textChunk = chunks.find((c) => c.type === 'text');
    expect(textChunk).toEqual({ type: 'text', text: '{"summary":"ok","score":99}' });
  });
});

describe('Phase F1-A: OpenAI structured output and cached_tokens', () => {
  it('wires request.format ("json" and JSON Schema) and extracts prompt_tokens_details.cached_tokens', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ id: 'openai', enabled: true, apiKey: 'test-openai-key' });

    const sseReply = [
      openaiData({ choices: [{ delta: { content: '{"ok":true}' }, finish_reason: 'stop' }] }),
      openaiData({
        choices: [],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 10,
          total_tokens: 210,
          prompt_tokens_details: { cached_tokens: 128 },
        },
      }),
      'data: [DONE]\n\n',
    ].join('');

    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    };

    const calls = mockFetch([{ sse: [sseReply] }, { sse: [sseReply] }]);

    // 1. Loose JSON mode
    const chunksJson = await collect(
      provider.stream({
        model: 'gpt-4.1',
        format: 'json',
        messages: [{ role: 'user', content: 'Return JSON' }],
      }),
    );

    expect(calls[0].body!.stream_options).toEqual({ include_usage: true });
    expect(calls[0].body!.response_format).toEqual({ type: 'json_object' });
    const doneJson = chunksJson.find((c) => c.type === 'done');
    expect(doneJson).toEqual({
      type: 'done',
      doneReason: 'stop',
      usage: {
        promptTokens: 200,
        completionTokens: 10,
        totalTokens: 210,
        cacheReadTokens: 128,
      },
    });

    // 2. Strict JSON Schema mode
    await collect(
      provider.stream({
        model: 'gpt-4.1',
        format: schema,
        messages: [{ role: 'user', content: 'Return structured JSON' }],
      }),
    );

    expect(calls[1].body!.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'vibe_structured',
        strict: true,
        schema,
      },
    });
  });
});

describe('Phase F1-A: Google Gemini structured output and cachedContentTokenCount', () => {
  it('sets responseMimeType + sanitized responseSchema and extracts cachedContentTokenCount', async () => {
    const provider = new GoogleProvider();
    provider.configure({
      id: 'google',
      enabled: true,
      google: {
        accounts: [],
        endpointStyle: 'antigravity',
        useAntigravity: false,
        geminiApiKey: 'test-gemini-key',
      },
    });

    const geminiSse = [
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: '{"items":["a"]}' }] } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 500,
          candidatesTokenCount: 15,
          totalTokenCount: 515,
          cachedContentTokenCount: 400,
        },
      })}\n\n`,
    ].join('');

    const schemaWithUnsupported = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
            },
            required: ['name'],
          },
        },
      },
      required: ['items'],
    };

    const calls = mockFetch([{ sse: [geminiSse] }, { sse: [geminiSse] }]);

    // 1. JSON Schema mode
    const chunks = await collect(
      provider.stream({
        model: 'gemini-2.5-pro',
        format: schemaWithUnsupported,
        messages: [{ role: 'user', content: 'List items' }],
      }),
    );

    const genConfig = calls[0].body!.generationConfig as Record<string, unknown>;
    expect(genConfig.responseMimeType).toBe('application/json');
    expect(genConfig.responseSchema).toEqual({
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
            },
            required: ['name'],
          },
        },
      },
      required: ['items'],
    });

    const done = chunks.find((c) => c.type === 'done');
    expect(done).toEqual({
      type: 'done',
      doneReason: 'stop',
      usage: {
        promptTokens: 500,
        completionTokens: 15,
        totalTokens: 515,
        cacheReadTokens: 400,
      },
    });

    // 2. Loose JSON mode
    await collect(
      provider.stream({
        model: 'gemini-2.5-pro',
        format: 'json',
        messages: [{ role: 'user', content: 'Return JSON' }],
      }),
    );

    const genConfigJson = calls[1].body!.generationConfig as Record<string, unknown>;
    expect(genConfigJson.responseMimeType).toBe('application/json');
    expect(genConfigJson.responseSchema).toBeUndefined();
  });

  it('sanitizeGeminiSchema strips additionalProperties and $schema recursively', () => {
    expect(
      sanitizeGeminiSchema({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: {
          nested: {
            type: 'object',
            additionalProperties: true,
            properties: { a: { type: 'string' } },
          },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { a: { type: 'string' } },
        },
      },
    });
  });
});
