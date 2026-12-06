import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useEditorStore } from '../../stores/editorStore';

/** Subsequence fuzzy match (VS Code-style Ctrl+P). */
const fuzzy = (q: string, s: string): boolean => {
  if (!q) return true;
  const ql = q.toLowerCase();
  const sl = s.toLowerCase();
  let qi = 0;
  for (let i = 0; i < sl.length && qi < ql.length; i++) if (sl[i] === ql[qi]) qi++;
  return qi === ql.length;
};

export const QuickOpen: React.FC<{ rootPath: string; onClose: () => void }> = ({ rootPath, onClose }) => {
  const [files, setFiles] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const openFileByPath = useEditorStore(s => s.openFileByPath);

  useEffect(() => {
    inputRef.current?.focus();
    let cancelled = false;
    window.electronAPI.listAllFiles(rootPath).then(r => {
      if (!cancelled && r.success && r.files) setFiles(r.files);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [rootPath]);

  const filtered = useMemo(() => files.filter(f => fuzzy(query, f)).slice(0, 50), [files, query]);
  useEffect(() => { setSel(0); }, [query]);

  const open = (rel: string) => {
    const abs = rootPath.replace(/\/+$/, '') + '/' + rel;
    void openFileByPath(abs);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-24 bg-black/40" onClick={onClose}>
      <div className="w-[560px] max-w-[90vw] bg-surface0 border border-surface1 rounded-lg shadow-2xl overflow-hidden" onClick={e => e.stopPropagation()}>
        <input
          ref={inputRef}
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel(s => Math.min(s + 1, filtered.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(s => Math.max(s - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); if (filtered[sel]) open(filtered[sel]); }
            else if (e.key === 'Escape') onClose();
          }}
          placeholder="Go to file…"
          className="w-full bg-base text-text px-4 py-3 outline-none text-sm border-b border-surface1"
        />
        <div className="max-h-80 overflow-y-auto">
          {filtered.length === 0 && <div className="px-4 py-3 text-xs text-subtext0">No files</div>}
          {filtered.map((f, i) => {
            const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
            const name = f.split('/').pop();
            return (
              <div
                key={f}
                onClick={() => open(f)}
                onMouseEnter={() => setSel(i)}
                className={`px-4 py-1.5 text-xs cursor-pointer flex items-center gap-1 ${i === sel ? 'bg-mauve/20 text-text' : 'text-subtext0 hover:bg-surface1'}`}
              >
                <span className="text-text">{name}</span>
                <span className="text-overlay0 truncate">{dir}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default QuickOpen;
