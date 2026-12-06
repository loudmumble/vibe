import { describe, it, expect } from 'vitest';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider } from './openai';
import { OpenRouterProvider } from './openrouter';
import { GoogleProvider } from './google';
import { ANTHROPIC_FALLBACK_MODELS, ThinkingMemory, anthropicErrorText, fetchAnthropicModels, modelFromApi, thinkingPlan, thinkingTypesOf } from './anthropic-models';
import { ChatStreamReader, SseLines, chatErrorText, fetchOpenAiModels, isReasoningModel, openAiFields, openAiModelFromApi } from './openai-compat';
import { SignatureMemory, fetchGeminiModels, geminiModelFromApi, googleErrorText } from './google-models';
import type { ProviderRequest, ProviderStreamChunk } from './types';

/**
 * The cloud providers, without a key: what each one sends and how it reads what comes
 * back, checked against replies written out here in the shape each service documents.
 * Whether a real account answers is not something these tests can say.
 */

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> | null };

/** Replaces `fetch` for one test. Each reply is used once, in order; the last repeats. */
async function withFetch<T>(replies: Array<{ status?: number; sse?: string[]; json?: unknown; text?: string }>, run: (calls: Call[]) => Promise<T>): Promise<T> {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  let n = 0;
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    calls.push({ url: String(url), headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) as Record<string, unknown> : null });
    const reply = replies[Math.min(n++, replies.length - 1)];
    const status = reply.status ?? 200;
    const text = reply.text ?? (reply.json !== undefined ? JSON.stringify(reply.json) : '');
    const chunks = (reply.sse ?? []).map((s) => new TextEncoder().encode(s));
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text),
      body: reply.sse ? (async function* () { for (const c of chunks) yield c; })() : null,
    };
  }) as unknown as typeof fetch;
  try { return await run(calls); } finally { globalThis.fetch = real; }
}

async function all(stream: AsyncGenerator<ProviderStreamChunk>): Promise<ProviderStreamChunk[]> {
  const out: ProviderStreamChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const TOOL = { name: 'read_file', description: 'Reads a file', parameters: { type: 'object' as const, properties: { path: { type: 'string', description: 'where' } }, required: ['path'] } };

// ─── Anthropic ───────────────────────────────────────────────────────────────

describe('Anthropic: which models there are', () => {
  const API_MODEL = {
    type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', lifecycle: 'active', line: 'opus', max_input_tokens: 1000000, max_tokens: 128000,
    capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: false }, disabled: { supported: false } } } },
  };

  it('reads a model from the Models API, with what it can do', () => {
    const m = modelFromApi(API_MODEL)!;
    expect([m.id, m.displayName, m.family, m.contextLength, m.supportsThinking, m.supportsVision]).toEqual(['claude-opus-5-5', 'Claude Opus 5.5', 'opus', 1000000, true, true]);
    expect(m.metadata).toEqual({ source: 'Models API', maxOutputTokens: '128000', thinkingTypes: 'adaptive', lifecycle: 'active' });
    expect(modelFromApi({ ...API_MODEL, lifecycle: 'retired' })).toBe(null);
    expect(modelFromApi({ ...API_MODEL, lifecycle: 'deprecated' })!.displayName).toBe('Claude Opus 5.5 (deprecated)');
    expect(modelFromApi({ display_name: 'no id' })).toBe(null);
    // Nothing said about capabilities: assumed able, with a safe context size.
    const bare = modelFromApi({ id: 'claude-sonnet-4-20250514' })!;
    expect([bare.family, bare.contextLength, bare.supportsThinking]).toEqual(['sonnet', 200000, true]);
  });

  it('reads every page of the list and says why when it cannot', async () => {
    const seen: string[] = [];
    const pages = [
      { data: [API_MODEL], has_more: true, last_id: 'claude-opus-5-5' },
      { data: [{ id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }], has_more: false, last_id: 'claude-haiku-5-5' },
    ];
    let n = 0;
    const models = await fetchAnthropicModels('KEY', '2023-06-01', async (url, init) => {
      seen.push(`${url} ${init.headers['x-api-key']} ${init.headers['anthropic-version']}`);
      const page = pages[n++];
      return { ok: true, status: 200, json: async () => page, text: async () => '' };
    });
    expect(models.map((m) => m.id)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5']);
    expect(seen).toEqual([
      'https://api.anthropic.com/v1/models?limit=1000 KEY 2023-06-01',
      'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-opus-5-5 KEY 2023-06-01',
    ]);
    let said = '';
    try {
      await fetchAnthropicModels('BAD', '2023-06-01', async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }));
    } catch (e) { said = (e as Error).message; }
    expect(said).toBe('Anthropic HTTP 401: invalid x-api-key Check the Anthropic API key in Vibe\'s provider settings.');
    expect(anthropicErrorText(500, 'plain text')).toBe('Anthropic HTTP 500: plain text');
  });

  it('lists the current models when there is no key, and none that do not exist', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ enabled: true } as never);
    const ids = (await provider.listModels()).map((m) => m.id);
    expect(ids).toEqual(ANTHROPIC_FALLBACK_MODELS.map((m) => m.id));
    expect(ids).toContain('claude-haiku-5-5');
    expect(ids.includes('claude-haiku-35-20241022')).toBe(false);
  });

  it('uses the live list with a key, remembers it, and falls back when the service is down', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    await withFetch([{ json: { data: [API_MODEL], has_more: false } }], async (calls) => {
      expect((await provider.listModels()).map((m) => m.id)).toEqual(['claude-opus-5-5']);
      expect((await provider.listModels()).length).toBe(1);
      expect(calls.length).toBe(1);
    });
    const other = new AnthropicProvider();
    other.configure({ enabled: true, apiKey: 'KEY' } as never);
    await withFetch([{ status: 503, text: 'down' }], async () => {
      expect((await other.listModels()).map((m) => m.id)).toEqual(ANTHROPIC_FALLBACK_MODELS.map((m) => m.id));
    });
  });
});

