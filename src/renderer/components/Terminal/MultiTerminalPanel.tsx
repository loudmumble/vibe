import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { useGameStore } from '../../stores/gameStore';

interface TermInstance {
  id: string;
  name: string;
  ptyId: string | null;
  terminal: Terminal;
  fitAddon: FitAddon;
  containerEl: HTMLDivElement | null;
}

interface Props { initialCwd?: string }

const TERM_THEME = {
  background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5c2e7',
  cursorAccent: '#1e1e2e', selectionBackground: '#45475a80',
  black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
  blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#cdd6f4',
  brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1',
  brightYellow: '#f9e2af', brightBlue: '#89b4fa', brightMagenta: '#f5c2e7',
  brightCyan: '#94e2d5', brightWhite: '#cdd6f4',
};

const MultiTerminalPanel: React.FC<Props> = ({ initialCwd }) => {
  const [instances, setInstances]       = useState<TermInstance[]>([]);
  const [activeId, setActiveId]         = useState<string | null>(null);
  const [termCounter, setTermCounter]   = useState(1);
  const containerRef                    = useRef<HTMLDivElement>(null);
  const instancesRef                    = useRef<TermInstance[]>([]);
  const mountedRef                      = useRef(true);
  const { incrementAction }              = useGameStore();

  // Keep instancesRef in sync with state
  useEffect(() => { instancesRef.current = instances; }, [instances]);

  // Register PTY data listener once and clean up all PTYs/xterm instances on unmount
  useEffect(() => {
    mountedRef.current = true;

    const unsubData = window.electronAPI.onPtyData((ptyId: string, data: string) => {
      if (!mountedRef.current) return;
      const inst = instancesRef.current.find(i => i.ptyId === ptyId);
      inst?.terminal.write(data);
    });

    const unsubExit = window.electronAPI.onPtyExit((ptyId: string, _code: number) => {
      if (!mountedRef.current) return;
      const inst = instancesRef.current.find(i => i.ptyId === ptyId);
      if (inst) inst.terminal.writeln('\r\n\x1b[31m[Process exited]\x1b[0m');
    });

    return () => {
      mountedRef.current = false;
      unsubData();
      unsubExit();
      for (const inst of instancesRef.current) {
        if (inst.ptyId) window.electronAPI.ptyKill(inst.ptyId);
        try { inst.terminal.dispose(); } catch { /* ignore */ }
      }
      instancesRef.current = [];
    };
  }, []);

  const createTerminal = useCallback(async (customCommand?: string | { filePath: string }, customName?: string) => {
    const id     = `term-${Date.now()}`;
    const name   = customName || `Terminal ${termCounter}`;
    if (!customName) setTermCounter(c => c + 1);

    const terminal = new Terminal({
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace",
      fontSize: 13, theme: TERM_THEME, cursorBlink: true, cursorStyle: 'block',
      allowProposedApi: true, scrollback: 10000,
    });
    const fitAddon      = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);

    const inst: TermInstance = { id, name, ptyId: null, terminal, fitAddon, containerEl: null };
    setInstances(prev => [...prev, inst]);
    setActiveId(id);

    // Create PTY
    const customSessionName = customCommand ? `vibe-custom-${Date.now()}` : undefined;
    const ptyResult = await window.electronAPI.ptyCreate(initialCwd, customCommand, customSessionName);
    if (!mountedRef.current) {
      if (ptyResult.success && ptyResult.id) {
        window.electronAPI.ptyKill(ptyResult.id);
      }
      try { terminal.dispose(); } catch { /* ignore */ }
      return id;
    }
    if (ptyResult.success && ptyResult.id) {
      const ptyId = ptyResult.id;
      setInstances(prev => prev.map(i => i.id === id ? { ...i, ptyId } : i));
      // Wire input — count commands on Enter (CR/LF), not every keystroke
      terminal.onData((data) => {
        window.electronAPI.ptyWrite(ptyId, data);
        if (data.includes('\r') || data.includes('\n')) {
          incrementAction('terminalCommands');
        }
      });
      // Wire resize
      terminal.onResize(({ cols, rows }) => window.electronAPI.ptyResize(ptyId, cols, rows));
    }

    return id;
  }, [termCounter, initialCwd, incrementAction]);

  // Auto-create first terminal
  useEffect(() => {
    if (instances.length === 0) void createTerminal();
  }, []);

  // Listen for launch events
  useEffect(() => {
    const handleLaunchCustom = (e: Event) => {
      const detail = (e as CustomEvent).detail as { command: string | { filePath: string }; name: string };
      if (detail?.command) {
        void createTerminal(detail.command, detail.name || 'Terminal');
      }
    };

    const handleLaunchNormal = () => {
      void createTerminal();
    };

    window.addEventListener('launch-custom-terminal-tab', handleLaunchCustom);
    window.addEventListener('launch-tmux-terminal-tab', handleLaunchNormal);
    
    return () => {
      window.removeEventListener('launch-custom-terminal-tab', handleLaunchCustom);
      window.removeEventListener('launch-tmux-terminal-tab', handleLaunchNormal);
    };
  }, [createTerminal]);

  // Mount xterm into DOM when active changes
  useEffect(() => {
    if (!activeId) return;
    const inst = instances.find(i => i.id === activeId);
    if (!inst) return;

    const containerId = `term-container-${activeId}`;
    const el = document.getElementById(containerId) as HTMLDivElement | null;
    if (!el || inst.containerEl === el) return;

    inst.containerEl = el;
    inst.terminal.open(el);
    setTimeout(() => {
      try { inst.fitAddon.fit(); } catch (_fitErr: unknown) { /* terminal not yet visible */ void _fitErr; }
    }, 50);
  }, [activeId, instances]);

  // Resize handler
  useEffect(() => {
    const onResize = () => {
      instances.forEach(i => { try { i.fitAddon.fit(); } catch (_fitErr: unknown) { void _fitErr; } });
    };
    const obs = new ResizeObserver(onResize);
    if (containerRef.current) obs.observe(containerRef.current);
    return () => obs.disconnect();
  }, [instances]);

  const closeTerminal = (id: string) => {
    const current = instancesRef.current;
    const inst = current.find(i => i.id === id);
    if (inst?.ptyId) window.electronAPI.ptyKill(inst.ptyId);
    try { inst?.terminal.dispose(); } catch { /* ignore */ }
    const remaining = current.filter(i => i.id !== id);
    setInstances(prev => prev.filter(i => i.id !== id));
    setActiveId(prev => (prev === id ? (remaining.length > 0 ? remaining[remaining.length - 1].id : null) : prev));
  };

  return (
    <div className="h-full flex flex-col bg-base" ref={containerRef}>
      {/* Tab bar */}
      <div className="flex items-center bg-mantle border-b border-surface0 overflow-x-auto flex-shrink-0">
        {instances.map(inst => (
          <div key={inst.id}
            className={`flex items-center gap-1.5 px-3 py-1.5 cursor-pointer border-r border-surface0 text-xs
              ${activeId === inst.id ? 'bg-base text-text border-b-2 border-b-green' : 'bg-mantle text-subtext0 hover:bg-surface0'}`}
            onClick={() => setActiveId(inst.id)}>
            <span>⌨️ {inst.name}</span>
            {instances.length > 1 && (
              <button className="text-subtext0 hover:text-red ml-1"
                onClick={(e) => { e.stopPropagation(); closeTerminal(inst.id); }}>×</button>
            )}
          </div>
        ))}
        <button onClick={() => createTerminal()}
          className="px-3 py-1.5 text-subtext0 hover:text-green text-sm" title="New Terminal">+</button>
        <div className="ml-auto px-3 py-1.5 flex items-center gap-2 border-l border-surface0">
          <span className="text-[10px] text-green/70 font-mono uppercase tracking-wider">TMUX Powered</span>
          <span className="w-1.5 h-1.5 rounded-full bg-green animate-pulse" />
        </div>
      </div>

      {/* Terminal containers */}
      <div className="flex-1 relative overflow-hidden">
        {instances.map(inst => (
          <div key={inst.id} id={`term-container-${inst.id}`}
            className={`absolute inset-0 p-1 ${activeId === inst.id ? '' : 'hidden'}`} />
        ))}
      </div>
    </div>
  );
};

export default MultiTerminalPanel;
