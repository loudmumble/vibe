import React, { useState, useEffect, useCallback } from 'react';

export interface ToolStatus {
  found: boolean;
  path: string | null;
}

export function normalizeDetectedTools(raw: unknown): Record<string, ToolStatus> {
  const toolMap: Record<string, ToolStatus> = {};
  if (!raw || typeof raw !== 'object') return toolMap;

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === 'object' && 'name' in entry && typeof (entry as { name?: unknown }).name === 'string') {
        const rec = entry as { name: string; found?: unknown; path?: unknown };
        toolMap[rec.name] = {
          found: rec.found !== undefined ? Boolean(rec.found) : true,
          path: typeof rec.path === 'string' ? rec.path : null,
        };
      }
    }
    return toolMap;
  }

  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value && typeof value === 'object') {
      const rec = value as { found?: unknown; path?: unknown };
      toolMap[name] = {
        found: Boolean(rec.found),
        path: typeof rec.path === 'string' && rec.path.trim() ? rec.path : null,
      };
    } else if (typeof value === 'boolean') {
      toolMap[name] = { found: value, path: null };
    }
  }
  return toolMap;
}

const TOOL_DESCRIPTIONS: Record<string, { label: string; category: string; installHint: string }> = {
  ghidra:   { label: 'Ghidra',     category: 'Reverse Engineering', installHint: 'https://ghidra-sre.org/' },
  gdb:      { label: 'GDB',        category: 'Debugging',           installHint: 'sudo apt install gdb' },
  r2:       { label: 'Radare2',    category: 'Reverse Engineering', installHint: 'sudo apt install radare2' },
  radare2:  { label: 'Radare2',    category: 'Reverse Engineering', installHint: 'sudo apt install radare2' },
  checksec: { label: 'Checksec',   category: 'Binary Analysis',     installHint: 'pip install checksec' },
  strace:   { label: 'strace',     category: 'Debugging',           installHint: 'sudo apt install strace' },
  ltrace:   { label: 'ltrace',     category: 'Debugging',           installHint: 'sudo apt install ltrace' },
  pwndbg:   { label: 'pwndbg',     category: 'Exploitation',        installHint: 'https://github.com/pwndbg/pwndbg' },
  pwntools: { label: 'pwntools',   category: 'Exploitation',        installHint: 'pip install pwntools' },
  objdump:  { label: 'objdump',    category: 'Binary Analysis',     installHint: 'sudo apt install binutils' },
  nm:       { label: 'nm',         category: 'Binary Analysis',     installHint: 'sudo apt install binutils' },
  strings:  { label: 'strings',    category: 'Binary Analysis',     installHint: 'sudo apt install binutils' },
  file:     { label: 'file',       category: 'Binary Analysis',     installHint: 'sudo apt install file' },
};

const ToolDetector: React.FC = () => {
  const [tools, setTools] = useState<Record<string, ToolStatus> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const runDetection = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.detectTools();
      if (result.success && result.tools) {
        setTools(normalizeDetectedTools(result.tools));
      } else {
        setError(result.error ?? 'Detection failed');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runDetection();
  }, [runDetection]);

  const handleInstallHintClick = useCallback((id: string, hint: string) => {
    if (/^https?:\/\//i.test(hint)) {
      void window.electronAPI.openExternal(hint);
      return;
    }
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(hint).then(() => {
        setCopiedId(id);
        setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
      }).catch(() => {});
    }
  }, []);

  const categories = Array.from(
    new Set(Object.values(TOOL_DESCRIPTIONS).map(d => d.category))
  ).sort();

  const foundCount = tools ? Object.values(tools).filter(t => t.found).length : 0;
  const totalCount = tools ? Object.keys(tools).length : 0;

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-text">Security Tool Detection</h3>
        <div className="flex items-center gap-2">
          {tools && (
            <span className="text-xs text-subtext0">{foundCount}/{totalCount} found</span>
          )}
          <button
            type="button"
            onClick={() => { void runDetection(); }}
            disabled={loading}
            className="text-xs px-2 py-1 bg-surface0 hover:bg-surface1 text-text rounded transition-colors disabled:opacity-50"
          >
            {loading ? '⟳ Scanning…' : '↺ Rescan'}
          </button>
        </div>
      </div>

      {error && (
        <div className="text-xs text-red bg-red/10 border border-red/30 rounded px-3 py-2" role="alert">{error}</div>
      )}

      {loading && !tools && (
        <div className="flex items-center gap-2 text-xs text-subtext0 py-4 justify-center">
          <div className="w-3 h-3 border-2 border-subtext0 border-t-transparent rounded-full animate-spin" />
          Scanning installed tools…
        </div>
      )}

      {tools && categories.map(category => {
        const categoryTools = Object.entries(TOOL_DESCRIPTIONS)
          .filter(([, d]) => d.category === category)
          .filter(([id]) => id in tools)
          // deduplicate (radare2 and r2 both map to same label)
          .filter(([id], idx, arr) => arr.findIndex(([, d]) => d.label === TOOL_DESCRIPTIONS[id]?.label) === idx);

        if (categoryTools.length === 0) return null;
        return (
          <div key={category}>
            <div className="text-[10px] text-subtext0 uppercase tracking-widest font-bold mb-1.5">{category}</div>
            <div className="space-y-1">
              {categoryTools.map(([id, desc]) => {
                const status = tools[id];
                const isUrl = /^https?:\/\//i.test(desc.installHint);
                return (
                  <div key={id} className="flex items-center justify-between bg-surface0/50 rounded px-3 py-1.5">
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2 h-2 rounded-full flex-shrink-0"
                        style={{ backgroundColor: status.found ? 'var(--vibe-accent)' : '#f38ba8' }}
                        title={status.found ? `Found at ${status.path}` : 'Not installed'}
                      />
                      <span className="text-xs font-medium text-text">{desc.label}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      {status.found ? (
                        <span className="text-[10px] text-subtext0 font-mono truncate max-w-[160px]" title={status.path ?? ''}>
                          {status.path}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="text-[10px] text-subtext0 hover:text-text cursor-pointer transition-colors"
                          title={isUrl ? `Open ${desc.installHint}` : `Click to copy: ${desc.installHint}`}
                          onClick={() => handleInstallHintClick(id, desc.installHint)}
                        >
                          {copiedId === id ? 'Copied!' : desc.installHint}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default ToolDetector;
