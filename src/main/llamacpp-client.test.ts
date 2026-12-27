import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProviderSettings } from './orchestrator/providers/registry';
import { providerFailover } from './orchestrator/provider-failover';
import type { ProviderSettingsFile } from './orchestrator/settings-persistence';

const state = vi.hoisted(() => ({
  settings: null as ProviderSettingsFile | null,
}));

vi.mock('./orchestrator/settings-persistence', async () => {
  const actual = await vi.importActual<typeof import('./orchestrator/settings-persistence')>(
    './orchestrator/settings-persistence',
  );
  return {
    ...actual,
    loadProviderSettings: () => state.settings ?? actual.loadProviderSettings(),
  };
});

import { fetchLlamaCppStatus, loadLlamaCppServer } from './llamacpp-client';
import { getSystemResources } from './orchestrator/gpu-monitor';
import { MultiProviderRouter } from './orchestrator/multi-provider-router';

describe('llama-server status auth and background poller fixes', () => {
  beforeEach(() => {
    providerFailover.clearProviderHealth();
    const defaults = createDefaultProviderSettings();
    defaults.providers.llamacpp.enabled = true;
    defaults.providers.llamacpp.baseUrl = 'http://127.0.0.1:9931';
    defaults.providers.llamacpp.llamacpp!.baseUrl = 'http://127.0.0.1:9931';
    defaults.providers.llamacpp.apiKey = 'primary-secret';
    state.settings = defaults;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    providerFailover.clearProviderHealth();
    state.settings = null;
  });

  describe('loadLlamaCppServer()', () => {
    it('returns the configured server and primary API key', () => {
      expect(loadLlamaCppServer()).toEqual({
        baseUrl: 'http://127.0.0.1:9931',
        apiKey: 'primary-secret',
      });
    });

    it('falls back to a healthy backup key when primary key is blank or benched', () => {
      state.settings!.providers.llamacpp.apiKey = ' ';
      state.settings!.providers.llamacpp.apiKeys = [' ', 'backup-secret'];
      expect(loadLlamaCppServer()).toEqual({
        baseUrl: 'http://127.0.0.1:9931',
        apiKey: 'backup-secret',
      });

      state.settings!.providers.llamacpp.apiKey = 'primary-bad';
      state.settings!.providers.llamacpp.apiKeys = ['backup-good'];
      providerFailover.recordFailure('llamacpp', 'auth', '401 unauthorized', 0);
      expect(loadLlamaCppServer()).toEqual({
        baseUrl: 'http://127.0.0.1:9931',
        apiKey: 'backup-good',
      });
    });

    it('never leaks the saved API key to a different override URL', () => {
      expect(loadLlamaCppServer('http://127.0.0.1:11435')).toEqual({
        baseUrl: 'http://127.0.0.1:11435',
        apiKey: '',
      });
    });
  });

  describe('fetchLlamaCppStatus()', () => {
    it('skips redundant /props request when includeProps=false and /v1/models already returned models', async () => {
      const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
        if (url.endsWith('/v1/models')) {
          return Response.json({ data: [{ id: 'qwen4-35b' }] });
        }
        return Response.json({ default_generation_settings: { n_ctx: 65536 } });
      });
      vi.stubGlobal('fetch', fetchMock);

      const status = await fetchLlamaCppStatus(
        { baseUrl: 'http://127.0.0.1:9931', apiKey: 'primary-secret' },
        { includeProps: false },
      );

      expect(status).toEqual({
        online: true,
        authorized: true,
        models: ['qwen4-35b'],
        contextLength: 0,
        error: '',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchMock.mock.calls[0];
      expect(calledUrl).toBe('http://127.0.0.1:9931/v1/models');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer primary-secret');
      expect(init?.redirect).toBe('error');
    });

    it('falls back to /props when includeProps=false and /v1/models returned no models', async () => {
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith('/v1/models')) {
          return Response.json({ data: [] });
        }
        return Response.json({
          model_alias: 'legacy-gguf',
          default_generation_settings: { n_ctx: 32768 },
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const status = await fetchLlamaCppStatus(
        { baseUrl: 'http://127.0.0.1:9931', apiKey: '' },
        { includeProps: false },
      );

      expect(status.authorized).toBe(true);
      expect(status.models).toEqual(['legacy-gguf']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('marks authorized=false on 401 from /v1/models or /props without extra calls', async () => {
      const fetch401 = vi.fn(async () => new Response('unauthorized', { status: 401 }));
      vi.stubGlobal('fetch', fetch401);

      const res1 = await fetchLlamaCppStatus({ baseUrl: 'http://127.0.0.1:9931', apiKey: 'wrong' });
      expect(res1.online).toBe(true);
      expect(res1.authorized).toBe(false);
      expect(res1.error).toContain('rejected the configured API key');
      expect(fetch401).toHaveBeenCalledTimes(1);

      const fetchProps401 = vi.fn(async (url: string) =>
        url.endsWith('/v1/models')
          ? Response.json({ data: [{ id: 'm1' }] })
          : new Response('unauthorized', { status: 401 }),
      );
      vi.stubGlobal('fetch', fetchProps401);

      const res2 = await fetchLlamaCppStatus({ baseUrl: 'http://127.0.0.1:9931', apiKey: 'wrong' });
      expect(res2.online).toBe(true);
      expect(res2.authorized).toBe(false);
      expect(fetchProps401).toHaveBeenCalledTimes(2);
    });
  });

  describe('getSystemResources()', () => {
    it('skips Ollama /api/ps HTTP requests completely when ollamaUrl is null', async () => {
      const fetchMock = vi.fn(async () => Response.json({ models: [{ name: 'should-not-be-called' }] }));
      vi.stubGlobal('fetch', fetchMock);

      const resources = await getSystemResources(null);
      expect(resources.ollamaModels).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('MultiProviderRouter.checkProviderHealth()', () => {
    it('attaches saved llamacpp API key with redirect:error only when the target URL matches', async () => {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
        Response.json({ data: [{ id: 'qwen4-35b' }] }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const router = new MultiProviderRouter({
        providers: [],
        autoRoute: false,
        preferHighPriority: true,
      });

      const matching = await router.checkProviderHealth({
        id: 'llamacpp',
        name: 'llama.cpp Server',
        baseUrl: 'http://127.0.0.1:9931',
        health: { endpoint: '/v1/models', modelPath: 'data[*].id' },
        roles: ['coding'],
        priority: 20,
        maxVRAMMB: 24576,
        enabled: true,
      });
      expect(matching.isOnline).toBe(true);
      expect(matching.loadedModels).toEqual(['qwen4-35b']);

      const nonMatching = await router.checkProviderHealth({
        id: 'llamacpp-other',
        name: 'Other llama.cpp',
        baseUrl: 'http://127.0.0.1:11435',
        health: { endpoint: '/v1/models', modelPath: 'data[*].id' },
        roles: ['coding'],
        priority: 10,
        maxVRAMMB: 24576,
        enabled: true,
      });
      expect(nonMatching.isOnline).toBe(true);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [, initMatch] = fetchMock.mock.calls[0];
      const [, initOther] = fetchMock.mock.calls[1];
      expect(new Headers(initMatch?.headers).get('Authorization')).toBe('Bearer primary-secret');
      expect(initMatch?.redirect).toBe('error');
      expect(new Headers(initOther?.headers).get('Authorization')).toBeNull();
      expect(initOther?.redirect).toBeUndefined();
    });
  });
});
