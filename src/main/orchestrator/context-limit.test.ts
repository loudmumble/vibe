import { describe, it, expect, vi, afterEach } from 'vitest';
import { resolveEffectiveContextLimit } from './context-limit';
import { OllamaProvider } from './providers/ollama';
import { LlamaCppProvider } from './providers/llamacpp';
import { ProviderRegistry, createDefaultProviderSettings } from './providers/registry';
import { PiAgentLoop } from './pi/pi-agent-loop';
import { SessionManager } from './session-manager';
import { ToolRegistry } from './tool-registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { checkpointManager } from './checkpoint-manager';
import { hooksEngine } from './hooks-engine';
import { resetLifecycleHookSessions } from './harness-middleware';
import type { BrowserWindow } from 'electron';
import type { ModelManager } from './model-manager';
import type { AIProvider, ProviderRequest, ProviderStreamChunk } from './providers/types';
import type { OrchestratorStreamEvent } from './types';

describe('resolveEffectiveContextLimit', () => {
  it('honors user maxContextBudget (88K) on Ollama up to the model nativeContextLength', () => {
    const limit = resolveEffectiveContextLimit({
      modelInfo: {
        provider: 'ollama',
        contextLength: 24_576,
        metadata: { nativeContextLength: '131072' },
      },
      providerId: 'ollama',
      settings: { maxContextBudget: 88_000 },
    });
    expect(limit).toBe(88_000);
  });

  it('caps user maxContextBudget (88K) at the model nativeContextLength when model native window is smaller (e.g. 32K or 64K)', () => {
    expect(
      resolveEffectiveContextLimit({
        modelInfo: {
          provider: 'ollama',
          contextLength: 32_768,
          metadata: { nativeContextLength: '32768' },
        },
        providerId: 'ollama',
        settings: { maxContextBudget: 88_000 },
      }),
    ).toBe(32_768);

    expect(
      resolveEffectiveContextLimit({
        modelInfo: {
          provider: 'ollama',
          contextLength: 32_768,
          metadata: { nativeContextLength: '65536' },
        },
        providerId: 'ollama',
        settings: { maxContextBudget: 88_000 },
      }),
    ).toBe(65_536);
  });

  it('never falls back to 4096 when a newly loaded Ollama or llama.cpp model is missing from cache', () => {
    expect(
      resolveEffectiveContextLimit({
        modelInfo: undefined,
        providerId: 'ollama',
        settings: { maxContextBudget: 88_000 },
      }),
    ).toBe(88_000);

    const defaults = createDefaultProviderSettings();
    defaults.maxContextBudget = 88_000;
    expect(
      resolveEffectiveContextLimit({
        modelInfo: undefined,
        providerId: 'llamacpp',
        settings: defaults,
      }),
    ).toBe(88_000);
  });

  it('does not clamp cloud models down to local maxContextBudget default (32K)', () => {
    expect(
      resolveEffectiveContextLimit({
        modelInfo: { provider: 'anthropic', contextLength: 200_000 },
        providerId: 'anthropic',
        settings: { maxContextBudget: 32_000 },
      }),
    ).toBe(200_000);

    expect(
      resolveEffectiveContextLimit({
        modelInfo: { provider: 'google', contextLength: 1_048_576 },
        providerId: 'google',
        settings: { maxContextBudget: 32_000 },
      }),
    ).toBe(1_048_576);
  });

  it('uses authoritative serverContextLength for llama.cpp server mode when reported by /props', () => {
    const defaults = createDefaultProviderSettings();
    defaults.maxContextBudget = 32_000;
    expect(
      resolveEffectiveContextLimit({
        modelInfo: {
          provider: 'llamacpp',
          contextLength: 65_536,
          metadata: { serverContextLength: '65536', nativeContextLength: '131072' },
        },
        providerId: 'llamacpp',
        settings: defaults,
      }),
    ).toBe(65_536);
  });
});