describe('Anthropic: asking a model to think', () => {
  it('asks each model in the way it accepts', () => {
    // Claude 5 models and Opus 4.7/4.8 refuse a budget; they take adaptive thinking.
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-8']) {
      expect(thinkingTypesOf(id)).toEqual(['adaptive']);
      expect(thinkingPlan(id, null, true, 10000)).toEqual({ thinking: { type: 'adaptive', display: 'summarized' }, dropSampling: true });
      // Not asked to think: nothing it would refuse is sent, a temperature included.
      expect(thinkingPlan(id, null, false, 10000)).toEqual({ dropSampling: true });
    }
    // Older models take a budget, which must fit inside max_tokens.
    expect(thinkingPlan('claude-sonnet-4-20250514', null, true, 10000)).toEqual({ thinking: { type: 'enabled', budget_tokens: 10000 }, dropSampling: true, minMaxTokens: 14096 });
    expect(thinkingPlan('claude-sonnet-4-20250514', null, false, 10000)).toEqual({ dropSampling: false });
    // Where both are accepted, adaptive is used: the budget form is deprecated there.
    expect(thinkingPlan('claude-sonnet-4-6', null, true, 5000).thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    // What the Models API says wins over the name.
    const info = { metadata: { thinkingTypes: 'adaptive,disabled' } };
    expect(thinkingPlan('some-new-model', info, false, 1)).toEqual({ thinking: { type: 'disabled' }, dropSampling: true });
    expect(thinkingPlan('some-new-model', { metadata: { thinkingTypes: 'enabled' } }, true, 2000).thinking).toEqual({ type: 'enabled', budget_tokens: 2000 });
  });

  it('remembers the thinking that came with a tool call, up to a limit', () => {
    const memory = new ThinkingMemory(2);
    const blocks = [{ type: 'thinking' as const, thinking: 'hm', signature: 'sig' }];
    memory.remember(['a', 'b'], blocks);
    expect(memory.recall(['b'])).toEqual(blocks);
    expect(memory.recall(['zzz'])).toEqual([]);
    memory.remember(['c'], blocks);
    expect(memory.recall(['a'])).toEqual([]);
    memory.remember(['d'], []);
    expect(memory.recall(['d'])).toEqual([]);
  });
});

