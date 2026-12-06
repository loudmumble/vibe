import { describe, it, expect, afterEach } from 'vitest';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider, isResponsesApiModel } from './openai';
import { ChatStreamReader, openAiModelFromApi } from './openai-compat';
import { GoogleProvider } from './google';
import { OpenRouterProvider } from './openrouter';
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

const sseEvent = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const sseData = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const TOOL_READ: UnifiedToolDef = {
  name: 'read_file',
  description: 'Reads a file from disk',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path' } },
    required: ['path'],
  },
};

describe('Phase F2-A: OpenAI Responses API & Codex routing', () => {
  it('identifies Codex models as Responses API models and includes them in discovery', async () => {
    expect(isResponsesApiModel('codex-mini-latest')).toBe(true);
    expect(isResponsesApiModel('gpt-5-codex')).toBe(true);
    expect(isResponsesApiModel('gpt-4.1')).toBe(false);
    expect(isResponsesApiModel('o3')).toBe(false);

    const provider = new OpenAIProvider();
    provider.configure({ id: 'openai', enabled: true, apiKey: '' });
    const curated = await provider.listModels();
    const codexMini = curated.find((m) => m.id === 'codex-mini-latest');
    const gpt5Codex = curated.find((m) => m.id === 'gpt-5-codex');
    expect(codexMini).toMatchObject({
      supportsTools: true,
      supportsThinking: true,
      contextLength: 200_000,
      metadata: { apiMode: 'responses' },
    });
    expect(gpt5Codex).toMatchObject({
      supportsTools: true,
      supportsThinking: true,
      contextLength: 200_000,
      metadata: { apiMode: 'responses' },
    });

    // openAiModelFromApi must no longer filter out codex-mini-latest
    const discovered = openAiModelFromApi({ id: 'codex-mini-latest' }, curated);
    expect(discovered?.id).toBe('codex-mini-latest');
    expect(discovered?.metadata.apiMode).toBe('responses');
  });

  it('routes codex-mini-latest to POST /v1/responses and parses text, reasoning, tool calls, citations, and usage + responseId', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ id: 'openai', enabled: true, apiKey: 'test-openai-key' });

    const responsesSse = [
      sseData({ type: 'response.reasoning_summary_text.delta', delta: 'Checking the repository layout. ' }),
      sseData({ type: 'response.output_text.delta', delta: 'Let me inspect ' }),
      sseData({ type: 'response.output_text.delta', delta: 'the file.' }),
      sseData({
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'function_call', id: 'fc_item_1', call_id: 'call_codex_1', name: 'read_file', arguments: '' },
      }),
      sseData({
        type: 'response.function_call_arguments.delta',
        output_index: 1,
        item_id: 'fc_item_1',
        delta: '{"path":',
      }),
      sseData({
        type: 'response.function_call_arguments.delta',
        output_index: 1,
        item_id: 'fc_item_1',
        delta: '"src/index.ts"}',
      }),
      sseData({
        type: 'response.output_item.done',
        output_index: 1,
        item: { type: 'function_call', id: 'fc_item_1', call_id: 'call_codex_1', name: 'read_file', arguments: '{"path":"src/index.ts"}' },
      }),
      sseData({
        type: 'response.output_text.annotation.added',
        annotation: {
          type: 'url_citation',
          title: 'OpenAI Responses API Docs',
          url: 'https://platform.openai.com/docs/api-reference/responses',
        },
      }),
      sseData({
        type: 'response.completed',
        response: {
          id: 'resp_abc123',
          status: 'completed',
          usage: {
            input_tokens: 320,
            output_tokens: 45,
            total_tokens: 365,
            input_tokens_details: { cached_tokens: 120 },
          },
        },
      }),
    ].join('');

    const calls = mockFetch([{ sse: [responsesSse] }]);

    const req: ProviderRequest = {
      model: 'codex-mini-latest',
      tools: [TOOL_READ],
      enableThinking: true,
      reasoningEffort: 'medium',
      previousResponseId: 'resp_prev_001',
      messages: [
        { role: 'system', content: 'You are a coding expert.' },
        { role: 'user', content: 'Read src/index.ts' },
      ],
    };

    const chunks = await collect(provider.stream(req));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    const body = calls[0].body!;
    expect(body.model).toBe('codex-mini-latest');
    expect(body.instructions).toBe('You are a coding expert.');
    expect(body.input).toEqual([{ role: 'user', content: 'Read src/index.ts' }]);
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.previous_response_id).toBe('resp_prev_001');
    expect(body.stream).toBe(true);
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'read_file',
        description: 'Reads a file from disk',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'File path' } },
          required: ['path'],
        },
      },
    ]);

    expect(chunks).toEqual([
      { type: 'thinking', text: 'Checking the repository layout. ' },
      { type: 'text', text: 'Let me inspect ' },
      { type: 'text', text: 'the file.' },
      { type: 'tool_calls', toolCalls: [{ id: 'call_codex_1', name: 'read_file', arguments: { path: 'src/index.ts' } }] },
      {
        type: 'citations',
        citations: [{ title: 'OpenAI Responses API Docs', url: 'https://platform.openai.com/docs/api-reference/responses' }],
      },
      {
        type: 'done',
        doneReason: 'stop',
        responseId: 'resp_abc123',
        usage: {
          promptTokens: 320,
          completionTokens: 45,
          totalTokens: 365,
          cacheReadTokens: 120,
        },
      },
    ]);
  });

  it('routes enableWebSearch: true through /v1/responses and adds web_search_preview tool', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ id: 'openai', enabled: true, apiKey: 'test-openai-key' });

    const sse = [
      sseData({ type: 'response.output_text.delta', delta: 'Latest news summary.' }),
      sseData({
        type: 'response.completed',
        response: { id: 'resp_ws_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
      }),
    ].join('');

    const calls = mockFetch([{ sse: [sse] }]);

    const chunks = await collect(
      provider.stream({
        model: 'gpt-4.1',
        enableWebSearch: true,
        tools: [TOOL_READ],
        messages: [{ role: 'user', content: 'What happened today?' }],
      }),
    );

    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    const tools = calls[0].body!.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(2);
    expect(tools[1]).toEqual({ type: 'web_search_preview' });
    expect(chunks.find((c) => c.type === 'done')).toMatchObject({
      type: 'done',
      responseId: 'resp_ws_1',
    });
  });
});

