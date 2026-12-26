import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalPrefill, loopbackServer, reservedServer, type LocalTurn } from './skydive';

const turn: LocalTurn = {
  model: 'local-model',
  config: { id: 'llamacpp', enabled: true, llamacpp: { mode: 'server', binaryPath: '', args: [], baseUrl: 'http://127.0.0.1:11435' } },
  current: () => true,
  context: [{ role: 'system', content: 'Answer directly.' }],
};
const ollama: LocalTurn = { ...turn, config: { id: 'ollama', enabled: true, baseUrl: 'http://localhost:11434' } };
const signal = new AbortController().signal;
let live: LocalPrefill;
afterEach(() => live?.close());

describe('llama.cpp local prefill protocol', () => {
  function setup(changes: Record<string, unknown> = {}, config = turn, multi = false) {
    const calls: Array<{ model: string; id_slot: number; prompt: number[]; n_predict: number }> = [];
    let cached: number[] = [];
    live = new LocalPrefill(config, async (input, init) => {
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('Authorization')).toBe(config.config.apiKey ? 'Bearer fixture' : null);
      const url = new URL(String(input));
      expect(url.origin).toBe('http://127.0.0.1:11435');
      const body = JSON.parse(String(init?.body ?? '{}'));
      switch (url.pathname) {
        case '/v1/models': return Response.json({ data: [{ id: 'local-model' }] });
        case '/slots': return Response.json(multi
          ? [{ id: 0, is_processing: calls.length === 0, n_ctx: 4096 }, { id: 1, is_processing: false, n_ctx: 4096 }]
          : [{ id: 0, is_processing: false, n_ctx: 4096 }]);
        case '/apply-template': return Response.json({ prompt: body.messages.map((m: { content: string }) => m.content).join('|') + '|assistant' });
        case '/tokenize': return Response.json({ tokens: Array.from(body.content as string, ch => ch.charCodeAt(0)) });
        case '/completion': {
          calls.push(body);
          expect(body.cache_prompt).toBe(true);
          expect(body.grammar).toBe(body.n_predict === 0 ? 'root ::= ""' : undefined);
          let cache_n = 0;
          while (cache_n < cached.length && cached[cache_n] === body.prompt[cache_n]) cache_n++;
          cached = body.prompt;
          return Response.json({
            model: body.model, id_slot: body.id_slot, tokens_evaluated: cached.length,
            tokens_cached: cached.length, tokens_predicted: body.n_predict ? 2 : 0,
            content: body.n_predict ? 'Final answer' : '', timings: { cache_n }, ...changes,
          });
        }
        default: throw new Error('Unexpected destination');
      }
    });
    return calls;
  }

  it('replaces interim speech in one reserved slot and generates once from its shared prefix', async () => {
    const calls = setup({}, { ...turn, config: { ...turn.config, apiKey: 'fixture' } });
    await live.open();
    expect(reservedServer('http://localhost:11435')).toBe(true);
    await live.partial('Draft first', 'first');
    await live.partial('Draft first', 'first');
    await live.partial('Draft first revision', 'first revision');
    expect(calls.map(c => c.n_predict)).toEqual([0, 0]);
    expect(String.fromCharCode(...calls[0].prompt)).toBe('Answer directly.|Draft first');
    const reply = await live.finish('Draft first revised', 'first revised', signal);
    expect(reply.reused).toBeGreaterThan('Answer directly.|Draft '.length);
    expect(reply.text).toBe('Final answer');
    expect(String.fromCharCode(...calls[2].prompt)).toBe('Answer directly.|Draft first revised|assistant');
    expect(calls.map(c => c.id_slot)).toEqual([0, 0, 0]);
    expect(calls.filter(c => c.n_predict > 0)).toHaveLength(1);
    expect(reservedServer('http://localhost:11435')).toBe(false);
    await expect(live.finish('again', 'again', signal)).rejects.toThrow();
  });

  it('reports an auth rejection without retrying or exposing the response body', async () => {
    const transport = vi.fn(async () => new Response('private', { status: 401 }));
    live = new LocalPrefill(turn, transport);
    await expect(live.open()).rejects.toThrow(/^Local llama.cpp denied access to .+ \(HTTP 401\). Check the API key and permissions\.$/);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('pins a free slot even when another slot becomes available later', async () => {
    const calls = setup({}, turn, true);
    await live.open();
    await live.partial('hello', 'hello');
    await live.finish('hello world', 'hello world', signal);
    expect(calls.map(c => c.id_slot)).toEqual([1, 1]);
  });

  it('accepts an empty, forced end marker but never an answer during prefill', async () => {
    setup({ tokens_predicted: 1, stop_type: 'eos' });
    await live.open();
    await live.partial('hello', 'hello');
    live.close();
    setup({ tokens_predicted: 1, stop_type: 'eos', content: 'answer' });
    await live.open();
    await expect(live.partial('hello', 'hello')).rejects.toThrow(/prefill/);
  });

  it.each([{ timings: {} }, { timings: { cache_n: 2 } }])('withholds output without speech reuse %j', async changes => {
    setup(changes);
    await live.open();
    await live.partial('Draft hello', 'hello');
    await expect(live.finish('Draft hello there', 'hello there', signal)).rejects.toThrow(/reuse/);
  });

  it.each([{ id_slot: 2 }, { tokens_predicted: 1 }, { truncated: true }, { model: 'different' }])('rejects invalid responses %j', async changes => {
    setup(changes);
    await live.open();
    await expect(live.partial('hello', 'hello')).rejects.toThrow();
  });

  it('never generates for a stale recording or changed assignment', async () => {
    let current = true;
    const calls = setup({}, { ...turn, current: () => current });
    await live.open();
    await live.partial('hello', 'hello');
    current = false;
    await expect(live.finish('hello world', 'hello world', signal)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('refuses a competing reservation, empty speech and cancelled generation', async () => {
    const calls = setup();
    await live.open();
    await expect(new LocalPrefill(turn, vi.fn()).open()).rejects.toThrow(/already in use/);
    await live.partial('hello', 'hello');
    const stop = new AbortController();
    stop.abort();
    await expect(live.finish('hello', 'hello', stop.signal)).rejects.toThrow(/Cancelled/);
    expect(calls.map(c => c.n_predict)).toEqual([0]);
    setup();
    await live.open();
    await expect(live.partial('draft', '')).rejects.toThrow(/Invalid/);
  });

  it('rejects a changed prefix before generation even when the system prompt matches', async () => {
    const calls = setup();
    await live.open();
    await live.partial('draft alpha', 'alpha');
    await expect(live.finish('draft beta', 'beta', signal)).rejects.toThrow(/prefix/);
    expect(calls).toHaveLength(1);
  });

  it('fails closed before inference when the server is unavailable', async () => {
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    live = new LocalPrefill(turn, send);
    await expect(live.open()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(reservedServer('http://localhost:11435')).toBe(false);
  });
});

describe('local provider admission', () => {
  it.each(['https://example.org', 'http://192.168.0.1:1234', 'http://localhost.example.org', 'file:///tmp', 'http://localhost:8080/proxy'])('rejects %s before requests', baseUrl => {
    expect(() => loopbackServer({ ...turn.config, baseUrl, llamacpp: { mode: 'server', binaryPath: '', args: [] } })).toThrow();
  });
  it.each(['google', 'openai', 'anthropic', 'openrouter'] as const)('rejects %s even with a loopback proxy', id => {
    expect(() => loopbackServer({ ...ollama.config, id })).toThrow();
  });
  it('does not send a zero-budget generation to stock Ollama', async () => {
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    expect(() => new LocalPrefill(ollama, send)).toThrow(/Ollama/);
    expect(send).not.toHaveBeenCalled();
  });
});

// Explicit opt-in only. Never discover or start a model, probe LAN endpoints,
// change accounts, or use a fallback if the configured service is absent.
it.skipIf(process.env.VIBE_SKYDIVE_LIVE !== '1')('checks real loopback llama.cpp speech-token reuse', async () => {
  const { loadProviderSettings } = await import('./settings-persistence');
  const settings = loadProviderSettings();
  const model = process.env.VIBE_SKYDIVE_MODEL;
  if (!model || !settings?.providers.llamacpp) throw new Error('Select an already-loaded local model.');
  live = new LocalPrefill({ ...turn, config: settings.providers.llamacpp, model });
  await live.open();
  const initial = 'What is 2+3?';
  const final = initial + ' Answer in one short sentence.';
  await live.partial(initial, initial);
  const result = await live.finish(final, final, signal);
  expect(result.reused).toBeGreaterThan(0);
  expect(result.text.trim()).not.toBe('');
}, 90000);
