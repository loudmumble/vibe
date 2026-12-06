import { useEffect, useRef } from 'react';
import { useMuxStore } from '../stores/muxStore';

const MuxBackground: React.FC = () => {
  const listenersRegistered = useRef(false);

  useEffect(() => {
    if (listenersRegistered.current) return;
    listenersRegistered.current = true;

    const { fetchOrchestrators } = useMuxStore.getState();
    fetchOrchestrators().catch((err: unknown) => {
      console.error('[MuxBackground] Initial fetch failed:', err);
    });

    window.electronAPI.removeAllListeners('mux:orchestrator-status-changed');
    window.electronAPI.removeAllListeners('mux:orchestrator-message');

    window.electronAPI.onMuxOrchestratorStatusChanged((event) => {
      useMuxStore.getState().handleStatusChanged(event);
    });

    window.electronAPI.onMuxOrchestratorMessage((event) => {
      useMuxStore.getState().handleMessage(event);
    });
  }, []);

  return null;
};

export default MuxBackground;