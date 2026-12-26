import { afterEach, expect, it, vi } from 'vitest';
import { registerAIHandlers } from './ai';
import { createDefaultProviderSettings } from '../orchestrator/providers/registry';
import { IMPORT_PROVIDER_SETTINGS } from '../orchestrator/settings-persistence';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  dispatch: vi.fn(), save: vi.fn(), read: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: () => Promise<unknown>) => mocks.handlers.set(name, fn) },
  dialog: { showOpenDialog: async () => ({ filePaths: ['fixture.json'] }) },
}));
vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs'), readFileSync: mocks.read, existsSync: () => true }));
vi.mock('../ipc-bridge', () => ({ dispatchInvoke: mocks.dispatch, hasChannel: () => true }));
vi.mock('../orchestrator/settings-persistence', async () => ({
  ...await vi.importActual<typeof import('../orchestrator/settings-persistence')>('../orchestrator/settings-persistence'),
  saveProviderSettings: mocks.save,
}));
vi.mock('./shared', () => ({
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
  const event = { sender: { send: vi.fn() } };
  const fetch = vi.fn(async (target: string, _init: RequestInit) =>
    target.endsWith('/chat') ? new Response('{"message":{"content":"ok"},"done":true}\n') : Response.json({ models: [] }));
  vi.stubGlobal('fetch', fetch);
  const call = (channel: string, ...args: unknown[]) => mocks.handlers.get('ai:' + channel)!(event, ...args);
  await call('chat-ollama', [], 'test', url);
  await call('chat-ollama-stream', [], 'test', url);
  await call('chat-ollama-agent', 'request', [], 'test', null, url);
  await call('ollama-show', 'test', url);
  expect(fetch.mock.calls.filter(([target]) => target.endsWith('/chat'))).toHaveLength(3);
  expect(fetch.mock.calls.some(([target]) => target.endsWith('/ps'))).toBe(true);
  expect(fetch.mock.calls.some(([target]) => target.endsWith('/show'))).toBe(true);
  for (const [target, init] of fetch.mock.calls) expect(new Headers(init.headers).get('Authorization'), target).toBe('Bearer fixture');
});
