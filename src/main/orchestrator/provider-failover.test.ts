import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProvider, ProviderConfig, ProviderId, ProviderSettings } from './providers/types';
import type { ProviderRegistry } from './providers/registry';
import {
  classifyProviderError,
  getProviderKeyPool,
  providerFailover,
  type ProviderFailoverNotice,
} from './provider-failover';

function makeMockProvider(id: ProviderId, configured = true): AIProvider & { lastConfig?: ProviderConfig } {
  const mock = {
    id,
    displayName: id,
    isConfigured: () => configured,
    configure: (c: ProviderConfig) => { (mock as { lastConfig?: ProviderConfig }).lastConfig = c; },
    dispose: () => {},
    listModels: async () => [],
    stream: async function* () {},
    translateTools: () => [],
  } as unknown as AIProvider & { lastConfig?: ProviderConfig };
  return mock;
}

describe('provider-failover', () => {
  beforeEach(() => {
    providerFailover.clearProviderHealth();
  });

  it('classifies rate-limit, auth, transient, context_overflow, and abort errors accurately', () => {
    expect(classifyProviderError(new Error('HTTP 429 Too Many Requests'))).toBe('rate_limit');
    expect(classifyProviderError(new Error('503 Service temporarily unavailable'))).toBe('rate_limit');
    expect(classifyProviderError(new Error('401 Unauthorized: invalid x-api-key'))).toBe('auth');
    expect(classifyProviderError(new Error('fetch failed: ECONNRESET'))).toBe('transient');
    expect(classifyProviderError(new Error('maximum context length exceeded'))).toBe('context_overflow');
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    expect(classifyProviderError(abortErr)).toBe('abort');
  });

  it('rotates nested Gemini keys on a rejected key and leaves OAuth outside the key pool', async () => {
    const provider = makeMockProvider('google');
    const config: ProviderConfig = {
      id: 'google', enabled: true, apiKeys: ['backup'],
      google: { useAntigravity: false, accounts: [], endpointStyle: 'antigravity', geminiApiKey: 'primary' },
    };
    const registry = {
      getSettings: () => ({ providers: { google: config } }),
      getProvider: () => provider,
    } as unknown as ProviderRegistry;
    const calls: string[] = [];
    await providerFailover.executeWithFailover({
      primary: { provider: 'google', model: 'gemini' }, registry,
      run: async () => {
        calls.push(provider.lastConfig!.google!.geminiApiKey!);
        if (calls.length === 1) throw new Error('Google API HTTP 400: API key not valid.');
      },
    });
    expect(calls).toEqual(['primary', 'backup']);
    expect(config.google!.geminiApiKey).toBe('primary');
    config.google!.useAntigravity = true;
    expect(getProviderKeyPool(config)).toEqual([]);
  });

  it('does not resend a rejected credential for another model before a working fallback', async () => {
    const providers = { anthropic: makeMockProvider('anthropic'), openai: makeMockProvider('openai') };
    const registry = {
      getSettings: () => ({
        providers: { anthropic: { id: 'anthropic', apiKey: 'fixture' } },
        fallbackProviders: [
          { provider: 'anthropic', model: 'second' },
          { provider: 'openai', model: 'third' },
        ],
      }),
      getProvider: (id: keyof typeof providers) => providers[id],
    } as unknown as ProviderRegistry;
    const calls: string[] = [];
    const result = await providerFailover.executeWithFailover({
      primary: { provider: 'anthropic', model: 'first' }, registry,
      run: async ({ providerId, model }) => {
        calls.push(model);
        if (providerId === 'anthropic') throw new Error('HTTP 401 Unauthorized');
        return 'ok';
      },
    });
    expect(result).toBe('ok');
    expect(calls).toEqual(['first', 'third']);
  });

  it('rotates through multiple API keys on 429 before failing over to fallbackProviders', async () => {
    const anthropic = makeMockProvider('anthropic', true);
    const openai = makeMockProvider('openai', true);
    const settings = {
      providers: {
        anthropic: { id: 'anthropic', enabled: true, apiKey: 'sk-ant-key-1', apiKeys: ['sk-ant-key-2'] },
        openai: { id: 'openai', enabled: true, apiKey: 'sk-openai-1' },
      },
      fallbackProviders: [{ provider: 'openai' as ProviderId, model: 'gpt-4o' }],
    } as unknown as ProviderSettings;

    const registry = {
      getSettings: () => settings,
      getProvider: (id: ProviderId) => (id === 'anthropic' ? anthropic : id === 'openai' ? openai : undefined),
    } as unknown as ProviderRegistry;

    expect(getProviderKeyPool(settings.providers.anthropic)).toEqual(['sk-ant-key-1', 'sk-ant-key-2']);

    const notices: ProviderFailoverNotice[] = [];
    let calls = 0;
    const result = await providerFailover.executeWithFailover({
      primary: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      registry,
      onFallback: (n) => notices.push(n),
      run: async ({ providerId, model }) => {
        calls++;
        if (calls === 1) throw new Error('429 rate limit exceeded');
        return `${providerId}:${model}:${anthropic.lastConfig?.apiKey}`;
      },
    });

    expect(result).toBe('anthropic:claude-sonnet-4-5:sk-ant-key-2');
    expect(notices.length).toBe(1);
    expect(notices[0].keyRotated).toBe(true);

    // After cooldown the provider instance must actually switch back to the primary.
    providerFailover.clearProviderHealth('anthropic');
    const next = await providerFailover.executeWithFailover({
      primary: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      registry,
      run: async () => anthropic.lastConfig?.apiKey,
    });
    expect(next).toBe('sk-ant-key-1');
  });

  it('fails over to the next configured fallbackProvider when primary exhausts keys', async () => {
    const anthropic = makeMockProvider('anthropic', true);
    const openai = makeMockProvider('openai', true);
    const settings = {
      providers: {
        anthropic: { id: 'anthropic', enabled: true, apiKey: 'sk-ant-only' },
        openai: { id: 'openai', enabled: true, apiKey: 'sk-openai-backup' },
      },
      fallbackProviders: [{ provider: 'openai' as ProviderId, model: 'gpt-4o' }],
    } as unknown as ProviderSettings;

    const registry = {
      getSettings: () => settings,
      getProvider: (id: ProviderId) => (id === 'anthropic' ? anthropic : id === 'openai' ? openai : undefined),
    } as unknown as ProviderRegistry;

    const notices: ProviderFailoverNotice[] = [];
    const result = await providerFailover.executeWithFailover({
      primary: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      registry,
      onFallback: (n) => notices.push(n),
      run: async ({ providerId, model }) => {
        if (providerId === 'anthropic') throw new Error('529 overloaded');
        return `${providerId}/${model}`;
      },
    });

    expect(result).toBe('openai/gpt-4o');
    expect(notices.length).toBe(1);
    expect(notices[0].fromProvider).toBe('anthropic');
    expect(notices[0].toProvider).toBe('openai');
    expect(notices[0].keyRotated).toBe(false);

    const status = providerFailover.checkFallbackProviders(registry);
    expect(status[0]).toMatchObject({ provider: 'openai', model: 'gpt-4o', status: 'ready', keyCount: 1 });
  });

  it('does NOT fail over on context_overflow or abort errors', async () => {
    const anthropic = makeMockProvider('anthropic', true);
    const openai = makeMockProvider('openai', true);
    const settings = {
      providers: {
        anthropic: { id: 'anthropic', enabled: true, apiKey: 'k1' },
        openai: { id: 'openai', enabled: true, apiKey: 'k2' },
      },
      fallbackProviders: [{ provider: 'openai' as ProviderId, model: 'gpt-4o' }],
    } as unknown as ProviderSettings;
    const registry = {
      getSettings: () => settings,
      getProvider: (id: ProviderId) => (id === 'anthropic' ? anthropic : openai),
    } as unknown as ProviderRegistry;

    const runSpy = vi.fn().mockRejectedValue(new Error('maximum context length exceeded'));
    await expect(
      providerFailover.executeWithFailover({
        primary: { provider: 'anthropic', model: 'claude' },
        registry,
        run: runSpy,
      }),
    ).rejects.toThrow('maximum context length exceeded');
    expect(runSpy).toHaveBeenCalledTimes(1);
  });
});
