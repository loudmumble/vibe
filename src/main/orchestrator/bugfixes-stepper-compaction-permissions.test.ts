import { describe, it, expect, vi, afterEach } from 'vitest';
import * as os from 'os';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  ipcMain: {
    on: vi.fn(),
    removeListener: vi.fn(),
    handle: vi.fn(),
  },
}));

import { ContextCompactor, clampProviderMessagesToBudget } from './compaction';
import { SessionManager } from './session-manager';
import { MCPDefense } from './security/mcp-defense';
import { isSimpleCommand, commandMatchesPrefix, suggestCommandPrefix } from './permission-store';
import { authorizeToolCall, mightRequireInteractiveApproval } from './permissions';
import { hasPendingApprovals, waitForApprovalDecision, waitForNoPendingApprovals } from './approval-gate';
import { StreamingToolExecutor } from './streaming-tool-executor';
import { isParallelSafeTool, parseToolArguments } from './tool-pipeline';
import { getAgent } from './agents';
import { HermesAgentEngine } from './claude-code/hermes-agent-engine';
import type { ProviderMessage, ProviderRequest, ProviderStreamChunk } from './providers/types';

describe('Bug 2: Context compaction overflow recovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes contextLength to Layer 2 stream and falls back to deterministic compaction when Layer 2 fails at >=100% overflow', async () => {
    const capturedRequests: ProviderRequest[] = [];
    const failingProvider = {
      isConfigured: () => true,
      async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
        capturedRequests.push(req);
        yield { type: 'error', error: 'simulated provider timeout' };
      },
    };

    const sm = SessionManager.inMemory();
    for (let i = 0; i < 8; i++) {
      const tcId = `tc-${i}`;
      sm.appendMessage({ id: `u-${i}`, role: 'user', content: `Inspect file ${i}`, timestamp: i * 10 });
      sm.appendMessage({
        id: `a-${i}`,
        role: 'assistant',
        content: `Reading file ${i}`,
        toolCalls: [{ id: tcId, function: { name: 'read_file', arguments: { path: `src/f${i}.ts` } } }],
        timestamp: i * 10 + 1,
      });
      sm.appendToolCall({ id: tcId, toolId: 'read_file', input: { path: `src/f${i}.ts` }, state: 'completed', startedAt: i * 10 + 1 });
      sm.appendToolResult(tcId, `[read_file] src/f${i}.ts\n` + 'x'.repeat(5000));
    }

    const usageBefore = sm.getTokenUsage();
    expect(usageBefore).toBeGreaterThan(10_000); // > 100% of 10k limit

    const emit = vi.fn();
    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'ollama', modelName: 'qwen3.5:27b' })),
        getModel: vi.fn(() => ({ provider: 'ollama', contextLength: 10_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => failingProvider),
        getSettings: vi.fn(() => ({ compactionMode: 'hybrid' })),
      } as never,
      emit,
    });

    const res = await compactor.maybeCompact('req-overflow', 10_000, new AbortController().signal, 'build');
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].contextLength).toBe(10_000);
    expect(capturedRequests[0].enableThinking).toBe(false);
    expect(capturedRequests[0].maxTokens).toBeGreaterThanOrEqual(512);
    expect(capturedRequests[0].maxTokens).toBeLessThanOrEqual(1024);
    expect(res.compacted).toBe(true);
    expect(sm.getTokenUsage()).toBeLessThan(usageBefore);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'compaction', requestId: 'req-overflow' }));
  });

  it('merges rolling deterministic compactions without nesting headers and preserves PiAgentLoop modified files & diagnostics', async () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ id: 'u-0', role: 'user', content: 'Fix all lint errors to A+ grade', timestamp: 1 });
    for (let i = 0; i < 6; i++) {
      const tcId = `edit-${i}`;
      sm.appendMessage({
        id: `a-${i}`,
        role: 'assistant',
        content: `Fixed issue ${i} in module ${i}`,
        toolCalls: [{ id: tcId, function: { name: 'edit_file', arguments: { path: `backend/mod${i}.js` } } }],
        timestamp: 10 + i * 2,
      });
      sm.appendToolResult(tcId, `Successfully edited backend/mod${i}.js\n` + 'z'.repeat(6000));
    }

    const emit = vi.fn();
    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'llamacpp', modelName: 'unsloth/Qwen4-35B' })),
        getModel: vi.fn(() => ({ provider: 'llamacpp', contextLength: 10_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => ({ isConfigured: () => true, stream: vi.fn() })),
        getSettings: vi.fn(() => ({ compactionMode: 'deterministic' })),
      } as never,
      emit,
    });

    // Compaction #1
    const r1 = await compactor.maybeCompact('req-roll-1', 10_000, new AbortController().signal, 'sisyphus');
    expect(r1.compacted).toBe(true);

    // Add more turns and trigger Compaction #2
    sm.appendMessage({ id: 'u-cont', role: 'user', content: 'continue', timestamp: 100 });
    for (let i = 6; i < 12; i++) {
      const tcId = `bash-${i}`;
      sm.appendMessage({
        id: `a-${i}`,
        role: 'assistant',
        content: `Checking lint errors batch ${i}`,
        toolCalls: [{ id: tcId, function: { name: 'bash', arguments: { command: 'npm run lint' } } }],
        timestamp: 110 + i * 2,
      });
      sm.appendToolResult(tcId, `✖ 81 problems (81 errors, 0 warnings)\n` + 'y'.repeat(6000));
    }

    const r2 = await compactor.maybeCompact('req-roll-2', 10_000, new AbortController().signal, 'sisyphus');
    expect(r2.compacted).toBe(true);

    const lastEmit = emit.mock.calls[emit.mock.calls.length - 1]?.[0] as { summary: string };
    const summary = lastEmit.summary;
    // Must NEVER nest "Prior summary: Deterministic context compaction..."
    const headerMatches = summary.match(/Deterministic context compaction \(overflow guard\):/g) ?? [];
    expect(headerMatches).toHaveLength(1);
    expect(summary).not.toContain('Prior summary: Deterministic context compaction');
    // Must preserve modified files from PiAgentLoop entry.message.toolCalls across rolling compactions
    expect(summary).toContain('Files modified:');
    expect(summary).toContain('backend/mod0.js');
    // Must preserve user request and recent lint diagnostic
    expect(summary).toContain('Fix all lint errors to A+ grade');
    expect(summary).toContain('✖ 81 problems (81 errors, 0 warnings)');
  });

  it('persists deterministic overflow compaction in deterministic mode at >=100% without invoking the LLM', async () => {
    const streamSpy = vi.fn();
    const sm = SessionManager.inMemory();
    for (let i = 0; i < 8; i++) {
      sm.appendMessage({
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'payload '.repeat(600),
        timestamp: i,
      });
    }
    const usageBefore = sm.getTokenUsage();
    expect(usageBefore).toBeGreaterThan(10_000);

    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'ollama', modelName: 'qwen3.5:27b' })),
        getModel: vi.fn(() => ({ provider: 'ollama', contextLength: 10_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => ({ isConfigured: () => true, stream: streamSpy })),
        getSettings: vi.fn(() => ({ compactionMode: 'deterministic' })),
      } as never,
      emit: vi.fn(),
    });

    const res = await compactor.maybeCompact('req-det-overflow', 10_000, new AbortController().signal, 'build');
    expect(res.compacted).toBe(true);
    expect(res.layer).toBe(1);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(sm.getTokenUsage()).toBeLessThan(usageBefore);
  });
});

