import React, { useState, useRef, useEffect } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { useTargetStore, parseGdbCrashOutput } from '../../stores/targetStore';

interface Breakpoint { id: string; gdbNum?: number; location: string; enabled: boolean }
interface Register   { name: string; value: string }

const QUICK_CMDS = ['info registers', 'bt', 'list', 'info breakpoints', 'x/32xg $rsp', 'x/s $rdi', 'info proc mappings'];

// Strip ANSI/terminal control sequences from the gdb PTY stream.
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b[=>]/g, '');

const GDBPanel: React.FC = () => {
  const [binaryPath, setBinaryPath]   = useState('');
  const [command, setCommand]         = useState('');
  const [output, setOutput]           = useState('');
  const [sessionActive, setSessionActive] = useState(false);
  const [breakpoints, setBreakpoints] = useState<Breakpoint[]>([]);
  const [registers, setRegisters]     = useState<Register[]>([]);
  const [bpInput, setBpInput]         = useState('');
  const [args, setArgs]               = useState('');
  const outputRef                     = useRef<HTMLDivElement>(null);
  const lastCrashKeyRef               = useRef<string>('');
  const nextBpNumRef                  = useRef<number>(1);
  const sessionActiveRef              = useRef<boolean>(false);
  sessionActiveRef.current            = sessionActive;
  const { incrementAction, addXP }    = useGameStore();

  const storeBinaryPath   = useTargetStore(s => s.binaryPath);
  const queuedBreakpoints = useTargetStore(s => s.breakpoints);
  const crashContext      = useTargetStore(s => s.crashContext);

  useEffect(() => {
    if (!binaryPath && storeBinaryPath) {
      setBinaryPath(storeBinaryPath);
    }
  }, [storeBinaryPath, binaryPath]);

  // Listen for CodeLens / App.tsx "Debug function" events
  useEffect(() => {
    const handleDebugTarget = (e: Event) => {
      const detail = (e as CustomEvent<{ filePath?: string; binaryPath?: string; funcName?: string }>).detail;
      const targetPath = detail?.binaryPath || detail?.filePath;
      if (targetPath) {
        setBinaryPath(targetPath);
        useTargetStore.getState().setTarget(targetPath);
      }
      if (detail?.funcName) {
        setBpInput(detail.funcName);
        useTargetStore.getState().addBreakpoint(detail.funcName);
        if (sessionActiveRef.current) {
          void window.electronAPI.gdbSend(`break ${detail.funcName}`);
        }
      }
    };
    window.addEventListener('vibe:gdb-debug-target', handleDebugTarget);
    return () => window.removeEventListener('vibe:gdb-debug-target', handleDebugTarget);
  }, []);

  // Subscribe to the persistent gdb session's streamed output.
  useEffect(() => {
    const offData = window.electronAPI.onGdbData((d) => setOutput(prev => (prev + stripAnsi(d)).slice(-20000)));
    const offExit = window.electronAPI.onGdbExit(() => {
      setSessionActive(false);
      setOutput(prev => prev + '\n[gdb session ended]\n');
    });
    return () => { offData(); offExit(); };
  }, []);

  useEffect(() => { outputRef.current?.scrollTo(0, outputRef.current.scrollHeight); }, [output]);

  // Best-effort register sidebar (deduplicated) + crash detection from accumulated GDB output.
  useEffect(() => {
    const regMap = new Map<string, string>();
    for (const line of output.split('\n')) {
      const m = line.match(/^([a-z][a-z0-9]+)\s+(0x[0-9a-f]+)\b/);
      if (m) regMap.set(m[1], m[2]);
    }
    if (regMap.size > 0) {
      setRegisters(Array.from(regMap.entries()).map(([name, value]) => ({ name, value })).slice(-24));
    }

    const crash = parseGdbCrashOutput(output);
    if (crash) {
      const crashKey = [
        crash.signal ?? '',
        crash.faultingAddress ?? '',
        Object.keys(crash.registers ?? {}).length,
        crash.backtrace?.length ?? 0,
      ].join('|');
      if (crashKey !== lastCrashKeyRef.current) {
        lastCrashKeyRef.current = crashKey;
        useTargetStore.getState().recordCrash(crash);
      }
    }
  }, [output]);

  const startSession = async () => {
    if (!binaryPath) { setOutput('[-] No binary loaded\n'); return false; }
    setOutput('');
    setRegisters([]);
    setBreakpoints([]);
    nextBpNumRef.current = 1;
    lastCrashKeyRef.current = '';
    useTargetStore.getState().setTarget(binaryPath);
    const r = await window.electronAPI.gdbStart(binaryPath, args, undefined);
    if (r.success) { setSessionActive(true); return true; }
    setOutput(`[-] ${r.error || 'Failed to start gdb'}\n`);
    return false;
  };

  const stopSession = async () => {
    await window.electronAPI.gdbStop();
    setSessionActive(false);
  };

  // Send a command to the (authoritative) main-side gdb session. Gating lives on
  // the main side, so this works even immediately after startSession() resolves.
  const send = async (cmd: string) => {
    const r = await window.electronAPI.gdbSend(cmd);
    if (!r.success) { setOutput(prev => prev + `[-] ${r.error}\n`); return; }
    const m = cmd.match(/^(?:break|b)\s+(.+)$/);
    if (m) {
      const gdbNum = nextBpNumRef.current++;
      setBreakpoints(prev => [...prev, { id: crypto.randomUUID(), gdbNum, location: m[1], enabled: true }]);
      incrementAction('exploitsBuilt');
      addXP(25, 'Breakpoint set');
    }
  };

  const removeBreakpoint = async (bp: Breakpoint) => {
    if (sessionActive) {
      const delCmd = bp.gdbNum !== undefined ? `delete ${bp.gdbNum}` : `clear ${bp.location}`;
      await send(delCmd);
    }
    setBreakpoints(bps => bps.filter(b => b.id !== bp.id));
  };

  const handleCommand = async () => {
    if (!command.trim()) return;
    await send(command.trim());
    setCommand('');
  };

  const addBreakpoint = async () => {
    if (!bpInput) return;
    await send(`break ${bpInput}`);
    setBpInput('');
  };

  const applyQueuedBreakpoints = async () => {
    if (!sessionActive || queuedBreakpoints.length === 0) return;
    for (const bp of queuedBreakpoints) {
      const target = /^0x[0-9a-fA-F]+$/.test(bp) ? `*${bp}` : bp;
      await send(`b ${target}`);
    }
  };

  const sendCrashToExploitGen = () => {
    window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'exploitgen' } }));
  };

  const sendCrashToAgent = () => {
    const prompt = useTargetStore.getState().buildAgentContextPrompt();
    window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
    if (prompt) {
      window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
      }, 120);
    }
  };

  const autoAnalyze = async () => {
    const ok = sessionActive || await startSession();
    if (!ok) return;
    for (const c of ['set pagination off', 'info functions', 'info sources', 'bt', 'info registers', 'x/32xg $rsp']) {
      await send(c);
    }
  };

  const outputLines = output.split('\n');
  const crashLocation = crashContext?.faultingAddress || crashContext?.registers?.rip || crashContext?.registers?.eip;

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0">
        <span>🐞</span>
        <span className="font-semibold text-sm">GDB Debugger</span>
        <span className={`ml-auto text-[10px] px-2 py-0.5 rounded ${sessionActive ? 'bg-green/20 text-green' : 'bg-surface0 text-subtext0'}`}>
          {sessionActive ? '● session active' : '○ no session'}
        </span>
      </div>

      <div className="p-3 border-b border-surface0 space-y-2">
        <div className="flex gap-2">
          <input value={binaryPath} onChange={e => setBinaryPath(e.target.value)}
            placeholder="/path/to/binary" className="input text-sm flex-1" />
          <button onClick={() => window.electronAPI.openFileDialog({ properties: ['openFile'] }).then(r => r.filePaths[0] && setBinaryPath(r.filePaths[0]))}
            className="btn-secondary text-sm">📂</button>
          {sessionActive ? (
            <button onClick={stopSession} className="btn-secondary text-sm text-red">Stop</button>
          ) : (
            <button onClick={startSession} disabled={!binaryPath} className="btn-primary text-sm">Load / Start</button>
          )}
          <button onClick={autoAnalyze} disabled={!binaryPath} className="btn-secondary text-sm">Auto Analyze</button>
        </div>
        <input value={args} onChange={e => setArgs(e.target.value)}
          placeholder="Program arguments (set before Load / Start)" className="input text-xs w-full" />
      </div>

      <div className="flex gap-1 px-3 py-1.5 border-b border-surface0 flex-wrap">
        {QUICK_CMDS.map(cmd => (
          <button key={cmd} onClick={() => send(cmd)} disabled={!sessionActive}
            className="text-xs bg-surface0 hover:bg-surface1 disabled:opacity-40 px-2 py-0.5 rounded text-text">{cmd}</button>
        ))}
      </div>

      {crashContext && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-red/30 bg-red/10 text-xs flex-wrap">
          <span className="font-semibold text-red">
            💥 Crash: {crashContext.signal || 'SIGNAL'}
          </span>
          {crashLocation && (
            <span className="font-mono text-text">@ {crashLocation}</span>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <button
              onClick={sendCrashToExploitGen}
              className="px-2 py-0.5 rounded bg-peach/20 text-peach border border-peach/30 hover:bg-peach/30"
            >
              Send Crash → ExploitGen
            </button>
            <button
              onClick={sendCrashToAgent}
              className="px-2 py-0.5 rounded bg-mauve/20 text-mauve border border-mauve/30 hover:bg-mauve/30"
            >
              Send Crash → Security Agent
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden min-h-0">
        {/* Output */}
        <div className="flex-1 flex flex-col">
          <div ref={outputRef} className="flex-1 overflow-y-auto p-3 font-mono text-xs space-y-0.5 bg-base">
            {output.length === 0 && (
              <div className="text-subtext0 text-center py-8">Load a binary to start a persistent GDB session</div>
            )}
            {outputLines.map((line, i) => (
              <div key={i} className={`whitespace-pre-wrap leading-relaxed ${
                line.includes('Breakpoint') || line.startsWith('[+]') ? 'text-green' :
                line.startsWith('[-]') || line.includes('Error') || line.includes('No such') ? 'text-red' :
                line.startsWith('(gdb)') ? 'text-mauve' : 'text-text'
              }`}>{line}</div>
            ))}
          </div>

          <div className="flex gap-2 p-2 border-t border-surface0">
            <span className="text-mauve text-xs self-center font-mono">(gdb)</span>
            <input value={command} onChange={e => setCommand(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleCommand()}
              placeholder={sessionActive ? 'GDB command...' : 'Load a binary first'} className="input text-xs flex-1 font-mono" />
            <button onClick={handleCommand} disabled={!sessionActive} className="btn-primary text-xs">Send</button>
            <button onClick={() => setOutput('')} className="btn-secondary text-xs">Clear</button>
          </div>
        </div>

        {/* Side: breakpoints + registers */}
        <div className="w-44 border-l border-surface0 flex flex-col text-xs overflow-hidden">
          <div className="px-2 py-1 border-b border-surface0 bg-crust">
            <div className="flex gap-1">
              <input value={bpInput} onChange={e => setBpInput(e.target.value)}
                placeholder="main / 0x..." className="input text-xs flex-1 min-w-0" style={{ fontSize: 10 }} />
              <button onClick={addBreakpoint} disabled={!sessionActive} className="text-green disabled:opacity-40 flex-shrink-0">+</button>
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {queuedBreakpoints.length > 0 && (
              <>
                <div className="px-2 py-1 text-mauve font-semibold text-xs border-b border-surface0 flex items-center justify-between gap-1">
                  <span>Queued ({queuedBreakpoints.length})</span>
                  <button
                    onClick={applyQueuedBreakpoints}
                    disabled={!sessionActive}
                    title="Send queued breakpoints to running GDB session"
                    className="text-[10px] px-1.5 py-0.5 rounded bg-mauve/20 text-mauve hover:bg-mauve/30 disabled:opacity-40"
                  >
                    Apply Breakpoints
                  </button>
                </div>
                {queuedBreakpoints.map(bp => (
                  <div key={bp} className="flex items-center gap-1 px-2 py-0.5 hover:bg-surface0">
                    <span className="text-yellow">○</span>
                    <span className="truncate font-mono text-text">{bp}</span>
                    <button
                      onClick={() => useTargetStore.getState().removeBreakpoint(bp)}
                      className="text-red ml-auto flex-shrink-0"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </>
            )}
            {breakpoints.length > 0 && (
              <>
                <div className="px-2 py-1 text-subtext0 font-semibold text-xs border-b border-surface0">Breakpoints</div>
                {breakpoints.map(bp => (
                  <div key={bp.id} className="flex items-center gap-1 px-2 py-0.5 hover:bg-surface0">
                    <span className="text-green">●</span>
                    <span className="truncate text-text">{bp.location}</span>
                    <button onClick={() => void removeBreakpoint(bp)}
                      className="text-red ml-auto flex-shrink-0">×</button>
                  </div>
                ))}
              </>
            )}
            {registers.length > 0 && (
              <>
                <div className="px-2 py-1 text-subtext0 font-semibold text-xs border-b border-surface0 mt-1">Registers</div>
                {registers.map(r => (
                  <div key={r.name} className="flex items-center gap-1 px-2 py-0.5 font-mono text-xs">
                    <span className="text-blue w-8 flex-shrink-0">{r.name}</span>
                    <span className="text-text truncate">{r.value}</span>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default GDBPanel;
