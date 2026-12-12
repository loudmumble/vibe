/**
 * Direct unit tests for MythosAgentLoop (src/main/orchestrator/mythos/mythos-agent-loop.ts).
 *
 * Covers:
 * - Executing a full Prelude -> Recurrence -> Coda turn cleanly
 * - Invoking tool authorization (authorizeToolCall + release) during Coda tool execution
 * - Firing SessionStart, UserPromptSubmit, and Stop lifecycle hooks
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';
import { MythosAgentLoop } from './mythos-agent-loop';
import { SessionManager } from '../session-manager';
import { ToolRegistry } from '../tool-registry';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';
import type { AIProvider, ProviderRequest, ProviderSettings, ProviderStreamChunk } from '../providers/types';
import type { OrchestratorStreamEvent, ToolDefinition } from '../types';
import * as permissions from '../permissions';
import { hooksEngine } from '../hooks-engine';
import { resetLifecycleHookSessions } from '../harness-middleware';
import { checkpointManager } from '../checkpoint-manager';

function makeMockWindow() {
  const emitted: OrchestratorStreamEvent[] = [];
  const send = vi.fn((_channel: string, event: OrchestratorStreamEvent) => {
    emitted.push(event);
  });
  const window = {
    isDestroyed: () => false,
    webContents: { send },
  } as unknown as BrowserWindow;
  return { window, emitted, send };
}

function makeMockProvider(
  chunksPerCall: ProviderStreamChunk[][],
): { provider: AIProvider; requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let callIndex = 0;

  const provider: AIProvider = {
    id: 'anthropic',
    displayName: 'Mock Anthropic',
    isConfigured: () => true,
    configure: () => {},
    dispose: () => {},
    listModels: async () => [],
    formatToolsForProvider: (tools) => tools,
    async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
      requests.push(request);
      const chunks = chunksPerCall[callIndex++] ?? [
        { type: 'text', text: '<promise>DONE</promise>' },
        { type: 'done', doneReason: 'stop' },
      ];
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  };

  return { provider, requests };
}

function makeHarness(options: {
  provider: AIProvider;
  tools?: ToolDefinition[];
  settings?: Partial<ProviderSettings>;
}) {
  const { window, emitted } = makeMockWindow();
  const toolRegistry = new ToolRegistry();
  for (const tool of options.tools ?? []) {
    toolRegistry.register(tool);
  }
  const sessionManager = SessionManager.inMemory();
  const modelName = 'claude-sonnet-4-5';

  const settings = {
    autoApprove: true,
    ...options.settings,
  } as ProviderSettings;

  const providerRegistry = {
    getProvider: vi.fn((pid: string) => (pid === options.provider.id ? options.provider : undefined)),
    getSettings: vi.fn(() => settings),
  } as unknown as ProviderRegistry;

  const modelManager = {
    getAssignment: vi.fn(() => ({
      agentId: 'build',
      provider: options.provider.id,
      modelName,
    })),
    getModel: vi.fn(() => ({
      name: modelName,
      provider: options.provider.id,
      contextLength: 32768,
    })),
  } as unknown as ModelManager;

  const loop = new MythosAgentLoop({
    window,
    toolRegistry,
    sessionManager,
    modelManager,
    providerRegistry,
    skillRegistry: new SkillRegistry(),
    templateRegistry: new PromptTemplateRegistry(),
    cwd: '/tmp/vibe-mythos-test',
  });

  return { loop, emitted, sessionManager, toolRegistry };
}

describe('MythosAgentLoop', () => {
  beforeEach(() => {
    resetLifecycleHookSessions();
    vi.spyOn(checkpointManager, 'createCheckpoint').mockRejectedValue(new Error('skip git in unit test'));
    vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('executes a Prelude -> Recurrence -> Coda turn cleanly and emits done', async () => {
    const { provider, requests } = makeMockProvider([
      // 1. Prelude
      [{ type: 'text', text: 'Initial analysis of the task.' }, { type: 'done', doneReason: 'stop' }],
      // 2. Recurrence 1/1
      [{ type: 'text', text: 'Deeper edge-case analysis.' }, { type: 'done', doneReason: 'stop' }],
      // 3. Coda
      [
        { type: 'text', text: 'Final answer delivered. <promise>DONE</promise>' },
        {
          type: 'done',
          doneReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125 },
        },
      ],
    ]);

    const { loop, emitted } = makeHarness({ provider });

    await loop.run({
      requestId: 'mythos-turn-1',
      agentId: 'build',
      userMessage: 'Explain the architecture',
      n_loops: 1,
    });

    // Prelude + 1 Recurrence + Coda = 3 provider calls
    expect(requests).toHaveLength(3);
    // Reasoning passes must not expose tools
    expect(requests[0].tools).toBeUndefined();
    expect(requests[1].tools).toBeUndefined();
    // Recurrence pass receives prior reasoning chain
    expect(
      requests[1].messages.some((m) => m.role === 'assistant' && m.content.includes('Initial analysis of the task.')),
    ).toBe(true);
    // Coda pass receives accumulated reasoning prefix
    expect(
      requests[2].messages.some((m) => m.role === 'user' && m.content.includes('Deeper edge-case analysis.')),
    ).toBe(true);

    const doneEvents = emitted.filter((e) => e.type === 'done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({
      type: 'done',
      requestId: 'mythos-turn-1',
      doneReason: 'stop',
      usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125 },
    });
  });

  it('invokes authorizeToolCall and release during Coda tool execution', async () => {
    const releaseSpy = vi.fn();
    const authSpy = vi.spyOn(permissions, 'authorizeToolCall').mockResolvedValue({
      allowed: true,
      outcome: 'allowed',
      release: releaseSpy,
    });

    const toolExecute = vi.fn(async () => ({
      success: true,
      output: 'README content from tool',
    }));

    const readFileTool: ToolDefinition = {
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'Path', required: true }],
      execute: toolExecute,
    };

    const { provider, requests } = makeMockProvider([
      // Iteration 1 Prelude (n_loops=0 skips recurrence)
      [{ type: 'text', text: 'Need to read README.md.' }, { type: 'done', doneReason: 'stop' }],
      // Iteration 1 Coda -> calls read_file
      [
        {
          type: 'tool_calls',
          toolCalls: [{ id: 'mythos-tc-1', name: 'read_file', arguments: { path: 'README.md' } }],
        },
        { type: 'done', doneReason: 'tool_use' },
      ],
      // Iteration 2 skips Prelude+Recurrence, goes straight to Coda -> DONE
      [{ type: 'text', text: 'Done reading. <promise>DONE</promise>' }, { type: 'done', doneReason: 'stop' }],
    ]);

    const { loop, emitted } = makeHarness({ provider, tools: [readFileTool] });

    await loop.run({
      requestId: 'mythos-tool-1',
      agentId: 'build',
      userMessage: 'Read README.md',
      n_loops: 0,
      approvalMode: 'autoApproveAll',
    });

    expect(requests).toHaveLength(3);
    expect(authSpy).toHaveBeenCalledTimes(1);
    expect(authSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'read_file',
        args: { path: 'README.md' },
        requestId: 'mythos-tool-1',
      }),
    );
    expect(toolExecute).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(emitted.some((e) => e.type === 'tool_call_end' && e.toolCallId === 'mythos-tc-1')).toBe(true);
    expect(emitted.some((e) => e.type === 'done' && e.doneReason === 'stop')).toBe(true);
  });

  it('fires SessionStart, UserPromptSubmit, and Stop lifecycle hooks', async () => {
    const hookSpy = vi.mocked(hooksEngine.runHooks);
    const { provider } = makeMockProvider([
      [{ type: 'text', text: 'Prelude plan.' }, { type: 'done', doneReason: 'stop' }],
      [{ type: 'text', text: 'Complete. <promise>DONE</promise>' }, { type: 'done', doneReason: 'stop' }],
    ]);

    const { loop, sessionManager } = makeHarness({ provider });
    const sessionId = sessionManager.getSessionId();

    await loop.run({
      requestId: 'mythos-hooks-1',
      agentId: 'build',
      userMessage: 'Check mythos hooks',
      n_loops: 0,
    });

    const firedEvents = hookSpy.mock.calls.map(([event]) => event);
    expect(firedEvents).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
    expect(hookSpy.mock.calls[0][1]).toMatchObject({
      cwd: '/tmp/vibe-mythos-test',
      sessionId,
    });
    expect(hookSpy.mock.calls[1][1]).toMatchObject({
      cwd: '/tmp/vibe-mythos-test',
      sessionId,
      prompt: 'Check mythos hooks',
    });
    expect(hookSpy.mock.calls[2][1]).toMatchObject({
      cwd: '/tmp/vibe-mythos-test',
      sessionId,
    });
  });

  it('defaults effectiveMaxIter to 500 and runs proactive compaction before emitting iteration telemetry', async () => {
    const { provider } = makeMockProvider([
      [{ type: 'text', text: 'Prelude plan.' }, { type: 'done', doneReason: 'stop' }],
      [{ type: 'text', text: 'Complete. <promise>DONE</promise>' }, { type: 'done', doneReason: 'stop' }],
    ]);
    Object.defineProperty(provider, 'id', { value: 'ollama' });

    const { loop, emitted, sessionManager } = makeHarness({
      provider,
      settings: { compactionMode: 'deterministic', maxContextBudget: 10000 },
    });

    // Pre-seed session past 100% of 10k context so proactive compaction triggers before iteration 1
    for (let i = 0; i < 6; i++) {
      sessionManager.appendMessage({
        id: `seed-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'payload '.repeat(800),
        timestamp: i,
      });
    }
    const usageBefore = sessionManager.getTokenUsage();
    expect(usageBefore).toBeGreaterThan(10000);

    await loop.run({
      requestId: 'mythos-compact-500',
      agentId: 'build',
      userMessage: 'Continue work',
      n_loops: 0,
    });

    const iterEvent = emitted.find((e) => e.type === 'iteration');
    expect(iterEvent).toBeDefined();
    expect((iterEvent as { max?: number }).max).toBe(500);
    // Compaction must have run before iteration telemetry was emitted
    const compactIdx = emitted.findIndex((e) => e.type === 'compaction');
    const iterIdx = emitted.findIndex((e) => e.type === 'iteration');
    expect(compactIdx).toBeGreaterThanOrEqual(0);
    expect(compactIdx).toBeLessThan(iterIdx);
    expect((iterEvent as { contextUsage?: number }).contextUsage).toBeLessThan(usageBefore);
  });
});
