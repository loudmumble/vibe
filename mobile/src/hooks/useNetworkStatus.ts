import { useState, useEffect, useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import { useConnectionStore } from '../stores/connectionStore';
import { health } from '../services/transport';

export type NetworkState = 'online' | 'offline' | 'checking';

const POLL_INTERVAL = 15_000; // 15 seconds
const FETCH_TIMEOUT = 5_000; // 5 second timeout per check

/**
 * Checks reachability of the desktop Vibe server via the unified transport (HEAD
 * /api/health against the configured connection). Tells us if remote panels
 * (terminal, git, agent) can actually function.
 */
export function useNetworkStatus(): NetworkState {
  const [state, setState] = useState<NetworkState>('checking');
  const { host, apiPort, useSSL, token } = useConnectionStore((s) => s.connection);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const check = useCallback(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    const ok = await health(controller.signal);
    clearTimeout(timeout);
    setState(ok ? 'online' : 'offline');
  }, [host, apiPort, useSSL, token]);

  useEffect(() => {
    check();
    intervalRef.current = setInterval(check, POLL_INTERVAL);

    // Re-check when app comes to foreground
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') check();
    });

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
      sub.remove();
    };
  }, [check]);

  return state;
}
