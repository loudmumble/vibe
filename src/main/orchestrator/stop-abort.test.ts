import { describe, it, expect, vi, beforeEach } from 'vitest';
import { executeSingleToolCall } from './tool-pipeline';
import { ToolRegistry } from './tool-registry';
import { userMessageQueue } from './user-message-queue';
import type { ToolContext } from './types';

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('Stop / Abort & Scoped Queue Guarantees (Phase 1)', () => {
  beforeEach(() => {
    userMessageQueue.clear('main');
    userMessageQueue.clear('slot-1');
    userMessageQueue.clear('slot-2');
  });

  it('short-circuits executeSingleToolCall immediately when signal is already aborted', async () => {
    const registry = new ToolRegistry();
    const executeSpy = vi.fn(async () => ({ success: true, output: 'should not run' }));
    registry.register({
      id: 'dummy_tool',
      description: 'Dummy tool',
      parameters: [],
      execute: executeSpy,
    });

    const controller = new AbortController();
    controller.abort();

    const toolCtx: ToolContext = {
      sessionId: 'sess-1',
      messageId: 'msg-1',
      agentId: 'sisyphus',
      abort: controller.signal,
      cwd: process.cwd(),
    };

    const outcome = await executeSingleToolCall({
      toolCall: { id: 'tc-aborted', function: { name: 'dummy_tool', arguments: {} } },
      toolRegistry: registry,
      toolCtx,
      requestId: 'req-1',
      cwd: process.cwd(),
      signal: controller.signal,
      authorize: vi.fn(async () => ({ allowed: true, outcome: 'allowed' as const, release: () => {} })),
    });

    expect(executeSpy).not.toHaveBeenCalled();
    expect(outcome.aborted).toBe(true);
    expect(outcome.toolCallId).toBe('tc-aborted');
    expect(outcome.result.error).toBe('Aborted');
  });

  it('propagates aborted=true when AbortSignal fires during tool execution', async () => {
    const registry = new ToolRegistry();
    const controller = new AbortController();
    registry.register({
      id: 'slow_tool',
      description: 'Slow tool',
      parameters: [],
      execute: async () => {
        controller.abort();
        return { success: false, output: 'interrupted', metadata: { aborted: true } };
      },
    });

    const toolCtx: ToolContext = {
      sessionId: 'sess-1',
      messageId: 'msg-1',
      agentId: 'sisyphus',
      abort: controller.signal,
      cwd: process.cwd(),
    };

    const outcome = await executeSingleToolCall({
      toolCall: { id: 'tc-mid', function: { name: 'slow_tool', arguments: {} } },
      toolRegistry: registry,
      toolCtx,
      requestId: 'req-1',
      cwd: process.cwd(),
      signal: controller.signal,
      authorize: vi.fn(async () => ({ allowed: true, outcome: 'allowed' as const, release: () => {} })),
    });

    expect(outcome.aborted).toBe(true);
    expect(outcome.toolCallId).toBe('tc-mid');
  });

  it('isolates userMessageQueue by scope so parallel slots never drain main chat messages', () => {
    userMessageQueue.enqueue('main follow-up', 'main');
    userMessageQueue.enqueue('slot-1 follow-up', 'slot-1');

    expect(userMessageQueue.drain('slot-2')).toEqual([]);
    expect(userMessageQueue.list('main')).toEqual(['main follow-up']);
    expect(userMessageQueue.drain('slot-1')).toEqual(['slot-1 follow-up']);
    expect(userMessageQueue.list('main')).toEqual(['main follow-up']);
    expect(userMessageQueue.drain('main')).toEqual(['main follow-up']);
    expect(userMessageQueue.size).toBe(0);
  });
});