describe('Anthropic: a conversation with thinking and a tool', () => {
  const REPLY = [
    sse('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 90 } } }),
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'I should read it.' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG123' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'OPAQUE' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    sse('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Reading.' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 2 }),
    sse('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"path":' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } }),
    sse('content_block_stop', { type: 'content_block_stop', index: 3 }),
    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }),
    sse('message_stop', { type: 'message_stop' }),
  ];

  it('asks a Claude 5 model the way it accepts, and hands its thinking back with the tool call', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    const first: ProviderRequest = {
      model: 'claude-opus-5-5', enableThinking: true, thinkingBudget: 8000, temperature: 0.2, topP: 0.9, tools: [TOOL],
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'What is in a.txt?' }],
    } as ProviderRequest;
    // Split in odd places, as a network would.
    const joined = REPLY.join('');
    await withFetch([{ sse: [joined.slice(0, 333), joined.slice(333, 700), joined.slice(700)] }, { sse: [sse('message_start', { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'x', usage: { input_tokens: 1 } } }), sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }), sse('message_stop', { type: 'message_stop' })] }], async (calls) => {
      const chunks = await all(provider.stream(first));
      expect(chunks.map((c) => c.type)).toEqual(['thinking', 'text', 'tool_calls', 'done']);
      const done = chunks[3] as { doneReason: string; usage: { promptTokens: number; completionTokens: number; totalTokens: number } };
      expect([done.doneReason, done.usage.promptTokens, done.usage.completionTokens]).toEqual(['tool_use', 100, 7]);
      const call = (chunks[2] as { toolCalls: Array<{ id: string; name: string; arguments: unknown }> }).toolCalls[0];
      expect(call).toEqual({ id: 'toolu_1', name: 'read_file', arguments: { path: 'a.txt' } });

      const body = calls[0].body!;
      expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      expect('temperature' in body || 'top_p' in body).toBe(false);
      expect(body.system).toEqual([{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }]);
      expect(calls[0].headers['x-api-key']).toBe('KEY');

      // The next request: Vibe's history holds only words and the call. The thinking
      // blocks must be back, whole and first, or the service refuses the request.
      await all(provider.stream({ ...first, messages: [
        ...first.messages,
        { role: 'assistant', content: 'Reading.', toolCalls: [call] },
        { role: 'tool', content: 'hello', toolCallId: 'toolu_1', toolName: 'read_file' },
        { role: 'assistant', content: '' },
      ] } as ProviderRequest));
      const sent = calls[1].body!.messages as Array<{ role: string; content: unknown }>;
      expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(sent[1].content).toEqual([
        { type: 'thinking', thinking: 'I should read it.', signature: 'SIG123' },
        { type: 'redacted_thinking', data: 'OPAQUE' },
        { type: 'text', text: 'Reading.' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
      ]);
      expect(sent[2].content).toEqual([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hello' }]);
    });
  });

  it('asks an older model with a budget that fits, and keeps its temperature when not thinking', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    const ok = [sse('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', usage: { input_tokens: 1 } } }), sse('message_stop', { type: 'message_stop' })];
    await withFetch([{ sse: ok }], async (calls) => {
      const base = { model: 'claude-sonnet-4-20250514', messages: [{ role: 'user', content: 'hi' }], temperature: 0.3, maxTokens: 1000 };
      await all(provider.stream({ ...base, enableThinking: true, thinkingBudget: 5000 } as ProviderRequest));
      expect(calls[0].body!.thinking).toEqual({ type: 'enabled', budget_tokens: 5000 });
      expect(calls[0].body!.max_tokens).toBe(9096);
      expect('temperature' in calls[0].body!).toBe(false);
      await all(provider.stream(base as ProviderRequest));
      expect([calls[1].body!.temperature, calls[1].body!.max_tokens, 'thinking' in calls[1].body!]).toEqual([0.3, 1000, false]);
    });
  });

  it('says so when the service refuses, or hangs up half way', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    const request = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] } as ProviderRequest;
    await withFetch([{ status: 404, text: '{"type":"error","error":{"type":"not_found_error","message":"model: claude-haiku-35-20241022"}}' }], async () => {
      const [refused] = await all(provider.stream(request));
      expect((refused as { error: string }).error).toBe('Anthropic HTTP 404: model: claude-haiku-35-20241022 The model name may be wrong or retired: pick a model from the refreshed list.');
    });
    await withFetch([{ sse: [REPLY.slice(0, 9).join('')] }], async () => {
      const chunks = await all(provider.stream(request));
      const last = chunks[chunks.length - 1] as { type: string; error?: string };
      expect([last.type, last.error]).toEqual(['error', 'The connection to Anthropic closed before the reply was complete.']);
      expect(chunks.some((c) => c.type === 'done')).toBe(false);
    });
  });
});

