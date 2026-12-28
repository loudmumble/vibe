// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useOrchestratorStore } from './orchestratorStore';

describe('orchestratorStore — parallel slot state & safety toggles', () => {
  const originalElectronAPI = window.electronAPI;
  const mockOrchestratorSetAutoApprove = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockOrchestratorSetAutoApprove.mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        orchestratorSetAutoApprove: mockOrchestratorSetAutoApprove,
      },
    });
    useOrchestratorStore.getState().reset();
  });

  afterEach(() => {
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
  });

  it.each([false, true])('dispatches only one concurrent submission (Skydive=%s)', async (live) => {
    const prompt = vi.fn().mockResolvedValue({ success: true });
    window.electronAPI.orchestratorPrompt = prompt;
    useOrchestratorStore.setState({ activeEngine: 'pi', isRunning: false });
    const send = () => useOrchestratorStore.getState().sendMessage('hello', undefined, undefined,
      live ? { id: 'recording', speech: 'hello' } : undefined);
    expect(await Promise.all([send(), send()])).toEqual([true, false]);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0][9]?.skydive?.id).toBe(live ? 'recording' : undefined);
  });

  it('initializes parallel slot and audit/approval fields with safe defaults', () => {
    const state = useOrchestratorStore.getState();
    expect(state.selectedParallelSlotId).toBeNull();
    expect(state.parallelSlotPromptDraft).toBe('');
    expect(state.parallelSlotIsolatedWorktree).toBe(true);
    expect(state.parallelSlotEngine).toBe('pi');
    expect(state.autoApprove).toBe(false);
    expect(state.autoAuditEnabled).toBe(false);
  });

  it('transitions selectedParallelSlotId between slots and null', () => {
    const { setSelectedParallelSlotId } = useOrchestratorStore.getState();

    setSelectedParallelSlotId('slot-alpha');
    expect(useOrchestratorStore.getState().selectedParallelSlotId).toBe('slot-alpha');

    setSelectedParallelSlotId('slot-beta');
    expect(useOrchestratorStore.getState().selectedParallelSlotId).toBe('slot-beta');

    setSelectedParallelSlotId(null);
    expect(useOrchestratorStore.getState().selectedParallelSlotId).toBeNull();
  });

  it('updates parallelSlotPromptDraft, parallelSlotIsolatedWorktree, and parallelSlotEngine', () => {
    const store = useOrchestratorStore.getState();

    store.setParallelSlotPromptDraft('Refactor parser and add unit tests');
    store.setParallelSlotIsolatedWorktree(false);
    store.setParallelSlotEngine('mythos');

    let state = useOrchestratorStore.getState();
    expect(state.parallelSlotPromptDraft).toBe('Refactor parser and add unit tests');
    expect(state.parallelSlotIsolatedWorktree).toBe(false);
    expect(state.parallelSlotEngine).toBe('mythos');

    store.setParallelSlotEngine('legacy');
    store.setParallelSlotIsolatedWorktree(true);
    store.setParallelSlotPromptDraft('');

    state = useOrchestratorStore.getState();
    expect(state.parallelSlotEngine).toBe('legacy');
    expect(state.parallelSlotIsolatedWorktree).toBe(true);
    expect(state.parallelSlotPromptDraft).toBe('');
  });

  it('persists parallel slot UI state across unrelated store actions', () => {
    const store = useOrchestratorStore.getState();

    store.setSelectedParallelSlotId('slot-42');
    store.setParallelSlotPromptDraft('Keep this draft across mode switches');
    store.setParallelSlotIsolatedWorktree(false);
    store.setParallelSlotEngine('mythos');

    // Trigger unrelated UI and execution flag actions
    store.setPlanMode(true);
    store.setWebSearchEnabled(true);
    store.setAutoAuditEnabled(true);
    store.setAutoApprove(true);
    store.toggleSessionBrowser();
    store.setMaxIterOverride(40);

    const state = useOrchestratorStore.getState();
    expect(state.selectedParallelSlotId).toBe('slot-42');
    expect(state.parallelSlotPromptDraft).toBe('Keep this draft across mode switches');
    expect(state.parallelSlotIsolatedWorktree).toBe(false);
    expect(state.parallelSlotEngine).toBe('mythos');
    expect(state.planMode).toBe(true);
    expect(state.webSearchEnabled).toBe(true);
    expect(state.autoAuditEnabled).toBe(true);
    expect(state.autoApprove).toBe(true);
  });

  it('defaults maxIterations to 500 and supports 0=unlimited, >10000 values, and reset to null', () => {
    const store = useOrchestratorStore.getState();
    expect(store.maxIterations).toBe(500);
    expect(store.maxIterOverride).toBeNull();

    store.setMaxIterOverride(0);
    expect(useOrchestratorStore.getState().maxIterOverride).toBe(0);
    expect(useOrchestratorStore.getState().maxIterations).toBe(0);

    store.setMaxIterOverride(25000);
    expect(useOrchestratorStore.getState().maxIterOverride).toBe(25000);
    expect(useOrchestratorStore.getState().maxIterations).toBe(25000);

    // Positive fractions below 1 must stay finite (>= 1), never flip to unlimited (0)
    store.setMaxIterOverride(0.5);
    expect(useOrchestratorStore.getState().maxIterOverride).toBe(1);
    expect(useOrchestratorStore.getState().maxIterations).toBe(1);

    // Negative values reset to agent default (null), never flip to unlimited (0)
    store.setMaxIterOverride(-3);
    expect(useOrchestratorStore.getState().maxIterOverride).toBeNull();
    expect(useOrchestratorStore.getState().maxIterations).toBe(500);

    store.setMaxIterOverride(null);
    expect(useOrchestratorStore.getState().maxIterOverride).toBeNull();
    expect(useOrchestratorStore.getState().maxIterations).toBe(500);
  });

  it('resets parallel slot state and toggles back to defaults on reset()', () => {
    const store = useOrchestratorStore.getState();
    store.setSelectedParallelSlotId('slot-99');
    store.setParallelSlotPromptDraft('Draft text');
    store.setParallelSlotIsolatedWorktree(false);
    store.setParallelSlotEngine('legacy');
    store.setAutoApprove(true);
    store.setAutoAuditEnabled(true);

    store.reset();

    const state = useOrchestratorStore.getState();
    expect(state.selectedParallelSlotId).toBeNull();
    expect(state.parallelSlotPromptDraft).toBe('');
    expect(state.parallelSlotIsolatedWorktree).toBe(true);
    expect(state.parallelSlotEngine).toBe('pi');
    expect(state.autoApprove).toBe(false);
    expect(state.autoAuditEnabled).toBe(false);
  });

  it('setAutoApprove updates store state and forwards to electronAPI', () => {
    const { setAutoApprove } = useOrchestratorStore.getState();

    setAutoApprove(true);
    expect(useOrchestratorStore.getState().autoApprove).toBe(true);
    expect(mockOrchestratorSetAutoApprove).toHaveBeenCalledWith(true);

    setAutoApprove(false);
    expect(useOrchestratorStore.getState().autoApprove).toBe(false);
    expect(mockOrchestratorSetAutoApprove).toHaveBeenCalledWith(false);
    expect(mockOrchestratorSetAutoApprove).toHaveBeenCalledTimes(2);
  });

  it('setAutoApprove still updates store when IPC call throws', () => {
    mockOrchestratorSetAutoApprove.mockImplementation(() => {
      throw new Error('IPC unavailable');
    });

    expect(() => useOrchestratorStore.getState().setAutoApprove(true)).not.toThrow();
    expect(useOrchestratorStore.getState().autoApprove).toBe(true);
  });

  it('setAutoAuditEnabled toggles autoAuditEnabled without disturbing other flags', () => {
    const { setAutoAuditEnabled, setPlanMode } = useOrchestratorStore.getState();
    setPlanMode(true);

    setAutoAuditEnabled(true);
    expect(useOrchestratorStore.getState().autoAuditEnabled).toBe(true);
    expect(useOrchestratorStore.getState().planMode).toBe(true);

    setAutoAuditEnabled(false);
    expect(useOrchestratorStore.getState().autoAuditEnabled).toBe(false);
    expect(useOrchestratorStore.getState().planMode).toBe(true);
  });
});

