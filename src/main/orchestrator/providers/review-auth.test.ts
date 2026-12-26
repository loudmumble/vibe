import { afterEach, expect, it, vi } from 'vitest';
import { providerFailover } from '../provider-failover';
import { bestFitOllamaUrl, providerEndpointError, retainsEndpointCredentials } from './endpoint-validation';
import { fetchOllama } from './ollama-fetch';
import { createDefaultProviderSettings, ProviderRegistry } from './registry';
import type { ProviderRequest } from './types';

afterEach(() => {
  providerFailover.clearProviderHealth();
  vi.unstubAllGlobals();
});

it.each(['anthropic', 'google', 'openrouter'] as const)('blocks insecure remote %s discovery and generation', async id => {
  const settings = createDefaultProviderSettings();
  const config = settings.providers[id];
  Object.assign(config, { enabled: true, apiKey: 'fixture', baseUrl: 'http://gateway.test' });
  if (config.google) config.google.useAntigravity = false;
  expect(providerEndpointError(config)).toMatch(/HTTPS/);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const provider = new ProviderRegistry(settings).getProvider(id)!;
  await expect(provider.listModels()).rejects.toThrow(/HTTPS/);
  expect((await provider.stream({} as ProviderRequest).next()).value).toMatchObject({ type: 'error' });
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps Ollama HTTP keyless outside loopback and refuses Best Fit credential moves', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const config = createDefaultProviderSettings().providers.ollama;
  config.baseUrl = 'server.test';
  const url = 'http://server.test:11434/api/chat';
  await fetchOllama(url, {}, config);
  config.apiKey = 'fixture';
  await expect(fetchOllama(url, {}, config)).rejects.toThrow(/HTTPS/);
  expect(fetch).toHaveBeenCalledTimes(1);
  config.baseUrl = 'http://127.0.0.1:11434';
  await fetchOllama(config.baseUrl + '/api/chat', {}, config);
  expect(new Headers(fetch.mock.calls[1][1].headers).get('authorization')).toBe('Bearer fixture');
  expect(bestFitOllamaUrl(config, '127.0.0.1')).toBe(config.baseUrl);
  expect(() => bestFitOllamaUrl(config, 'https://other.test')).toThrow(/credentials/);
});

it('rejects a malformed nested llama.cpp URL despite a valid outer address', () => {
  const config = createDefaultProviderSettings().providers.llamacpp;
  config.llamacpp!.baseUrl = 'http://[';
  expect(providerEndpointError(config)).toMatch(/Invalid/);
  config.llamacpp!.baseUrl = 'localhost:11435';
  expect(providerEndpointError(config)).toBeUndefined();
});