// ─── OpenAI and OpenRouter ───────────────────────────────────────────────────

const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
const CHAT_REPLY = [
  data({ choices: [{ delta: { role: 'assistant', content: '' } }] }),
  data({ choices: [{ delta: { reasoning_content: 'Let me look. ' } }] }),
  data({ choices: [{ delta: { content: 'Reading' } }] }),
  data({ choices: [{ delta: { content: ' it.' } }] }),
  data({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }] } }] }),
  data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] }),
  data({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
  // The counts come in a chunk of their own, after the reply has "finished".
  data({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }),
  'data: [DONE]\n\n',
];

describe('reading a chat-completions stream', () => {
  const read = (lines: string[], aborted = false): ProviderStreamChunk[] => {
    const reader = new ChatStreamReader('OpenAI', () => 'made-up');
    const sseLines = new SseLines();
    const out: ProviderStreamChunk[] = [];
    for (const payload of sseLines.push(lines.join(''))) out.push(...reader.data(payload));
    for (const payload of sseLines.rest()) out.push(...reader.data(payload));
    return [...out, ...reader.end(aborted)];
  };

  it('gives the words, the thinking, the tool call, and one ending that carries the counts', () => {
    const chunks = read(CHAT_REPLY);
    expect(chunks).toEqual([
      { type: 'thinking', text: 'Let me look. ' },
      { type: 'text', text: 'Reading' },
      { type: 'text', text: ' it.' },
      { type: 'tool_calls', toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } }] },
      { type: 'done', doneReason: 'stop', usage: { promptTokens: 12, completionTokens: 5, totalTokens: 17 } },
    ]);
  });

  it('survives lines cut anywhere, and a body with no final newline', () => {
    const lines = new SseLines();
    const text = CHAT_REPLY.join('').trimEnd();
    const got: string[] = [];
    for (let i = 0; i < text.length; i += 7) got.push(...lines.push(text.slice(i, i + 7)));
    got.push(...lines.rest());
    expect(got.length).toBe(CHAT_REPLY.length);
    expect(got[got.length - 1]).toBe('[DONE]');
  });

  it('does not run half a tool call when the connection closes early', () => {
    const chunks = read(CHAT_REPLY.slice(0, 5));
    expect(chunks[chunks.length - 1]).toEqual({ type: 'error', error: 'The connection to OpenAI closed before the reply was complete.', rateLimitReason: 'SERVER_ERROR' });
    expect(chunks.some((c) => c.type === 'tool_calls' || c.type === 'done')).toBe(false);
    expect(read([])).toEqual([{ type: 'error', error: 'OpenAI closed the connection without replying.', rateLimitReason: 'SERVER_ERROR' }]);
  });

  it('reports a cut-off answer, a stop by the person, an error in the stream and bad arguments', () => {
    const cut = read([data({ choices: [{ delta: { content: 'a' } }] }), data({ choices: [{ delta: {}, finish_reason: 'length' }] })]);
    expect((cut[1] as { doneReason: string }).doneReason).toBe('length');
    expect(read(CHAT_REPLY.slice(0, 3), true)).toEqual([{ type: 'thinking', text: 'Let me look. ' }, { type: 'text', text: 'Reading' }, { type: 'done', doneReason: 'abort', usage: undefined }]);
    expect(read([data({ error: { message: 'Provider returned error' } })])).toEqual([{ type: 'error', error: 'OpenAI stream error: Provider returned error' }]);
    const bad = read([data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 't', arguments: '{oops' } }] } }] }), 'data: [DONE]\n\n']);
    expect((bad[0] as { error: string }).error).toContain('not valid JSON');
    // A call with no id from the server gets one, and no arguments means none.
    const bare = read([data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 't' } }] } }] }), 'data: [DONE]\n\n']);
    expect((bare[0] as { toolCalls: unknown[] }).toolCalls).toEqual([{ id: 'made-up', name: 't', arguments: {} }]);
  });
});

