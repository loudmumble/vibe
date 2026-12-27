// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ArenaCheckpointBar } from './ArenaCheckpointBar';
import { useOrchestratorStore, type AuditSummaryView } from '../../stores/orchestratorStore';

type SlotStreamHandler = (event: { slotId: string; type: string; [key: string]: unknown }) => void;

const makeAuditReport = (): AuditSummaryView => ({
  status: 'remediated',
  authorProvider: 'anthropic',
  authorModel: 'claude-sonnet-4-5',
  auditorProvider: 'openai',
  auditorModel: 'gpt-5',
  isDistinctModel: true,
  rounds: [
    {
      round: 1,
      auditorProvider: 'openai',
      auditorModel: 'gpt-5',
      findings: [
        {
          id: 'F-01',
          severity: 'high',
          category: 'security',
          file: 'src/auth.ts',
          lineStart: 42,
          title: 'Unvalidated redirect URL',
          description: 'Redirect target should be validated against an allowlist.',
          confidence: 0.95,
        },
      ],
      actionableFindings: [],
      dispositions: [
        {
          findingId: 'F-01',
          disposition: 'FIX',
          rationale: 'Added origin allowlist check.',
          resolvedInRound: 1,
        },
      ],
      durationMs: 320,
    },
  ],
  totals: {
    findings: 1,
    fixed: 1,
    overridden: 0,
    deferred: 0,
    unresolved: 0,
  },
  totalDurationMs: 320,
  totalCostUsd: 0.012,
});

