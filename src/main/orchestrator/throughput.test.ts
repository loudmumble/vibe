import { describe, it, expect, vi, afterEach } from 'vitest';
import { computeThroughputSample } from './throughput';
import { LlamaCppProvider } from './providers/llamacpp';
import { OllamaProvider } from './providers/ollama';
import type { ProviderStreamChunk } from './providers/types';

function makeStreamResponse(chunks: string[], contentType = 'text/event-stream'): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': contentType } });
}

describe('computeThroughputSample', () => {
  it('prefers server-reported prompt and completion tok/s when present', () => {
    const sample = computeThroughputSample({
      usage: {
        promptTokens: 4096,
        completionTokens: 256,
        totalTokens: 4352,
        cacheReadTokens: 3000,
        promptTokensPerSecond: 612.4,
        completionTokensPerSecond: 48.7,
      },
      streamStartMs: 1000,
      firstOutputMs: 1500,
      streamEndMs: 6000,
      outputChars: 1000,
      model: 'unsloth/Qwen4-35B',
    });

    expect(sample).toEqual({
      readTokensPerSecond: 612.4,
      writeTokensPerSecond: 48.7,
      source: 'server',
      promptTokens: 4096,
      completionTokens: 256,
      cacheReadTokens: 3000,
      model: 'unsloth/Qwen4-35B',
    });
  });

  it('falls back to client wall-clock write tok/s for cloud providers without server timings', () => {
    const sample = computeThroughputSample({
      usage: {
        promptTokens: 1200,
        completionTokens: 150,
        totalTokens: 1350,
      },
      streamStartMs: 1000,
      firstOutputMs: 1500,
      streamEndMs: 4500, // 3.0s decode window -> 50 tok/s
      outputChars: 600,
      model: 'claude-sonnet-4-5',
    });

    expect(sample).toMatchObject({
      source: 'client',
      writeTokensPerSecond: 50,
      promptTokens: 1200,
      completionTokens: 150,
      model: 'claude-sonnet-4-5',
    });
    expect(sample?.readTokensPerSecond).toBeUndefined();
  });

  it('estimates write tok/s from streamed outputChars when usage is omitted', () => {
    const sample = computeThroughputSample({
      usage: undefined,
      streamStartMs: 1000,
      firstOutputMs: 1200,
      streamEndMs: 3200, // 2.0s decode window
      outputChars: 400,  // ~100 tokens -> 50 tok/s
    });

    expect(sample).toMatchObject({
      source: 'client',
      writeTokensPerSecond: 50,
    });
  });

  it('returns null when neither server timings nor sufficient client duration/output exist', () => {
    expect(
      computeThroughputSample({
        usage: undefined,
        streamStartMs: 1000,
        firstOutputMs: 1000,
        streamEndMs: 1010,
        outputChars: 0,
      }),
    ).toBeNull();
  });
});

describe('provider server-side throughput extraction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('LlamaCppProvider extracts prompt_per_second, predicted_per_second, and cache_n from timings', async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        timings: {
          prompt_n: 512,
          prompt_ms: 1000,
          prompt_per_second: 512.5,
          predicted_n: 64,
          predicted_ms: 1280,
          predicted_per_second: 50.2,
          cache_n: 256,
        },
      })}\n\n`,
      'data: [DONE]\n\n',
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeStreamResponse(sse));

    const provider = new LlamaCppProvider();
    provider.configure({
      id: 'llamacpp',
      enabled: true,
      llamacpp: { mode: 'server', baseUrl: 'http://127.0.0.1:11435', binaryPath: '', args: [] },
    });

    const chunks: ProviderStreamChunk[] = [];
    for await (const c of provider.stream({
      model: 'qwen4-35b',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(c);
    }

    const done = chunks.find((c) => c.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.usage).toMatchObject({
        promptTokens: 512,
        completionTokens: 64,
        totalTokens: 576,
        cacheReadTokens: 256,
        promptTokensPerSecond: 512.5,
        completionTokensPerSecond: 50.2,
      });
    }
  });

  it('OllamaProvider computes read and write tok/s from prompt_eval_duration and eval_duration', async () => {
    const ndjson = [
      JSON.stringify({ message: { role: 'assistant', content: 'Hi' }, done: false }) + '\n',
      JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 1000,
        prompt_eval_duration: 2_000_000_000, // 2s -> 500 tok/s
        eval_count: 80,
        eval_duration: 2_000_000_000,        // 2s -> 40 tok/s
      }) + '\n',
    ];

    // Mock /api/ps (already loaded) + /api/chat (stream response)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/ps')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen3:8b', context_length: 32768 }] }), { status: 200 });
      }
      return makeStreamResponse(ndjson, 'application/x-ndjson');
    });

    const provider = new OllamaProvider();
    provider.configure({ id: 'ollama', enabled: true, baseUrl: 'http://127.0.0.1:11434' });

    const chunks: ProviderStreamChunk[] = [];
    for await (const c of provider.stream({
      model: 'qwen3:8b',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(c);
    }

    const done = chunks.find((c) => c.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.usage?.promptTokens).toBe(1000);
      expect(done.usage?.completionTokens).toBe(80);
      expect(done.usage?.promptTokensPerSecond).toBeCloseTo(500, 4);
      expect(done.usage?.completionTokensPerSecond).toBeCloseTo(40, 4);
    }
  });
});