describe('Phase F2-A: Anthropic PDF documents & grounded web search', () => {
  it('translates document ContentPart to Anthropic PDF block, appends web_search_20250305, and extracts citations', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'test-anthropic-key' });

    const ssePayload = [
      sseEvent('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_ws_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 200 },
        },
      }),
      sseEvent('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'web_search_tool_result',
          content: [
            { type: 'web_search_result', title: 'Anthropic PDF Guide', url: 'https://docs.anthropic.com/en/docs/build-with-claude/pdf-support' },
            { type: 'web_search_result', title: 'Web Search Tool', url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool' },
          ],
        },
      }),
      sseEvent('content_block_start', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      }),
      sseEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'The PDF covers Q4 earnings.' },
      }),
      sseEvent('content_block_stop', { type: 'content_block_stop', index: 1 }),
      sseEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 18 },
      }),
      sseEvent('message_stop', { type: 'message_stop' }),
    ].join('');

    const calls = mockFetch([{ sse: [ssePayload] }]);

    const chunks = await collect(
      provider.stream({
        model: 'claude-sonnet-4-6',
        enableWebSearch: true,
        messages: [
          {
            role: 'user',
            content: 'Summarize this PDF and verify with web search.',
            contentParts: [
              { type: 'text', text: 'Summarize this PDF and verify with web search.' },
              {
                type: 'document',
                name: 'report.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' },
              },
            ],
          },
        ],
      }),
    );

    const body = calls[0].body!;
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages[0].content).toEqual([
      { type: 'text', text: 'Summarize this PDF and verify with web search.' },
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQK' },
      },
    ]);

    expect(body.tools).toEqual([
      { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
    ]);

    const citationsChunk = chunks.find((c) => c.type === 'citations');
    expect(citationsChunk).toEqual({
      type: 'citations',
      citations: [
        { title: 'Anthropic PDF Guide', url: 'https://docs.anthropic.com/en/docs/build-with-claude/pdf-support' },
        { title: 'Web Search Tool', url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool' },
      ],
    });
  });
});

