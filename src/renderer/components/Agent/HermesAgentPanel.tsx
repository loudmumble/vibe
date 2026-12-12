/**
 * HermesAgentPanel.tsx
 *
 * Direct interface to HermesAgent CLI (hermes -z --output-format stream-json).
 * Renders parsed stream events as a structured chat. Mirrors QwenCodePanel
 * architecture but targets HermesAgent IPC channels (hermesagent:*).
 *
 * HermesAgent is Nous Research's self-improving AI agent framework.
 * v0.12.0+ one-shot mode used for non-interactive subprocess execution.
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import MarkdownMessage from '../shared/MarkdownMessage';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

type PermissionMode = 'default' | 'plan' | 'auto-edit' | 'yolo';

// ─── Display entry types ──────────────────────────────────────────────────────

type DisplayEntry =
  | { kind: 'user'; text: string; id: string }
  | { kind: 'text'; text: string; id: string }
  | { kind: 'thinking'; text: string; id: string }
  | { kind: 'tool_use'; toolId: string; name: string; input: Record<string, unknown>; id: string }
  | { kind: 'tool_result'; toolId: string; content: string; isError: boolean; id: string }
  | { kind: 'result'; text: string; cost?: number; turns?: number; durationMs?: number; isError: boolean; id: string }
  | { kind: 'session_init'; sessionId: string; id: string }
  | { kind: 'error'; text: string; id: string };

// ─── Tool classification ──────────────────────────────────────────────────────

const READ_ONLY = new Set([
  'read_file', 'list_directory', 'file_search', 'content_search',
  'web_fetch', 'web_search', 'memory_search', 'skill_view',
]);
const WRITE_OPS = new Set(['write_file', 'edit_file']);
const EXEC_OPS  = new Set([
  'execute_command', 'delegate_task',
  'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
]);

function toolBadgeClass(name: string): string {
  if (READ_ONLY.has(name)) return 'border-teal text-teal';
  if (WRITE_OPS.has(name)) return 'border-yellow text-yellow';
  if (EXEC_OPS.has(name))  return 'border-red text-red';
  return 'border-lavender text-lavender';
}

function toolDotClass(name: string): string {
  if (READ_ONLY.has(name)) return 'bg-teal';
  if (WRITE_OPS.has(name)) return 'bg-yellow';
  if (EXEC_OPS.has(name))  return 'bg-red';
  return 'bg-lavender';
}

let _entrySeq = 0;
function nextId() { return `ha${++_entrySeq}`; }

// ─── Sub-components ───────────────────────────────────────────────────────────

const ToolCallCard: React.FC<{
  name: string;
  input: Record<string, unknown>;
  collapsed: boolean;
  onToggle: () => void;
}> = ({ name, input, collapsed, onToggle }) => (
  <div className="rounded border border-yellow/25 bg-yellow/5 text-[11px] font-mono overflow-hidden">
    <button
      onClick={onToggle}
      className="w-full flex items-center gap-1.5 px-2 py-1 bg-yellow/10 hover:bg-yellow/15 border-b border-yellow/20 transition-colors text-left"
    >
      <span className="text-[10px] font-bold text-yellow/90 uppercase tracking-widest">⟫ {name.replace(/_/g, ' ')}</span>
      <span className="ml-auto text-yellow/60">{collapsed ? '\u25B6' : '\u25BC'}</span>
    </button>
    {!collapsed && (
      <pre className="px-2 py-1.5 text-yellow/90 overflow-x-auto whitespace-pre-wrap break-all max-h-60 m-0 bg-transparent">
        {JSON.stringify(input, null, 2)}
      </pre>
    )}
  </div>
);

const ToolResultCard: React.FC<{
  content: string;
  isError: boolean;
  collapsed: boolean;
  onToggle: () => void;
}> = ({ content, isError, collapsed, onToggle }) => (
  <div className={`rounded border ${isError ? 'border-red/30 bg-red/5 text-red' : 'border-green/20 bg-green/5 text-green'} text-[10px] font-mono overflow-hidden`}>
    <button
      onClick={onToggle}
      className={`w-full flex items-center gap-1.5 px-2 py-0.5 transition-colors text-left ${isError ? 'hover:bg-red/10' : 'hover:bg-green/10'}`}
    >
      <span>{isError ? '\u2717 error' : '\u2713 result'}</span>
      <span className="ml-auto opacity-70">{collapsed ? '\u25B6' : '\u25BC'}</span>
    </button>
    {!collapsed && (
      <pre className={`px-2 py-1.5 overflow-x-auto whitespace-pre-wrap break-all max-h-48 border-t m-0 bg-transparent ${isError ? 'border-red/20 text-red/90' : 'border-green/20 text-green/90'}`}>
        {content}
      </pre>
    )}
  </div>
);

const ThinkingBox: React.FC<{
  text: string;
  collapsed: boolean;
  onToggle: () => void;
}> = ({ text, collapsed, onToggle }) => (
  <div className="rounded border border-peach/30 bg-peach/5 text-[10px] overflow-hidden">
    <button
      onClick={onToggle}
      className="w-full flex items-center gap-1.5 px-2 py-0.5 hover:bg-peach/10 transition-colors text-left"
    >
      <span className="text-peach">Thinking</span>
      <span className="ml-auto text-overlay0">{collapsed ? '\u25B6' : '\u25BC'}</span>
    </button>
    {!collapsed && (
      <pre className="px-2 pb-1.5 text-subtext0 overflow-x-auto whitespace-pre-wrap max-h-40 italic">
        {text}
      </pre>
    )}
  </div>
);

// ─── Main panel ───────────────────────────────────────────────────────────────

export const HermesAgentPanel: React.FC = () => {
  const [entries, setEntries] = useState<DisplayEntry[]>([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionName, setSessionName] = useState<string>('');
  const [model, setModel] = useState<string>('');
  const [provider, setProvider] = useState<string>('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  const [enableThinking, setEnableThinking] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [tokenUsage, setTokenUsage] = useState<{ input: number; output: number; pct: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const { availableModels, providerModels } = useOrchestratorStore();
  const ollamaModels = availableModels
    .filter((m) => m.isAvailable)
    .map((m) => m.name);
  const selectableModels = Array.from(new Set([
    ...(!provider
      ? [...ollamaModels, ...providerModels.map(m => m.id)]
      : provider === 'ollama'
        ? [...ollamaModels, ...providerModels.filter(m => m.provider === 'ollama').map(m => m.id)]
        : providerModels.filter(m => m.provider === provider).map(m => m.id)),
    ...(model ? [model] : []),
  ]));

  // Auto-scroll to bottom on new entries
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries]);

  // Focus input on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Poll status on mount
  useEffect(() => {
    (async () => {
      try {
        const status = await window.electronAPI.hermesagentStatus();
        setRunning(status.running);
        setSessionId(status.sessionId);
      } catch (_err: unknown) {
        void _err;
      }
      try {
        const cfg = await window.electronAPI.hermesagentGetConfig();
        if (typeof cfg.model === 'string') setModel(cfg.model);
        if (typeof cfg.provider === 'string') setProvider(cfg.provider);
        if (typeof cfg.permissionMode === 'string') setPermissionMode(cfg.permissionMode as PermissionMode);
        if (typeof cfg.enableThinking === 'boolean') setEnableThinking(cfg.enableThinking);
        if (typeof cfg.sessionName === 'string') setSessionName(cfg.sessionName);
      } catch (_err: unknown) {
        void _err;
      }
    })();
  }, []);

  // Subscribe to IPC events
  useEffect(() => {
    const cleanups: Array<() => void> = [];

    cleanups.push(window.electronAPI.onHermesagentEvent((data: unknown) => {
      const evt = data as Record<string, unknown>;
      const type = evt.type as string;

      if (type === 'system') {
        const sid = evt.session_id as string | undefined;
        if (sid) setSessionId(sid);
        const m = evt.model as string | undefined;
        if (m) setModel(m);
        const sname = evt.session_name as string | undefined;
        if (sname) setSessionName(sname);
        setEntries(prev => [...prev, { kind: 'session_init', sessionId: (sid ?? ''), id: nextId() }]);
      } else if (type === 'assistant') {
        const msg = evt.message as { content: Array<Record<string, unknown>> } | undefined;
        if (msg?.content) {
          for (const block of msg.content) {
            if (block.type === 'text') {
              setEntries(prev => [...prev, { kind: 'text', text: block.text as string, id: nextId() }]);
            } else if (block.type === 'thinking') {
              setEntries(prev => [...prev, { kind: 'thinking', text: block.thinking as string, id: nextId() }]);
            } else if (block.type === 'tool_use') {
              setEntries(prev => [...prev, {
                kind: 'tool_use',
                toolId: block.id as string,
                name: block.name as string,
                input: block.input as Record<string, unknown>,
                id: nextId(),
              }]);
            }
          }
        }
      } else if (type === 'tool_result') {
        setEntries(prev => [...prev, {
          kind: 'tool_result',
          toolId: evt.tool_use_id as string,
          content: evt.content as string,
          isError: evt.is_error as boolean,
          id: nextId(),
        }]);
      } else if (type === 'result') {
        setRunning(false);
        const u = evt.usage as { input_tokens?: number; output_tokens?: number } | undefined;
        if (u?.input_tokens && u?.output_tokens) {
          setTokenUsage({ input: u.input_tokens, output: u.output_tokens, pct: Math.round((u.input_tokens + u.output_tokens) / 2000) });
        }
        setEntries(prev => [...prev, {
          kind: 'result',
          text: evt.result as string,
          cost: evt.total_cost_usd as number | undefined,
          turns: evt.num_turns as number | undefined,
          durationMs: evt.duration_ms as number | undefined,
          isError: evt.is_error as boolean,
          id: nextId(),
        }]);
      }
    }));

    cleanups.push(window.electronAPI.onHermesagentStatus((data: unknown) => {
      const s = data as { running?: boolean; sessionId?: string | null; exitCode?: number };
      if (typeof s.running === 'boolean') setRunning(s.running);
      if (s.sessionId !== undefined) setSessionId(s.sessionId);
    }));

    cleanups.push(window.electronAPI.onHermesagentError((data: unknown) => {
      const err = data as { message?: string };
      setRunning(false);
      setEntries(prev => [...prev, { kind: 'error', text: err.message ?? 'Unknown error', id: nextId() }]);
    }));

    const apiAny = window.electronAPI as unknown as { onHermesagentSessionCleared?: (cb: () => void) => () => void };
    if (typeof apiAny.onHermesagentSessionCleared === 'function') {
      cleanups.push(apiAny.onHermesagentSessionCleared(() => {
        setEntries([]);
        setSessionId(null);
        setTokenUsage(null);
      }));
    }

    return () => { cleanups.forEach(fn => fn()); };
  }, []);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsed(prev => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const handleModelChange = useCallback(async (newModel: string) => {
    setModel(newModel);
    try {
      await window.electronAPI.hermesagentSetConfig({ model: newModel || undefined });
    } catch (_err: unknown) { void _err; }
  }, []);

  const handleProviderChange = useCallback(async (newProvider: string) => {
    setProvider(newProvider);
    try {
      await window.electronAPI.hermesagentSetConfig({ provider: newProvider || undefined });
    } catch (_err: unknown) { void _err; }
  }, []);

  const handlePermissionChange = useCallback(async (mode: PermissionMode) => {
    setPermissionMode(mode);
    try {
      await window.electronAPI.hermesagentSetConfig({ permissionMode: mode });
    } catch (_err: unknown) { void _err; }
  }, []);

  const handleThinkingToggle = useCallback(async () => {
    const next = !enableThinking;
    setEnableThinking(next);
    try {
      await window.electronAPI.hermesagentSetConfig({ enableThinking: next });
    } catch (_err: unknown) { void _err; }
  }, [enableThinking]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || running) return;
    setInput('');
    setEntries(prev => [...prev, { kind: 'user', text, id: nextId() }]);
    setRunning(true);
    try {
      const result = await window.electronAPI.hermesagentSend(text);
      if (!result.success) {
        setRunning(false);
        setEntries(prev => [...prev, { kind: 'error', text: result.error ?? 'Send failed', id: nextId() }]);
      }
      if (result.sessionId) setSessionId(result.sessionId);
    } catch (err: unknown) {
      setRunning(false);
      const msg = err instanceof Error ? err.message : String(err);
      setEntries(prev => [...prev, { kind: 'error', text: msg, id: nextId() }]);
    }
  }, [input, running]);

  const handleAbort = useCallback(async () => {
    try {
      await window.electronAPI.hermesagentAbort();
    } catch (_err: unknown) {
      void _err;
    }
    setRunning(false);
  }, []);

  const handleNewSession = useCallback(async () => {
    try {
      await window.electronAPI.hermesagentNewSession();
      setEntries([]);
      setSessionId(null);
      setTokenUsage(null);
    } catch (_err: unknown) {
      void _err;
    }
  }, []);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  }, [handleSend]);

  return (
    <div className="h-full flex flex-col bg-base">
      {/* Header / status bar */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-surface0 bg-crust flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className={`inline-block w-2 h-2 rounded-full ${running ? 'bg-green animate-pulse' : 'bg-surface2'}`} />
          <span className="text-[11px] text-subtext0 font-medium">
            HermesAgent{sessionName ? ` \u00B7 ${sessionName}` : ''}{model ? ` \u00B7 ${model}` : ''}{tokenUsage ? ` \u00B7 ${tokenUsage.input}+${tokenUsage.output} tok` : ''}
          </span>
          {sessionId && (
            <span className="text-[9px] text-overlay0 font-mono truncate max-w-[120px]">
              {sessionId.slice(0, 12)}
            </span>
          )}
        </div>
        <button
          onClick={handleNewSession}
          className="text-[10px] px-2 py-0.5 rounded bg-surface0 text-subtext0 hover:bg-surface1 hover:text-text transition-colors"
        >
          New Session
        </button>
      </div>

      {/* Controls toolbar */}
      <div className="flex items-center gap-3 px-3 py-1 border-b border-surface0 bg-crust/50 flex-shrink-0 flex-wrap">
        {/* Provider selector */}
        <label className="flex items-center gap-1 text-[10px] text-subtext0">
          Provider
          <select
            value={provider}
            onChange={(e) => handleProviderChange(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text focus:outline-none focus:border-mauve/50"
            disabled={running}
          >
            <option value="">auto</option>
            <option value="ollama">ollama</option>
            <option value="anthropic">anthropic</option>
            <option value="openai">openai</option>
            <option value="google">google</option>
            <option value="openrouter">openrouter</option>
          </select>
        </label>

        {/* Model selector */}
        <label className="flex items-center gap-1 text-[10px] text-subtext0">
          Model
          <select
            value={model}
            onChange={(e) => handleModelChange(e.target.value)}
            className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text focus:outline-none focus:border-mauve/50"
            disabled={running}
          >
            <option value="">default</option>
            {selectableModels.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </label>

        {/* Permission mode */}
        <label className="flex items-center gap-1 text-[10px] text-subtext0">
          Mode
          <select
            value={permissionMode}
            onChange={(e) => handlePermissionChange(e.target.value as PermissionMode)}
            className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text focus:outline-none focus:border-mauve/50"
            disabled={running}
          >
            <option value="default">default</option>
            <option value="plan">plan</option>
            <option value="auto-edit">auto-edit</option>
            <option value="yolo">yolo</option>
          </select>
        </label>

        {/* Thinking toggle */}
        <label className="flex items-center gap-1 text-[10px] text-subtext0 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={enableThinking}
            onChange={handleThinkingToggle}
            disabled={running}
            className="accent-mauve w-3 h-3"
          />
          Thinking
        </label>
      </div>

      {/* Messages area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2 space-y-2 min-h-0">
        {entries.length === 0 && (
          <div className="flex items-center justify-center h-full text-overlay0 text-sm">
            Send a message to start a HermesAgent session
          </div>
        )}
        {entries.map(entry => {
          switch (entry.kind) {
            case 'user':
              return (
                <div key={entry.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-lg bg-mauve/15 border border-mauve/20 px-3 py-1.5 text-[12px] text-text">
                    {entry.text}
                  </div>
                </div>
              );
            case 'text':
              return (
                <div key={entry.id} className="max-w-[95%] text-[12px] text-text">
                  <MarkdownMessage content={entry.text} />
                </div>
              );
            case 'thinking':
              return (
                <div key={entry.id} className="max-w-[95%] ml-2">
                  <ThinkingBox
                    text={entry.text}
                    collapsed={collapsed[entry.id] ?? true}
                    onToggle={() => toggleCollapse(entry.id)}
                  />
                </div>
              );
            case 'tool_use':
              return (
                <div key={entry.id} className="max-w-[95%]">
                  <ToolCallCard
                    name={entry.name}
                    input={entry.input}
                    collapsed={collapsed[entry.id] ?? true}
                    onToggle={() => toggleCollapse(entry.id)}
                  />
                </div>
              );
            case 'tool_result':
              return (
                <div key={entry.id} className="max-w-[95%] ml-4">
                  <ToolResultCard
                    content={entry.content}
                    isError={entry.isError}
                    collapsed={collapsed[entry.id] ?? true}
                    onToggle={() => toggleCollapse(entry.id)}
                  />
                </div>
              );
            case 'result':
              return (
                <div key={entry.id} className={`rounded border px-3 py-2 text-[11px] ${entry.isError ? 'border-red/30 bg-red/5 text-red' : 'border-green/30 bg-green/5 text-green'}`}>
                  <div className="font-medium mb-1">{entry.isError ? 'Error' : 'Complete'}</div>
                  <div className="text-text text-[12px]">
                    <MarkdownMessage content={entry.text} />
                  </div>
                  {(entry.cost !== undefined || entry.turns !== undefined || entry.durationMs !== undefined) && (
                    <div className="mt-1 text-overlay0 text-[10px]">
                      {entry.cost !== undefined && <span>Cost: ${entry.cost.toFixed(4)}</span>}
                      {entry.turns !== undefined && <span className="ml-2">Turns: {entry.turns}</span>}
                      {entry.durationMs !== undefined && <span className="ml-2">Duration: {entry.durationMs}ms</span>}
                    </div>
                  )}
                </div>
              );
            case 'session_init':
              return (
                <div key={entry.id} className="text-[10px] text-overlay0 text-center py-1">
                  Session started {entry.sessionId ? `(${entry.sessionId.slice(0, 12)})` : ''}
                </div>
              );
            case 'error':
              return (
                <div key={entry.id} className="rounded border border-red/30 bg-red/5 px-3 py-1.5 text-[11px] text-red">
                  {entry.text}
                </div>
              );
            default:
              return null;
          }
        })}
        {running && (
          <div className="flex items-center gap-2 text-[11px] text-overlay0">
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-green animate-pulse" />
            Generating...
          </div>
        )}
      </div>

      {/* Input area */}
      <div className="flex-shrink-0 border-t border-surface0 bg-crust px-3 py-2">
        <div className="flex gap-2">
          <textarea
            ref={inputRef}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Message HermesAgent..."
            rows={1}
            className="flex-1 bg-surface0 border border-surface1 rounded-lg px-3 py-1.5 text-[12px] text-text placeholder-overlay0 resize-none focus:outline-none focus:border-mauve/50 transition-colors"
            disabled={running}
          />
          {running ? (
            <button
              onClick={handleAbort}
              className="px-3 py-1.5 rounded-lg bg-red/20 text-red text-[11px] font-medium hover:bg-red/30 transition-colors flex-shrink-0"
            >
              Stop
            </button>
          ) : (
            <button
              onClick={handleSend}
              disabled={!input.trim()}
              className="px-3 py-1.5 rounded-lg bg-mauve/80 text-crust text-[11px] font-medium hover:bg-mauve transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex-shrink-0"
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default HermesAgentPanel;
