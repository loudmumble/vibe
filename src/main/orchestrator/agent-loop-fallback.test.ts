import { afterEach, expect, it, vi } from 'vitest';
import { AgentLoop } from './agent-loop';
import { providerFailover } from './provider-failover';
import { createDefaultProviderSettings, ProviderRegistry } from './providers/registry';

afterEach(() => providerFailover.clearProviderHealth());

it.each([
  { reply: 'reply', edited: true },
  { reply: '- [ ] accepted', edited: true },
  { reply: 'reply', edited: false },
])('commits only the winning tasks for $reply (provider edited=$edited)', async ({ reply, edited }) => {
  const settings = createDefaultProviderSettings();
  Object.assign(settings.providers.openai, { enabled: true, apiKey: 'fixture' });
  settings.fallbackProviders = [{ provider: 'openai', model: 'fallback' }];
  const registry = new ProviderRegistry(settings);
  const primary = registry.getProvider('ollama')!;
  primary.stream = async function* () {
    yield { type: 'text', text: '- [ ] rejected' };
    if (edited) registry.configureProvider('ollama', { ...settings.providers.ollama, apiKey: 'new' });
    yield { type: 'error', error: 'HTTP 503' };
  };
  registry.getProvider('openai')!.stream = async function* () {
    yield { type: 'text', text: reply };
    yield { type: 'done', doneReason: 'stop' };
  };
  const append = vi.fn();
  const write = vi.fn();
  const emit = vi.fn();
  const loop = Object.assign(Object.create(AgentLoop.prototype), {
    providerRegistry: registry, modelManager: { getModel: () => undefined }, emit,
    sessionManager: { getSessionId: () => 'fixture', appendCustom: append, getBranch: () => [
      { type: 'custom', customType: 'task_state', data: [{ id: '1', content: 'prior', status: 'pending' }] },
    ] },
    taskPersistence: { writeTaskFile: write },
  });
  const result = await loop.callProvider(primary, [], 'first', null, new AbortController().signal, { id: 'build' }, 'turn');
  expect(result.rawText).toBe(reply);
  const count = reply === 'reply' ? 0 : 1;
  expect(append).toHaveBeenCalledTimes(count);
  expect(write).toHaveBeenCalledTimes(count);
  const last = emit.mock.calls.map(([event]) => event).filter(e => e.type === 'task_update').at(-1);
  expect(last.tasks.map((task: { content: string }) => task.content)).toEqual(count ? ['accepted'] : ['prior']);
});