describe('Phase F2-A: Google Gemini multimodal PDF/audio/video & grounded search', () => {
  it('translates PDF document, base64 audio, and file_uri video parts, adds googleSearch tool, and yields grounding citations before done', async () => {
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
      sseData({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Analyzed PDF, audio, and video.' }] },
          },
        ],
      }),
      sseData({
        candidates: [
          {
            content: { role: 'model', parts: [] },
            finishReason: 'STOP',
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: 'https://ai.google.dev/gemini-api/docs/document-processing', title: 'Gemini Document Processing' } },
                { web: { uri: 'https://ai.google.dev/gemini-api/docs/grounding', title: 'Gemini Grounding' } },
                // Duplicate URI should be deduplicated
                { web: { uri: 'https://ai.google.dev/gemini-api/docs/grounding', title: 'Gemini Grounding Duplicate' } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 400,
          candidatesTokenCount: 20,
          totalTokenCount: 420,
        },
      }),
    ].join('');

    const calls = mockFetch([{ sse: [geminiSse] }]);

    const chunks = await collect(
      provider.stream({
        model: 'gemini-2.5-pro',
        enableWebSearch: true,
        messages: [
          {
            role: 'user',
            content: 'Inspect these attachments',
            contentParts: [
              { type: 'text', text: 'Inspect these attachments' },
              {
                type: 'document',
                name: 'spec.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQ=' },
              },
              {
                type: 'media',
                name: 'clip.mp3',
                source: { type: 'base64', media_type: 'audio/mp3', data: 'SUQzAwAAAA==' },
              },
              {
                type: 'media',
                name: 'demo.mp4',
                source: {
                  type: 'file_uri',
                  media_type: 'video/mp4',
                  data: 'https://generativelanguage.googleapis.com/v1beta/files/abc123',
                },
              },
            ],
          },
        ],
      }),
    );

    const body = calls[0].body!;
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0].parts).toEqual([
      { text: 'Inspect these attachments' },
      { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } },
      { inlineData: { mimeType: 'audio/mp3', data: 'SUQzAwAAAA==' } },
      { fileData: { mimeType: 'video/mp4', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' } },
    ]);

    expect(body.tools).toEqual([{ googleSearch: {} }]);

    const citationsIdx = chunks.findIndex((c) => c.type === 'citations');
    const doneIdx = chunks.findIndex((c) => c.type === 'done');
    expect(citationsIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeGreaterThan(citationsIdx);
    expect(chunks[citationsIdx]).toEqual({
      type: 'citations',
      citations: [
        { title: 'Gemini Document Processing', url: 'https://ai.google.dev/gemini-api/docs/document-processing' },
        { title: 'Gemini Grounding', url: 'https://ai.google.dev/gemini-api/docs/grounding' },
      ],
    });
  });
});

