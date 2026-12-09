import { create } from 'zustand';
import { logger } from '../utils/logger';
import type {
  MuxOrchestratorInfo,
  MuxOrchestratorMessageEvent,
  MuxOrchestratorStatusEvent,
} from '../types/electron';

const log = logger.child('MuxStore');

export type MuxOrchestratorStatus = 'idle' | 'working' | 'waiting_approval' | 'compacting' | 'error';

export interface MuxOrchestratorMessageInfo {
  role: string;
  text: string;
  timestamp: number;
}

export interface MuxOrchestratorState {
  orchestrators: MuxOrchestratorInfo[];
  connected: boolean;
  error: string | null;

  fetchOrchestrators: () => Promise<void>;
  createOrchestrator: (opts?: {
    workspace_id?: string;
    tab_id?: string;
    split_pane_id?: string;
    split_direction?: 'right' | 'down';
    focus?: boolean;
    agent_id?: string;
    cwd?: string;
  }) => Promise<MuxOrchestratorInfo | null>;
  sendPrompt: (orchestratorId: string, text: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  sendInput: (orchestratorId: string, text: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  approve: (orchestratorId: string, toolCallId: string, approved: boolean) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  compact: (orchestratorId: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  abort: (orchestratorId: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  getOrchestrator: (orchestratorId: string) => Promise<MuxOrchestratorInfo | null>;
  handleStatusChanged: (event: MuxOrchestratorStatusEvent) => void;
  handleMessage: (event: MuxOrchestratorMessageEvent) => void;
  clearError: () => void;
}

function normalizeOrchestrator(raw: unknown): MuxOrchestratorInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = ('orchestrator' in raw && raw.orchestrator && typeof raw.orchestrator === 'object')
    ? (raw as { orchestrator: Record<string, unknown> }).orchestrator
    : (raw as Record<string, unknown>);
  if (typeof candidate.orchestrator_id !== 'string') return null;
  return {
    ...(candidate as unknown as MuxOrchestratorInfo),
    messages: Array.isArray(candidate.messages) ? candidate.messages : [],
  };
}

function unwrapOrchestratorList(raw: unknown): MuxOrchestratorInfo[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray((raw as { orchestrators?: unknown }).orchestrators))
      ? (raw as { orchestrators: unknown[] }).orchestrators
      : [];
  return list
    .map(normalizeOrchestrator)
    .filter((o): o is MuxOrchestratorInfo => o !== null);
}

export const useMuxStore = create<MuxOrchestratorState>()((set, get) => ({
  orchestrators: [],
  connected: false,
  error: null,

  fetchOrchestrators: async () => {
    try {
      const result = await window.electronAPI.muxOrchestratorList();
      if (result.success && result.orchestrators !== undefined) {
        set({
          orchestrators: unwrapOrchestratorList(result.orchestrators),
          connected: true,
          error: null,
        });
      } else {
        set({ connected: false, error: result.error ?? 'Failed to list orchestrators' });
      }
    } catch (err: unknown) {
      log.error('fetchOrchestrators failed:', err);
      set({ connected: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  createOrchestrator: async (opts?) => {
    try {
      const result = await window.electronAPI.muxOrchestratorCreate(opts);
      const orch = result.success ? normalizeOrchestrator(result.orchestrator) : null;
      if (orch) {
        set((s) => ({
          orchestrators: [...s.orchestrators.filter((o) => o.orchestrator_id !== orch.orchestrator_id), orch],
          error: null,
        }));
        return orch;
      }
      set({ error: result.error ?? 'Failed to create orchestrator' });
      return null;
    } catch (err: unknown) {
      log.error('createOrchestrator failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  sendPrompt: async (orchestratorId, text) => {
    try {
      const result = await window.electronAPI.muxOrchestratorPrompt(orchestratorId, text);
      if (!result.success) {
        set({ error: result.error ?? 'Prompt failed' });
      }
      return result;
    } catch (err: unknown) {
      log.error('sendPrompt failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  sendInput: async (orchestratorId, text) => {
    try {
      const result = await window.electronAPI.muxOrchestratorSend(orchestratorId, text);
      if (!result.success) {
        set({ error: result.error ?? 'Send failed' });
      }
      return result;
    } catch (err: unknown) {
      log.error('sendInput failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  approve: async (orchestratorId, toolCallId, approved) => {
    try {
      const result = await window.electronAPI.muxOrchestratorApprove(orchestratorId, toolCallId, approved);
      if (!result.success) {
        set({ error: result.error ?? 'Approve failed' });
      }
      return result;
    } catch (err: unknown) {
      log.error('approve failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  compact: async (orchestratorId) => {
    try {
      const result = await window.electronAPI.muxOrchestratorCompact(orchestratorId);
      if (!result.success) {
        set({ error: result.error ?? 'Compact failed' });
      }
      return result;
    } catch (err: unknown) {
      log.error('compact failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  abort: async (orchestratorId) => {
    try {
      const result = await window.electronAPI.muxOrchestratorAbort(orchestratorId);
      if (!result.success) {
        set({ error: result.error ?? 'Abort failed' });
      }
      return result;
    } catch (err: unknown) {
      log.error('abort failed:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  getOrchestrator: async (orchestratorId) => {
    try {
      const result = await window.electronAPI.muxOrchestratorGet(orchestratorId);
      const orch = result.success ? normalizeOrchestrator(result.orchestrator) : null;
      if (orch) {
        set((s) => ({
          orchestrators: s.orchestrators.some((o) => o.orchestrator_id === orch.orchestrator_id)
            ? s.orchestrators.map((o) => (o.orchestrator_id === orch.orchestrator_id ? orch : o))
            : [...s.orchestrators, orch],
          error: null,
        }));
        return orch;
      }
      return null;
    } catch (err: unknown) {
      log.error('getOrchestrator failed:', err);
      return null;
    }
  },

  handleStatusChanged: (event: MuxOrchestratorStatusEvent) => {
    log.info(`Orchestrator ${event.orchestrator_id} status → ${event.status}`);
    set((s) => ({
      orchestrators: s.orchestrators.map((o) =>
        o.orchestrator_id === event.orchestrator_id
          ? { ...o, status: event.status as MuxOrchestratorInfo['status'] }
          : o
      ),
    }));
  },

  handleMessage: (event: MuxOrchestratorMessageEvent) => {
    const { orchestrators, fetchOrchestrators } = get();
    const existing = orchestrators.find((o) => o.orchestrator_id === event.orchestrator_id);
    if (!existing) {
      log.warn(`Message for unknown orchestrator ${event.orchestrator_id}, refreshing list`);
      fetchOrchestrators();
      return;
    }

    set({
      orchestrators: orchestrators.map((o) =>
        o.orchestrator_id === event.orchestrator_id
          ? {
              ...o,
              messages: [
                ...(Array.isArray(o.messages) ? o.messages : []),
                { role: event.role, text: event.text, timestamp: event.timestamp },
              ],
            }
          : o
      ),
    });
  },

  clearError: () => set({ error: null }),
}));