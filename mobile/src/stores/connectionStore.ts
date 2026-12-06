/**
 * connectionStore — the single source of truth for the backend (desktop/VM Vibe) the
 * mobile app talks to. Replaces the per-panel hardcoded `fetch('http://host:3100/...')`.
 *
 * The desktop api-server (src/main/api-server.ts) exposes:
 *   - HTTP REST + generic /api/rpc + /api/channels + /api/events  on VIBE_API_PORT (default 3101)
 *   - WebSocket PTY relay                                          on VIBE_WS_PORT  (default 3100)
 * Auth is mTLS + SPIFFE identity (the real model) with a VIBE_API_TOKEN bearer fallback for
 * LAN-dev. The native mTLS identity (darkwarden cert in the keystore) is wired in Phase A3.
 */
import { create } from 'zustand';

export interface ServerConnection {
  host: string;
  /** HTTP REST / generic RPC port (api-server VIBE_API_PORT). */
  apiPort: number;
  /** WebSocket PTY/events relay port (api-server VIBE_WS_PORT). */
  wsPort: number;
  /** https/wss + mTLS when true; http/ws for LAN-dev when false. */
  useSSL: boolean;
  /** VIBE_API_TOKEN bearer — LAN-dev fallback. mTLS (Phase A3) is the real auth. */
  token?: string;
}

interface ConnectionState {
  connection: ServerConnection;
  setConnection: (cfg: Partial<ServerConnection>) => void;
}

export const DEFAULT_CONNECTION: ServerConnection = {
  host: '127.0.0.1',
  apiPort: 3101,
  wsPort: 3100,
  useSSL: false,
};

export const useConnectionStore = create<ConnectionState>((set) => ({
  connection: DEFAULT_CONNECTION,
  setConnection: (cfg) => set((s) => ({ connection: { ...s.connection, ...cfg } })),
}));
