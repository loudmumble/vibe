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
