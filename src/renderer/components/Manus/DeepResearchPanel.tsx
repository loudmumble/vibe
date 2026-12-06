import React, { useState, useEffect, useRef } from 'react';
import { useChatSession, ChatTranscript } from '../shared/useChatSession';

export const DeepResearchPanel: React.FC = () => {
  const chatId = useRef<string>(`manus-${crypto.randomUUID().slice(0, 8)}`);
  // Manus is multi-step (it can delegate to sub-agents); give it generous iterations.
  const { entries, todos, busy, streamingText, send, stop } = useChatSession(chatId.current, 'manus', { maxIterations: 60 });
  const [input, setInput] = useState('');
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [entries, streamingText, todos]);

  const handleSearch = () => {
    if (!input.trim() || busy) return;
    const userContent = input.trim();
    setInput('');
    // Carry recent turns so follow-ups keep context (no stop+restart needed).
    const history = entries.filter(e => e.role !== 'tool')
      .slice(-8).map(e => `${e.role === 'user' ? 'User' : 'Manus'}: ${e.text ?? ''}`).join('\n\n');
    const prompt = history ? `[Conversation so far]\n${history}\n\n[New request]\n${userContent}` : userContent;
    void send(prompt, userContent);
  };

  return (
    <div className="flex flex-col h-full bg-base overflow-hidden">
      <div className="flex-shrink-0 p-4 border-b border-surface0 bg-mantle">
        <h2 className="text-xl font-bold text-mauve flex items-center gap-2"><span>🧠</span> Manus Research</h2>
        <p className="text-xs text-subtext0 mt-1">Deep, autonomous research &amp; multi-step synthesis</p>
      </div>

      <div className="flex-1 overflow-y-auto p-4 scrollbar-thin">
        {entries.length === 0 && !busy ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-8 opacity-60">
            <div className="text-5xl mb-4">🔍</div>
            <h3 className="text-lg font-medium text-text mb-2">Omnisearch Oracle</h3>
            <p className="text-sm text-subtext0 max-w-sm">
              Ask Manus to research complex topics, CVEs, or architectural patterns. It will
              autonomously search, analyze, and synthesize findings.
            </p>
          </div>
        ) : (
          <ChatTranscript entries={entries} todos={todos} streamingText={streamingText} busy={busy} />
        )}
        <div ref={chatEndRef} />
      </div>

      <div className="p-4 bg-mantle border-t border-surface0">
        {busy && (
          <div className="flex items-center justify-center mb-2">
            <button onClick={stop} className="text-xs text-red/70 hover:text-red border border-red/30 hover:border-red/60 rounded px-3 py-1 transition-colors">
              Stop Research
            </button>
          </div>
        )}
        <div className="relative">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleSearch(); }}
            placeholder={busy ? 'Researching… (queue a follow-up after it finishes)' : 'What should I research deeply?'}
            className="w-full bg-surface0 text-text rounded-full pl-4 pr-12 py-3 border border-surface1 focus:outline-none focus:border-mauve"
            disabled={busy}
          />
          <button
            onClick={handleSearch}
            disabled={!input.trim() || busy}
            className="absolute right-2 top-1/2 -translate-y-1/2 p-2 bg-mauve text-base rounded-full hover:opacity-90 disabled:opacity-50 transition-all font-bold"
          >
            ⏎
          </button>
        </div>
        <p className="text-[10px] text-center text-subtext0 mt-2">Autonomous multi-step research may take several iterations</p>
      </div>
    </div>
  );
};

export default DeepResearchPanel;