describe('OllamaProvider context probing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not slam a tight-VRAM 27B/32B model down to 4096 and records nativeContextLength & /api/ps loaded context', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/ps')) {
        return new Response(
          JSON.stringify({
            models: [{ name: 'qwen3.5:27b', model: 'qwen3.5:27b', size: 15.2 * 1024 ** 3, size_vram: 14.2 * 1024 ** 3, context_length: 65536 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: [{ name: 'qwen3.5:27b', model: 'qwen3.5:27b', modified_at: '', size: 14.1 * 1024 ** 3, digest: '' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/show')) {
        return new Response(
          JSON.stringify({
            details: { family: 'qwen35', parameter_size: '27B', quantization_level: 'Q4_K_M' },
            capabilities: ['tools', 'thinking'],
            model_info: {
              'qwen35.context_length': 262144,
              'qwen35.block_count': 64,
              'qwen35.full_attention_interval': 4,
              'qwen35.embedding_length': 5120,
              'qwen35.attention.head_count': 40,
              'qwen35.attention.head_count_kv': 8,
              'qwen35.attention.key_length': 128,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const provider = new OllamaProvider();
    provider.configure({ id: 'ollama', enabled: true, baseUrl: 'http://127.0.0.1:11434' });
    // Tight 16 GiB GPU where availableForKv is tiny (~0.4 GiB) — previously slammed to 4096!
    provider.setGpuTotalVram(16 * 1024 ** 3);

    const models = await provider.listModels();
    expect(models).toHaveLength(1);
    expect(models[0].contextLength).toBeGreaterThanOrEqual(65_536);
    expect(models[0].metadata.nativeContextLength).toBe('262144');
    expect(models[0].metadata.loadedContextLength).toBe('65536');
  });
});

describe('LlamaCppProvider router-mode context probing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queries /props?model=<id> when root /props returns 4096 placeholder and configured contextSize is larger', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'Qwen3-Coder-30B-Q4.gguf', meta: { n_ctx_train: 262144 } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/props')) {
        return new Response(
          JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/props?model=')) {
        return new Response(
          JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });

    const provider = new LlamaCppProvider();
    provider.configure({
      id: 'llamacpp',
      enabled: true,
      baseUrl: 'http://127.0.0.1:11435',
      llamacpp: { mode: 'server', baseUrl: 'http://127.0.0.1:11435', binaryPath: '', args: [], contextSize: 88000 },
    });

    const models = await provider.listModels();
    expect(models).toHaveLength(1);
    expect(models[0].contextLength).toBe(65_536);
    expect(models[0].metadata.serverContextLength).toBe('65536');
    expect(models[0].metadata.nativeContextLength).toBe('262144');
  });
});

describe('ProviderRegistry.findModel & PiAgentLoop new-model context recognition', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refreshes local provider models on cache miss and respects 88K user budget in PiAgentLoop instead of 4096', async () => {
    resetLifecycleHookSessions();
    vi.spyOn(checkpointManager, 'createCheckpoint').mockRejectedValue(new Error('skip git'));
    vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});

    const requests: ProviderRequest[] = [];
    const mockOllama: AIProvider = {
      id: 'ollama',
      displayName: 'Mock Ollama',
      isConfigured: () => true,
      configure: () => {},
      dispose: () => {},
      listModels: async () => [],
      formatToolsForProvider: (tools) => tools,
      async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
        requests.push(req);
        yield { type: 'text', text: 'Ready. <promise>DONE</promise>' };
        yield { type: 'done', doneReason: 'stop' };
      },
    };

    let refreshed = false;
    const providerRegistry = {
      getProvider: vi.fn((pid: string) => (pid === 'ollama' ? mockOllama : undefined)),
      getSettings: vi.fn(() => ({ retryEnabled: false, maxContextBudget: 88_000 })),
      refreshProviderModels: vi.fn(async () => {
        refreshed = true;
        return [];
      }),
    } as unknown as ProviderRegistry;

    const modelManager = {
      getAssignment: vi.fn(() => ({ agentId: 'build', provider: 'ollama', modelName: 'brand-new-model:32b' })),
      getModel: vi.fn(() =>
        refreshed
          ? {
              id: 'brand-new-model:32b',
              provider: 'ollama',
              contextLength: 32_768,
              metadata: { nativeContextLength: '131072' },
            }
          : undefined,
      ),
      detectPhase: vi.fn(() => 'implement'),
      getPhaseModel: vi.fn(() => null),
    } as unknown as ModelManager;

    const events: OrchestratorStreamEvent[] = [];
    const loop = new PiAgentLoop({
      window: { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow,
      toolRegistry: new ToolRegistry(),
      sessionManager: SessionManager.inMemory(),
      modelManager,
      providerRegistry,
      skillRegistry: new SkillRegistry(),
      templateRegistry: new PromptTemplateRegistry(),
      cwd: '/tmp/vibe-ctx-test',
      onEvent: (evt) => events.push(evt),
    });

    await loop.run({
      requestId: 'req-new-model',
      agentId: 'build',
      userMessage: 'Hello',
    });

    expect(providerRegistry.refreshProviderModels).toHaveBeenCalledWith('ollama');
    expect(requests).toHaveLength(1);
    expect(requests[0].contextLength).toBe(88_000);
    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent).toMatchObject({ type: 'done', contextLimit: 88_000 });
  });
});
