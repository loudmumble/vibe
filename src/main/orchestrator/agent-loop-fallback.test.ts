import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionManager } from './session-manager';
import { TaskPersistence } from './task-persistence';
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
  const updates = emit.mock.calls.map(([event]) => event).filter(e => e.type === 'task_update');
  expect(updates.filter(e => !e.preview)).toHaveLength(count);
  expect(updates.at(-1).tasks[0].content).toBe(count ? 'accepted' : 'prior');
  expect(updates[1]).toMatchObject({ preview: true, tasks: [{ content: 'prior' }] });
});

it.each(['abort', 'provider-abort', 'error', 'empty', 'fork-entry', 'fork-index', 'normal'])('live task preview and final ownership on %s', async scenario => {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-preview-'));
  try {
    const source = SessionManager.create(dir, dir);
    const start = source.appendCustom('start');
    const id = source.getSessionId();
    const files = new TaskPersistence(dir);
    const registry = new ProviderRegistry(createDefaultProviderSettings());
    const primary = registry.getProvider('ollama')!;
    const controller = new AbortController();
    const emit = vi.fn();
    const updates = () => emit.mock.calls.map(([event]) => event).filter(e => e.type === 'task_update');
    let child: SessionManager | undefined;
    primary.stream = async function* () {
      yield { type: 'text', text: '- [ ] temporary' };
      expect(updates()).toMatchObject([{ sessionId: id, preview: true, tasks: [{ content: 'temporary' }] }]);
      expect(await files.readTaskFile(id)).toBeNull();
      expect(source.getBranch()).toHaveLength(1);
      if (scenario === 'abort') controller.abort();
      if (scenario === 'error') throw new Error('fixture failure');
      if (scenario === 'empty') yield { type: 'text', text: '\n<task_list></task_list>' };
      if (scenario.startsWith('fork')) child = source.forkDetached(scenario === 'fork-entry' ? start.id : 1).child;
      yield { type: 'done', doneReason: scenario === 'provider-abort' ? 'abort' : 'stop' };
    };
    const loop = Object.assign(Object.create(AgentLoop.prototype), {
      providerRegistry: registry, modelManager: { getModel: () => undefined }, emit,
      sessionManager: source, taskPersistence: files,
    });
    const response = loop.callProvider(primary, [], 'first', null, controller.signal, { id: 'build' }, 'turn');
    if (scenario === 'error') await expect(response).rejects.toThrow('fixture failure');
    else await response;
    const accepted = scenario.startsWith('fork') || scenario === 'normal';
    expect(updates().filter(e => !e.preview)).toHaveLength(accepted ? 1 : 0);
    expect(updates().every(e => e.sessionId === id)).toBe(true);
    expect(updates().at(-1).tasks).toHaveLength(accepted ? 1 : 0);
    const history = SessionManager.loadSession(source.getSessionFile()!).getBranch();
    expect(history.filter(e => e.type === 'custom' && e.customType === 'task_state')).toHaveLength(accepted ? 1 : 0);
    expect(await files.readTaskFile(id)).toEqual(accepted ? [expect.objectContaining({ content: 'temporary' })] : null);
    if (child) {
      expect(child.getSessionId()).not.toBe(id);
      expect(child.getBranch()).toHaveLength(1);
      expect(await files.readTaskFile(child.getSessionId())).toBeNull();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