it.each(['anthropic', 'google', 'openai'] as const)('discards stale %s discovery even when the first endpoint returns last', async id => {
  const config = createDefaultProviderSettings().providers[id];
  if (config.google) config.google.useAntigravity = false;
  const provider = new ProviderRegistry().getProvider(id)!;
  const use = (host: string) => provider.configure({ ...config, enabled: true, apiKey: 'fixture', baseUrl: 'https://' + host });
  let release!: (res: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const reply = (name: string) => Response.json({
    data: [{ id: (id === 'openai' ? 'gpt-4o-' : 'claude-') + name, type: 'model' }],
    models: [{ name: 'models/gemini-' + name, supportedGenerationMethods: ['generateContent'] }],
  });
  const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(reply('new'));
  vi.stubGlobal('fetch', fetch);
  use('first.test');
  const old = provider.listModels();
  use('second.test');
  const fresh = await provider.listModels();
  release(reply('old'));
  expect(await old).toEqual([]);
  expect(fresh[0].id).toContain('new');
  expect(await provider.listModels()).toEqual(fresh);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([true, false])('keeps discovery and live credentials current during failover (save=%s)', async save => {
  const settings = createDefaultProviderSettings();
  const conf = settings.providers.ollama;
  Object.assign(conf, { apiKey: 'primary', apiKeys: ['backup'], baseUrl: 'https://old.test' });
  const registry = new ProviderRegistry(settings);
  const calls: string[] = [];
  let release!: (res: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push(url + ' ' + new Headers(init.headers).get('authorization'));
    return calls.length === 1 ? pending : Response.json({ models: [] });
  });
  const old = registry.refreshProviderModels('ollama');
  let attempts = 0;
  const turn = providerFailover.executeWithFailover({
    registry, primary: { provider: 'ollama', model: 'test' },
    run: async () => {
      if (++attempts === 1) {
        if (save) registry.configureProvider('ollama', { ...conf, baseUrl: 'https://new.test', apiKey: 'new' });
        throw new Error('HTTP 401');
      }
      return 'ok';
    },
  });
  if (save) await expect(turn).rejects.toThrow(/401/);
  else await expect(turn).resolves.toBe('ok');
  const next = registry.refreshProviderModels('ollama');
  release(Response.json({ models: [] }));
  await Promise.all([old, next]);
  const host = save ? 'new' : 'old';
  const key = save ? 'new' : 'backup';
  expect(calls).toEqual(['https://old.test/api/ps Bearer primary',
    `https://${host}.test/api/ps Bearer ${key}`, `https://${host}.test/api/tags Bearer ${key}`]);
  expect(attempts).toBe(save ? 1 : 2);
});

it('keeps a concurrent request eligible for failover when another turn rotates credentials', async () => {
  const settings = createDefaultProviderSettings();
  Object.assign(settings.providers.ollama, { apiKey: 'primary', apiKeys: ['backup'] });
  const registry = new ProviderRegistry(settings);
  const primary = { provider: 'ollama' as const, model: 'test' };
  let fail!: (error: Error) => void;
  const first = new Promise<string>((_, reject) => { fail = reject; });
  const slow = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce('recovered');
  const pending = providerFailover.executeWithFailover({ registry, primary, run: slow });
  const fast = vi.fn().mockRejectedValueOnce(new Error('HTTP 401')).mockResolvedValueOnce('ok');
  await expect(providerFailover.executeWithFailover({ registry, primary, run: fast })).resolves.toBe('ok');
  fail(new Error('HTTP 503'));
  await expect(pending).resolves.toBe('recovered');
  expect(slow).toHaveBeenCalledTimes(2);
});

it('finishes pending discovery with the replacement catalog without a manual refresh', async () => {
  const settings = createDefaultProviderSettings();
  const config = settings.providers.ollama;
  Object.assign(config, { apiKey: 'primary', apiKeys: ['backup'] });
  const registry = new ProviderRegistry(settings);
  const provider = registry.getProvider('ollama')!;
  let release!: () => void;
  const old = new Promise<[]>((resolve) => { release = () => resolve([]); });
  const catalog = [{ id: 'fresh', provider: 'ollama' }];
  const list = vi.spyOn(provider, 'listModels').mockReturnValueOnce(old).mockResolvedValueOnce(catalog as never);
  const pending = registry.refreshProviderModels('ollama');
  registry.selectProviderKey(provider, 1, { ...config, apiKey: 'backup' });
  expect(await pending).toEqual(catalog);
  release();
  await Promise.resolve();
  expect(list).toHaveBeenCalledTimes(2);
  expect(registry.getProviderModels('ollama')).toEqual(catalog);
});

it.each(['ollama', 'openai'] as const)('skips a superseded %s candidate but still runs independent fallback once', async edited => {
  const settings = createDefaultProviderSettings();
  for (const id of ['openai', 'anthropic'] as const) Object.assign(settings.providers[id], { enabled: true, apiKey: 'fixture' });
  settings.fallbackProviders = [{ provider: 'openai', model: 'second' }, { provider: 'anthropic', model: 'third' }];
  const registry = new ProviderRegistry(settings);
  const calls: string[] = [];
  const result = await providerFailover.executeWithFailover({
    registry, primary: { provider: 'ollama', model: 'first' },
    run: async ({ providerId }) => {
      calls.push(providerId);
      if (providerId === 'ollama') {
        registry.configureProvider(edited, { ...settings.providers[edited], apiKey: 'replacement' });
        throw new Error('HTTP 503');
      }
      return 'ok';
    },
  });
  expect(result).toBe('ok');
  expect(calls).toEqual(['ollama', edited === 'ollama' ? 'openai' : 'anthropic']);
});

it('does not dispatch to a fallback removed while the primary request is running', async () => {
  const settings = createDefaultProviderSettings();
  for (const id of ['openai', 'anthropic'] as const) Object.assign(settings.providers[id], { enabled: true, apiKey: 'fixture' });
  settings.fallbackProviders = [{ provider: 'openai', model: 'removed' }, { provider: 'anthropic', model: 'allowed' }];
  const registry = new ProviderRegistry(settings);
  const calls: string[] = [];
  await providerFailover.executeWithFailover({
    registry, primary: { provider: 'ollama', model: 'first' },
    run: async ({ providerId, model }) => {
      calls.push(model);
      if (providerId === 'ollama') {
        settings.fallbackProviders = [{ provider: 'openai', model: 'different' }, { provider: 'anthropic', model: 'allowed' }];
        registry.configureProvider('ollama', { ...settings.providers.ollama, apiKey: 'replacement' });
        throw new Error('HTTP 503');
      }
      return 'ok';
    },
  });
  expect(calls).toEqual(['first', 'allowed']);
});

it('permits an explicit replacement pool without carrying over an old primary or backup', () => {
  const config = createDefaultProviderSettings().providers.ollama;
  config.apiKeys = ['old'];
  const update = { baseUrl: 'https://new.test', apiKeys: ['new'] };
  expect(retainsEndpointCredentials(config, { baseUrl: update.baseUrl })).toBe(true);
  expect(retainsEndpointCredentials(config, update)).toBe(false);
  expect(retainsEndpointCredentials(config, { ...update, apiKeys: [] })).toBe(false);
  config.apiKey = 'primary';
  expect(retainsEndpointCredentials(config, update)).toBe(true);
  expect(retainsEndpointCredentials(config, { ...update, apiKey: '' })).toBe(false);
});