describe('Phase R2.1: Provider multimodal parity & OpenRouter fixes', () => {
  it('Google Gemini includes inlineData image parts alongside functionResponse in tool turns', async () => {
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

    const geminiSse = sseData({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'I see the browser screenshot.' }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
    });

    const calls = mockFetch([{ sse: [geminiSse] }]);

    await collect(
      provider.stream({
        model: 'gemini-2.5-pro',
        messages: [
          { role: 'user', content: 'Take a screenshot' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'tc_shot_1', name: 'browser_screenshot', arguments: {} }],
          },
          {
            role: 'tool',
            toolCallId: 'tc_shot_1',
            toolName: 'browser_screenshot',
            content: 'Captured 1280x720 screenshot',
            contentParts: [
              { type: 'text', text: 'Captured 1280x720 screenshot' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
              },
            ],
          },
        ],
      }),
    );

    const body = calls[0].body!;
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'browser_screenshot',
            response: { output: 'Captured 1280x720 screenshot' },
          },
        },
        {
          inlineData: {
            mimeType: 'image/png',
            data: 'iVBORw0KGgo=',
          },
        },
      ],
    });
  });

  it('OpenAI Responses API emits function_call_output and accompanying user input_image item for tool screenshots', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ id: 'openai', enabled: true, apiKey: 'test-openai-key' });

    const sse = [
      sseData({ type: 'response.output_text.delta', delta: 'Screenshot received.' }),
      sseData({
        type: 'response.completed',
        response: { id: 'resp_img_1', status: 'completed', usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 } },
      }),
    ].join('');

    const calls = mockFetch([{ sse: [sse] }]);

    await collect(
      provider.stream({
        model: 'codex-mini-latest',
        messages: [
          { role: 'user', content: 'Check the UI' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_cu_1', name: 'computer_use', arguments: { action: 'screenshot' } }],
          },
          {
            role: 'tool',
            toolCallId: 'call_cu_1',
            toolName: 'computer_use',
            content: 'Screenshot captured',
            contentParts: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQSkZJRg==' },
              },
            ],
          },
        ],
      }),
    );

    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    const input = calls[0].body!.input as Array<Record<string, unknown>>;
    expect(input).toEqual([
      { role: 'user', content: 'Check the UI' },
      {
        type: 'function_call',
        call_id: 'call_cu_1',
        name: 'computer_use',
        arguments: '{"action":"screenshot"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_cu_1',
        output: 'Screenshot captured',
      },
      {
        role: 'user',
        content: [
          {
            type: 'input_image',
            image_url: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
          },
        ],
      },
    ]);
  });

  it('OpenRouter maps text/image normally and falls back document/media contentParts to descriptive text', async () => {
    const provider = new OpenRouterProvider();
    provider.configure({ id: 'openrouter', enabled: true, apiKey: 'test-or-key' });

    const sse = [
      sseData({ choices: [{ delta: { content: 'Got it.' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ].join('');

    const calls = mockFetch([{ sse: [sse] }]);

    await collect(
      provider.stream({
        model: 'anthropic/claude-sonnet-4',
        messages: [
          {
            role: 'user',
            content: 'Review attachments',
            contentParts: [
              { type: 'text', text: 'Review attachments' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
              },
              {
                type: 'document',
                name: 'spec.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjQ=' },
              },
              {
                type: 'media',
                name: 'recording.mp3',
                source: { type: 'base64', media_type: 'audio/mp3', data: 'SUQzAwAAAA==' },
              },
            ],
          },
        ],
      }),
    );

    const messages = calls[0].body!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Review attachments' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          { type: 'text', text: '[Attached document: spec.pdf (application/pdf)]' },
          { type: 'text', text: '[Attached media: recording.mp3 (audio/mp3)]' },
        ],
      },
    ]);
  });

  it('ChatStreamReader extracts usage.prompt_tokens_details.cached_tokens into cacheReadTokens', () => {
    const reader = new ChatStreamReader('OpenAI');
    reader.data(JSON.stringify({ choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }] }));
    reader.data(
      JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 25,
          total_tokens: 525,
          prompt_tokens_details: { cached_tokens: 384 },
        },
      }),
    );
    reader.data('[DONE]');
    const endChunks = reader.end(false);
    expect(endChunks).toEqual([
      {
        type: 'done',
        doneReason: 'stop',
        usage: {
          promptTokens: 500,
          completionTokens: 25,
          totalTokens: 525,
          cacheReadTokens: 384,
        },
      },
    ]);
  });
});

