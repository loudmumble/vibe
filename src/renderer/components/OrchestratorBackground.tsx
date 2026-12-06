/**
 * OrchestratorBackground — persistent, headless component rendered in App.tsx.
 *
 * Responsibilities:
 *   1. Initialise the orchestrator store once on first mount.
 *   2. Register the `orchestrator:stream` and `orchestrator:benchmark-progress` IPC listeners
 *      exactly once so that they survive panel navigation / unmount cycles.
 *   3. Never unmount — the parent (App.tsx) always renders this component.
 *
 * AgentPanel.tsx should ONLY read from the Zustand store; it no longer owns
 * any IPC listener lifecycle.
 */
import { useEffect, useRef } from 'react';
import { useOrchestratorStore, type StreamEvent } from '../stores/orchestratorStore';

const OrchestratorBackground: React.FC = () => {
  // Guard: only register listeners once even if React strict-mode double-mounts.
  const listenersRegistered = useRef(false);

  useEffect(() => {
    if (listenersRegistered.current) return;
    listenersRegistered.current = true;

    // ── 1. Initialise orchestrator (idempotent — checks `initialized` flag) ──
    const { initialize } =
      useOrchestratorStore.getState();

    initialize().catch((err: unknown) => {
      console.error('[OrchestratorBackground] Init failed:', err);
    });

    // ── 2. Clear any stale listeners from previous hot-reloads ──
    window.electronAPI.removeAllListeners('orchestrator:stream');
    window.electronAPI.removeAllListeners('orchestrator:benchmark-progress');
    window.electronAPI.removeAllListeners('orchestrator:graphify-startup-status');

    // ── 3. Register persistent listeners ──
    window.electronAPI.onOrchestratorStream((data) => {
      // Always read the latest handler from the store to avoid stale closures
      useOrchestratorStore.getState().handleStreamEvent(data as StreamEvent);
    });

    window.electronAPI.onBenchmarkProgress((progress) => {
      useOrchestratorStore.getState().handleBenchmarkProgress(progress);
    });

    // One-time Graphify startup check result from the main process — surfaces
    // installation/graph state in the UI without the user opening the drawer.
    window.electronAPI.onGraphifyStartupStatus((status) => {
      useOrchestratorStore.setState({ graphifyStatus: status });
      console.info(
        `[Graphify] Startup: ${status.installed ? 'installed' : 'NOT installed (uv tool install graphifyy)'}` +
        (status.installed ? `, graph ${status.graphBuilt ? `built (${status.nodeCount} nodes, ${status.edgeCount} edges)` : 'not built'}` : ''),
      );
    });

    // Intentionally NO cleanup — these listeners must survive for the app lifetime.
    // They are cleared on hot-reload by the guard above.
  }, []);

  // This component renders nothing — it only manages IPC subscriptions.
  return null;
};

export default OrchestratorBackground;
