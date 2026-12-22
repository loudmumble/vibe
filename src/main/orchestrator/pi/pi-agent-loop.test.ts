/**
 * Direct unit tests for PiAgentLoop (src/main/orchestrator/pi/pi-agent-loop.ts).
 *
 * Covers:
 * - Structural termination on text-only responses (<promise>DONE</promise>,
 *   <ask_user>, continuation on plain text, repetition guard)
 * - Tool execution calling authorizeToolCall + release (allow & deny paths)
 * - Forwarding contentParts on role: 'tool' messages to the provider
 * - Passing parallelSlotId & maxLocalParallelSlots to localInferenceScheduler.acquire
 * - Firing SessionStart, UserPromptSubmit, and Stop lifecycle hooks
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';
import { PiAgentLoop, isMutatingBashCommand, extractMissingPathsFromOutput } from './pi-agent-loop';
import { HermesAgentEngine } from '../claude-code/hermes-agent-engine';
import { SessionManager } from '../session-manager';
import { ToolRegistry } from '../tool-registry';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';
import type { AIProvider, ProviderRequest, ProviderSettings, ProviderStreamChunk } from '../providers/types';
import type { OrchestratorStreamEvent, ToolDefinition } from '../types';
import * as permissions from '../permissions';
import { localInferenceScheduler } from '../local-inference-scheduler';
import { hooksEngine } from '../hooks-engine';
import { resetLifecycleHookSessions } from '../harness-middleware';
import { checkpointManager } from '../checkpoint-manager';

function makeMockWindow(): BrowserWindow {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
  } as unknown as BrowserWindow;
}

function makeMockProvider(
  chunksPerCall: ProviderStreamChunk[][],
  id: 'anthropic' | 'ollama' = 'anthropic',
): { provider: AIProvider; requests: ProviderRequest[] } {
  const requests: ProviderRequest[] = [];
  let callIndex = 0;

  const provider: AIProvider = {
    id,
    displayName: `Mock ${id}`,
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
  modelName?: string;
  settings?: Partial<ProviderSettings>;
  tools?: ToolDefinition[];
  sessionManager?: SessionManager;
  parallelSlotId?: string;
}) {
  const events: OrchestratorStreamEvent[] = [];
  const toolRegistry = new ToolRegistry();
  for (const tool of options.tools ?? []) {
    toolRegistry.register(tool);
  }
  const sessionManager = options.sessionManager ?? SessionManager.inMemory();
  const modelName = options.modelName ?? 'claude-sonnet-4-5';

  const settings = {
    retryEnabled: false,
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
    detectPhase: vi.fn(() => 'implement'),
    getPhaseModel: vi.fn(() => null),
  } as unknown as ModelManager;

  const skillRegistry = new SkillRegistry();
  const templateRegistry = new PromptTemplateRegistry();

  const loop = new PiAgentLoop({
    window: makeMockWindow(),
    toolRegistry,
    sessionManager,
    modelManager,
    providerRegistry,
    skillRegistry,
    templateRegistry,
    cwd: '/tmp/vibe-pi-test',
    parallelSlotId: options.parallelSlotId,
    onEvent: (evt) => events.push(evt),
  });

  return { loop, events, sessionManager, toolRegistry, providerRegistry, modelManager };
}

describe('PiAgentLoop', () => {
  beforeEach(() => {
    resetLifecycleHookSessions();
    vi.spyOn(checkpointManager, 'createCheckpoint').mockRejectedValue(new Error('skip git in unit test'));
    vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('structural termination on text-only responses', () => {
    it('stops cleanly on explicit <promise>DONE</promise> signal', async () => {
      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: 'Work finished. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-done',
        agentId: 'build',
        userMessage: 'Say hello',
      });

      expect(requests).toHaveLength(1);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({ type: 'done', requestId: 'req-done', doneReason: 'stop' });
    });

    it('emits custom throughput telemetry with server read/write tok/s after provider stream completes', async () => {
      const { provider } = makeMockProvider([
        [
          { type: 'text', text: 'Done <promise>DONE</promise>' },
          {
            type: 'done',
            doneReason: 'stop',
            usage: {
              promptTokens: 2048,
              completionTokens: 128,
              totalTokens: 2176,
              cacheReadTokens: 1024,
              promptTokensPerSecond: 480.5,
              completionTokensPerSecond: 52.3,
            },
          },
        ],
      ]);
      const { loop, events } = makeHarness({ provider, modelName: 'unsloth/Qwen4-35B' });

      await loop.run({
        requestId: 'req-tps',
        agentId: 'build',
        userMessage: 'Check speed',
      });

      const tpsEvent = events.find(
        (e) => e.type === 'custom' && (e.data as Record<string, unknown>)?.subType === 'throughput',
      );
      expect(tpsEvent).toBeDefined();
      expect((tpsEvent as { data: Record<string, unknown> }).data).toMatchObject({
        subType: 'throughput',
        readTokensPerSecond: 480.5,
        writeTokensPerSecond: 52.3,
        source: 'server',
        promptTokens: 2048,
        completionTokens: 128,
        cacheReadTokens: 1024,
        model: 'unsloth/Qwen4-35B',
      });
    });

    it('yields cleanly on explicit <ask_user> signal', async () => {
      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: '<ask_user>Should I delete the file?</ask_user>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-ask',
        agentId: 'build',
        userMessage: 'Clean up',
      });

      expect(requests).toHaveLength(1);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({
        type: 'done',
        requestId: 'req-ask',
        doneReason: 'awaiting_user',
        question: 'Should I delete the file?',
      });
    });

    it('stops cleanly on plain text-only response in normal mode without nudging when no incomplete tasks exist', async () => {
      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: 'Understood — English only from here on. What would you like help with?' },
          { type: 'done', doneReason: 'stop' },
        ],
        [
          { type: 'text', text: 'Should never be called.' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-normal-stop',
        agentId: 'build',
        userMessage: 'english only',
      });

      expect(requests).toHaveLength(1);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({ type: 'done', doneReason: 'stop' });
    });

    it('stops cleanly on plain text-only response in normal mode without nudging even when an earlier task_list had unchecked items', async () => {
      const { provider, requests } = makeMockProvider([
        [
          {
            type: 'text',
            text: '<task_list><task status="in_progress">Check config</task><task status="pending">Summarize findings</task></task_list>',
          },
          {
            type: 'tool_calls',
            toolCalls: [{ id: 'tc-cfg', name: 'read_file', arguments: { path: 'config.json' } }],
          },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [
          {
            type: 'text',
            text: 'All done! Here are the findings.\n\nOptional follow-ups:\n- [ ] Add extra logging later\n⬜ Consider caching',
          },
          { type: 'done', doneReason: 'stop' },
        ],
        [
          { type: 'text', text: 'Should never be nudged.' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'read_file',
            description: 'Read a file',
            parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
            execute: async () => ({ success: true, output: '{"ok":true}' }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-normal-stale-tasks-stop',
        agentId: 'build',
        userMessage: 'Inspect config and report findings',
        approvalMode: 'autoApproveAll',
      });

      expect(requests).toHaveLength(2);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({ type: 'done', doneReason: 'stop' });
    });

    it('stops cleanly after 3 consecutive empty responses in normal mode without looping indefinitely', async () => {
      const emptyTurn: ProviderStreamChunk[] = [{ type: 'done', doneReason: 'stop' }];
      const { provider, requests } = makeMockProvider([emptyTurn, emptyTurn, emptyTurn, emptyTurn, emptyTurn]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-empty-cap',
        agentId: 'build',
        userMessage: 'Hello',
        maxIterOverride: 10,
      });

      // Initial empty reply + 3 recovery attempts = 4 provider calls, then error stop
      expect(requests).toHaveLength(4);
      expect(events.some((e) => e.type === 'error' && e.error.includes('empty responses'))).toBe(true);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({ type: 'done', doneReason: 'error' });
    });

    it('stops cleanly on plain text-only response in Plan Mode without nudging', async () => {
      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: 'Here is my read-only review plan. Ready when you are.' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-plan-stop',
        agentId: 'build',
        userMessage: 'Plan the review',
        planMode: true,
        ralphLoop: true,
      });

      expect(requests).toHaveLength(1);
      expect(events.some((e) => e.type === 'done' && e.doneReason === 'stop')).toBe(true);
    });

    it('continues on plain text-only response in Ralph-Loop mode and stops once <promise>DONE</promise> is emitted', async () => {
      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: 'Thinking through the plan first...' },
          { type: 'done', doneReason: 'stop' },
        ],
        [
          { type: 'text', text: 'All finished. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-continue',
        agentId: 'build',
        userMessage: 'Do the work',
        ralphLoop: true,
      });

      expect(requests).toHaveLength(2);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]).toMatchObject({ type: 'done', doneReason: 'stop' });
    });

    it('stops via repetition guard after 3 consecutive identical plain text-only responses in Ralph-Loop mode', async () => {
      const repeated: ProviderStreamChunk[] = [
        { type: 'text', text: 'I am stuck repeating myself.' },
        { type: 'done', doneReason: 'stop' },
      ];
      const { provider, requests } = makeMockProvider([repeated, repeated, repeated, repeated]);
      const { loop, events } = makeHarness({ provider });

      await loop.run({
        requestId: 'req-repeat',
        agentId: 'build',
        userMessage: 'Loop forever',
        ralphLoop: true,
        maxIterOverride: 10,
      });

      expect(requests).toHaveLength(3);
      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents.some((e) => e.type === 'error' && e.error.includes('repeated'))).toBe(true);
      expect(events.some((e) => e.type === 'done')).toBe(true);
    });
  });

  describe('tool execution and authorization', () => {
    it('calls authorizeToolCall and invokes release after tool execution', async () => {
      const releaseSpy = vi.fn();
      const authSpy = vi.spyOn(permissions, 'authorizeToolCall').mockResolvedValue({
        allowed: true,
        outcome: 'allowed',
        release: releaseSpy,
      });

      const toolExecute = vi.fn(async () => ({
        success: true,
        output: 'file contents: hello world',
      }));

      const readFileTool: ToolDefinition = {
        id: 'read_file',
        description: 'Read a file',
        parameters: [{ name: 'path', type: 'string', description: 'Path', required: true }],
        execute: toolExecute,
      };

      const { provider, requests } = makeMockProvider([
        [
          {
            type: 'tool_calls',
            toolCalls: [{ id: 'tc-1', name: 'read_file', arguments: { path: 'README.md' } }],
          },
          { type: 'done', doneReason: 'tool_use' },
        ],
        [
          { type: 'text', text: 'Read complete. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);

      const { loop, events } = makeHarness({ provider, tools: [readFileTool] });

      await loop.run({
        requestId: 'req-tool-ok',
        agentId: 'build',
        userMessage: 'Read README.md',
        approvalMode: 'autoApproveAll',
      });

      expect(authSpy).toHaveBeenCalledTimes(1);
      expect(authSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'read_file',
          args: { path: 'README.md' },
          requestId: 'req-tool-ok',
        }),
      );
      expect(toolExecute).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);

      // Second provider request should include the tool result
      expect(requests).toHaveLength(2);
      const toolResultMsg = requests[1].messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc-1');
      expect(toolResultMsg?.content).toContain('file contents: hello world');
      expect(events.some((e) => e.type === 'tool_call_end' && e.toolCallId === 'tc-1')).toBe(true);
    });

    it('calls release and skips tool execution when authorizeToolCall denies the call', async () => {
      const releaseSpy = vi.fn();
      const authSpy = vi.spyOn(permissions, 'authorizeToolCall').mockResolvedValue({
        allowed: false,
        outcome: 'denied',
        message: 'Denied by policy',
        release: releaseSpy,
      });

      const toolExecute = vi.fn(async () => ({ success: true, output: 'should not run' }));
      const readFileTool: ToolDefinition = {
        id: 'read_file',
        description: 'Read a file',
        parameters: [{ name: 'path', type: 'string', description: 'Path', required: true }],
        execute: toolExecute,
      };

      const { provider } = makeMockProvider([
        [
          {
            type: 'tool_calls',
            toolCalls: [{ id: 'tc-deny', name: 'read_file', arguments: { path: '/etc/shadow' } }],
          },
          { type: 'done', doneReason: 'tool_use' },
        ],
        [
          { type: 'text', text: 'Understood. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);

      const { loop } = makeHarness({ provider, tools: [readFileTool] });

      await loop.run({
        requestId: 'req-tool-deny',
        agentId: 'build',
        userMessage: 'Read secret',
      });

      expect(authSpy).toHaveBeenCalledTimes(1);
      expect(toolExecute).not.toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('multimodal tool contentParts forwarding', () => {
    it('forwards contentParts on role: "tool" messages to the provider', async () => {
      const sessionManager = SessionManager.inMemory();
      sessionManager.appendMessage({
        id: 'asst-prev',
        role: 'assistant',
        content: '',
        agentId: 'build',
        timestamp: Date.now(),
        toolCalls: [
          { id: 'tc-shot', function: { name: 'computer_use', arguments: { action: 'screenshot' } } },
        ],
      });
      sessionManager.appendToolResult('tc-shot', 'Screenshot captured', {
        screenshot: 'iVBORw0KGgoAAAANSUhEUg==',
        mimeType: 'image/png',
      });

      const { provider, requests } = makeMockProvider([
        [
          { type: 'text', text: 'I see the screenshot. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);

      const { loop } = makeHarness({ provider, sessionManager });

      await loop.run({
        requestId: 'req-tool-parts',
        agentId: 'build',
        userMessage: 'Describe the screenshot',
      });

      expect(requests).toHaveLength(1);
      const toolMsg = requests[0].messages.find((m) => m.role === 'tool' && m.toolCallId === 'tc-shot');
      expect(toolMsg).toBeDefined();
      expect(toolMsg?.contentParts).toEqual([
        { type: 'text', text: 'Screenshot captured' },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUg==',
          },
        },
      ]);
    });
  });

  describe('local inference scheduler integration', () => {
    it('passes parallelSlotId and maxLocalParallelSlots to localInferenceScheduler.acquire and releases permit', async () => {
      const permitRelease = vi.fn();
      const acquireSpy = vi.spyOn(localInferenceScheduler, 'acquire').mockResolvedValue({
        release: permitRelease,
        waitedMs: 0,
        wasQueued: false,
      });

      const { provider } = makeMockProvider(
        [
          [
            { type: 'text', text: 'Local model reply. <promise>DONE</promise>' },
            { type: 'done', doneReason: 'stop' },
          ],
        ],
        'ollama',
      );

      const { loop } = makeHarness({
        provider,
        modelName: 'qwen2.5:7b',
        settings: {
          singleGpuParallelEnabled: true,
          ollamaParallelSlots: 4,
          ollamaMaxLoadedModels: 2,
        },
      });

      await loop.run({
        requestId: 'req-gpu-slot',
        agentId: 'build',
        userMessage: 'Run locally',
        parallelSlotId: 'parallel-slot-42',
      });

      expect(acquireSpy).toHaveBeenCalledTimes(1);
      expect(acquireSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          slotId: 'parallel-slot-42',
          provider: 'ollama',
          model: 'qwen2.5:7b',
          singleGpuParallelEnabled: true,
          maxLocalParallelSlots: 4,
          maxLoadedModels: 2,
        }),
      );
      expect(permitRelease).toHaveBeenCalledTimes(1);
    });
  });

  describe('lifecycle hooks', () => {
    it('fires SessionStart, UserPromptSubmit, and Stop hooks in order', async () => {
      const hookSpy = vi.mocked(hooksEngine.runHooks);
      const { provider } = makeMockProvider([
        [
          { type: 'text', text: 'Done. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ]);

      const { loop, sessionManager } = makeHarness({ provider });
      const sessionId = sessionManager.getSessionId();

      await loop.run({
        requestId: 'req-hooks',
        agentId: 'build',
        userMessage: 'Trigger lifecycle hooks',
      });

      const firedEvents = hookSpy.mock.calls.map(([event]) => event);
      expect(firedEvents).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
      expect(hookSpy.mock.calls[0][1]).toMatchObject({
        cwd: '/tmp/vibe-pi-test',
        sessionId,
      });
      expect(hookSpy.mock.calls[1][1]).toMatchObject({
        cwd: '/tmp/vibe-pi-test',
        sessionId,
        prompt: 'Trigger lifecycle hooks',
      });
      expect(hookSpy.mock.calls[2][1]).toMatchObject({
        cwd: '/tmp/vibe-pi-test',
        sessionId,
      });
    });
  });

  describe('tool-call doom-loop guard', () => {
    it('nudges and then cleanly stops when the model repeats the exact same tool call with unchanged output', async () => {
      // Provide 15 identical turns — doom-loop guard must break out well before maxIterations (9 turns = 3x3)
      const { provider } = makeMockProvider(
        Array.from({ length: 15 }, (_, i) => [
          {
            type: 'tool_calls',
            toolCalls: [
              {
                id: `tc-loop-${i}`,
                name: 'read_file',
                arguments: { path: 'same.txt' },
              },
            ],
          },
          { type: 'done', doneReason: 'tool_calls' },
        ]),
      );

      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'read_file',
            description: 'Read a file',
            parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
            execute: async () => ({ success: true, output: '0 /tmp/r_d.txt' }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-tool-loop',
        agentId: 'build',
        userMessage: 'Inspect file',
        maxIterOverride: 20,
        approvalMode: 'autoApproveAll',
      });

      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents.some((e) => e.doneReason === 'doom_loop')).toBe(true);
      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents.some((e) => e.error?.includes('repeated identical'))).toBe(true);
    });

    it('detects multi-turn cyclic bash loops (period 2) with zero edits and stops cleanly', async () => {
      // Alternate between two identical bash inspection commands (A, B, A, B, ...)
      const { provider } = makeMockProvider(
        Array.from({ length: 18 }, (_, i) => [
          {
            type: 'text',
            text: "I'll continue resolving all issues systematically to bring this project to A+ grade.",
          },
          {
            type: 'tool_calls',
            toolCalls: [
              {
                id: `tc-cyc-${i}`,
                name: 'bash',
                arguments: { command: i % 2 === 0 ? 'npm run lint | wc -l' : 'npm run lint | tail -5' },
              },
            ],
          },
          { type: 'done', doneReason: 'tool_calls' },
        ]),
      );

      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async (args) => ({
              success: true,
              output: String(args.command).includes('wc') ? '356' : '✖ 356 problems (81 errors, 275 warnings)',
            }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-cyclic-loop',
        agentId: 'build',
        userMessage: 'Fix lint errors',
        maxIterOverride: 25,
        approvalMode: 'autoApproveAll',
      });

      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents.some((e) => e.doneReason === 'doom_loop')).toBe(true);
    });

    it('injects a non-stopping COURSE CORRECTION nudge after 10 turns of identical boilerplate text without file edits', async () => {
      const { provider, requests } = makeMockProvider([
        ...Array.from({ length: 10 }, (_, i) => [
          {
            type: 'text' as const,
            text: "I'll continue resolving all issues systematically to bring this project to A+ grade.",
          },
          {
            type: 'tool_calls' as const,
            toolCalls: [
              {
                id: `tc-unique-${i}`,
                name: 'bash',
                arguments: { command: `echo step-${i}` },
              },
            ],
          },
          { type: 'done' as const, doneReason: 'tool_calls' as const },
        ]),
        [
          { type: 'text' as const, text: 'All done <promise>DONE</promise>' },
          { type: 'done' as const, doneReason: 'stop' as const },
        ],
      ]);

      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async (args) => ({ success: true, output: `out:${args.command}` }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-boilerplate-nudge',
        agentId: 'build',
        userMessage: 'Fix lint errors',
        maxIterOverride: 15,
        approvalMode: 'autoApproveAll',
      });

      // Turn 11 should have received the COURSE CORRECTION user nudge (not earlier at turn 7)
      const turn7Messages = requests[6]?.messages ?? [];
      expect(turn7Messages.some((m) => m.role === 'user' && m.content.includes('COURSE CORRECTION:'))).toBe(false);
      const turn11Messages = requests[10]?.messages ?? [];
      expect(turn11Messages.some((m) => m.role === 'user' && m.content.includes('COURSE CORRECTION:'))).toBe(true);
      // Should NOT have terminated as doom_loop
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents.some((e) => e.doneReason === 'doom_loop')).toBe(false);
    });

    it('isMutatingBashCommand accurately distinguishes file-writing bash commands from read-only exploration', () => {
      // Mutating / file-writing commands
      expect(isMutatingBashCommand("cat << 'EOF' > src/foo.ts\nexport const x = 1;\nEOF")).toBe(true);
      expect(isMutatingBashCommand('echo "hello" >> notes.txt')).toBe(true);
      expect(isMutatingBashCommand('printf x>>notes.txt')).toBe(true);
      expect(isMutatingBashCommand('>notes.txt')).toBe(true);
      expect(isMutatingBashCommand("sed -i 's/old/new/g' src/a.ts")).toBe(true);
      expect(isMutatingBashCommand("python3 -c \"from pathlib import Path; Path('a.py').write_text('x')\"")).toBe(true);
      expect(isMutatingBashCommand("node -e \"require('fs').writeFileSync('a.js', 'ok')\"")).toBe(true);
      expect(isMutatingBashCommand('printf "data" | tee out.txt')).toBe(true);
      expect(isMutatingBashCommand('mkdir -p src/new && touch src/new/index.ts')).toBe(true);
      expect(isMutatingBashCommand('git add -A && git commit -m "fix"')).toBe(true);

      // Read-only / non-mutating commands
      expect(isMutatingBashCommand('ls -la 2>/dev/null')).toBe(false);
      expect(isMutatingBashCommand('printf x>/dev/null')).toBe(false);
      expect(isMutatingBashCommand('grep -rn "TODO" src/ 2>&1 | wc -l')).toBe(false);
      expect(isMutatingBashCommand('grep -rn "writeFileSync" src/')).toBe(false);
      expect(isMutatingBashCommand('rg -n "write_text" src/')).toBe(false);
      expect(isMutatingBashCommand('grep "a>b" src/foo.ts')).toBe(false);
      expect(isMutatingBashCommand('cat src/a.ts | head -n 50')).toBe(false);
      expect(isMutatingBashCommand('git status && git diff --stat')).toBe(false);
      expect(isMutatingBashCommand('node -e "console.log([1,2].map(x => x + 1))"')).toBe(false);
      expect(isMutatingBashCommand('echo step-0')).toBe(false);
    });

    it('does NOT trigger STOP REPEATING or COURSE CORRECTION when writing files across consecutive bash turns (even with interleaved test checks)', async () => {
      const turns: ProviderStreamChunk[][] = [
        // Write file 1 via bash
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 'w1', name: 'bash', arguments: { command: "cat << 'EOF' > src/a.ts\nexport const a = 1;\nEOF" } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Verify with npm test
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 't1', name: 'bash', arguments: { command: 'npm test' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Write file 2 via bash
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 'w2', name: 'bash', arguments: { command: "cat << 'EOF' > src/b.ts\nexport const b = 2;\nEOF" } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Verify with npm test (same output header)
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 't2', name: 'bash', arguments: { command: 'npm test' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Write file 3 via bash
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 'w3', name: 'bash', arguments: { command: "cat << 'EOF' > src/c.ts\nexport const c = 3;\nEOF" } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Verify with npm test (3rd time, after 3 real file writes)
        [
          { type: 'text', text: "I'll continue resolving all issues systematically to bring this project to A+ grade." },
          { type: 'tool_calls', toolCalls: [{ id: 't3', name: 'bash', arguments: { command: 'npm test' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Finish cleanly
        [
          { type: 'text', text: 'All files written and verified. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ];

      const { provider, requests } = makeMockProvider(turns);
      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async (args) => ({
              success: true,
              output: args.command === 'npm test' ? 'Running test suite... 1 failing' : '(no output)',
            }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-bash-writes-ok',
        agentId: 'build',
        userMessage: 'Write 3 files via bash',
        maxIterOverride: 15,
        approvalMode: 'autoApproveAll',
      });

      const allUserMsgs = requests.flatMap((r) => r.messages.filter((m) => m.role === 'user').map((m) => m.content));
      expect(allUserMsgs.some((c) => c.includes('STOP REPEATING:'))).toBe(false);
      expect(allUserMsgs.some((c) => c.includes('COURSE CORRECTION:'))).toBe(false);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents.some((e) => e.doneReason === 'doom_loop')).toBe(false);
    });

    it('CLI bridge isDoomLoop hashes full arguments so 3 bash file writes with an identical >80-char prefix do not collide', () => {
      const mockWin = { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow;
      const engine = new HermesAgentEngine({ window: mockWin, cwd: '/tmp' }) as unknown as {
        isDoomLoop: (calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) => boolean;
      };
      const longPrefix = 'cd /home/loudmumble/Desktop/my-very-long-workspace-project-path/backend/modules && cat << \'EOF\' > ';

      expect(engine.isDoomLoop([{ id: '1', name: 'bash', arguments: { command: `${longPrefix}file1.js\nconsole.log(1);\nEOF` } }])).toBe(false);
      expect(engine.isDoomLoop([{ id: '2', name: 'bash', arguments: { command: `${longPrefix}file2.js\nconsole.log(2);\nEOF` } }])).toBe(false);
      expect(engine.isDoomLoop([{ id: '3', name: 'bash', arguments: { command: `${longPrefix}file3.js\nconsole.log(3);\nEOF` } }])).toBe(false);

      // Identical calls 5 times in a row still trigger (relaxed from 3)
      const sameCmd = { id: 'x', name: 'bash', arguments: { command: `${longPrefix}same.js\nconsole.log(0);\nEOF` } };
      expect(engine.isDoomLoop([sameCmd])).toBe(false);
      expect(engine.isDoomLoop([sameCmd])).toBe(false);
      expect(engine.isDoomLoop([sameCmd])).toBe(false);
      expect(engine.isDoomLoop([sameCmd])).toBe(false);
      expect(engine.isDoomLoop([sameCmd])).toBe(true);
    });

    it('extractMissingPathsFromOutput normalizes missing paths across read_file, list_dir, head, cat, stat, and ls', () => {
      const cwd = '/home/user/cloudstrike';
      expect(extractMissingPathsFromOutput('File not found: /home/user/cloudstrike/internal/cloudfox/engine.go', cwd)).toEqual([
        'internal/cloudfox/engine.go',
      ]);
      expect(extractMissingPathsFromOutput("head: cannot open 'internal/cloudfox/engine.go' for reading: No such file or directory", cwd)).toEqual([
        'internal/cloudfox/engine.go',
      ]);
      expect(extractMissingPathsFromOutput("stat: cannot statx 'internal/cloudfox/engine.go': No such file or directory", cwd)).toEqual([
        'internal/cloudfox/engine.go',
      ]);
      expect(extractMissingPathsFromOutput("ls: cannot access '/home/user/cloudstrike/internal/cloudfox/engine.go': No such file or directory", cwd)).toEqual([
        'internal/cloudfox/engine.go',
      ]);
      expect(extractMissingPathsFromOutput('cat: ./internal/cloudfox/engine.go: No such file or directory', cwd)).toEqual([
        'internal/cloudfox/engine.go',
      ]);
    });

    it('catches repeated identical bash commands even when stdout lines shuffle on every run (e.g. go: downloading)', async () => {
      const pkgs = [
        'go: downloading github.com/charmbracelet/bubbletea v1.3.10',
        'go: downloading github.com/charmbracelet/bubbles v1.0.0',
        'go: downloading github.com/spf13/cobra v1.10.2',
        'go: downloading github.com/charmbracelet/lipgloss v1.1.0',
      ];
      let callCount = 0;

      const { provider, requests } = makeMockProvider(
        Array.from({ length: 20 }, (_, i) => [
          { type: 'text', text: '' },
          {
            type: 'tool_calls',
            toolCalls: [{ id: `go-${i}`, name: 'bash', arguments: { command: 'go test ./...' } }],
          },
          { type: 'done', doneReason: 'tool_calls' },
        ]),
      );

      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async () => {
              // Rotate line order every invocation so output prefix differs each turn
              const rot = callCount++ % pkgs.length;
              const rotated = [...pkgs.slice(rot), ...pkgs.slice(0, rot)].join('\n');
              return { success: true, output: `${rotated}\nrun-${callCount}` };
            },
          },
        ],
      });

      await loop.run({
        requestId: 'req-go-shuffle-loop',
        agentId: 'build',
        userMessage: 'Review this Go project and present a plan BEFORE making ANY changes.',
        maxIterOverride: 25,
        approvalMode: 'autoApproveAll',
      });

      // Must stop well before maxIterOverride (3 x 5 = 15 calls), not run all 20 turns
      expect(callCount).toBeLessThanOrEqual(15);
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(doneEvents.some((e) => e.doneReason === 'doom_loop')).toBe(true);

      // Injected STOP REPEATING nudge must NOT command edit_file (respecting read-only/plan prompts)
      const nudgeMsgs = requests
        .flatMap((r) => r.messages)
        .filter((m) => m.role === 'user' && m.content.includes('STOP REPEATING:'));
      expect(nudgeMsgs.length).toBeGreaterThan(0);
      expect(nudgeMsgs.every((m) => !m.content.includes('apply a direct fix with edit_file'))).toBe(true);
    });

    it('catches models repeatedly probing the same nonexistent file via different tools (read_file, head, cat, stat)', async () => {
      const probeTurns: ProviderStreamChunk[][] = [
        [
          { type: 'text', text: '' },
          { type: 'tool_calls', toolCalls: [{ id: 'p1', name: 'read_file', arguments: { path: 'internal/cloudfox/engine.go' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [
          { type: 'text', text: '' },
          { type: 'tool_calls', toolCalls: [{ id: 'p2', name: 'bash', arguments: { command: 'head -n 20 internal/cloudfox/engine.go' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [
          { type: 'text', text: '' },
          { type: 'tool_calls', toolCalls: [{ id: 'p3', name: 'bash', arguments: { command: 'cat internal/cloudfox/engine.go' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [
          { type: 'text', text: '' },
          { type: 'tool_calls', toolCalls: [{ id: 'p4', name: 'bash', arguments: { command: 'stat internal/cloudfox/engine.go' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [
          { type: 'text', text: 'Got it, engine.go does not exist. Here is my plan. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ];

      const { provider, requests } = makeMockProvider(probeTurns);
      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'read_file',
            description: 'Read file',
            parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
            execute: async (args) => ({
              success: false,
              output: `File not found: /tmp/vibe-pi-test/${String(args.path)}`,
            }),
          },
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async (args) => ({
              success: false,
              output: String(args.command).startsWith('head')
                ? "STDERR:\nhead: cannot open 'internal/cloudfox/engine.go' for reading: No such file or directory"
                : String(args.command).startsWith('stat')
                  ? "stat: cannot statx 'internal/cloudfox/engine.go': No such file or directory"
                  : 'cat: internal/cloudfox/engine.go: No such file or directory',
            }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-missing-path-loop',
        agentId: 'build',
        userMessage: 'Review cloudstrike BEFORE making ANY changes.',
        maxIterOverride: 10,
        approvalMode: 'autoApproveAll',
      });

      // Turn 5 should have received the targeted missing-path nudge (after 4 missing-path probes)
      const turn5UserMsgs = (requests[4]?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content);
      expect(turn5UserMsgs.some((c) => c.includes('STOP REPEATING:') && c.includes('internal/cloudfox/engine.go'))).toBe(true);
      expect(events.some((e) => e.type === 'done' && e.doneReason === 'stop')).toBe(true);
    });

    it('still triggers STOP REPEATING and doom_loop stop when repeating the exact same mutating bash command', async () => {
      const { provider, requests } = makeMockProvider(
        Array.from({ length: 18 }, (_, i) => [
          { type: 'text', text: '' },
          {
            type: 'tool_calls',
            toolCalls: [{ id: `mk-${i}`, name: 'bash', arguments: { command: 'mkdir -p dist' } }],
          },
          { type: 'done', doneReason: 'tool_calls' },
        ]),
      );

      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'bash',
            description: 'Run bash',
            parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
            execute: async () => ({ success: true, output: '(no output)' }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-same-mutating-bash',
        agentId: 'build',
        userMessage: 'Prepare dist directory',
        maxIterOverride: 20,
        approvalMode: 'autoApproveAll',
      });

      expect(requests.length).toBeLessThanOrEqual(15);
      expect(events.some((e) => e.type === 'done' && e.doneReason === 'doom_loop')).toBe(true);
    });

    it('does NOT trigger STOP REPEATING when re-reading files inspected >6 turns earlier during end-of-review verification', async () => {
      // Simulate a read-only audit: inspect engine.rs & main.rs early, read 7 other files,
      // then re-verify engine.rs, re-read main.rs twice, and expand line range before finishing.
      const turns: ProviderStreamChunk[][] = [
        // Turn 1: initial read of engine.rs
        [
          { type: 'text', text: 'Inspecting engine.' },
          { type: 'tool_calls', toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'src/engine.rs', offset: 740, limit: 30 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turn 2: initial read of main.rs
        [
          { type: 'text', text: 'Inspecting main.' },
          { type: 'tool_calls', toolCalls: [{ id: 'r2', name: 'read_file', arguments: { path: 'src/main.rs', offset: 56, limit: 15 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turns 3..9: read 7 other distinct files (slides turns 1..2 out of the 6-turn window)
        ...Array.from({ length: 7 }, (_, i) => [
          { type: 'text' as const, text: `Inspecting module ${i}.` },
          { type: 'tool_calls' as const, toolCalls: [{ id: `mod-${i}`, name: 'read_file', arguments: { path: `src/mod${i}.rs`, offset: 1, limit: 30 } }] },
          { type: 'done' as const, doneReason: 'tool_calls' as const },
        ]),
        // Turn 10: re-verify engine.rs from Turn 1
        [
          { type: 'text', text: 'Let me verify engine.rs.' },
          { type: 'tool_calls', toolCalls: [{ id: 'v1', name: 'read_file', arguments: { path: 'src/engine.rs', offset: 740, limit: 30 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turn 11: re-verify main.rs from Turn 2
        [
          { type: 'text', text: 'Let me verify main.rs.' },
          { type: 'tool_calls', toolCalls: [{ id: 'v2', name: 'read_file', arguments: { path: 'src/main.rs', offset: 56, limit: 15 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turn 12: accidental single re-read of main.rs 56..70
        [
          { type: 'text', text: 'Double-checking main.rs.' },
          { type: 'tool_calls', toolCalls: [{ id: 'v3', name: 'read_file', arguments: { path: 'src/main.rs', offset: 56, limit: 15 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turn 13: expand range to 56..75
        [
          { type: 'text', text: 'Reading slightly more context in main.rs.' },
          { type: 'tool_calls', toolCalls: [{ id: 'v4', name: 'read_file', arguments: { path: 'src/main.rs', offset: 56, limit: 20 } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        // Turn 14: present review plan cleanly
        [
          { type: 'text', text: 'Here is the complete review plan. <promise>DONE</promise>' },
          { type: 'done', doneReason: 'stop' },
        ],
      ];

      const { provider, requests } = makeMockProvider(turns);
      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'read_file',
            description: 'Read file',
            parameters: [
              { name: 'path', type: 'string', description: 'path', required: true },
              { name: 'offset', type: 'number', description: 'offset', required: false },
              { name: 'limit', type: 'number', description: 'limit', required: false },
            ],
            execute: async (args) => ({
              success: true,
              output: `[File: ${String(args.path)}] [Showing lines ${String(args.offset)}-${Number(args.offset) + Number(args.limit) - 1}]`,
            }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-verify-reread-ok',
        agentId: 'build',
        userMessage: 'Review this codebase and present a plan BEFORE making ANY changes.',
        maxIterOverride: 25,
        approvalMode: 'autoApproveAll',
      });

      const allUserMsgs = requests.flatMap((r) => r.messages.filter((m) => m.role === 'user').map((m) => m.content));
      expect(allUserMsgs.some((c) => c.includes('STOP REPEATING:'))).toBe(false);
      expect(events.some((e) => e.type === 'done' && e.doneReason === 'stop')).toBe(true);
    });

    it('runs past agent maxIterations when maxIterOverride is 0 (unlimited) and emits max: 0', async () => {
      // 'explore' has a small built-in default (maxIterations: 10). With maxIterOverride: 0,
      // the loop must continue past 10 iterations and finish cleanly on <promise>DONE</promise>.
      const turns: ProviderStreamChunk[][] = [];
      for (let i = 1; i <= 12; i++) {
        turns.push([
          { type: 'tool_calls', toolCalls: [{ id: `tc-${i}`, name: 'read_file', arguments: { path: `src/f${i}.ts` } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ]);
      }
      turns.push([
        { type: 'text', text: 'All 12 files inspected. <promise>DONE</promise>' },
        { type: 'done', doneReason: 'stop' },
      ]);

      const { provider } = makeMockProvider(turns);
      const { loop, events } = makeHarness({
        provider,
        tools: [
          {
            id: 'read_file',
            description: 'Read a file',
            parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
            execute: async (args) => ({ success: true, output: `content of ${String(args.path)}` }),
          },
        ],
      });

      await loop.run({
        requestId: 'req-unlimited-0',
        agentId: 'explore',
        userMessage: 'Inspect all 12 files.',
        maxIterOverride: 0,
        approvalMode: 'autoApproveAll',
      });

      const iterEvents = events.filter((e) => e.type === 'iteration');
      expect(iterEvents.length).toBe(13);
      expect(iterEvents.every((e) => e.type === 'iteration' && e.max === 0)).toBe(true);
      expect(events.some((e) => e.type === 'done' && e.doneReason === 'stop')).toBe(true);
    });
  });
});

describe('Skydive finalization', () => {
  it('persists one local turn without routing or interpreting model content as a tool', async () => {
    const { provider, requests } = makeMockProvider([]);
    const { loop, sessionManager, events } = makeHarness({ provider });
    const localDictation = vi.fn().mockResolvedValue({ text: 'Local answer', reused: 45 });
    await loop.run({
      requestId: 'dictation', userMessage: 'Draft hello', agentId: 'build',
      signal: new AbortController().signal, localDictation,
    });
    expect(requests).toHaveLength(0);
    expect(localDictation).toHaveBeenCalledTimes(1);
    expect(sessionManager.buildSessionContext().messages.map(m => [m.role, m.content])).toEqual([
      ['user', 'Draft hello'], ['assistant', 'Local answer'],
    ]);
    expect(events.map(event => event.type)).toEqual(['text', 'done']);
  });

  it('does not publish or retry an unverified result', async () => {
    const { provider, requests } = makeMockProvider([]);
    const { loop, sessionManager, events } = makeHarness({ provider });
    await expect(loop.run({
      requestId: 'dictation', userMessage: 'Draft hello', agentId: 'build',
      signal: new AbortController().signal,
      localDictation: async () => { throw new Error('No speech reuse'); },
    })).rejects.toThrow('No speech reuse');
    expect(requests).toHaveLength(0);
    expect(sessionManager.buildSessionContext().messages).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