describe('OpenAI: what a request may carry', () => {
  it('knows a reasoning model and gives it only what it accepts', () => {
    expect(['o3', 'o4-mini', 'gpt-5', 'gpt-5.2-mini', 'openai/o3'].map(isReasoningModel)).toEqual([true, true, true, true, true]);
    expect(['gpt-4.1', 'gpt-4o', 'gpt-5-chat-latest', 'omni-moderation'].map(isReasoningModel)).toEqual([false, false, false, false]);
    const tuning = { temperature: 0.2, topP: 0.9, maxTokens: 500, enableThinking: true };
    expect(openAiFields('o3', tuning, true)).toEqual({ max_completion_tokens: 500, reasoning_effort: 'high' });
    expect(openAiFields('o3', { ...tuning, reasoningEffort: 'low' }, true)).toEqual({ max_completion_tokens: 500, reasoning_effort: 'low' });
    expect(openAiFields('gpt-4.1', tuning, true)).toEqual({ temperature: 0.2, top_p: 0.9, max_completion_tokens: 500 });
    // Another server that copies the API keeps the older name for the limit.
    expect(openAiFields('local-model', tuning, false)).toEqual({ temperature: 0.2, top_p: 0.9, max_tokens: 500 });
    expect(openAiFields('gpt-4.1', {}, true)).toEqual({});
  });

  it('keeps only chat models from the list, and what is known about them', async () => {
    const known = [{ id: 'gpt-4.1', displayName: 'GPT-4.1', provider: 'openai' as const, supportsTools: true, supportsThinking: false, contextLength: 1_047_576, family: 'gpt-4.1', isFree: false, metadata: {} }];
    expect(openAiModelFromApi({ id: 'gpt-4.1' }, known)!.contextLength).toBe(1_047_576);
    expect(openAiModelFromApi({ id: 'gpt-4.1-2025-04-14' }, known)!.displayName).toBe('gpt-4.1-2025-04-14');
    const fresh = openAiModelFromApi({ id: 'gpt-9' }, known)!;
    expect([fresh.contextLength, fresh.supportsThinking, fresh.family]).toEqual([128_000, false, 'gpt-9']);
    expect(openAiModelFromApi({ id: 'o7-mini' }, known)!.supportsThinking).toBe(true);
    for (const id of ['text-embedding-3-large', 'whisper-1', 'gpt-4o-realtime-preview', 'gpt-image-1', 'tts-1', 'dall-e-3', 'gpt-4o-mini-tts', 'gpt-3.5-turbo-instruct']) {
      expect(openAiModelFromApi({ id }, known)).toBe(null);
    }
    let asked = '';
    const models = await fetchOpenAiModels('https://api.openai.com/v1/chat/completions', 'KEY', known, async (url, init) => {
      asked = `${url} ${init.headers.Authorization}`;
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'o3' }, { id: 'whisper-1' }, { id: 'gpt-4.1' }] }), text: async () => '' };
    });
    expect(asked).toBe('https://api.openai.com/v1/models Bearer KEY');
    expect(models.map((m) => m.id)).toEqual(['gpt-4.1', 'o3']);
    expect(chatErrorText('OpenAI', 401, '{"error":{"message":"Incorrect API key provided"}}')).toBe('OpenAI HTTP 401: Incorrect API key provided Check the OpenAI API key in Vibe\'s provider settings.');
  });

  it('sends a reasoning model a request it accepts, and reads the counts that follow the reply', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    await withFetch([{ sse: [CHAT_REPLY.join('')] }], async (calls) => {
      const chunks = await all(provider.stream({ model: 'o3', messages: [{ role: 'user', content: 'hi' }], tools: [TOOL], temperature: 0.2, maxTokens: 900, enableThinking: true, thinkingBudget: 4000 } as ProviderRequest));
      expect(chunks.map((c) => c.type)).toEqual(['thinking', 'text', 'text', 'tool_calls', 'done']);
      expect((chunks[4] as { usage: { totalTokens: number } }).usage.totalTokens).toBe(17);
      const body = calls[0].body!;
      // `reasoning` belongs to a different API and is refused by this one.
      expect(['reasoning' in body, 'max_tokens' in body, 'temperature' in body]).toEqual([false, false, false]);
      expect([body.max_completion_tokens, body.reasoning_effort, body.stream]).toEqual([900, 'high', true]);
      expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    });
  });

  it('reads the live model list with a key', async () => {
    const provider = new OpenAIProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    await withFetch([{ json: { data: [{ id: 'gpt-9' }, { id: 'text-embedding-3-small' }] } }], async (calls) => {
      expect((await provider.listModels()).map((m) => m.id)).toEqual(['gpt-9']);
      expect(calls[0].url).toBe('https://api.openai.com/v1/models');
    });
  });
});

