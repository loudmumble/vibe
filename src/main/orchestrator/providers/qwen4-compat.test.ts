import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  LlamaCppProvider,
  detectModelFamily,
  detectModelSize,
  getModelFamilyParams,
  inferParamSize,
  inferQuantization,
  isQwen4Model,
} from './llamacpp';
import { getOptimizedPrompt } from '../agents';

describe('Qwen4-35B-A3B (Unsloth Q8_0) full compatibility', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects Qwen4 family, 35B param size (not 3B from A3B), and Q8_0 / UD-Q8_K_XL quantizations', () => {
    const names = [
      'unsloth/Qwen4-35B-A3B-GGUF:Q8_0',
      'Qwen4-35B-A3B-UD-Q8_K_XL-00001-of-00002.gguf',
      'qwen4-35b-a3b:latest',
    ];
    for (const name of names) {
      expect(isQwen4Model(name)).toBe(true);
      expect(detectModelFamily(name)).toBe('qwen4');
      expect(detectModelSize(name)).toBe(35);
      expect(inferParamSize(name)).toBe('35b');
    }

    expect(inferQuantization('Qwen4-35B-A3B-Q8_0.gguf')).toBe('q8_0');
    expect(inferQuantization('Qwen4-35B-A3B-UD-Q8_K_XL.gguf')).toBe('ud-q8_k_xl');
    expect(inferQuantization('Qwen4-35B-A3B-UD-Q4_K_XL.gguf')).toBe('ud-q4_k_xl');
  });

  it('returns official Qwen4/Unsloth sampling defaults for thinking ON vs thinking OFF', () => {
    const thinkingOn = getModelFamilyParams('Qwen4-35B-A3B-Q8_0', true);
    expect(thinkingOn).toMatchObject({
      temperature: 1.0,
      top_p: 0.95,
      top_k: 20,
      min_p: 0.0,
      presence_penalty: 0.0,
      repeat_penalty: 1.0,
    });

    const thinkingOff = getModelFamilyParams('Qwen4-35B-A3B-Q8_0', false);
    expect(thinkingOff).toMatchObject({
      temperature: 0.7,
      top_p: 0.80,
      top_k: 20,
      min_p: 0.0,
      presence_penalty: 1.5,
      repeat_penalty: 1.0,
    });
  });

  it('recognizes Qwen4-35B-A3B as a reasoning model in getOptimizedPrompt', () => {
    const prompt = getOptimizedPrompt('Base prompt', 'Qwen4-35B-A3B-Q8_0', 'Condensed prompt', 65536);
    expect(prompt).toContain('<think>...</think>');
  });

  it('sends Qwen4 sampling params, chat_template_kwargs.enable_thinking, and forwards tool screenshots for --mmproj vision', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/props')) {
        return new Response(
          JSON.stringify({ modalities: { vision: true }, default_generation_settings: { n_ctx: 131072 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (init?.body) {
        capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      const sse = [
        'data: {"choices":[{"delta":{"reasoning_content":"Thinking about the screenshot..."},"finish_reason":null}]}',
        '',
        'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    const provider = new LlamaCppProvider();
    provider.configure({
      id: 'llamacpp',
      enabled: true,
      baseUrl: 'http://127.0.0.1:11435',
      llamacpp: { mode: 'server', baseUrl: 'http://127.0.0.1:11435', binaryPath: '', args: [], contextSize: 131072 },
    });

    const chunks: Array<{ type: string; text?: string }> = [];
    for await (const c of provider.stream({
      model: 'Qwen4-35B-A3B-Q8_0',
      enableThinking: true,
      tools: [
        {
          name: 'computer_use',
          description: 'Browser viewport tool',
          parameters: {
            type: 'object',
            properties: { action: { type: 'string', description: 'action' } },
            required: ['action'],
          },
        },
      ],
      messages: [
        { role: 'user', content: 'Inspect the page' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc1', name: 'computer_use', arguments: { action: 'screenshot' } }],
        },
        {
          role: 'tool',
          toolCallId: 'tc1',
          toolName: 'computer_use',
          content: 'Captured screenshot.',
          contentParts: [
            { type: 'text', text: 'Captured screenshot.' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
      ],
    })) {
      chunks.push(c as { type: string; text?: string });
    }

    expect(chunks.some((c) => c.type === 'thinking' && c.text?.includes('Thinking about the screenshot'))).toBe(true);
    expect(chunks.some((c) => c.type === 'text' && c.text === 'Done.')).toBe(true);

    expect(capturedBodies).toHaveLength(1);
    const body = capturedBodies[0];
    expect(body.temperature).toBe(1.0);
    expect(body.top_p).toBe(0.95);
    expect(body.top_k).toBe(20);
    expect(body.min_p).toBe(0.0);
    expect(body.presence_penalty).toBe(0.0);
    expect(body.frequency_penalty).toBe(0);
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });

    const msgs = body.messages as Array<{ role: string; content: unknown }>;
    const imageFollowup = msgs.find(
      (m) =>
        m.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.some((p: { type?: string }) => p.type === 'image_url'),
    );
    expect(imageFollowup).toBeDefined();
  });

  it('forwards binary-mode extra CLI args for Qwen4 Engram SSD offload & --ple without duplicating --flash-attn', () => {
    const provider = new LlamaCppProvider();
    provider.configure({
      id: 'llamacpp',
      enabled: true,
      llamacpp: {
        mode: 'binary',
        binaryPath: '/usr/local/bin/llama-cli',
        contextSize: 65536,
        flashAttention: true,
        args: [
          '-ngl', '99',
          '--flash-attn', 'on',
          '--load-mode', 'mmap',
          '--lazy-mode', 'on',
          '-ot', 'per_layer_token_embd=CPU',
          '--ple', '/mnt/ssd/my models/Qwen4-engram-Q8_0.gguf',
        ],
      },
    });

    const argv = provider.buildBinaryArgs(
      {
        model: 'Qwen4-35B-A3B-Q8_0',
        enableThinking: false,
        messages: [{ role: 'user', content: 'hi' }],
      },
      '/mnt/ssd/Qwen4-35B-A3B.gguf',
    );

    expect(argv).toContain('--load-mode');
    expect(argv).toContain('mmap');
    expect(argv).toContain('--lazy-mode');
    expect(argv).toContain('on');
    expect(argv).toContain('-ot');
    expect(argv).toContain('per_layer_token_embd=CPU');
    expect(argv).toContain('--ple');
    expect(argv).toContain('/mnt/ssd/my models/Qwen4-engram-Q8_0.gguf');
    // Non-thinking Qwen4 temp (0.7) forwarded from request.enableThinking = false
    expect(argv[argv.indexOf('--temp') + 1]).toBe('0.7');
    // Avoid duplicate --flash-attn when user explicitly supplied --flash-attn on
    expect(argv.filter((a) => a === '--flash-attn')).toHaveLength(1);
  });

  it('sanitizes llama.cpp extra CLI args in main process and rejects malformed or control-char inputs', async () => {
    const { sanitizeLlamaCliArgs } = await import('./llama-cli-args');
    expect(sanitizeLlamaCliArgs(undefined)).toEqual({ ok: true, args: undefined });
    expect(
      sanitizeLlamaCliArgs(['--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU', '--ple', '/models/e.gguf']),
    ).toEqual({
      ok: true,
      args: ['--load-mode', 'mmap', '--lazy-mode', 'on', '-ot', 'per_layer_token_embd=CPU', '--ple', '/models/e.gguf'],
    });

    expect(sanitizeLlamaCliArgs('--load-mode mmap').ok).toBe(false);
    expect(sanitizeLlamaCliArgs(['']).ok).toBe(false);
    expect(sanitizeLlamaCliArgs(['--ple', '/bad\npath']).ok).toBe(false);
    expect(sanitizeLlamaCliArgs(['--ple', '/bad\u0000path']).ok).toBe(false);
    expect(sanitizeLlamaCliArgs([123]).ok).toBe(false);
    expect(sanitizeLlamaCliArgs(Array.from({ length: 129 }, (_, i) => `-x${i}`)).ok).toBe(false);
  });
});
