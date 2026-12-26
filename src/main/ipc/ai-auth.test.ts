import { afterEach, expect, it, vi } from 'vitest';
import { registerAIHandlers } from './ai';
import { createDefaultProviderSettings } from '../orchestrator/providers/registry';
import { IMPORT_PROVIDER_SETTINGS } from '../orchestrator/settings-persistence';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  live: vi.fn(() => true), legacy: vi.fn(), dispatch: vi.fn(), save: vi.fn(), read: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: () => Promise<unknown>) => mocks.handlers.set(name, fn) },
  dialog: { showOpenDialog: async () => ({ filePaths: ['fixture.json'] }) },
}));
vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs'), readFileSync: mocks.read, existsSync: () => true }));
vi.mock('../ipc-bridge', () => ({ dispatchInvoke: mocks.dispatch, hasChannel: mocks.live }));
vi.mock('../orchestrator/settings-persistence', async () => ({
  ...await vi.importActual<typeof import('../orchestrator/settings-persistence')>('../orchestrator/settings-persistence'),
  saveProviderSettings: mocks.save,
}));
vi.mock('./shared', () => ({
  saveConfig: mocks.legacy,
  loadConfig: () => ({ anthropicApiKey: 'legacy', openaiApiKey: 'legacy' }),
  getOllamaUrl: (url: string) => url, ollamaAbortMap: new Map(), errMsg: String,
}));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('reports refused import without committing provider settings ahead of live adoption', async () => {
  registerAIHandlers(null as never);
  const settings = createDefaultProviderSettings();
  settings.providers.ollama.baseUrl = 'https://import.test';
  mocks.read.mockReturnValue(JSON.stringify({ version: 1, providerSettings: settings }));
  mocks.dispatch.mockResolvedValue({ success: false, error: 'refused' });
  expect(await mocks.handlers.get('config:import')!({})).toEqual({ success: false, error: 'refused' });
  expect(mocks.dispatch).toHaveBeenCalledWith('orchestrator:provider-settings',
    [IMPORT_PROVIDER_SETTINGS, expect.objectContaining({ providers: settings.providers })]);
  expect(mocks.save).not.toHaveBeenCalled();
});

it('authenticates editor, stream, agent, show and metadata calls to the saved server', async () => {
  registerAIHandlers(null as never);
  const settings = createDefaultProviderSettings();
  const url = 'https://server.test';
  Object.assign(settings.providers.ollama, { baseUrl: url, apiKey: 'fixture' });
  mocks.read.mockReturnValue(JSON.stringify(settings));
  const event = { sender: { send: vi.fn(), isDestroyed: () => false } };
  const fetch = vi.fn(async (target: string, _init: RequestInit) =>
    target.endsWith('/chat') ? new Response('{"message":{"content":"ok"},"done":true}\n') : Response.json({ models: [] }));
  vi.stubGlobal('fetch', fetch);
  const call = (channel: string, ...args: unknown[]) => mocks.handlers.get('ai:' + channel)!(event, ...args);
  expect(await call('chat-ollama', [], 'test', url)).toMatchObject({ success: true, response: 'ok' });
  expect(await call('chat-ollama-stream', [], 'test', url)).toMatchObject({ success: true, response: 'ok' });
  expect(await call('chat-ollama-agent', 'request', [], 'test', null, url)).toMatchObject({ success: true, response: 'ok' });
  expect(await call('ollama-show', 'test', url)).toMatchObject({ success: true, modelInfo: { contextLength: 32768 } });
  expect(fetch.mock.calls.filter(([target]) => target.endsWith('/chat'))).toHaveLength(3);
  expect(fetch.mock.calls.some(([target]) => target.endsWith('/ps'))).toBe(true);
  expect(fetch.mock.calls.some(([target]) => target.endsWith('/show'))).toBe(true);
  for (const [target, init] of fetch.mock.calls) expect(new Headers(init.headers).get('Authorization'), target).toBe('Bearer fixture');
});

it('binds an imported key without an address to the default, independent of legacy settings', async () => {
  const { DEFAULT_OLLAMA_URL } = await import('../orchestrator/providers/types');
  const { prepareProviderSettings } = await import('../orchestrator/settings-persistence');
  const { resolveOllamaUrl } = await import('../ollama-client');
  const { fetchOllama } = await import('../orchestrator/providers/ollama-fetch');
  const settings = createDefaultProviderSettings();
  const config = settings.providers.ollama;
  delete config.baseUrl;
  config.apiKey = 'fixture';
  mocks.read.mockReturnValue(JSON.stringify(settings));
  expect(resolveOllamaUrl(undefined, 'https://legacy.test')).toBe(DEFAULT_OLLAMA_URL);
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  await fetchOllama(DEFAULT_OLLAMA_URL + '/api/ps', {}, config);
  await fetchOllama('https://legacy.test/api/ps', {}, config);
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization'))).toEqual(['Bearer fixture', null]);
  expect(prepareProviderSettings(settings).providers.ollama.baseUrl).toBe(DEFAULT_OLLAMA_URL);
});

it('uses the first eligible backup for a saved Ollama server with no primary key', async () => {
  const settings = createDefaultProviderSettings();
  Object.assign(settings.providers.ollama, { baseUrl: 'https://saved.test', apiKey: ' ', apiKeys: [' ', ' backup '] });
  mocks.read.mockReturnValue(JSON.stringify(settings));
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const { fetchSavedOllama } = await import('../orchestrator/providers/ollama-fetch');
  await fetchSavedOllama('https://saved.test/api/tags', {});
  await fetchSavedOllama('https://other.test/api/tags', {});
  expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get('authorization'))).toEqual(['Bearer backup', null]);
});

it('never borrows a legacy key for an imported custom endpoint', async () => {
  registerAIHandlers(null as never);
  const settings = createDefaultProviderSettings();
  settings.providers.anthropic.baseUrl = settings.providers.openai.baseUrl = 'https://custom.test';
  mocks.read.mockReturnValue(JSON.stringify(settings));
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const id of ['anthropic', 'openai']) {
    expect(await mocks.handlers.get('ai:get-provider-key')!({}, id)).toEqual({ configured: false });
    expect(await mocks.handlers.get('ai:chat-cloud-stream')!({}, id, [], 'model')).toMatchObject({ success: false });
  }
  expect(await mocks.handlers.get('classic:chat-stream')!({}, {})).toMatchObject({ success: false });
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps provider writes ahead of legacy settings and reports a partial offline import', async () => {
  registerAIHandlers(null as never);
  const config = { theme: 'dark' };
  mocks.read.mockReturnValue(JSON.stringify({ version: 1, providerSettings: createDefaultProviderSettings(), config }));
  mocks.live.mockReturnValueOnce(false).mockReturnValueOnce(false);
  mocks.save.mockReturnValueOnce(false).mockReturnValueOnce(true);
  const importSettings = mocks.handlers.get('config:import')!;
  expect(await importSettings({})).toMatchObject({ success: false });
  expect(mocks.legacy).not.toHaveBeenCalled();
  mocks.legacy.mockImplementationOnce(() => { throw new Error('EACCES'); });
  expect(await importSettings({})).toEqual({ success: false, error: expect.stringContaining('Provider settings were applied') });
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(mocks.legacy).toHaveBeenCalledExactlyOnceWith(config);
});
