import React, { useState, useRef, useEffect, useCallback } from 'react';
import MarkdownMessage from '../shared/MarkdownMessage';
import { useAIStore, trimMessagesByCharBudget, COMPACT_SYSTEM_PROMPT, PROVIDER_LABELS, AIProvider } from '../../stores/aiStore';
import { useGameStore } from '../../stores/gameStore';
import { useEditorStore } from '../../stores/editorStore';
import { ClassicAgentPanel } from '../Agent/ClassicAgentPanel';
import { extractPastedImages, toImagePayload, type PastedImage } from '../Agent/sharedAgentUtils';

declare const window: Window & { __anthropic?: unknown; __openai?: unknown };

const PROVIDER_ORDER: AIProvider[] = ['ollama', 'llamacpp', 'anthropic', 'openai', 'google', 'openrouter'];

const LOCAL_PROVIDERS: AIProvider[] = ['ollama', 'llamacpp'];

/** Stream via Ollama IPC */
const streamOllama = async (
  sessionId: string,
  messageId: string,
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  systemPrompt: string,
  model: string,
  isRequestActive: () => boolean,
  temperature?: number,
  maxTokens?: number,
  images?: Array<{ media_type: string; data: string }>,
): Promise<string> => {
  let pendingChunk: string | null = null;
  let rafId: number | null = null;
  const flushChunk = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (pendingChunk === null) return;
    const text = pendingChunk;
    pendingChunk = null;
    if (isRequestActive()) {
      useAIStore.getState().updateMessage(sessionId, messageId, text);
    }
  };
  const unsub = window.electronAPI.onOllamaStreamChunk((accumulated: string) => {
    if (!isRequestActive()) return;
    pendingChunk = accumulated;
    if (rafId === null) {
      rafId = window.requestAnimationFrame(flushChunk);
    }
  });
  try {
    const result = await window.electronAPI.chatOllamaStream(
      [{ role: 'system' as const, content: systemPrompt }, ...messages],
      model,
      undefined,
      temperature,
      maxTokens,
      images,
    );
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingChunk = null;
    if (!isRequestActive()) return '';
    if (!result.success) throw new Error(result.error || 'Ollama streaming failed');
    const response = result.response ?? '';
    useAIStore.getState().updateMessage(sessionId, messageId, response);
    return response;
  } finally {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    unsub();
  }
};

/** Non-streaming Ollama fallback */
const callOllama = async (
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  systemPrompt: string,
  model: string,
  temperature?: number,
  maxTokens?: number,
  images?: Array<{ media_type: string; data: string }>,
): Promise<string> => {
  const result = await window.electronAPI.chatOllama(
    [{ role: 'system' as const, content: systemPrompt }, ...messages],
    model,
    undefined,
    temperature,
    maxTokens,
    images,
  );
  if (!result.success) throw new Error(result.error || 'Ollama request failed');
  return result.response ?? '';
};

