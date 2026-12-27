// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ParallelSessionsBar } from './ParallelSessionsBar';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

type SlotStreamHandler = (event: { slotId: string; type: string; [key: string]: unknown }) => void;

const makeSlot = (overrides: Record<string, unknown> = {}) => ({
  slotId: 'slot-1',
  label: 'Worker 1',
  cwd: '/repo/.worktrees/slot-1',
  baseCwd: '/repo',
  isolatedWorktree: true,
  worktreePath: '/repo/.worktrees/slot-1',
  agentId: 'sisyphus',
  engine: 'pi',
  status: 'completed' as const,
  outputPreview: 'Done editing src/index.ts',
  ...overrides,
});

describe('ParallelSessionsBar', () => {
  const originalElectronAPI = window.electronAPI;
  let streamHandler: SlotStreamHandler | null = null;
  let unsubMock: ReturnType<typeof vi.fn>;

  let mockApi: {
    sessionsListSlots: ReturnType<typeof vi.fn>;
    sessionsCreateSlot: ReturnType<typeof vi.fn>;
    sessionsPromptSlot: ReturnType<typeof vi.fn>;
    sessionsAbortSlot: ReturnType<typeof vi.fn>;
    sessionsSlotDiff: ReturnType<typeof vi.fn>;
    sessionsApplySlotDiff: ReturnType<typeof vi.fn>;
    sessionsCloseSlot: ReturnType<typeof vi.fn>;
    onOrchestratorSlotStream: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useOrchestratorStore.getState().reset();
    streamHandler = null;
    unsubMock = vi.fn();

    mockApi = {
      sessionsListSlots: vi.fn().mockResolvedValue({ success: true, slots: [] }),
      sessionsCreateSlot: vi.fn(),
      sessionsPromptSlot: vi.fn().mockResolvedValue({ success: true, requestId: 'req-1' }),
      sessionsAbortSlot: vi.fn().mockResolvedValue({ success: true, aborted: true }),
      sessionsSlotDiff: vi.fn().mockResolvedValue({ success: true, diff: '+console.log("hi");' }),
      sessionsApplySlotDiff: vi.fn().mockResolvedValue({ success: true, appliedBytes: 1024 }),
      sessionsCloseSlot: vi.fn().mockResolvedValue({ success: true, closed: true, slots: [] }),
      onOrchestratorSlotStream: vi.fn((cb: SlotStreamHandler) => {
        streamHandler = cb;
        return unsubMock;
      }),
    };

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: mockApi,
    });
  });

  afterEach(() => {
    useOrchestratorStore.getState().reset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
  });

  it('creates a slot with selected engine, label, and worktree setting', async () => {
    const createdSlot = makeSlot({
      slotId: 'slot-mythos',
      label: 'Refactor Auth',
      engine: 'mythos',
      isolatedWorktree: false,
      cwd: '/repo',
      status: 'idle',
      outputPreview: '',
    });
    mockApi.sessionsCreateSlot.mockResolvedValue({
      success: true,
      slot: createdSlot,
      slots: [createdSlot],
    });

    render(<ParallelSessionsBar cwd="/repo" />);

    await waitFor(() => {
      expect(mockApi.sessionsListSlots).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(screen.getByTitle('Engine for new parallel session slot'), {
      target: { value: 'mythos' },
    });
    fireEvent.change(screen.getByPlaceholderText('Label (opt)'), {
      target: { value: '  Refactor Auth  ' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /worktree/i }));

    fireEvent.click(screen.getByRole('button', { name: '+ Parallel Session' }));

    await waitFor(() => {
      expect(mockApi.sessionsCreateSlot).toHaveBeenCalledWith({
        cwd: '/repo',
        isolatedWorktree: false,
        engine: 'mythos',
        label: 'Refactor Auth',
      });
    });

    expect(useOrchestratorStore.getState().selectedParallelSlotId).toBe('slot-mythos');
    expect((screen.getByPlaceholderText('Label (opt)') as HTMLInputElement).value).toBe('');
    expect(screen.getByPlaceholderText('Send prompt to Refactor Auth…')).toBeInTheDocument();
  });

  it('applies diff on an isolated non-running slot and displays a success notice', async () => {
    const slot = makeSlot({ slotId: 'slot-iso', label: 'Isolated Worker', isolatedWorktree: true, status: 'completed' });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [slot] });
    useOrchestratorStore.getState().setSelectedParallelSlotId('slot-iso');

    render(<ParallelSessionsBar cwd="/repo" />);

    const applyBtn = await screen.findByRole('button', { name: 'Apply Diff' });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(mockApi.sessionsApplySlotDiff).toHaveBeenCalledWith('slot-iso');
    });

    expect(screen.getAllByText(/Applied slot worktree diff.*1,024 bytes.*to workspace\./i).length).toBeGreaterThan(0);
    expect(mockApi.sessionsListSlots).toHaveBeenCalledTimes(2);
  });

  it('surfaces an error banner when sessionsApplySlotDiff fails', async () => {
    const slot = makeSlot({ slotId: 'slot-fail-apply', label: 'Conflict Worker', isolatedWorktree: true, status: 'completed' });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [slot] });
    mockApi.sessionsApplySlotDiff.mockResolvedValue({
      success: false,
      error: 'Patch conflict in src/app.ts',
    });
    useOrchestratorStore.getState().setSelectedParallelSlotId('slot-fail-apply');

    render(<ParallelSessionsBar cwd="/repo" />);

    const applyBtn = await screen.findByRole('button', { name: 'Apply Diff' });
    fireEvent.click(applyBtn);

    await waitFor(() => {
      expect(mockApi.sessionsApplySlotDiff).toHaveBeenCalledWith('slot-fail-apply');
    });

    expect(screen.getAllByText('Patch conflict in src/app.ts').length).toBeGreaterThan(0);
  });

  it('surfaces an error banner when sessionsCloseSlot fails', async () => {
    const slot = makeSlot({ slotId: 'slot-fail-close', label: 'Busy Worker', status: 'idle' });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [slot] });
    mockApi.sessionsCloseSlot.mockResolvedValue({
      success: false,
      error: 'Failed to remove worktree lock',
    });
    useOrchestratorStore.getState().setSelectedParallelSlotId('slot-fail-close');

    render(<ParallelSessionsBar cwd="/repo" />);

    const closeBtn = await screen.findByRole('button', { name: 'Close' });
    fireEvent.click(closeBtn);

    await waitFor(() => {
      expect(mockApi.sessionsCloseSlot).toHaveBeenCalledWith('slot-fail-close');
    });

    expect(screen.getAllByText('Failed to remove worktree lock').length).toBeGreaterThan(0);
    // Slot stays selected when close fails
    expect(useOrchestratorStore.getState().selectedParallelSlotId).toBe('slot-fail-close');
  });

  it('streams text updates and handles prompt/abort/diff actions on a slot', async () => {
    const runningSlot = makeSlot({
      slotId: 'slot-stream',
      label: 'Live Worker',
      status: 'idle',
      outputPreview: '',
    });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [runningSlot] });
    useOrchestratorStore.getState().setSelectedParallelSlotId('slot-stream');

    const { unmount } = render(<ParallelSessionsBar cwd="/repo" />);

    const promptInput = await screen.findByPlaceholderText('Send prompt to Live Worker…');
    fireEvent.change(promptInput, { target: { value: 'Add tests' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    await waitFor(() => {
      expect(mockApi.sessionsPromptSlot).toHaveBeenCalledWith('slot-stream', 'Add tests');
    });

    act(() => {
      streamHandler?.({
        slotId: 'slot-stream',
        type: 'slot_status',
        slot: { ...runningSlot, status: 'running' },
      });
      streamHandler?.({
        slotId: 'slot-stream',
        type: 'text',
        delta: 'Running vitest...',
      });
    });

    expect(screen.getByText('Running vitest...')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Abort' }));
    await waitFor(() => {
      expect(mockApi.sessionsAbortSlot).toHaveBeenCalledWith('slot-stream');
    });

    fireEvent.click(screen.getByRole('button', { name: 'View Diff' }));
    await waitFor(() => {
      expect(mockApi.sessionsSlotDiff).toHaveBeenCalledWith('slot-stream');
    });
    expect(screen.getByText('+console.log("hi");')).toBeInTheDocument();

    unmount();
    expect(unsubMock).toHaveBeenCalledTimes(1);
  });

  it('supports selecting a custom project directory per parallel slot and filtering slots by project', async () => {
    const slotA = makeSlot({ slotId: 'slot-a', label: 'Courier Audit', cwd: '/projects/courier', baseCwd: '/projects/courier', isolatedWorktree: false });
    const slotB = makeSlot({ slotId: 'slot-b', label: 'Vibe Fix', cwd: '/projects/vibe', baseCwd: '/projects/vibe', isolatedWorktree: false });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [slotA, slotB] });
    mockApi.sessionsCreateSlot.mockResolvedValue({
      success: true,
      slot: slotA,
      slots: [slotA, slotB],
    });
    (window.electronAPI as unknown as Record<string, unknown>).openFileDialog = vi.fn().mockResolvedValue({
      canceled: false,
      filePaths: ['/projects/courier'],
    });

    render(<ParallelSessionsBar cwd="/projects/vibe" />);

    // Both slots appear and multi-project filter bar is shown
    expect(await screen.findByText('Courier Audit')).toBeInTheDocument();
    expect(screen.getByText('Vibe Fix')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All (2)' })).toBeInTheDocument();

    // Filter to courier project only
    fireEvent.click(screen.getByRole('button', { name: '📁 courier' }));
    expect(screen.getByText('Courier Audit')).toBeInTheDocument();
    expect(screen.queryByText('Vibe Fix')).not.toBeInTheDocument();

    // Pick custom project directory via folder dialog and create a new slot
    fireEvent.click(screen.getByTitle('Choose a project directory for the new parallel session'));
    await waitFor(() => {
      expect((window.electronAPI as unknown as { openFileDialog: ReturnType<typeof vi.fn> }).openFileDialog).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Parallel Session' }));
    await waitFor(() => {
      expect(mockApi.sessionsCreateSlot).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/projects/courier' }),
      );
    });
  });

  it('flushes pending preview deltas before refresh replaces slots so the next animation frame does not double-append them', async () => {
    let scheduledFrame: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      scheduledFrame = cb;
      return 42;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      scheduledFrame = null;
    });

    const runningSlot = makeSlot({
      slotId: 'slot-flush',
      label: 'Flush Worker',
      status: 'running',
      outputPreview: '',
    });
    mockApi.sessionsListSlots.mockResolvedValue({ success: true, slots: [runningSlot] });
    useOrchestratorStore.getState().setSelectedParallelSlotId('slot-flush');

    render(<ParallelSessionsBar cwd="/repo" />);
    await screen.findByPlaceholderText('Send prompt to Flush Worker…');

    // First delta flushes immediately (leading-edge) and schedules rAF;
    // second delta is buffered waiting for the next frame.
    act(() => {
      streamHandler?.({ slotId: 'slot-flush', type: 'text', delta: 'part1-' });
      streamHandler?.({ slotId: 'slot-flush', type: 'text', delta: 'part2' });
    });

    // Trigger refresh (via Abort button) while 'part2' is still buffered;
    // server returns snapshot already containing 'part1-part2'.
    mockApi.sessionsListSlots.mockResolvedValue({
      success: true,
      slots: [{ ...runningSlot, outputPreview: 'part1-part2' }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Abort' }));

    await waitFor(() => {
      expect(screen.getByText('part1-part2')).toBeInTheDocument();
    });

    // If an old rAF callback were still active, firing it must NOT append 'part2' a second time
    act(() => {
      scheduledFrame?.(16);
    });
    expect(screen.getByText('part1-part2')).toBeInTheDocument();
    expect(screen.queryByText('part1-part2part2')).not.toBeInTheDocument();
  });
});