describe('OpenRouter', () => {
  it('asks any model to reason in OpenRouter\'s one way, and shows the reasoning it streams', async () => {
    const provider = new OpenRouterProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    const reply = [data({ choices: [{ delta: { reasoning: 'Thinking. ' } }] }), data({ choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }] }), data({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }), 'data: [DONE]\n\n'];
    await withFetch([{ sse: [reply.join('')] }], async (calls) => {
      const chunks = await all(provider.stream({ model: 'anthropic/claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }], enableThinking: true, thinkingBudget: 6000, maxTokens: 2000 } as ProviderRequest));
      expect(chunks).toEqual([
        { type: 'thinking', text: 'Thinking. ' },
        { type: 'text', text: 'Hi' },
        { type: 'done', doneReason: 'stop', usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } },
      ]);
      const body = calls[0].body!;
      expect(body.reasoning).toEqual({ max_tokens: 6000 });
      expect(['reasoning_effort' in body, body.max_tokens]).toEqual([false, 10096]);

      await all(provider.stream({ model: 'openai/o3', messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'low' } as ProviderRequest));
      expect(calls[1].body!.reasoning).toEqual({ effort: 'low' });
    });
  });

  it('takes what a model can do from OpenRouter\'s own list', async () => {
    const provider = new OpenRouterProvider();
    provider.configure({ enabled: true, apiKey: 'KEY' } as never);
    const entry = (id: string, extra: Record<string, unknown>): Record<string, unknown> => ({ id, name: id, context_length: 1000, pricing: { prompt: '0', completion: '0' }, ...extra });
    await withFetch([{ json: { data: [
      entry('newlab/brand-new', { supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'] } }),
      entry('openai/gpt-x', { supported_parameters: ['temperature'], architecture: { input_modalities: ['text'] } }),
      entry('openai/older-entry', {}),
    ] } }], async () => {
      const models = await provider.listModels();
      expect(models.map((m) => [m.id, m.supportsTools, m.supportsThinking, m.supportsVision, m.isFree])).toEqual([
        ['newlab/brand-new', true, true, true, true],
        ['openai/gpt-x', false, false, false, true],
        ['openai/older-entry', true, false, false, true],
      ]);
    });
  });
});

// ─── Google ──────────────────────────────────────────────────────────────────

describe('Google (API key)', () => {
  it('keeps the chat models from Google\'s list', async () => {
    const m = geminiModelFromApi({ name: 'models/gemini-3-pro', displayName: 'Gemini 3 Pro', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent', 'countTokens'], thinking: true })!;
    expect([m.id, m.displayName, m.contextLength, m.supportsThinking, m.family, m.metadata.maxOutputTokens]).toEqual(['gemini-3-pro', 'Gemini 3 Pro', 1048576, true, 'gemini-3', '65536']);
    expect(geminiModelFromApi({ name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] })).toBe(null);
    expect(geminiModelFromApi({ name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] })).toBe(null);
    expect(geminiModelFromApi({ name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] })!.supportsThinking).toBe(false);
    const asked: string[] = [];
    const pages = [{ models: [{ name: 'models/gemini-3-pro', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'p2' }, { models: [{ name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] }] }];
    let n = 0;
    const models = await fetchGeminiModels('KEY', async (url, init) => { asked.push(`${url} ${init.headers['x-goog-api-key']}`); const page = pages[n++]; return { ok: true, status: 200, json: async () => page, text: async () => '' }; });
    expect(models.map((x) => x.id)).toEqual(['gemini-3-pro', 'gemini-3-flash']);
    expect(asked[1]).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=p2 KEY');
    expect(googleErrorText(400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}')).toBe('Google API HTTP 400: API key not valid. Please pass a valid API key. Check the Gemini API key in Vibe\'s provider settings.');
  });

  it('hands a tool call back with the signature Gemini sent with it', async () => {
    const provider = new GoogleProvider();
    provider.configure({ enabled: true, google: { useAntigravity: false, geminiApiKey: 'KEY' } } as never);
    const reply = [
      `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } }, thoughtSignature: 'GSIG' }] } }] })}\n\n`,
      `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } })}\n\n`,
    ];
    const first = { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'What is in a.txt?' }], tools: [TOOL] } as ProviderRequest;
    await withFetch([{ sse: [reply.join('')] }], async (calls) => {
      const chunks = await all(provider.stream(first));
      const calling = chunks.find((c) => c.type === 'tool_calls') as { toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> };
      expect(calling.toolCalls[0].name).toBe('read_file');
      expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse');
      expect(calls[0].headers['x-goog-api-key']).toBe('KEY');

      await all(provider.stream({ ...first, messages: [
        ...first.messages,
        { role: 'assistant', content: '', toolCalls: calling.toolCalls },
        { role: 'tool', content: 'hello', toolCallId: calling.toolCalls[0].id, toolName: 'read_file' },
      ] } as ProviderRequest));
      const contents = calls[1].body!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      const model = contents.find((c) => c.role === 'model')!;
      expect(model.parts).toEqual([{ functionCall: { name: 'read_file', args: { path: 'a.txt' } }, thoughtSignature: 'GSIG' }]);
    });
  });

  it('lists the models Google says the key can use', async () => {
    const provider = new GoogleProvider();
    provider.configure({ enabled: true, google: { useAntigravity: false, geminiApiKey: 'KEY' } } as never);
    await withFetch([{ json: { models: [{ name: 'models/gemini-9-pro', displayName: 'Gemini 9 Pro', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }] } }], async () => {
      expect((await provider.listModels()).map((m) => m.id)).toEqual(['gemini-9-pro']);
    });
  });

  it('remembers the signature that came with a tool call', () => {
    const memory = new SignatureMemory(2);
    memory.remember('a', 'SIG-A');
    memory.remember('b', undefined);
    expect([memory.recall('a'), memory.recall('b')]).toEqual(['SIG-A', undefined]);
    memory.remember('c', 'SIG-C');
    memory.remember('d', 'SIG-D');
    expect([memory.recall('a'), memory.recall('d')]).toEqual([undefined, 'SIG-D']);
  });
});
