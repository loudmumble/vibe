import React, { useState, useCallback, useEffect, useMemo } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { useAIStore, COMPACT_SYSTEM_PROMPT } from '../../stores/aiStore';
import { useTargetStore } from '../../stores/targetStore';

interface AnalysisResult {
  success: boolean;
  method?: string;
  disassembly?: string;
  headers?: string;
  strings?: string;
  analysis?: string;
  error?: string;
}

interface ParsedFunction {
  name: string;
  address?: string;
  decompiled: string;
}

/** Extract function blocks from objdump or Ghidra disassembly/decompilation output */
function parseFunctionsFromDisasm(disasm?: string): ParsedFunction[] {
  if (!disasm) return [];
  const lines = disasm.split('\n');
  const fns: ParsedFunction[] = [];
  const objdumpRe = /^([0-9a-fA-F]+)\s+<([^>]+)>:/;
  const ghidraRe  = /^\/\/\s*Function:\s*([^\s(@]+)(?:\s*(?:@|\()\s*(0x[0-9a-fA-F]+|[0-9a-fA-F]+)\)?)?/;

  let current: { name: string; address?: string; lines: string[] } | null = null;
  for (const line of lines) {
    const om = line.match(objdumpRe);
    const gm = om ? null : line.match(ghidraRe);
    if (om || gm) {
      if (current) {
        fns.push({
          name: current.name,
          address: current.address,
          decompiled: current.lines.join('\n').trim(),
        });
      }
      if (om) {
        const hex = om[1].replace(/^0+(?=[0-9a-fA-F])/, '');
        current = { name: om[2], address: `0x${hex}`, lines: [line] };
      } else if (gm) {
        const rawAddr = gm[2];
        const normalizedAddr = rawAddr
          ? (rawAddr.startsWith('0x') || rawAddr.startsWith('0X')
              ? rawAddr
              : `0x${rawAddr.replace(/^0+(?=[0-9a-fA-F])/, '')}`)
          : undefined;
        current = { name: gm[1], address: normalizedAddr, lines: [line] };
      }
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) {
    fns.push({
      name: current.name,
      address: current.address,
      decompiled: current.lines.join('\n').trim(),
    });
  }
  return fns;
}

const DecompilerPanel: React.FC = () => {
  const [binaryPath, setBinaryPath]   = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [result, setResult]           = useState<AnalysisResult | null>(null);
  const [activeTab, setActiveTab]     = useState<'disasm' | 'headers' | 'strings' | 'notes' | 'narration'>('disasm');
  const [narration, setNarration]     = useState('');
  const [isNarrating, setIsNarrating] = useState(false);
  const [narrationCollapsed, setNarrationCollapsed] = useState(false);
  const [selectedFuncName, setSelectedFuncName] = useState('');
  const { incrementAction, addXP }    = useGameStore();
  const storeBinaryPath               = useTargetStore(s => s.binaryPath);

  useEffect(() => {
    if (!binaryPath && storeBinaryPath) {
      setBinaryPath(storeBinaryPath);
    }
  }, [storeBinaryPath, binaryPath]);

  const parsedFunctions = useMemo(
    () => parseFunctionsFromDisasm(result?.disassembly),
    [result?.disassembly],
  );

  const selectedFunc = useMemo(
    () => parsedFunctions.find(f => f.name === selectedFuncName) ?? parsedFunctions[0] ?? null,
    [parsedFunctions, selectedFuncName],
  );

  const handleSelectFunction = useCallback((fn: ParsedFunction | null) => {
    setSelectedFuncName(fn?.name ?? '');
    useTargetStore.getState().selectFunction(
      fn ? { name: fn.name, address: fn.address, decompiled: fn.decompiled } : null,
    );
  }, []);

  const handleBreakInGdb = useCallback(() => {
    const store = useTargetStore.getState();
    if (binaryPath.trim()) {
      store.setTarget(binaryPath.trim());
    }
    const targetBp = selectedFunc?.address || selectedFunc?.name || 'main';
    store.addBreakpoint(targetBp);
    window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'debugger', target: 'bottom' } }));
  }, [binaryPath, selectedFunc]);

  const handleAskSecurityAgent = useCallback(() => {
    const store = useTargetStore.getState();
    if (binaryPath.trim()) {
      store.setTarget(binaryPath.trim());
    }
    if (selectedFunc) {
      store.selectFunction({
        name: selectedFunc.name,
        address: selectedFunc.address,
        decompiled: selectedFunc.decompiled,
      });
    }
    const prompt = store.buildAgentContextPrompt() || (binaryPath ? `Analyze binary \`${binaryPath}\`` : '');
    window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'agent' } }));
    if (prompt) {
      window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('vibe:agent-prompt', { detail: { prompt } }));
      }, 120);
    }
  }, [binaryPath, selectedFunc]);

  const openBinary = async () => {
    const r = await window.electronAPI.openFileDialog({
      properties: ['openFile'],
      filters: [{ name: 'Executables', extensions: ['elf', 'exe', 'bin', 'so', 'dll', 'wasm', 'dylib'] }],
    });
    if (!r.canceled && r.filePaths.length > 0) setBinaryPath(r.filePaths[0]);
  };

  const analyze = async () => {
    if (!binaryPath) return;
    setIsAnalyzing(true);
    setResult(null);
    setNarration('');
    setSelectedFuncName('');
    try {
      const r = await window.electronAPI.analyzeBinary(binaryPath);
      const analysisResult: AnalysisResult = {
        ...r,
        strings: Array.isArray(r.strings) ? r.strings.join('\n') : r.strings,
      };
      setResult(analysisResult);
      if (r.success) {
        const store = useTargetStore.getState();
        store.setTarget(binaryPath);
        const fns = parseFunctionsFromDisasm(analysisResult.disassembly);
        if (fns.length > 0) {
          const initialFn = fns.find(f => f.name === 'main') ?? fns[0];
          setSelectedFuncName(initialFn.name);
          store.selectFunction({
            name: initialFn.name,
            address: initialFn.address,
            decompiled: initialFn.decompiled,
          });
        }
        incrementAction('binariesAnalyzed');
        addXP(50, 'Binary analyzed');
        // Auto-narrate if we have disassembly
        if (analysisResult.disassembly) {
          narrateBinary(analysisResult);
        }
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setResult({ success: false, error: msg });
    } finally {
      setIsAnalyzing(false);
    }
  };

  /** Send decompiled code to AI for narration */
  const narrateBinary = useCallback(async (analysisData: AnalysisResult) => {
    setIsNarrating(true);
    setNarration('Analyzing decompiled code...');
    setActiveTab('narration');

    try {
      const aiState = useAIStore.getState();
      const codeSnippet = (analysisData.disassembly ?? '').slice(0, 6000);
      const stringsSnippet = (analysisData.strings ?? '').slice(0, 1000);

      const prompt = `You are a reverse engineer. Narrate this decompiled binary analysis.

## Decompiled / Disassembled Code:
\`\`\`
${codeSnippet}
\`\`\`

## Strings Found:
\`\`\`
${stringsSnippet}
\`\`\`

## Headers:
${(analysisData.headers ?? '').slice(0, 500)}

Provide:
1. **Summary**: What does this binary do?
2. **Key Functions**: List and explain the most important functions
3. **Vulnerabilities**: What security issues do you see? (buffer overflows, format strings, use-after-free, etc.)
4. **Exploitation Hints**: If exploitable, how would you approach it?
5. **Security Mitigations**: What protections are enabled/disabled?

Be specific. Reference actual function names and addresses from the code.`;

      const effectivePrompt = aiState.localModelMode
        ? COMPACT_SYSTEM_PROMPT
        : 'You are an expert binary reverse engineer embedded in Vibe IDE. Be thorough but concise.';

      if (aiState.provider === 'ollama') {
        const unsub = window.electronAPI.onOllamaStreamChunk((accumulated: string) => {
          setNarration(accumulated);
        });
        try {
          const r = await window.electronAPI.chatOllamaStream(
            [
              { role: 'system', content: effectivePrompt },
              { role: 'user', content: prompt },
            ],
            aiState.model,
          );
          setNarration(r.success ? (r.response ?? 'No narration generated.') : `Error: ${r.error}`);
        } finally {
          unsub();
        }
      } else {
        // Supports anthropic, openai, openrouter, llamacpp, google
        const allMessages = [
          { role: 'system', content: effectivePrompt },
          { role: 'user', content: prompt },
        ];
        const unsub = window.electronAPI.onCloudStreamChunk((accumulated: string) => {
          setNarration(accumulated);
        });
        try {
          const result = await window.electronAPI.chatCloudStream(aiState.provider, allMessages, aiState.model);
          if (!result.success) {
            setNarration(`Error: ${result.error}`);
            setIsNarrating(false);
            return;
          }
          setNarration(result.text ?? 'No narration generated.');
        } finally {
          unsub();
        }
      }

      addXP(30, 'Binary narration generated');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setNarration(`Narration error: ${msg}`);
    } finally {
      setIsNarrating(false);
    }
  }, [addXP]);

  const TABS = [
    { id: 'disasm'    as const, label: 'Disassembly' },
    { id: 'headers'   as const, label: 'Headers' },
    { id: 'strings'   as const, label: 'Strings' },
    { id: 'narration' as const, label: '\u{1F916} AI Narration' },
    { id: 'notes'     as const, label: 'Notes' },
  ];

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0 gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <span>{'\u{1F50D}'}</span>
          <span className="font-semibold text-sm">Decompiler / Binary Analysis</span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {result?.method && (
            <span className="text-xs text-subtext0">via {result.method}</span>
          )}
          {(result?.success || binaryPath.trim()) && (
            <>
              <button
                onClick={handleBreakInGdb}
                title="Queue breakpoint in GDB and switch to GDB panel"
                className="text-xs px-2 py-0.5 rounded bg-peach/20 text-peach border border-peach/30 hover:bg-peach/30"
              >
                🐞 Break in GDB
              </button>
              <button
                onClick={handleAskSecurityAgent}
                title="Send active binary/function context to Security Agent"
                className="text-xs px-2 py-0.5 rounded bg-mauve/20 text-mauve border border-mauve/30 hover:bg-mauve/30"
              >
                🤖 Ask Security Agent
              </button>
            </>
          )}
          {result?.success && narration && (
            <button
              onClick={() => setNarrationCollapsed(c => !c)}
              className="text-xs text-mauve hover:text-mauve/80"
            >
              {narrationCollapsed ? '\u{1F916} Show Narration' : '\u{1F916} Hide Narration'}
            </button>
          )}
        </div>
      </div>

      <div className="p-3 border-b border-surface0 flex gap-2">
        <input value={binaryPath} onChange={e => setBinaryPath(e.target.value)}
          placeholder="/path/to/binary" className="input text-sm flex-1" />
        <button onClick={openBinary} className="btn-secondary text-sm">{'\u{1F4C2}'}</button>
        <button onClick={analyze} disabled={!binaryPath || isAnalyzing} className="btn-primary text-sm">
          {isAnalyzing ? '\u23F3' : '\u26A1'} Analyze
        </button>
      </div>

      {result?.success && (
        <div className="flex items-center gap-1 px-3 py-1 border-b border-surface0 bg-crust flex-wrap">
          {TABS.map(t => (
            <button key={t.id} onClick={() => setActiveTab(t.id)}
              className={`tab-button ${activeTab === t.id ? 'tab-button-active' : 'tab-button-inactive'}`}>
              {t.label}
            </button>
          ))}
          {parsedFunctions.length > 0 && (
            <select
              value={selectedFunc?.name ?? ''}
              onChange={e => {
                const fn = parsedFunctions.find(f => f.name === e.target.value) ?? null;
                handleSelectFunction(fn);
              }}
              title="Select function for target context"
              className="ml-auto bg-surface0 border border-surface1 rounded px-2 py-0.5 text-xs font-mono text-text max-w-48"
            >
              {parsedFunctions.map(fn => (
                <option key={`${fn.address ?? ''}:${fn.name}`} value={fn.name}>
                  {fn.name}{fn.address ? ` (${fn.address})` : ''}
                </option>
              ))}
            </select>
          )}
          {result.disassembly && !narration && (
            <button onClick={() => narrateBinary(result)}
              disabled={isNarrating}
              className={`${parsedFunctions.length > 0 ? '' : 'ml-auto'} btn-secondary text-xs`}>
              {isNarrating ? '\u23F3 Narrating...' : '\u{1F916} Narrate'}
            </button>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-3">
        {!result && !isAnalyzing && (
          <div className="text-center text-subtext0 py-12">
            <div className="text-5xl mb-3">{'\u{1F4E6}'}</div>
            <p className="text-sm">Load a binary to analyze</p>
            <p className="text-xs mt-1 text-overlay0">ELF, PE, Mach-O, WASM, shared libs</p>
            <p className="text-xs mt-1 text-overlay0">Uses Ghidra if installed, else objdump/readelf</p>
            <p className="text-xs mt-2 text-mauve">AI narration auto-runs after analysis</p>
          </div>
        )}
        {isAnalyzing && (
          <div className="text-center text-mauve py-12">
            <div className="text-5xl mb-3 animate-pulse">{'\u23F3'}</div>
            <p className="text-sm">Analyzing binary...</p>
            <p className="text-xs mt-1 text-subtext0">Running Ghidra / objdump</p>
          </div>
        )}
        {result && !result.success && (
          <div className="text-center text-red py-8">
            <div className="text-4xl mb-2">{'\u26A0\uFE0F'}</div>
            <p className="text-sm">Analysis failed</p>
            <pre className="text-xs mt-2 text-subtext0 whitespace-pre-wrap">{result.error}</pre>
          </div>
        )}
        {result?.success && (
          <div className="font-mono text-xs">
            {activeTab === 'disasm' && (
              <pre className="whitespace-pre-wrap text-green overflow-x-auto">
                {result.disassembly?.slice(0, 50000) || 'No disassembly available'}
                {(result.disassembly?.length ?? 0) > 50000 && '\n\n... (truncated)'}
              </pre>
            )}
            {activeTab === 'headers' && (
              <pre className="whitespace-pre-wrap text-blue overflow-x-auto">
                {result.headers || 'No header info available'}
              </pre>
            )}
            {activeTab === 'strings' && (
              <pre className="whitespace-pre-wrap text-yellow overflow-x-auto">
                {result.strings || 'No strings extracted'}
              </pre>
            )}
            {activeTab === 'narration' && (
              <div className="text-text font-sans space-y-2">
                {isNarrating ? (
                  <div className="flex items-center gap-2 text-mauve animate-pulse">
                    <div className="w-3 h-3 border-2 border-mauve border-t-transparent rounded-full animate-spin" />
                    AI analyzing binary...
                  </div>
                ) : narration ? (
                  <div className={`${narrationCollapsed ? 'max-h-20 overflow-hidden' : ''}`}>
                    <div className="bg-surface0 rounded-lg p-3 border border-mauve/20">
                      <div className="flex items-center gap-2 mb-2">
                        <span>{'\u{1F916}'}</span>
                        <span className="text-sm font-semibold text-mauve">AI Binary Narration</span>
                      </div>
                      <pre className="whitespace-pre-wrap text-sm leading-relaxed">{narration}</pre>
                    </div>
                  </div>
                ) : (
                  <div className="text-center text-subtext0 py-4">
                    <p>No narration yet. Click "Narrate" or re-analyze the binary.</p>
                  </div>
                )}
              </div>
            )}
            {activeTab === 'notes' && (
              <div className="text-text space-y-2">
                <div className="panel p-3">
                  <p className="text-subtext0">{result.analysis || 'Analysis complete.'}</p>
                </div>
                <div className="panel p-3">
                  <p className="text-xs text-subtext0">Binary: <span className="text-text">{binaryPath}</span></p>
                  <p className="text-xs text-subtext0 mt-1">Method: <span className="text-text">{result.method}</span></p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default DecompilerPanel;
