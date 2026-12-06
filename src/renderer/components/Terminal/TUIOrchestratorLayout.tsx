import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useAIStore } from '../../stores/aiStore';
import TUIPanel from './TUIPanel';

interface TUIOrchestratorProps {
  initialCwd?: string;
}

type ViewMode = 'split' | 'agent' | 'terminal';

export const TUIOrchestratorLayout: React.FC<TUIOrchestratorProps> = ({ initialCwd }) => {
  const [viewMode, setViewMode] = useState<ViewMode>('split');
  const [muxTermHeight, setMuxTermHeight] = useState(200);
  const [muxConnected, setMuxConnected] = useState(false);
  const muxTermRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeHandleRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);

  const { isRunning, activeAgent } = useOrchestratorStore();

  // ── VibeMux PTY lifecycle ──────────────────────────────────────────────────
  useEffect(() => {
    if (!muxTermRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'MesloLGS NF, "JetBrains Mono", "Fira Code", monospace',
      fontSize: 13,
      theme: {
        background: '#1e1e2e',
        foreground: '#cdd6f4',
        cursor: '#f5e0dc',
        black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
        blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
        brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1',
        brightYellow: '#f9e2af', brightBlue: '#89b4fa', brightMagenta: '#f5c2e7',
        brightCyan: '#94e2d5', brightWhite: '#a6adc8',
      },
      allowProposedApi: true,
      scrollback: 10000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(muxTermRef.current);
    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    const startMux = async () => {
      term.writeln('\x1b[33m[Vibe] Starting VibeMux...\x1b[0m');
      try {
        const success = await window.electronAPI.orchestratorTuiStart(term.cols, term.rows, initialCwd);
        if (!success) {
          term.writeln('\x1b[31m[Vibe] Failed to start VibeMux. Falling back to shell.\x1b[0m');
          return;
        }
        setMuxConnected(true);
      } catch {
        term.writeln('\x1b[31m[Vibe] VibeMux unavailable. Terminal-only mode.\x1b[0m');
      }
    };

    void startMux();

    const cleanupData = window.electronAPI.onOrchestratorTuiData((data: string) => {
      term.write(data);
    });

    const disposable = term.onData((data) => {
      window.electronAPI.orchestratorTuiInput(data);
    });

    const handleResize = () => {
      if (!fitAddonRef.current || !xtermRef.current) return;
      try { fitAddonRef.current.fit(); } catch { /* not visible yet */ }
      window.electronAPI.orchestratorTuiResize(xtermRef.current.cols, xtermRef.current.rows);
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(muxTermRef.current);
    window.addEventListener('resize', handleResize);
    setTimeout(handleResize, 100);

    return () => {
      cleanupData();
      disposable.dispose();
      observer.disconnect();
      window.removeEventListener('resize', handleResize);
      term.dispose();
      xtermRef.current = null;
    };
  }, [initialCwd]);

  // ── Resize handle ──────────────────────────────────────────────────────────
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDragging.current = true;
    const container = document.getElementById('tui-orchestrator-root');
    if (!container) return;

    const onMouseMove = (ev: MouseEvent) => {
      if (!isDragging.current || !container) return;
      const rect = container.getBoundingClientRect();
      const muxHeight = rect.bottom - ev.clientY;
      setMuxTermHeight(Math.max(80, Math.min(muxHeight, rect.height - 120)));
    };

    const onMouseUp = () => {
      isDragging.current = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      setTimeout(() => {
        if (fitAddonRef.current && xtermRef.current) {
          try { fitAddonRef.current.fit(); } catch { /* ignore */ }
          window.electronAPI.orchestratorTuiResize(xtermRef.current.cols, xtermRef.current.rows);
        }
      }, 50);
    };

    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, []);

  // ── Render ────────────────────────────────────────────────────────────────
  const showAgent = viewMode === 'split' || viewMode === 'agent';
  const showTerm = viewMode === 'split' || viewMode === 'terminal';

  return (
    <div id="tui-orchestrator-root" className="h-full flex flex-col bg-base">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-2 py-1 bg-mantle border-b border-surface0 select-none">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-text">⬡ VibeMux</span>
          {activeAgent && (
            <div className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium border ${
              isRunning ? 'bg-surface0 border-blue-500/30 text-blue-400' : 'bg-surface0 border-surface1 text-subtext0'
            }`}>
              <span className={`w-1.5 h-1.5 rounded-full ${isRunning ? 'bg-blue-400 animate-pulse' : 'bg-subtext0'}`} />
              {activeAgent}
            </div>
          )}
          {muxConnected && <span className="w-2 h-2 rounded-full bg-green-500" title="VibeMux connected" />}
          {!muxConnected && <span className="w-2 h-2 rounded-full bg-red-500" title="VibeMux disconnected" />}
        </div>
        <div className="flex items-center gap-0.5">
          {(['split', 'agent', 'terminal'] as ViewMode[]).map(mode => (
            <button
              key={mode}
              onClick={() => setViewMode(mode)}
              className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                viewMode === mode
                  ? 'bg-mauve/20 text-mauve border border-mauve/40'
                  : 'text-subtext0 hover:text-text border border-transparent hover:border-surface1'
              }`}
            >
              {mode === 'split' ? '⬓ Split' : mode === 'agent' ? '🧠 Agent' : '🖥 Term'}
            </button>
          ))}
        </div>
      </div>

      {/* ── Content ─────────────────────────────────────────────────────────── */}
      {/* Both panes stay MOUNTED across view swaps; we toggle visibility with CSS.
          Conditionally unmounting these tore down the xterm host node (and forced
          TUIPanel remounts), which blanked the panel when switching views. */}
      <div className="flex-1 flex flex-col min-h-0">
        <div
          className="min-h-0 overflow-hidden"
          style={{
            flex: viewMode === 'split' ? '1 1 0%' : '1 1 100%',
            display: showAgent ? 'flex' : 'none',
            flexDirection: 'column',
          }}
        >
          <TUIPanel />
        </div>

        {showTerm && showAgent && (
          <div
            ref={resizeHandleRef}
            onMouseDown={handleMouseDown}
            className="h-2 bg-surface0 hover:bg-mauve/30 cursor-row-resize flex items-center justify-center select-none shrink-0"
            title="Drag to resize"
          >
            <span className="text-surface2 text-[8px]">⬍</span>
          </div>
        )}

        <div
          className="min-h-0"
          style={{
            height: viewMode === 'split' ? muxTermHeight : '100%',
            flexBasis: viewMode === 'split' ? `${muxTermHeight}px` : '100%',
            flexGrow: viewMode === 'terminal' ? 1 : 0,
            flexShrink: 0,
            overflow: 'hidden',
            display: showTerm ? 'block' : 'none',
          }}
        >
          <div ref={muxTermRef} className="w-full h-full" />
        </div>
      </div>
    </div>
  );
};

export default TUIOrchestratorLayout;