describe('Bug 3: False permission prompts & approval blocking', () => {
  it('MCPDefense ignores long Unix paths and URLs while still catching genuine base64 blobs', () => {
    const defense = new MCPDefense();
    const longPath = '/home/loudmumble/Desktop/vibe/src/main/orchestrator/providers/very/deep/nested/directory/structure/fileNameWithoutSpaces12345.ts';
    expect(longPath.length).toBeGreaterThan(100);
    expect(defense.analyze({ command: `cat "${longPath}"` })).toEqual([]);
    expect(defense.analyze({ command: `curl https://example.com/${'segment/'.repeat(18)}index.html` })).toEqual([]);

    // Genuine base64 blob is still caught
    const realBase64 = 'U2VjcmV0UGF5bG9hZERhdGE'.repeat(6) + '==';
    expect(defense.analyze({ payload: realBase64 })).toContain('large_base64_blob');
  });

  it('permission-store folds POSIX backslash line continuations while rejecting real multi-command newlines', () => {
    const continued = 'git diff \\\n  --stat \\\n  src/main/index.ts';
    expect(isSimpleCommand(continued)).toBe(true);
    expect(suggestCommandPrefix(continued)).toBe('git diff');
    expect(commandMatchesPrefix(continued, 'git diff')).toBe(true);

    const twoCommands = 'git diff\nrm -rf /tmp/x';
    expect(isSimpleCommand(twoCommands)).toBe(false);
    expect(commandMatchesPrefix(twoCommands, 'git diff')).toBe(false);
  });

  it('authorizeToolCall rejects malformed multiline path args cleanly without opening a Folder Access dialog', async () => {
    const sendSpy = vi.fn();
    const mockWin = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: sendSpy },
    } as never;

    const auth = await authorizeToolCall({
      window: mockWin,
      requestId: 'req-multiline-path',
      toolName: 'bash',
      args: { command: 'echo hi', cwd: '/some/dir \\\n/another/line' },
      runMode: 'autoApproveAll',
      followsToggle: true,
      cwd: '/tmp/workspace',
    });

    expect(auth.allowed).toBe(false);
    expect(auth.outcome).toBe('blocked');
    expect(auth.message).toContain('single-line');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('StreamingToolExecutor defers approval-requiring read tools to the serial post-barrier queue instead of running mid-stream', async () => {
    const executed: string[] = [];
    const cwd = '/tmp/vibe-stream-gate-test';

    const executor = new StreamingToolExecutor({
      isParallelSafe: (name, tc) => {
        if (!isParallelSafeTool(name)) return false;
        const parsed = parseToolArguments(tc.function.arguments, name);
        if (!parsed.ok) return false;
        return !mightRequireInteractiveApproval({
          toolName: name,
          args: parsed.args,
          runMode: 'autoApproveAll',
          followsToggle: false,
          cwd,
        });
      },
      execute: async (tc) => {
        executed.push(tc.id);
        return {
          toolCallId: tc.id,
          normalizedId: tc.function.name,
          parsedArgs: (tc.function.arguments as Record<string, unknown>) ?? {},
          result: { success: true, output: 'ok' },
          denied: false,
          aborted: false,
          durationMs: 1,
          startedAt: Date.now(),
        };
      },
    });

    // Outside-jail read_file requires Folder Access approval -> must NOT pre-execute before finish()
    executor.enqueue({
      id: 'tc-outside',
      function: { name: 'read_file', arguments: { path: '/etc/hosts' } },
    });
    // Subsequent in-jail read_file must ALSO wait behind the barrier until finish()
    executor.enqueue({
      id: 'tc-after',
      function: { name: 'read_file', arguments: { path: 'local.ts' } },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(executed).toEqual([]);

    const results = await executor.finish();
    expect(results.map((r) => r.toolCallId)).toEqual(['tc-outside', 'tc-after']);
    expect(executed).toEqual(['tc-outside', 'tc-after']);
  });

  it('authorizeToolCall blocks bare filesystem root ("/") cleanly without opening a Folder Access dialog', async () => {
    const sendSpy = vi.fn();
    const mockWin = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: sendSpy },
    } as never;

    expect(
      mightRequireInteractiveApproval({
        toolName: 'list_dir',
        args: { path: '/' },
        runMode: 'autoApproveAll',
        followsToggle: true,
        cwd: '/tmp/workspace',
      }),
    ).toBe(false);

    const auth = await authorizeToolCall({
      window: mockWin,
      requestId: 'req-root-dir',
      toolName: 'list_dir',
      args: { path: '/' },
      runMode: 'autoApproveAll',
      followsToggle: true,
      cwd: '/tmp/workspace',
    });

    expect(auth.allowed).toBe(false);
    expect(auth.outcome).toBe('blocked');
    expect(auth.message).toContain('filesystem root');
    expect(auth.message).toContain('"."');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('waitForNoPendingApprovals blocks model turns while an approval modal is open and unblocks when resolved or aborted', async () => {
    const sent: Array<{ data?: { approvalId?: string } }> = [];
    const mockWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn((_ch: string, ev: { data?: { approvalId?: string } }) => sent.push(ev)),
      },
    } as never;

    const modalAbort = new AbortController();
    const pendingDecision = waitForApprovalDecision(
      mockWin,
      'req-barrier-test',
      { toolName: 'read_file', args: { path: '/etc/hosts' }, kind: 'path', path: '/etc/hosts', access: 'read' },
      { signal: modalAbort.signal, followsToggle: false },
    );

    expect(hasPendingApprovals()).toBe(true);

    let barrierCleared = false;
    const barrierPromise = waitForNoPendingApprovals().then(() => {
      barrierCleared = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(barrierCleared).toBe(false);

    // Aborting the modal settles the wait and immediately releases the barrier
    modalAbort.abort();
    const decision = await pendingDecision;
    expect(decision.outcome).toBe('aborted');
    await barrierPromise;
    expect(barrierCleared).toBe(true);
    expect(hasPendingApprovals()).toBe(false);
  });

  it('retires pending approval waits as no_window when the BrowserWindow closes so other runs are unblocked', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const mockWin = {
      isDestroyed: () => false,
      once: vi.fn((event: string, cb: () => void) => {
        if (!winListeners.has(event)) winListeners.set(event, new Set());
        winListeners.get(event)!.add(cb);
      }),
      removeListener: vi.fn((event: string, cb: () => void) => {
        winListeners.get(event)?.delete(cb);
      }),
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
      },
    } as never;

    const pendingDecision = waitForApprovalDecision(
      mockWin,
      'req-window-closed',
      { toolName: 'read_file', args: { path: '/etc/hosts' }, kind: 'path', path: '/etc/hosts', access: 'read' },
      { followsToggle: false },
    );

    expect(hasPendingApprovals()).toBe(true);

    let unblocked = false;
    const otherRun = waitForNoPendingApprovals().then(() => {
      unblocked = true;
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(unblocked).toBe(false);

    // Simulate BrowserWindow closing before the user answers the card
    for (const cb of [...(winListeners.get('closed') ?? [])]) cb();

    const decision = await pendingDecision;
    expect(decision.outcome).toBe('no_window');
    await otherRun;
    expect(unblocked).toBe(true);
    expect(hasPendingApprovals()).toBe(false);
  });
});

describe('Step default 200 & cross-endpoint compaction', () => {
  it('sets default maxIterations to 200 for primary interactive agents while keeping internal agents at 1', () => {
    for (const id of ['build', 'sisyphus', 'atlas', 'coder', 'security', 'plan', 'tutor', 'manus', 'claude-code', 'qwen-code'] as const) {
      expect(getAgent(id).maxIterations).toBe(200);
    }
    expect(getAgent('compaction').maxIterations).toBe(1);
    expect(getAgent('title').maxIterations).toBe(1);
  });

  it('clampProviderMessagesToBudget trims oldest non-system messages while preserving system prompt and compaction summary', () => {
    const msgs: ProviderMessage[] = [
      { role: 'system', content: 'Live system prompt' },
      { role: 'system', content: '[Conversation Summary] Key progress' },
      { role: 'user', content: 'old turn 1 ' + 'a'.repeat(8000) },
      { role: 'assistant', content: 'old reply 1 ' + 'b'.repeat(8000) },
      { role: 'user', content: 'latest user request' },
    ];

    const tokensAfter = clampProviderMessagesToBudget(msgs, 4000, 'hybrid', '[Test]');
    expect(tokensAfter).toBeLessThanOrEqual(Math.floor(4000 * 0.65));
    expect(msgs[0].content).toBe('Live system prompt');
    expect(msgs.some((m) => m.content.includes('[Conversation Summary] Key progress'))).toBe(true);
    expect(msgs[msgs.length - 1].content).toBe('latest user request');
  });

  it('ContextCompactor.forceCompact falls back to deterministic compaction when Layer 2 fails even below 90% usage', async () => {
    const failingProvider = {
      isConfigured: () => true,
      async *stream(): AsyncGenerator<ProviderStreamChunk> {
        yield { type: 'error', error: 'simulated 500 error' };
      },
    };
    const sm = SessionManager.inMemory();
    for (let i = 0; i < 6; i++) {
      sm.appendMessage({
        id: `fc-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Manual compact turn ${i} ` + 'data '.repeat(200),
        timestamp: i,
      });
    }
    const usageBefore = sm.getTokenUsage();
    expect(usageBefore).toBeLessThan(20_000); // Well below 90% of 50k

    const emit = vi.fn();
    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'llamacpp', modelName: 'unsloth/Qwen4-35B' })),
        getModel: vi.fn(() => ({ provider: 'llamacpp', contextLength: 50_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => failingProvider),
        getSettings: vi.fn(() => ({ compactionMode: 'hybrid' })),
      } as never,
      emit,
    });

    const res = await compactor.forceCompact('req-manual-compact', 50_000, new AbortController().signal, 'sisyphus');
    expect(res.compacted).toBe(true);
    expect(sm.getTokenUsage()).toBeLessThan(usageBefore);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'compaction', requestId: 'req-manual-compact' }));
  });

  it('HermesAgentEngine.forceCompact compacts orchestrator session and emits compaction event', async () => {
    const sent: unknown[] = [];
    const mockWin = {
      isDestroyed: () => false,
      webContents: { send: vi.fn((_ch: string, ev: unknown) => sent.push(ev)) },
    } as never;

    const sm = SessionManager.inMemory();
    for (let i = 0; i < 6; i++) {
      sm.appendMessage({
        id: `ha-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Hermes turn ${i} ` + 'x'.repeat(1200),
        timestamp: i,
      });
    }
    const usageBefore = sm.getTokenUsage();

    const engine = new HermesAgentEngine({
      window: mockWin,
      cwd: '/tmp/hermes-test',
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'llamacpp', modelName: 'unsloth/Qwen4-35B' })),
        getModel: vi.fn(() => ({ provider: 'llamacpp', contextLength: 32_768 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => ({ isConfigured: () => true })),
        getSettings: vi.fn(() => ({ compactionMode: 'deterministic' })),
      } as never,
    });

    await engine.forceCompact('req-hermes-compact', 32_768, new AbortController().signal, 'sisyphus');
    expect(sm.getTokenUsage()).toBeLessThan(usageBefore);
    expect(sent.some((e) => (e as { type?: string }).type === 'compaction')).toBe(true);
  });
});