const AIPanel: React.FC = () => {
  const [input, setInput]             = useState('');
  const [pastedImages, setPastedImages] = useState<PastedImage[]>([]);
  const messagesEnd                   = useRef<HTMLDivElement>(null);
  const textareaRef                   = useRef<HTMLTextAreaElement>(null);
  const activeRequestRef              = useRef<{ requestId: string; sessionId: string; cancelled: boolean; flush?: () => void } | null>(null);
  const [exportStatus, setExportStatus] = useState('');
  const [simpleAgentMode, setSimpleAgentMode] = useState(false);
  const [localModel, setLocalModel]   = useState('');
  // Canonical model list from the single source of truth (ModelManager / provider
  // registry configured in Settings) — grouped by provider. No hardcoded per-panel lists.
  const [ssotModels, setSsotModels]   = useState<Record<string, string[]>>({});

  const {
    sessions, activeSessionId, createSession, setActiveSession, deleteSession,
    addMessage, clearSession, getActiveSession, setSessionLoading, updateMessage,
    provider, model, setProvider, setModel,
    availableModels,
    ollamaStatus, anthropicConfigured, openaiConfigured,
    systemPrompt, temperature, maxTokens,
    localModelMode,
    getHistoryCharBudget,
    systemPromptPresets, activePresetId, setActivePreset,
  } = useAIStore();

  const { addXP, incrementAction, recordProviderUse } = useGameStore();
  const { getActiveFile } = useEditorStore();

  const session  = getActiveSession();
  const messages = session?.messages ?? [];
  const sessionLoading = session?.isLoading ?? false;

  // Sync localModel text field with store on provider change
  useEffect(() => {
    setLocalModel(model);
  }, [provider, model]);

  useEffect(() => { messagesEnd.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages.length]);

  useEffect(() => {
    if (sessions.length === 0) createSession();
  }, []);

  // Load the canonical model list from the SSOT (same source ModelsPanel/Settings use).
  useEffect(() => {
    window.electronAPI.orchestratorModels()
      .then((r: { success?: boolean; models?: Array<{ id: string; provider: string }> }) => {
        if (!r?.success || !Array.isArray(r.models)) return;
        const grouped: Record<string, string[]> = {};
        for (const m of r.models) (grouped[m.provider] ??= []).push(m.id);
        setSsotModels(grouped);
      })
      .catch(() => { /* registry not ready — datalist falls back to live availableModels */ });
  }, []);

  // Effective model: use localModel text if user edited it, else store model
  const effectiveModel = localModel.trim() || model;

  const handleProviderChange = (p: string) => {
    setProvider(p as AIProvider);
    // Switch model to first suggested for this provider if available
    const suggested = ssotModels[p] ?? [];
    const localOpts = (availableModels as Record<string, string[] | undefined>)[p] ?? [];
    const firstModel = localOpts[0] ?? suggested[0] ?? '';
    if (firstModel) {
      setModel(firstModel);
      setLocalModel(firstModel);
    }
  };

  const handleModelCommit = () => {
    if (localModel.trim()) setModel(localModel.trim());
  };

  const handlePresetChange = (presetId: string) => {
    // setActivePreset(null) restores DEFAULT_SYSTEM_PROMPT instead of clearing to ''
    setActivePreset(presetId || null);
  };

  const handleStop = useCallback(() => {
    const active = activeRequestRef.current;
    if (!active) return;
    active.flush?.();
    active.cancelled = true;
    activeRequestRef.current = null;
    if (provider === 'ollama' && typeof window.electronAPI.abortOllama === 'function') {
      void window.electronAPI.abortOllama(active.requestId).catch(() => { /* best effort */ });
    }
    setSessionLoading(active.sessionId, false);
  }, [provider, setSessionLoading]);

  const handleExportTrainingData = async () => {
    const msgData = messages.map(m => ({ role: m.role, content: m.content }));
    const r = await window.electronAPI.exportTrainingData(msgData);
    if (r.success) {
      setExportStatus(`✅ Exported ${r.pairs} training pairs to ${r.path}`);
      addXP(25, 'Training data exported');
    } else {
      setExportStatus(`❌ ${r.error}`);
    }
    setTimeout(() => setExportStatus(''), 5000);
  };

  const handleExportJSONL = async () => {
    const pairs: string[] = [];
    pairs.push(JSON.stringify({
      metadata: { exportedAt: new Date().toISOString(), provider, model, localModelMode, messageCount: messages.length },
    }));
    for (let i = 0; i < messages.length - 1; i++) {
      if (messages[i].role === 'user' && messages[i + 1].role === 'assistant') {
        pairs.push(JSON.stringify({
          conversations: [
            { from: 'human', value: messages[i].content },
            { from: 'gpt', value: messages[i + 1].content },
          ],
        }));
      }
    }
    if (pairs.length <= 1) {
      setExportStatus('❌ Need at least one Q&A pair');
      setTimeout(() => setExportStatus(''), 3000);
      return;
    }
    const r = await window.electronAPI.saveFileDialog({
      title: 'Export Session as JSONL',
      defaultPath: `vibe-session-${Date.now()}.jsonl`,
      filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
    });
    if (r.canceled || !r.filePath) return;
    const writeResult = await window.electronAPI.writeFile(r.filePath, pairs.join('\n') + '\n');
    if (writeResult.success) {
      setExportStatus(`✅ Exported ${pairs.length} pairs to ${r.filePath}`);
      addXP(25, 'Session exported as JSONL');
    } else {
      setExportStatus(`❌ ${writeResult.error}`);
    }
    setTimeout(() => setExportStatus(''), 5000);
  };

  const handleSend = useCallback(async () => {
    if (!input.trim() || sessionLoading) return;

    const sid = activeSessionId ?? createSession();
    if (!activeSessionId) setActiveSession(sid);

    const requestId = crypto.randomUUID();
    activeRequestRef.current = { requestId, sessionId: sid, cancelled: false };
    const isRequestActive = () =>
      activeRequestRef.current?.requestId === requestId && !activeRequestRef.current.cancelled;

    const userText = input.trim();
    setInput('');
    const imagePayload = pastedImages.length ? toImagePayload(pastedImages) : undefined;
    setPastedImages([]);

    const activeFile = getActiveFile();
    const ctx = activeFile
      ? `\n\n[Current file: ${activeFile.name}]\n\`\`\`${activeFile.language}\n${activeFile.content.slice(0, 3000)}\n\`\`\``
      : '';

    addMessage({ role: 'user', content: userText });

    const assistantMsgId = crypto.randomUUID();
    useAIStore.setState(s => ({
      sessions: s.sessions.map(sess =>
        sess.id === sid
          ? { ...sess, messages: [...sess.messages, { id: assistantMsgId, role: 'assistant' as const, content: '', timestamp: Date.now() }], updatedAt: Date.now() }
          : sess
      ),
    }));

    setSessionLoading(sid, true);
    incrementAction('aiInteractions');
    addXP(5, 'AI query');
    recordProviderUse(provider);

    const charBudget = getHistoryCharBudget();
    const rawHistory = (session?.messages ?? []).map(m => ({
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
    }));
    rawHistory.push({ role: 'user', content: userText + ctx });

    const historyMessages = trimMessagesByCharBudget(rawHistory, charBudget) as Array<{
      role: 'user' | 'assistant' | 'system';
      content: string;
    }>;

    const effectivePrompt = localModelMode ? COMPACT_SYSTEM_PROMPT : systemPrompt;
    const sendModel = effectiveModel;

    try {
      if (provider === 'ollama') {
        try {
          await streamOllama(sid, assistantMsgId, historyMessages, effectivePrompt, sendModel, isRequestActive, temperature, maxTokens, imagePayload);
        } catch (_e: unknown) {
          if (!isRequestActive()) return;
          const response = await callOllama(historyMessages, effectivePrompt, sendModel, temperature, maxTokens, imagePayload);
          if (!isRequestActive()) return;
          updateMessage(sid, assistantMsgId, response);
        }
      } else {
        // All cloud/compatible providers: anthropic, openai, google, openrouter, llamacpp
        const allMessages = [
          { role: 'system' as const, content: effectivePrompt },
          ...historyMessages,
        ];
        let pendingCloudText: string | null = null;
        let cloudRafId: number | null = null;
        const flushCloudText = () => {
          if (cloudRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(cloudRafId);
            cloudRafId = null;
          }
          if (pendingCloudText !== null && isRequestActive()) {
            const text = pendingCloudText;
            pendingCloudText = null;
            useAIStore.getState().updateMessage(sid, assistantMsgId, text);
          }
        };
        if (activeRequestRef.current?.requestId === requestId) {
          activeRequestRef.current.flush = flushCloudText;
        }
        const unsub = window.electronAPI.onCloudStreamChunk((accumulated: string) => {
          if (!isRequestActive()) return;
          pendingCloudText = accumulated;
          if (cloudRafId === null) {
            if (typeof requestAnimationFrame === 'function') {
              cloudRafId = requestAnimationFrame(() => {
                cloudRafId = null;
                flushCloudText();
              });
            } else {
              flushCloudText();
            }
          }
        });
        try {
          const result = await window.electronAPI.chatCloudStream(provider, allMessages, sendModel, temperature, maxTokens, imagePayload);
          flushCloudText();
          if (!isRequestActive()) return;
          if (!result.success) throw new Error(result.error || `${provider} streaming failed`);
        } finally {
          if (cloudRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(cloudRafId);
            cloudRafId = null;
          }
          if (activeRequestRef.current?.requestId === requestId) {
            activeRequestRef.current.flush = undefined;
          }
          unsub();
        }
      }
      if (isRequestActive()) addXP(10, 'AI response');
    } catch (err: unknown) {
      if (!isRequestActive()) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      updateMessage(sid, assistantMsgId, `⚠️ Error: ${errMsg}`);
    } finally {
      if (activeRequestRef.current?.requestId === requestId) {
        activeRequestRef.current = null;
      }
      setSessionLoading(sid, false);
    }
  }, [input, pastedImages, sessionLoading, activeSessionId, provider, effectiveModel, session, systemPrompt, temperature, maxTokens, localModelMode]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleSend(); }
  };

  const explainCode = () => {
    const af = getActiveFile();
    if (af) setInput(`Explain what this code does:\n\n\`\`\`${af.language}\n${af.content.slice(0, 2000)}\n\`\`\``);
  };

  const providerStatusDot = () => {
    if (provider === 'ollama') return ollamaStatus === 'connected' ? '🟢' : '🔴';
    if (provider === 'anthropic') return anthropicConfigured ? '🟢' : '🔴';
    if (provider === 'openai') return openaiConfigured ? '🟢' : '🔴';
    return '🟡'; // google, openrouter, llamacpp — optimistic
  };

  // Model suggestions for datalist
  const modelSuggestions = [
    ...((availableModels as Record<string, string[] | undefined>)[provider] ?? []),
    ...(ssotModels[provider] ?? []),
  ].filter((v, i, a) => a.indexOf(v) === i);

  const datalistId = `ai-model-list-${provider}`;

  return (
    <div className="h-full flex flex-col bg-mantle">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-surface0 flex-shrink-0">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-text text-sm">Vibe AI</span>
          <span className="text-xs">{providerStatusDot()}</span>
          {LOCAL_PROVIDERS.includes(provider) && <span className="text-[10px] text-yellow px-1 py-px bg-surface0 rounded">local</span>}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setSimpleAgentMode(!simpleAgentMode)}
            className={`text-xs px-2 py-0.5 rounded ${simpleAgentMode ? 'bg-mauve text-crust' : 'text-subtext0 hover:text-text'}`}
            title="Toggle Simple Agent mode"
          >
            {simpleAgentMode ? '🔧 Agent' : '💬 Chat'}
          </button>
          <button onClick={explainCode} className="text-xs text-subtext0 hover:text-text" title="Explain code">📖</button>
          {messages.length >= 2 && (
            <>
              <button onClick={handleExportTrainingData} className="text-xs text-subtext0 hover:text-text" title="Export training data">📤</button>
              <button onClick={handleExportJSONL} className="text-xs text-subtext0 hover:text-green" title="Export JSONL">💾</button>
            </>
          )}
          <button onClick={() => clearSession()} className="text-xs text-subtext0 hover:text-red" title="Clear chat">🗑️</button>
        </div>
      </div>

      {simpleAgentMode ? (
        <div className="flex-1 overflow-hidden">
          <ClassicAgentPanel />
        </div>
      ) : (
        <>
          {/* Provider selector */}
          <div className="flex items-center gap-1 px-2 py-1 border-b border-surface0 overflow-x-auto flex-shrink-0">
            {PROVIDER_ORDER.map(p => (
              <button
                key={p}
                onClick={() => handleProviderChange(p)}
                className={`text-[10px] px-2 py-0.5 rounded flex-shrink-0 transition-colors ${
                  provider === p
                    ? 'bg-mauve text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {PROVIDER_LABELS[p] ?? p}
              </button>
            ))}
          </div>

          {/* Model + Persona row */}
          <div className="flex items-center gap-2 px-2 py-1 border-b border-surface0 flex-shrink-0">
            <div className="flex items-center gap-1 flex-1 min-w-0">
              <span className="text-[10px] text-subtext0 flex-shrink-0">Model</span>
              <datalist id={datalistId}>
                {modelSuggestions.map(m => <option key={m} value={m} />)}
              </datalist>
              <input
                type="text"
                list={datalistId}
                value={localModel}
                onChange={e => setLocalModel(e.target.value)}
                onBlur={handleModelCommit}
                onKeyDown={e => { if (e.key === 'Enter') handleModelCommit(); }}
                placeholder="model name"
                className="flex-1 min-w-0 text-[11px] bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-text focus:outline-none focus:border-mauve"
              />
            </div>
            <div className="flex items-center gap-1 flex-shrink-0">
              <span className="text-[10px] text-subtext0">Persona</span>
              <select
                value={activePresetId ?? ''}
                onChange={e => handlePresetChange(e.target.value)}
                className="text-[11px] bg-surface0 border border-surface1 rounded px-1 py-0.5 text-text focus:outline-none focus:border-mauve max-w-[120px]"
              >
                <option value="">Default</option>
                {systemPromptPresets.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          </div>

          {exportStatus && (
            <div className="px-3 py-1 text-xs text-green border-b border-surface0 bg-crust flex-shrink-0">{exportStatus}</div>
          )}

          {/* Session tabs */}
          <div className="flex items-center gap-1 px-2 py-1 border-b border-surface0 overflow-x-auto flex-shrink-0">
            {sessions.map(s => (
              <div key={s.id} className="flex items-center gap-1">
                <button
                  onClick={() => setActiveSession(s.id)}
                  className={`text-xs px-2 py-0.5 rounded flex-shrink-0 ${activeSessionId === s.id ? 'bg-surface0 text-text' : 'text-subtext0 hover:text-text'}`}
                >
                  {s.title.slice(0, 20)}
                </button>
                {sessions.length > 1 && (
                  <button onClick={() => deleteSession(s.id)} className="text-red text-xs hover:opacity-70">×</button>
                )}
              </div>
            ))}
            <button onClick={() => createSession()} className="text-subtext0 hover:text-green text-xs px-1 flex-shrink-0" title="New session">+</button>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-3 space-y-3">
            {messages.length === 0 && (
              <div className="text-center text-subtext0 py-8">
                <div className="text-4xl mb-2">💡</div>
                <p className="text-sm">Ask Vibe anything!</p>
                <p className="text-xs mt-1 text-overlay0">Security, code, exploits, reversing…</p>
              </div>
            )}
            {messages.map((msg, idx) => (
              <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[90%] rounded-lg px-3 py-2 text-sm ${msg.role === 'user' ? 'bg-surface0 text-text' : 'bg-surface1 text-text'}`}>
                  {msg.role === 'assistant' ? (
                    msg.content === '' && sessionLoading && idx === messages.length - 1 ? (
                      <span className="text-pink animate-pulse text-xs">Thinking…</span>
                    ) : (
                      <MarkdownMessage
                        content={msg.content + (sessionLoading && idx === messages.length - 1 && msg.role === 'assistant' ? '▋' : '')}
                      />
                    )
                  ) : (
                    <p className="whitespace-pre-wrap break-words select-text">{msg.content}</p>
                  )}
                </div>
              </div>
            ))}
            <div ref={messagesEnd} />
          </div>

          {/* Input */}
          <div className="p-3 border-t border-surface0 flex-shrink-0">
            {pastedImages.length > 0 && (
              <div className="flex flex-wrap gap-2 mb-2">
                {pastedImages.map(img => (
                  <div key={img.id} className="relative">
                    <img src={img.dataUrl} alt="pasted attachment" className="h-14 w-14 object-cover rounded border border-surface2" />
                    <button
                      onClick={() => setPastedImages(prev => prev.filter(i => i.id !== img.id))}
                      className="absolute -top-1.5 -right-1.5 bg-surface0 border border-surface2 rounded-full w-5 h-5 text-[10px] text-subtext0 hover:text-red-400 flex items-center justify-center"
                      title="Remove image"
                    >✕</button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex gap-2">
              <textarea
                ref={textareaRef}
                value={input}
                onChange={e => setInput(e.target.value)}
                onPaste={e => {
                  void extractPastedImages(e.clipboardData).then(imgs => {
                    if (imgs.length) setPastedImages(prev => [...prev, ...imgs]);
                  });
                }}
                onKeyDown={handleKeyDown}
                placeholder={`Ask Vibe via ${PROVIDER_LABELS[provider] ?? provider}… (Shift+Enter for newline)`}
                disabled={sessionLoading}
                rows={2}
                className="flex-1 input text-sm resize-none"
              />
              {sessionLoading ? (
                <button
                  onClick={handleStop}
                  className="btn-danger text-sm px-3 self-end"
                  title="Stop generation"
                >
                  ⏹
                </button>
              ) : (
                <button onClick={() => void handleSend()} disabled={!input.trim()}
                  className="btn-primary text-sm px-3 self-end">
                  ➤
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default AIPanel;