describe('orchestratorStore — cached-token cost formula (D-12/D-13) & approval queue (D-41)', () => {
  const originalElectronAPI = window.electronAPI;
  const mockApprovalResponse = vi.fn();
  const mockSessionCtx = vi.fn();
  const mockUndoTurns = vi.fn();
  const mockPrompt = vi.fn();
  const mockLoadSession = vi.fn();
  const mockSessions = vi.fn();
  const mockAgents = vi.fn();
  const mockCustomPersonas = vi.fn();
  const mockAddCustomPersona = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockSessionCtx.mockResolvedValue({ success: false });
    mockUndoTurns.mockResolvedValue({ success: false });
    mockPrompt.mockResolvedValue({ success: true });
    mockLoadSession.mockResolvedValue({ success: true, cwd: '/workspace/b' });
    mockSessions.mockResolvedValue({ success: true, sessions: [] });
    mockAgents.mockResolvedValue({ success: true, agents: [{ id: 'custom-1', name: 'Custom', description: '', mode: 'primary', tools: [], maxIterations: 10 }] });
    mockCustomPersonas.mockResolvedValue({ success: true, personas: [] });
    mockAddCustomPersona.mockResolvedValue({ success: true });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        orchestratorApprovalResponse: mockApprovalResponse,
        orchestratorSessionCtx: mockSessionCtx,
        orchestratorUndoTurns: mockUndoTurns,
        orchestratorPrompt: mockPrompt,
        orchestratorLoadSession: mockLoadSession,
        orchestratorNewSession: vi.fn().mockResolvedValue({ success: true, sessionId: 'sess-new', cwd: '/workspace/c', tasks: [] }),
        orchestratorSessions: mockSessions,
        orchestratorAgents: mockAgents,
        orchestratorCustomPersonas: mockCustomPersonas,
        orchestratorAddCustomPersona: mockAddCustomPersona,
      },
    });
    useOrchestratorStore.getState().reset();
  });

  afterEach(() => {
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
  });

  it('subtracts cacheRead + cacheWrite from promptTokens so cached tokens are not double-billed', () => {
    useOrchestratorStore.setState({
      isRunning: true,
      currentRequestId: 'req-1',
      pendingModel: 'claude-sonnet-4-5',
      sessionCostUsd: 0,
      sessionCacheSavingsUsd: 0,
      sessionCacheReadTokens: 0,
    });

    // Sonnet rates: inp=$3/M, out=$15/M, cr=$0.30/M, cw=$3.75/M
    // promptTokens=100_000 includes cacheRead=90_000 and cacheWrite=5_000 => uncachedPrompt=5_000
    useOrchestratorStore.getState().handleStreamEvent({
      type: 'done',
      requestId: 'req-1',
      usage: {
        promptTokens: 100_000,
        completionTokens: 1_000,
        totalTokens: 101_000,
        cacheReadTokens: 90_000,
        cacheCreationTokens: 5_000,
      },
    } as any);

    const expectedCost =
      (5_000 / 1e6) * 3 +
      (1_000 / 1e6) * 15 +
      (90_000 / 1e6) * 0.3 +
      (5_000 / 1e6) * 3.75;
    const expectedSavings = (90_000 / 1e6) * (3 - 0.3);

    const s = useOrchestratorStore.getState();
    expect(s.sessionCostUsd).toBeCloseTo(expectedCost, 8);
    expect(s.sessionCacheSavingsUsd).toBeCloseTo(expectedSavings, 8);
    expect(s.sessionCacheReadTokens).toBe(90_000);
  });

  it('clamps uncached prompt tokens at 0 when cacheRead + cacheWrite exceeds promptTokens', () => {
    useOrchestratorStore.setState({
      isRunning: true,
      currentRequestId: 'req-2',
      pendingModel: 'claude-sonnet-4-5',
      sessionCostUsd: 0,
    });

    useOrchestratorStore.getState().handleStreamEvent({
      type: 'done',
      requestId: 'req-2',
      usage: {
        promptTokens: 1_000,
        completionTokens: 0,
        totalTokens: 1_000,
        cacheReadTokens: 5_000,
        cacheCreationTokens: 0,
      },
    } as any);

    // Only cacheRead should be billed (uncachedPrompt clamped at 0)
    expect(useOrchestratorStore.getState().sessionCostUsd).toBeCloseTo((5_000 / 1e6) * 0.3, 8);
  });

  it('queues concurrent approval_request events, responds via IPC, and removes cancelled approvals', () => {
    const store = useOrchestratorStore.getState();

    store.handleStreamEvent({
      type: 'custom',
      requestId: 'req-1',
      data: {
        subType: 'approval_request',
        approvalId: 'appr-1',
        toolName: 'bash',
        args: { command: 'rm -rf tmp' },
        kind: 'tool',
        supportsScopes: true,
        options: [{ id: 'opt1', label: 'Allow bash' }],
      },
    } as any);

    store.handleStreamEvent({
      type: 'custom',
      requestId: 'req-1',
      data: {
        subType: 'approval_request',
        approvalId: 'appr-2',
        toolName: 'write_file',
        args: { path: '/etc/hosts' },
        kind: 'path',
        path: '/etc/hosts',
        access: 'write',
      },
    } as any);

    expect(useOrchestratorStore.getState().pendingApprovals).toHaveLength(2);
    expect(useOrchestratorStore.getState().pendingApprovals.map(a => a.approvalId)).toEqual(['appr-1', 'appr-2']);

    useOrchestratorStore.getState().respondApproval('appr-1', true, 'once', 'opt1');
    expect(mockApprovalResponse).toHaveBeenCalledWith('appr-1', true, 'once', 'opt1');
    expect(useOrchestratorStore.getState().pendingApprovals.map(a => a.approvalId)).toEqual(['appr-2']);

    useOrchestratorStore.getState().handleStreamEvent({
      type: 'custom',
      requestId: 'req-1',
      data: { subType: 'approval_cancelled', approvalId: 'appr-2' },
    } as any);
    expect(useOrchestratorStore.getState().pendingApprovals).toHaveLength(0);
  });

  it('preserves active pendingApprovals cards across loadSession and newSession so folder approvals stay answerable', async () => {
    const store = useOrchestratorStore.getState();
    store.handleStreamEvent({
      type: 'custom',
      requestId: 'req-folder',
      data: {
        subType: 'approval_request',
        approvalId: 'appr-folder-1',
        toolName: 'read_file',
        args: { path: '/etc/hosts' },
        kind: 'path',
        path: '/etc/hosts',
        access: 'read',
      },
    } as any);
    expect(useOrchestratorStore.getState().pendingApprovals.map(a => a.approvalId)).toEqual(['appr-folder-1']);

    await useOrchestratorStore.getState().loadSession('sess-other');
    expect(useOrchestratorStore.getState().activeSessionId).toBe('sess-other');
    expect(useOrchestratorStore.getState().pendingApprovals.map(a => a.approvalId)).toEqual(['appr-folder-1']);

    await useOrchestratorStore.getState().newSession();
    expect(useOrchestratorStore.getState().activeSessionId).toBe('sess-new');
    expect(useOrchestratorStore.getState().pendingApprovals.map(a => a.approvalId)).toEqual(['appr-folder-1']);
  });

  it('stores read/write throughput telemetry, ignores foreign requests, and resets on session switch', async () => {
    useOrchestratorStore.setState({ isRunning: true, currentRequestId: 'req-main', throughput: null });

    useOrchestratorStore.getState().handleStreamEvent({
      type: 'custom',
      requestId: 'req-foreign',
      data: {
        subType: 'throughput',
        readTokensPerSecond: 999,
        writeTokensPerSecond: 99,
        source: 'server',
      },
    } as any);
    expect(useOrchestratorStore.getState().throughput).toBeNull();

    useOrchestratorStore.getState().handleStreamEvent({
      type: 'custom',
      requestId: 'req-main',
      data: {
        subType: 'throughput',
        readTokensPerSecond: 412.5,
        writeTokensPerSecond: 48.2,
        source: 'server',
        promptTokens: 8192,
        completionTokens: 256,
        cacheReadTokens: 4096,
        model: 'unsloth/Qwen4-35B',
      },
    } as any);

    expect(useOrchestratorStore.getState().throughput).toMatchObject({
      readTokensPerSecond: 412.5,
      writeTokensPerSecond: 48.2,
      source: 'server',
      promptTokens: 8192,
      completionTokens: 256,
      cacheReadTokens: 4096,
      model: 'unsloth/Qwen4-35B',
    });

    await useOrchestratorStore.getState().loadSession('sess-other');
    expect(useOrchestratorStore.getState().throughput).toBeNull();
  });

  it('filters foreign requestId stream events and preserves <ask_user> question on reply', async () => {
    useOrchestratorStore.setState({
      isRunning: true,
      currentRequestId: 'parent-1',
      streamingText: 'parent',
      toolCalls: [],
      messages: [],
    });

    // Sub-agent text/tool/error events with different requestId must be ignored
    useOrchestratorStore.getState().handleStreamEvent({ type: 'text', requestId: 'sub-1', delta: 'noise' });
    useOrchestratorStore.getState().handleStreamEvent({
      type: 'tool_call_start',
      requestId: 'sub-1',
      toolCall: { id: 'tc-sub', toolId: 'read_file', input: {}, state: 'running', collapsed: false },
    });
    useOrchestratorStore.getState().handleStreamEvent({ type: 'error', requestId: 'sub-1', error: 'sub error' });

    expect(useOrchestratorStore.getState().streamingText).toBe('parent');
    expect(useOrchestratorStore.getState().toolCalls).toHaveLength(0);
    expect(useOrchestratorStore.getState().messages).toHaveLength(0);

    // Simulate <ask_user> message followed by user reply via sendMessage
    useOrchestratorStore.setState({
      isRunning: false,
      currentRequestId: null,
      messages: [{ id: 'ask-1', role: 'assistant', content: 'Which database?', awaitingUser: true, timestamp: 1 }],
    });

    await useOrchestratorStore.getState().sendMessage('PostgreSQL');
    const msgs = useOrchestratorStore.getState().messages;
    expect(msgs.find(m => m.id === 'ask-1')?.content).toBe('Which database?');
    expect(msgs.find(m => m.id === 'ask-1')?.awaitingUser).toBe(false);
    expect(msgs[msgs.length - 1].content).toBe('PostgreSQL');
  });

  it('resets session metrics/citations/audit report on loadSession and refreshes agents on custom persona add', async () => {
    useOrchestratorStore.setState({
      initialized: true,
      sessionCostUsd: 1.25,
      sessionCacheSavingsUsd: 0.5,
      sessionCacheReadTokens: 5000,
      sessionCitations: [{ title: 'Docs', url: 'https://example.com' }],
      latestAuditReport: { status: 'clean' } as any,
    });

    await useOrchestratorStore.getState().loadSession('sess-2');
    const s = useOrchestratorStore.getState();
    expect(s.sessionCostUsd).toBe(0);
    expect(s.sessionCacheSavingsUsd).toBe(0);
    expect(s.sessionCacheReadTokens).toBe(0);
    expect(s.sessionCitations).toEqual([]);
    expect(s.latestAuditReport).toBeNull();

    const addRes = await useOrchestratorStore.getState().addCustomPersona({ id: 'custom-1', name: 'Custom' } as any);
    expect(addRes.success).toBe(true);
    expect(mockAgents).toHaveBeenCalledTimes(1);
    expect(useOrchestratorStore.getState().agents.map(a => a.id)).toEqual(['custom-1']);
  });

  it('syncs availableModels, defaultModel, and agentModelOverrides on loadProviderModels and models_refreshed', async () => {
    const prevModels = (window.electronAPI as any).orchestratorModels;
    const prevState = (window.electronAPI as any).orchestratorState;
    try {
      (window.electronAPI as any).orchestratorModels = vi.fn().mockResolvedValue({
        success: true,
        models: [
          {
            id: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL',
            displayName: 'Qwen4-35B',
            provider: 'llamacpp',
            supportsTools: true,
            supportsThinking: true,
            contextLength: 65792,
            family: 'qwen4',
            isFree: true,
            metadata: {},
          },
        ],
        assignments: [
          { agentId: 'sisyphus', provider: 'llamacpp', modelName: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL', reason: 'User default model' },
        ],
      });
      (window.electronAPI as any).orchestratorState = vi.fn().mockResolvedValue({
        success: true,
        state: {
          defaultProvider: 'llamacpp',
          defaultModel: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL',
          agentModelOverrides: {},
          contextLimit: 65792,
        },
      });

      useOrchestratorStore.setState({
        defaultProvider: 'llamacpp',
        defaultModel: 'unsloth/Qwen3.8-27B-GGUF',
        agentModelOverrides: { sisyphus: { provider: 'llamacpp', model: 'unsloth/Qwen3.8-27B-GGUF' } },
        availableModels: [],
        modelAssignments: [{ agentId: 'sisyphus', provider: 'llamacpp', modelName: 'unsloth/Qwen3.8-27B-GGUF', reason: 'stale' }],
      });

      useOrchestratorStore.getState().handleStreamEvent({
        type: 'custom',
        requestId: 'system',
        data: { subType: 'models_refreshed' },
      } as any);

      // Flush microtasks for async loadProviderModels()
      await new Promise((r) => setTimeout(r, 20));

      const s = useOrchestratorStore.getState();
      expect(s.defaultModel).toBe('unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL');
      expect(s.agentModelOverrides).toEqual({});
      expect(s.modelAssignments[0]?.modelName).toBe('unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL');
      expect(s.availableModels.map((m) => m.name)).toEqual(['unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL']);
      expect(s.availableModels[0]?.capabilities.family).toBe('qwen4');
      expect(s.contextLimit).toBe(65792);
    } finally {
      (window.electronAPI as any).orchestratorModels = prevModels;
      (window.electronAPI as any).orchestratorState = prevState;
    }
  });

  it('tracks live tool calls from tool_calls and both flat and nested tool_call_start events, pruning completed calls after sync', async () => {
    const store = useOrchestratorStore.getState();
    useOrchestratorStore.setState({ currentRequestId: 'req-tools-1', isRunning: true });

    // 1. CLI engines (claude_code, qwen_code, hermes_agent) emit `tool_calls`
    store.handleStreamEvent({
      type: 'tool_calls',
      requestId: 'req-tools-1',
      toolCalls: [{ id: 'cli-tc-1', function: { name: 'bash', arguments: { command: 'ls -la' } } }],
    });
    expect(useOrchestratorStore.getState().toolCalls).toHaveLength(1);
    expect(useOrchestratorStore.getState().toolCalls[0]).toMatchObject({
      id: 'cli-tc-1',
      toolId: 'bash',
      input: { command: 'ls -la' },
      state: 'running',
    });

    // 2. Flat tool_call_start (backward compat with engines omitting nested toolCall)
    store.handleStreamEvent({
      type: 'tool_call_start',
      requestId: 'req-tools-1',
      toolCallId: 'flat-tc-2',
      toolId: 'read_file',
      input: { path: 'README.md' },
    });
    expect(useOrchestratorStore.getState().toolCalls).toHaveLength(2);
    expect(useOrchestratorStore.getState().toolCalls[1]).toMatchObject({
      id: 'flat-tc-2',
      toolId: 'read_file',
      input: { path: 'README.md' },
      state: 'running',
    });

    // 3. Nested tool_call_start matching an existing id updates in place without duplicating
    store.handleStreamEvent({
      type: 'tool_call_start',
      requestId: 'req-tools-1',
      toolCallId: 'cli-tc-1',
      toolId: 'bash',
      toolCall: { id: 'cli-tc-1', toolId: 'bash', input: { command: 'ls -la' }, state: 'running', startedAt: Date.now() },
    });
    expect(useOrchestratorStore.getState().toolCalls).toHaveLength(2);

    // 4. Complete cli-tc-1, then sync backend session context containing cli-tc-1 -> completed card pruned, running card retained
    store.handleStreamEvent({
      type: 'tool_call_end',
      requestId: 'req-tools-1',
      toolCallId: 'cli-tc-1',
      result: { output: 'total 4\n' },
    });
    expect(useOrchestratorStore.getState().toolCalls[0].state).toBe('completed');

    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockResolvedValue({
      success: true,
      context: {
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'cli-tc-1', function: { name: 'bash', arguments: { command: 'ls -la' } } }],
            timestamp: Date.now(),
          },
          { id: 't1', role: 'tool', toolName: 'bash', content: 'total 4\n', timestamp: Date.now() },
        ],
      },
    });
    try {
      await useOrchestratorStore.getState().loadSessionContext();
      const remaining = useOrchestratorStore.getState().toolCalls;
      expect(remaining.map((tc) => tc.id)).toEqual(['flat-tc-2']);
    } finally {
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
    }
  });

  it('clears completed iteration stream synchronously at iteration boundary while retaining tokens arriving for the new iteration', async () => {
    const store = useOrchestratorStore.getState();
    useOrchestratorStore.setState({
      currentRequestId: 'req-iter-1',
      isRunning: true,
      streamingText: 'Iteration 1 visible output',
      streamingThoughts: 'Iteration 1 thoughts',
    });

    let resolveCtx!: (val: unknown) => void;
    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveCtx = resolve; }),
    );

    try {
      // Transition to iteration 2: must synchronously clear iteration 1's stream
      store.handleStreamEvent({
        type: 'iteration',
        requestId: 'req-iter-1',
        current: 2,
        max: 10,
      });

      expect(useOrchestratorStore.getState().streamingText).toBe('');
      expect(useOrchestratorStore.getState().streamingThoughts).toBe('');

      // Token arrives for iteration 2 BEFORE loadSessionContext resolves (buffered in rAF queue)
      store.handleStreamEvent({
        type: 'text',
        requestId: 'req-iter-1',
        delta: 'Iteration 2 token',
      });

      // Now loadSessionContext resolves with persisted iteration 1 assistant message
      resolveCtx({
        success: true,
        context: {
          messages: [
            { id: 'iter1-a', role: 'assistant', content: 'Iteration 1 visible output', timestamp: Date.now() },
          ],
        },
      });
      await new Promise((r) => setTimeout(r, 30));

      // Persisted iteration 1 message is loaded AND iteration 2's live token is preserved without iteration 1 text
      expect(useOrchestratorStore.getState().messages.some((m) => m.id === 'iter1-a')).toBe(true);
      expect(useOrchestratorStore.getState().streamingText).toBe('Iteration 2 token');
    } finally {
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
    }
  });

  it('rolls back optimistic user message without error spam when sendMessage gets busy rejection under quietOnBusy', async () => {
    const prevPrompt = (window.electronAPI as any).orchestratorPrompt;
    (window.electronAPI as any).orchestratorPrompt = vi.fn().mockResolvedValue({
      success: false,
      busy: true,
      error: 'Agent loop already running',
    });
    useOrchestratorStore.setState({ isRunning: false, messages: [], lastSendWasBusy: false });
    try {
      const ok = await useOrchestratorStore.getState().sendMessage('/plan check auth', undefined, undefined, undefined, { quietOnBusy: true });
      expect(ok).toBe(false);
      const s = useOrchestratorStore.getState();
      expect(s.isRunning).toBe(false);
      expect(s.lastSendWasBusy).toBe(true);
      expect(s.messages).toHaveLength(0);
    } finally {
      (window.electronAPI as any).orchestratorPrompt = prevPrompt;
    }
  });

  it('binds pendingMessages to the originating session and clears them when switching sessions', async () => {
    const prevLoad = (window.electronAPI as any).orchestratorLoadSession;
    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    (window.electronAPI as any).orchestratorLoadSession = vi.fn().mockResolvedValue({ success: true, cwd: '/repo' });
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockResolvedValue({ success: true, context: { messages: [] } });
    try {
      useOrchestratorStore.setState({ activeSessionId: 'sess-A', pendingMessages: [], pendingMessagesSessionId: null });
      useOrchestratorStore.getState().enqueuePendingMessage('/plan inspect A');
      expect(useOrchestratorStore.getState().pendingMessagesSessionId).toBe('sess-A');
      expect(useOrchestratorStore.getState().pendingMessages).toEqual(['/plan inspect A']);

      await useOrchestratorStore.getState().loadSession('sess-B');
      expect(useOrchestratorStore.getState().activeSessionId).toBe('sess-B');
      expect(useOrchestratorStore.getState().pendingMessages).toEqual([]);
      expect(useOrchestratorStore.getState().pendingMessagesSessionId).toBeNull();
    } finally {
      (window.electronAPI as any).orchestratorLoadSession = prevLoad;
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
    }
  });

  it('keeps ordinary follow-ups and protected /plan drafts separated on abort instead of merging them', async () => {
    const prevClear = (window.electronAPI as any).orchestratorClearQueuedMessages;
    const prevAbort = (window.electronAPI as any).orchestratorAbort;
    (window.electronAPI as any).orchestratorClearQueuedMessages = vi.fn().mockResolvedValue({ success: true });
    (window.electronAPI as any).orchestratorAbort = vi.fn().mockResolvedValue({ success: true });
    try {
      useOrchestratorStore.setState({
        isRunning: false,
        activeSessionId: 'sess-1',
        pendingMessages: ['also add logs', '/plan refactor auth'],
        pendingMessagesSessionId: 'sess-1',
        restoredInputDraft: null,
        restoredDraftQueue: [],
      });
      await useOrchestratorStore.getState().abort();
      const s = useOrchestratorStore.getState();
      expect(s.pendingMessages).toEqual([]);
      expect(s.restoredInputDraft).toBe('also add logs');
      expect(s.restoredDraftQueue).toEqual(['/plan refactor auth']);
    } finally {
      (window.electronAPI as any).orchestratorClearQueuedMessages = prevClear;
      (window.electronAPI as any).orchestratorAbort = prevAbort;
    }
  });

  it('separates ordinary follow-ups from aliased built-in /plan prompts on abort and preserves drafts per session', async () => {
    const prevClear = (window.electronAPI as any).orchestratorClearQueuedMessages;
    const prevAbort = (window.electronAPI as any).orchestratorAbort;
    const prevLoad = (window.electronAPI as any).orchestratorLoadSession;
    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    (window.electronAPI as any).orchestratorClearQueuedMessages = vi.fn().mockResolvedValue({ success: true });
    (window.electronAPI as any).orchestratorAbort = vi.fn().mockResolvedValue({ success: true });
    (window.electronAPI as any).orchestratorLoadSession = vi.fn().mockResolvedValue({ success: true, cwd: '/repo' });
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockResolvedValue({ success: true, context: { messages: [] } });
    try {
      useOrchestratorStore.setState({
        isRunning: false,
        activeSessionId: 'sess-1',
        availableTemplates: [
          { name: 'plan', description: 'Built-in plan', source: 'builtin', category: 'design', aliases: ['p'] },
        ],
        loadedSkills: [],
        pendingMessages: ['ordinary follow-up', '/p inspect auth'],
        pendingMessagesSessionId: 'sess-1',
        restoredInputDraft: null,
        restoredDraftQueue: [],
        restoredDraftQueuesBySession: {},
      });
      await useOrchestratorStore.getState().abort();
      expect(useOrchestratorStore.getState().restoredInputDraft).toBe('ordinary follow-up');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual(['/p inspect auth']);

      // Switching away hides sess-1 drafts; returning to sess-1 restores them
      await useOrchestratorStore.getState().loadSession('sess-2');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual([]);
      await useOrchestratorStore.getState().loadSession('sess-1');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual(['/p inspect auth']);
    } finally {
      (window.electronAPI as any).orchestratorClearQueuedMessages = prevClear;
      (window.electronAPI as any).orchestratorAbort = prevAbort;
      (window.electronAPI as any).orchestratorLoadSession = prevLoad;
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
    }
  });

  it('forwards expectedSessionId and rolls back silently on sessionMismatch without setting lastSendWasBusy', async () => {
    const prevPrompt = (window.electronAPI as any).orchestratorPrompt;
    const promptMock = vi.fn().mockResolvedValue({
      success: false,
      sessionMismatch: true,
      error: 'Active session changed before prompt was accepted',
    });
    (window.electronAPI as any).orchestratorPrompt = promptMock;
    useOrchestratorStore.setState({ isRunning: false, messages: [], lastSendWasBusy: false });
    try {
      const genBefore = useOrchestratorStore.getState().pendingMessagesGeneration;
      useOrchestratorStore.getState().clearPendingMessages();
      expect(useOrchestratorStore.getState().pendingMessagesGeneration).toBe(genBefore + 1);

      const ok = await useOrchestratorStore.getState().sendMessage(
        '/plan stale session',
        undefined,
        undefined,
        undefined,
        { quietOnBusy: true, expectedSessionId: 'sess-old' },
      );
      expect(ok).toBe(false);
      expect(promptMock.mock.calls[0][9]?.expectedSessionId).toBe('sess-old');
      const s = useOrchestratorStore.getState();
      expect(s.isRunning).toBe(false);
      expect(s.lastSendWasBusy).toBe(false);
      expect(s.lastSendWasSessionMismatch).toBe(true);
      expect(s.messages).toHaveLength(0);
    } finally {
      (window.electronAPI as any).orchestratorPrompt = prevPrompt;
    }
  });

  it('preserves undelivered pending prompts and session-mismatch drafts per session across loadSession and setCwd', async () => {
    const prevLoad = (window.electronAPI as any).orchestratorLoadSession;
    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    const prevSetCwd = (window.electronAPI as any).orchestratorSetCwd;
    (window.electronAPI as any).orchestratorLoadSession = vi.fn().mockResolvedValue({ success: true, cwd: '/repo-a' });
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockResolvedValue({ success: true, context: { messages: [] } });
    (window.electronAPI as any).orchestratorSetCwd = vi.fn().mockResolvedValue({
      success: true,
      cwd: '/repo-b',
      sessionId: 'sess-B',
      templates: [{ name: 'plan', description: 'Built-in plan', source: 'builtin', category: 'design' }],
      skills: [],
    });
    try {
      useOrchestratorStore.setState({
        activeSessionId: 'sess-A',
        cwd: '/repo-a',
        availableTemplates: [{ name: 'plan', description: 'Custom plan', source: 'project', category: 'custom' }],
        pendingMessages: ['/plan inspect A'],
        pendingMessagesSessionId: 'sess-A',
        restoredDraftQueue: [],
        restoredDraftQueuesBySession: {},
      });
      // Active-session pushRestoredDraftForSession appends to visible restoredDraftQueue
      useOrchestratorStore.getState().pushRestoredDraftForSession('/plan shifted A', 'sess-A');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual(['/plan shifted A']);

      // Reloading the SAME active session adopts undelivered pendingMessages instead of dropping them
      await useOrchestratorStore.getState().loadSession('sess-A');
      expect(useOrchestratorStore.getState().pendingMessages).toEqual([]);
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual([
        '/plan shifted A',
        '/plan inspect A',
      ]);

      // Switch workspace via setCwd -> isolates drafts to sess-A and refreshes templates atomically
      await useOrchestratorStore.getState().setCwd('/repo-b');
      expect(useOrchestratorStore.getState().activeSessionId).toBe('sess-B');
      expect(useOrchestratorStore.getState().pendingMessages).toEqual([]);
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual([]);
      expect(useOrchestratorStore.getState().availableTemplates[0]?.source).toBe('builtin');

      // Inactive-session pushRestoredDraftForSession stores under saved map without leaking into active sess-B
      useOrchestratorStore.getState().pushRestoredDraftForSession('/plan late A', 'sess-A');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual([]);

      // Returning to sess-A recovers all preserved drafts
      await useOrchestratorStore.getState().loadSession('sess-A');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual([
        '/plan shifted A',
        '/plan inspect A',
        '/plan late A',
      ]);
    } finally {
      (window.electronAPI as any).orchestratorLoadSession = prevLoad;
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
      (window.electronAPI as any).orchestratorSetCwd = prevSetCwd;
    }
  });

  it('refreshes templates on loadSession so Stop classifies built-in /plan correctly after leaving a custom-plan workspace', async () => {
    const prevLoad = (window.electronAPI as any).orchestratorLoadSession;
    const prevCtx = (window.electronAPI as any).orchestratorSessionCtx;
    const prevClear = (window.electronAPI as any).orchestratorClearQueuedMessages;
    const prevAbort = (window.electronAPI as any).orchestratorAbort;
    (window.electronAPI as any).orchestratorLoadSession = vi.fn().mockResolvedValue({
      success: true,
      cwd: '/repo-builtin',
      templates: [{ name: 'plan', description: 'Built-in plan', source: 'builtin', category: 'design' }],
      skills: [],
    });
    (window.electronAPI as any).orchestratorSessionCtx = vi.fn().mockResolvedValue({ success: true, context: { messages: [] } });
    (window.electronAPI as any).orchestratorClearQueuedMessages = vi.fn().mockResolvedValue({ success: true });
    (window.electronAPI as any).orchestratorAbort = vi.fn().mockResolvedValue({ success: true });
    try {
      // Start in a workspace with a custom project `plan` template
      useOrchestratorStore.setState({
        activeSessionId: 'sess-custom',
        availableTemplates: [{ name: 'plan', description: 'Custom', source: 'project', category: 'custom' }],
        loadedSkills: [],
      });
      // Switch to a workspace using built-in `/plan`
      await useOrchestratorStore.getState().loadSession('sess-builtin');
      expect(useOrchestratorStore.getState().availableTemplates[0]?.source).toBe('builtin');

      useOrchestratorStore.setState({
        pendingMessages: ['ordinary follow-up', '/plan read-only audit'],
        pendingMessagesSessionId: 'sess-builtin',
        restoredInputDraft: null,
        restoredDraftQueue: [],
      });
      await useOrchestratorStore.getState().abort();
      expect(useOrchestratorStore.getState().restoredInputDraft).toBe('ordinary follow-up');
      expect(useOrchestratorStore.getState().restoredDraftQueue).toEqual(['/plan read-only audit']);
    } finally {
      (window.electronAPI as any).orchestratorLoadSession = prevLoad;
      (window.electronAPI as any).orchestratorSessionCtx = prevCtx;
      (window.electronAPI as any).orchestratorClearQueuedMessages = prevClear;
      (window.electronAPI as any).orchestratorAbort = prevAbort;
    }
  });

  it('updates activeSessionId to the replacement session ID after clearSessions', async () => {
    const prevClear = (window.electronAPI as any).orchestratorClearSessions;
    const prevSessions = (window.electronAPI as any).orchestratorSessions;
    (window.electronAPI as any).orchestratorClearSessions = vi.fn().mockResolvedValue({
      success: true,
      sessionId: 'sess-fresh-99',
    });
    (window.electronAPI as any).orchestratorSessions = vi.fn().mockResolvedValue({ success: true, sessions: [] });
    try {
      useOrchestratorStore.setState({ activeSessionId: 'sess-old-1' });
      await useOrchestratorStore.getState().clearSessions();
      expect(useOrchestratorStore.getState().activeSessionId).toBe('sess-fresh-99');
    } finally {
      (window.electronAPI as any).orchestratorClearSessions = prevClear;
      (window.electronAPI as any).orchestratorSessions = prevSessions;
    }
  });
});



