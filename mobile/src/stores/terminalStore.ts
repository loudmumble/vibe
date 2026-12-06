import { create } from 'zustand';
import type { ConnectionConfig } from '../types/editor';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

interface TerminalState {
  connection: ConnectionConfig;
  status: ConnectionStatus;
  errorMessage: string | null;

  setConnection: (cfg: Partial<ConnectionConfig>) => void;
  setStatus: (status: ConnectionStatus, error?: string) => void;
}

export const useTerminalStore = create<TerminalState>()((set) => ({
  connection: {
    host: '192.168.1.1',
    port: 3100,
    useSSL: false,
  },
  status: 'disconnected',
  errorMessage: null,

  setConnection: (cfg) => set((s) => ({ connection: { ...s.connection, ...cfg } })),
  setStatus: (status, error) => set({ status, errorMessage: error ?? null }),
}));
