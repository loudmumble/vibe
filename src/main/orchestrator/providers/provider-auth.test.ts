import { afterEach, expect, it, vi } from 'vitest';
import { ProviderRegistry, createDefaultProviderSettings } from './registry';
import { fetchOllama } from './ollama-fetch';
import type { ProviderRequest } from './types';

afterEach(() => { vi.unstubAllGlobals(); });

const cases = [
  ['openai', undefined, 'https://api.openai.com/v1', '/chat/completions', 'authorization'],
  ['openai', 'https://custom.test/proxy/v1/', 'https://custom.test/proxy/v1', '/chat/completions', 'authorization'],
  ['openai', 'https://custom.test/v1/responses', 'https://custom.test/v1', '/responses', 'authorization'],
  ['openrouter', undefined, 'https://openrouter.ai/api/v1', '/chat/completions', 'authorization'],
  ['openrouter', 'https://custom.test/v1/chat/completions', 'https://custom.test/v1', '/chat/completions', 'authorization'],
  ['anthropic', undefined, 'https://api.anthropic.com/v1', '/messages', 'x-api-key'],
  ['anthropic', 'https://custom.test/v1', 'https://custom.test/v1', '/messages', 'x-api-key'],
  ['google', undefined, 'https://generativelanguage.googleapis.com/v1beta', '/models/test:streamGenerateContent', 'x-goog-api-key'],
  ['google', 'https://custom.test', 'https://custom.test/v1beta', '/models/test:streamGenerateContent', 'x-goog-api-key'],
  ['llamacpp', 'http://127.0.0.1:11435', 'http://127.0.0.1:11435/v1', '/chat/completions', 'authorization'],
  ['ollama', 'https://custom.test/proxy', 'https://custom.test/proxy/api', '/chat', 'authorization'],
] as const;

it.each(cases)('uses the selected %s endpoint %s for discovery and one completion', async (id, baseUrl, root, path, header) => {
  const settings = createDefaultProviderSettings();
  const config = settings.providers[id];
  config.enabled = true;
  config.baseUrl = baseUrl;
  config.apiKey = 'fixture';
  if (config.llamacpp) config.llamacpp.baseUrl = baseUrl;
  if (config.google) {
    config.google.useAntigravity = false;
    config.google.geminiApiKey = 'fixture';
    config.apiKey = 'unrelated';
  }
  const provider = new ProviderRegistry(settings).getProvider(id)!;
  const calls: Array<{ url: string; headers: Headers }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: url.split('?')[0], headers: new Headers(init.headers) });
    if (url.endsWith(path) || url.includes(path + '?')) return new Response('Unauthorized', { status: 401 });
    return Response.json({ models: [], data: [] });
  });
  await provider.listModels();
  const chunks = [];
  for await (const chunk of provider.stream({ model: 'test', messages: [{ role: 'user', content: 'hi' }] } as ProviderRequest)) chunks.push(chunk);
  expect(calls.filter(c => c.url === root + (id === 'ollama' ? '/tags' : '/models'))).toHaveLength(1);
  expect(calls.filter(c => c.url === root + path)).toHaveLength(1);
  expect(chunks.some(c => c.type === 'error')).toBe(true);
  for (const call of calls) {
    expect(new URL(call.url).origin).toBe(new URL(root).origin);
    expect(call.headers.get(header)).toBe(header === 'authorization' ? 'Bearer fixture' : 'fixture');
  }
});

it('keeps keyless Ollama and separate pool destinations keyless', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const config = createDefaultProviderSettings().providers.ollama;
  config.baseUrl = 'https://one.test';
  await fetchOllama('https://one.test/api/ps', {}, config);
  config.apiKey = 'fixture';
  await fetchOllama('https://two.test/api/chat', {}, config);
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization'))).toEqual([null, null]);
});

it('shares concurrent discovery only until the provider is reconfigured', async () => {
  const settings = createDefaultProviderSettings();
  const registry = new ProviderRegistry(settings);
  const list = vi.spyOn(registry.getProvider('ollama')!, 'listModels').mockResolvedValue([]);
  const all = registry.refreshAllModels();
  const same = registry.refreshProviderModels('ollama');
  expect(list).toHaveBeenCalledTimes(1);
  registry.configureProvider('ollama', { ...settings.providers.ollama, apiKey: 'changed' });
  await Promise.all([all, same, registry.refreshProviderModels('ollama')]);
  expect(list).toHaveBeenCalledTimes(2);
});

it('opens saved credentials for the matching Ollama status probe only', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'vibe-auth-'));
  vi.resetModules();
  vi.doMock('os', async () => ({ ...await vi.importActual<typeof import('os')>('os'), homedir: () => home }));
  try {
    const { saveProviderSettings, PROVIDER_SETTINGS_PATH } = await import('../settings-persistence');
    expect(PROVIDER_SETTINGS_PATH).toBe(join(home, '.vibe', 'provider_settings.json'));
    const settings = createDefaultProviderSettings();
    settings.providers.ollama.baseUrl = 'https://one.test';
    settings.providers.ollama.apiKey = 'saved-fixture';
    expect(saveProviderSettings(settings)).toBe(true);
    expect(readFileSync(PROVIDER_SETTINGS_PATH, 'utf8')).not.toContain('saved-fixture');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const { fetchSavedOllama } = await import('./ollama-fetch');
    await fetchSavedOllama('https://one.test/api/ps', {});
    await fetchSavedOllama('https://other.test/api/ps', {});
    expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization')))
      .toEqual(['Bearer saved-fixture', null]);
  } finally {
    vi.doUnmock('os');
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  }
});