describe('ArenaCheckpointBar', () => {
  const originalElectronAPI = window.electronAPI;
  const originalClipboard = navigator.clipboard;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let streamHandler: SlotStreamHandler | null = null;
  let unsubMock: ReturnType<typeof vi.fn>;
  let writeTextMock: ReturnType<typeof vi.fn>;
  let createObjectURLMock: ReturnType<typeof vi.fn>;
  let revokeObjectURLMock: ReturnType<typeof vi.fn>;

  let mockApi: {
    arenaCreate: ReturnType<typeof vi.fn>;
    arenaDiffs: ReturnType<typeof vi.fn>;
    arenaApplyWinner: ReturnType<typeof vi.fn>;
    arenaCleanup: ReturnType<typeof vi.fn>;
    sessionsCreateSlot: ReturnType<typeof vi.fn>;
    sessionsPromptSlot: ReturnType<typeof vi.fn>;
    sessionsCloseSlot: ReturnType<typeof vi.fn>;
    onOrchestratorSlotStream: ReturnType<typeof vi.fn>;
    checkpointList: ReturnType<typeof vi.fn>;
    auditorExportSarif: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useOrchestratorStore.getState().reset();
    streamHandler = null;
    unsubMock = vi.fn();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    createObjectURLMock = vi.fn().mockReturnValue('blob:mock-sarif-url');
    revokeObjectURLMock = vi.fn();

    mockApi = {
      arenaCreate: vi.fn().mockResolvedValue({
        id: 'arena-1',
        repoCwd: '/repo',
        baseCommit: 'abcdef1234567890',
        createdAt: Date.now(),
        contenders: [
          {
            id: 'a-pi',
            label: 'A · Pi Engine',
            engine: 'pi',
            worktreePath: '/repo/.arena/a-pi',
            status: 'ready',
          },
          {
            id: 'b-mythos',
            label: 'B · Mythos Engine',
            engine: 'mythos',
            worktreePath: '/repo/.arena/b-mythos',
            status: 'ready',
          },
        ],
      }),
      arenaDiffs: vi.fn().mockResolvedValue([
        {
          id: 'a-pi',
          label: 'A · Pi Engine',
          engine: 'pi',
          worktreePath: '/repo/.arena/a-pi',
          changedFiles: ['src/app.ts'],
          diff: '+// pi change',
        },
        {
          id: 'b-mythos',
          label: 'B · Mythos Engine',
          engine: 'mythos',
          worktreePath: '/repo/.arena/b-mythos',
          changedFiles: ['src/app.ts'],
          diff: '+// mythos change',
        },
      ]),
      arenaApplyWinner: vi.fn().mockResolvedValue({ success: true }),
      arenaCleanup: vi.fn().mockResolvedValue({ success: true }),
      sessionsCreateSlot: vi
        .fn()
        .mockResolvedValueOnce({ success: true, slot: { slotId: 'slot-a' } })
        .mockResolvedValueOnce({ success: true, slot: { slotId: 'slot-b' } }),
      sessionsPromptSlot: vi.fn().mockResolvedValue({ success: true, requestId: 'req-arena' }),
      sessionsCloseSlot: vi.fn().mockResolvedValue({ success: true, closed: true }),
      onOrchestratorSlotStream: vi.fn((cb: SlotStreamHandler) => {
        streamHandler = cb;
        return unsubMock;
      }),
      checkpointList: vi.fn().mockResolvedValue([
        {
          id: 'cp-1',
          cwd: '/repo',
          treeHash: '1234567890abcdef',
          turnIndex: 1,
          label: 'Turn 1',
          createdAt: Date.now(),
        },
      ]),
      auditorExportSarif: vi.fn().mockResolvedValue({
        success: true,
        sarif: JSON.stringify({ version: '2.1.0', runs: [] }),
      }),
    };

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: mockApi,
    });

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: { writeText: writeTextMock },
    });

    URL.createObjectURL = createObjectURLMock as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURLMock as unknown as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: originalClipboard,
    });
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('dispatches arenaCreate and 2 concurrent sessionsCreateSlot + sessionsPromptSlot calls on "Run Both in Parallel"', async () => {
    render(<ArenaCheckpointBar cwd="/repo" />);

    fireEvent.click(screen.getByRole('button', { name: /Worktree A\/B Arena/i }));

    const promptInput = screen.getByPlaceholderText('Prompt to run concurrently in both worktrees…');
    fireEvent.change(promptInput, { target: { value: 'Optimize the tokenizer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run Both in Parallel' }));

    await waitFor(() => {
      expect(mockApi.arenaCreate).toHaveBeenCalledTimes(1);
      expect(mockApi.sessionsCreateSlot).toHaveBeenCalledTimes(2);
      expect(mockApi.sessionsPromptSlot).toHaveBeenCalledTimes(2);
    });

    expect(mockApi.arenaCreate).toHaveBeenCalledWith('/repo', [
      { id: 'a-pi', label: 'A · Pi Engine', engine: 'pi' },
      { id: 'b-mythos', label: 'B · Mythos Engine', engine: 'mythos' },
    ]);

    expect(mockApi.sessionsCreateSlot).toHaveBeenNthCalledWith(1, {
      cwd: '/repo/.arena/a-pi',
      isolatedWorktree: false,
      engine: 'pi',
      label: 'Arena A · Pi Engine',
    });
    expect(mockApi.sessionsCreateSlot).toHaveBeenNthCalledWith(2, {
      cwd: '/repo/.arena/b-mythos',
      isolatedWorktree: false,
      engine: 'mythos',
      label: 'Arena B · Mythos Engine',
    });

    expect(mockApi.sessionsPromptSlot).toHaveBeenCalledWith('slot-a', 'Optimize the tokenizer');
    expect(mockApi.sessionsPromptSlot).toHaveBeenCalledWith('slot-b', 'Optimize the tokenizer');

    expect(
      screen.getByText('Dispatched prompt concurrently to 2/2 arena worktrees.'),
    ).toBeInTheDocument();

    // Simulate both contenders completing via slot stream (separate ticks)
    act(() => {
      streamHandler?.({
        slotId: 'slot-a',
        type: 'slot_status',
        slot: { status: 'completed', outputPreview: 'Pi done' },
      });
    });
    act(() => {
      streamHandler?.({
        slotId: 'slot-b',
        type: 'slot_status',
        slot: { status: 'completed', outputPreview: 'Mythos done' },
      });
    });

    await waitFor(() => {
      expect(mockApi.arenaDiffs).toHaveBeenCalledWith('arena-1');
    });

    expect(screen.getByText('Both arena contenders finished — diffs refreshed.')).toBeInTheDocument();
    expect(screen.getByText('+// pi change')).toBeInTheDocument();
    expect(screen.getByText('+// mythos change')).toBeInTheDocument();
  });

  it('loads checkpoints when Checkpoints drawer is toggled open', async () => {
    render(<ArenaCheckpointBar cwd="/repo" />);

    fireEvent.click(screen.getByRole('button', { name: /Checkpoints/i }));

    await waitFor(() => {
      expect(mockApi.checkpointList).toHaveBeenCalledWith('/repo');
    });

    expect(screen.getByText('Turn 1')).toBeInTheDocument();
    expect(screen.getByText('12345678')).toBeInTheDocument();
  });

  it('exports SARIF 2.1.0 report via auditorExportSarif, copies to clipboard, and triggers download', async () => {
    const report = makeAuditReport();
    useOrchestratorStore.getState().setLatestAuditReport(report);

    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(<ArenaCheckpointBar cwd="/repo" />);

    fireEvent.click(screen.getByRole('button', { name: /Audit \(remediated · 1\)/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Export SARIF' }));

    await waitFor(() => {
      expect(mockApi.auditorExportSarif).toHaveBeenCalledWith(report);
    });

    expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify({ version: '2.1.0', runs: [] }));
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:mock-sarif-url');
    expect(screen.getByText('Exported SARIF 2.1.0 (copied & downloaded).')).toBeInTheDocument();
  });

  it('surfaces an error when auditorExportSarif fails', async () => {
    useOrchestratorStore.getState().setLatestAuditReport(makeAuditReport());
    mockApi.auditorExportSarif.mockResolvedValue({
      success: false,
      error: 'SARIF serializer failed',
    });

    render(<ArenaCheckpointBar cwd="/repo" />);

    fireEvent.click(screen.getByRole('button', { name: /Audit \(remediated · 1\)/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Export SARIF' }));

    await waitFor(() => {
      expect(screen.getByText('SARIF serializer failed')).toBeInTheDocument();
    });
  });

  it('dispatches vibe:switch-panel event with { panel: "library" } on "Open in Library Review"', () => {
    useOrchestratorStore.getState().setLatestAuditReport(makeAuditReport());

    const switchPanelListener = vi.fn();
    window.addEventListener('vibe:switch-panel', switchPanelListener);

    try {
      render(<ArenaCheckpointBar cwd="/repo" />);

      fireEvent.click(screen.getByRole('button', { name: /Audit \(remediated · 1\)/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Open in Library Review' }));

      expect(switchPanelListener).toHaveBeenCalledTimes(1);
      const dispatchedEvent = switchPanelListener.mock.calls[0][0] as CustomEvent<{ panel: string }>;
      expect(dispatchedEvent.type).toBe('vibe:switch-panel');
      expect(dispatchedEvent.detail).toEqual({ panel: 'library' });
    } finally {
      window.removeEventListener('vibe:switch-panel', switchPanelListener);
    }
  });

  it('marks arena finished when both contenders emit terminal slot_status in the same tick', async () => {
    render(<ArenaCheckpointBar cwd="/repo" />);

    fireEvent.click(screen.getByRole('button', { name: /Worktree A\/B Arena/i }));
    const promptInput = screen.getByPlaceholderText('Prompt to run concurrently in both worktrees…');
    fireEvent.change(promptInput, { target: { value: 'Same-tick test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run Both in Parallel' }));

    await waitFor(() => {
      expect(mockApi.sessionsPromptSlot).toHaveBeenCalledTimes(2);
    });

    // Both contenders emit text + completed in the exact same synchronous tick
    act(() => {
      streamHandler?.({ slotId: 'slot-a', type: 'text', delta: 'A output' });
      streamHandler?.({ slotId: 'slot-a', type: 'slot_status', slot: { status: 'completed' } });
      streamHandler?.({ slotId: 'slot-b', type: 'text', delta: 'B output' });
      streamHandler?.({ slotId: 'slot-b', type: 'slot_status', slot: { status: 'completed' } });
    });

    await waitFor(() => {
      expect(screen.getByText('Both arena contenders finished — diffs refreshed.')).toBeInTheDocument();
    });
    expect(mockApi.arenaDiffs).toHaveBeenCalledWith('arena-1');
  });
});
