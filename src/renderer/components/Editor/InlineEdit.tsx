import React, { useState, useRef, useEffect } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { useAIStore } from '../../stores/aiStore';
import { stripCodeFences } from './ai-completion';

/**
 * AI inline quick-edit (Ctrl+K) — Phase 8 / A2.
 * Prompt over a selection → model edits it → diff preview → accept/reject.
 * Local-first via the isolated non-streaming chatOllama IPC.
 */
export const InlineEdit: React.FC<{
  code: string;
  language: string;
  onAccept: (newCode: string) => void;
  onClose: () => void;
}> = ({ code, language, onAccept, onClose }) => {
  const [instruction, setInstruction] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  const generate = async () => {
    if (!instruction.trim() || loading) return;
    setLoading(true);
    setError('');
    try {
      const aiModel = useAIStore.getState().model || 'qwen3-coder';
      const prompt = `Edit the following ${language} code according to the instruction. Return ONLY the edited code — no explanation, no markdown fences.\n\nInstruction: ${instruction}\n\nCode:\n${code}`;
      const r = await window.electronAPI.chatOllama([{ role: 'user', content: prompt }], aiModel, undefined, 0.2, 2048);
      if (r.success && r.response) setResult(stripCodeFences(r.response));
      else setError(r.error || 'No response from the model. Is a local model running?');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Edit failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-16 bg-black/40" onClick={onClose}>
      <div className="w-[760px] max-w-[92vw] bg-surface0 border border-surface1 rounded-lg shadow-2xl overflow-hidden flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-3 py-2 border-b border-surface1">
          <span className="text-mauve text-sm font-semibold">✦ AI Edit</span>
          <input
            ref={inputRef}
            value={instruction}
            onChange={e => setInstruction(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') generate(); else if (e.key === 'Escape') onClose(); }}
            placeholder="Describe the change (e.g. add error handling, convert to async)…"
            className="flex-1 bg-base text-text px-3 py-1.5 rounded text-sm outline-none border border-surface1 focus:border-mauve"
          />
          <button onClick={generate} disabled={!instruction.trim() || loading}
            className="text-xs bg-mauve/20 text-mauve hover:bg-mauve/30 disabled:opacity-40 px-3 py-1.5 rounded whitespace-nowrap">
            {loading ? '⏳ Editing…' : result ? '↻ Regenerate' : '✦ Generate'}
          </button>
        </div>

        {error && <div className="px-3 py-2 text-xs text-red">{error}</div>}

        {result !== null && (
          <>
            <div className="h-80 border-y border-surface1">
              <DiffEditor
                height="100%"
                language={language}
                original={code}
                modified={result}
                theme="vibe-dark"
                options={{ readOnly: true, renderSideBySide: true, fontSize: 13, minimap: { enabled: false } }}
              />
            </div>
            <div className="flex items-center justify-end gap-2 px-3 py-2">
              <button onClick={onClose} className="text-xs text-subtext0 hover:text-text px-3 py-1.5 rounded">Reject (Esc)</button>
              <button onClick={() => onAccept(result)} className="text-xs bg-green/20 text-green hover:bg-green/30 px-3 py-1.5 rounded">✓ Accept</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default InlineEdit;
