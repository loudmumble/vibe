import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { AnthropicProvider } from './providers/anthropic';
import type { ProviderRequest } from './providers/types';
import { PiAgentLoop } from './pi/pi-agent-loop';
import { SessionManager } from './session-manager';
import { ToolRegistry } from './tool-registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import type { ModelManager } from './model-manager';
import type { ProviderRegistry } from './providers/registry';
import { hooksEngine } from './hooks-engine';
import { checkpointManager } from './checkpoint-manager';
import { resetLifecycleHookSessions } from './harness-middleware';
import {
  clearCacheClock,
  recordCacheEvent,
  scheduleIdleCompaction,
} from './prompt-cache-clock';

function anthropicSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe('Phase 2 prompt caching & local KV-cache preservation', () => {
  beforeEach(() => {
    clearCacheClock();
    resetLifecycleHookSessions();
    vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});
    vi.spyOn(checkpointManager, 'createCheckpoint').mockRejectedValue(new Error('skip git'));
  });

  afterEach(() => {
    clearCacheClock();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('attaches 4th Anthropic ephemeral cache_control breakpoint to final user tool_result message', async () => {
    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'test-key' });

    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const sse =
        anthropicSse('message_start', { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 100 } } }) +
        anthropicSse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }) +
        anthropicSse('message_stop', { type: 'message_stop' });
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });

    const req: ProviderRequest = {
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'system', content: 'System prompt.' },
        { role: 'user', content: 'Read file' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tc_1', name: 'read_file', arguments: { path: 'a.ts' } }] },
        { role: 'tool', toolCallId: 'tc_1', content: 'export const x = 42;\n'.repeat(10) },
      ],
    };

    for await (const _ of provider.stream(req)) { /* drain */ }

    const messages = bodies[0].messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // Prior user turn keeps Breakpoint 3
    expect(messages[0].content).toEqual([
      { type: 'text', text: 'Read file', cache_control: { type: 'ephemeral' } },
    ]);
    // Final user turn containing tool_result gets Breakpoint 4 immediately on Turn T
    const finalBlocks = messages[messages.length - 1].content;
    expect(finalBlocks[finalBlocks.length - 1]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tc_1',
      cache_control: { type: 'ephemeral' },
    });

    // Negative: enablePromptCaching=false omits all cache_control breakpoints
    for await (const _ of provider.stream({ ...req, enablePromptCaching: false })) { /* drain */ }
    const uncachedMsgs = bodies[1].messages as Array<{ role: string; content: unknown }>;
    expect(JSON.stringify(uncachedMsgs)).not.toContain('cache_control');
  });

  it('keeps PiAgentLoop system prompt byte-identical across turns and preserves local KV-cache below 70% budget', async () => {
    const seenRequests: ProviderRequest[] = [];
    let turn = 0;
    const provider = {
      id: 'ollama' as const,
      displayName: 'Mock Ollama',
      isConfigured: () => true,
      configure: () => {},
      dispose: () => {},
      listModels: async () => [],
      formatToolsForProvider: (t: unknown) => t,
      async *stream(req: ProviderRequest) {
        seenRequests.push(req);
        if (turn++ === 0) {
          yield { type: 'tool_calls' as const, toolCalls: [{ id: 'tc-1', name: 'read_file', arguments: { path: 'a.ts' } }] };
          yield { type: 'done' as const, doneReason: 'tool_calls' };
        } else {
          yield { type: 'text' as const, text: 'All done.' };
          yield { type: 'done' as const, doneReason: 'stop' };
        }
      },
    };

    const sessionManager = SessionManager.inMemory();
    const maskSpy = vi.spyOn(sessionManager, 'maskObservations');
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
      execute: async () => ({ success: true, output: 'const a = 1;' }),
    });

    const settings = { retryEnabled: false, compactionMode: 'model' as const };
    const loop = new PiAgentLoop({
      window: { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow,
      toolRegistry,
      sessionManager,
      modelManager: {
        getAssignment: () => ({ agentId: 'build', provider: 'ollama', modelName: 'qwen3:8b' }),
        getModel: () => ({ name: 'qwen3:8b', provider: 'ollama', contextLength: 32768 }),
        detectPhase: () => 'implement',
        getPhaseModel: () => null,
      } as unknown as ModelManager,
      providerRegistry: {
        getProvider: () => provider,
        getSettings: () => settings,
      } as unknown as ProviderRegistry,
      skillRegistry: new SkillRegistry(),
      templateRegistry: new PromptTemplateRegistry(),
      cwd: '/tmp/vibe-phase2-test',
      onEvent: () => {},
    });

    await loop.run({
      requestId: 'p2-1',
      agentId: 'build',
      userMessage: 'Inspect a.ts',
      goalEnrichmentBlock: '<goal_enrichment>Pinned once</goal_enrichment>',
      autoApprove: true,
      approvalMode: 'autoApproveAll',
    });

    expect(seenRequests).toHaveLength(2);
    const sys1 = seenRequests[0].messages.find((m) => m.role === 'system')?.content;
    const sys2 = seenRequests[1].messages.find((m) => m.role === 'system')?.content;
    expect(sys1).toBeTruthy();
    expect(sys2).toBe(sys1);
    // Below 70% context budget, local provider must NOT mutate history via maskObservations
    expect(maskSpy).not.toHaveBeenCalled();
  });

  it('skips idle cloud-TTL compaction scheduling for local ollama and llamacpp sessions', () => {
    vi.useFakeTimers();
    try {
      const localFn = vi.fn();
      recordCacheEvent('sess-ollama', { providerId: 'ollama', model: 'qwen3:8b' });
      expect(scheduleIdleCompaction('sess-ollama', 10, localFn)).toBe(false);

      recordCacheEvent('sess-llama', { providerId: 'llamacpp', model: 'qwen4-35b' });
      expect(scheduleIdleCompaction('sess-llama', 10, localFn)).toBe(false);

      const cloudFn = vi.fn();
      recordCacheEvent('sess-cloud', { providerId: 'anthropic', model: 'claude-sonnet-4-6' });
      expect(scheduleIdleCompaction('sess-cloud', 10, cloudFn)).toBe(true);

      vi.advanceTimersByTime(15_000);
      expect(localFn).not.toHaveBeenCalled();
      expect(cloudFn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
