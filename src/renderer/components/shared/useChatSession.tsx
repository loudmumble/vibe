import { isCompletion, summaryText } from '../../utils/taskCompletion';
/**
 * useChatSession — shared rich transcript for the isolated dedicated-chat panels
 * (Manus / Tutor / Mentor). It consumes the STRUCTURED chat-once events (text /
 * tool_call_start / tool_call_end / tool_calls / task_update / done), so multi-step
 * agent runs render the same way the Orchestrator does: assistant turns append (not
 * overwrite), tool calls persist and are encased, and the TODO list renders. Replaces
 * the old "show only the final text" behaviour that wiped intermediate steps.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AssistantContent, CompletionSummary, PromptContent } from './MarkdownMessage';

const genId = (): string => crypto.randomUUID().slice(0, 8);

export interface ToolEntry {
  id: string;
  name: string;
  args?: unknown;
  result?: string;
  status: 'running' | 'done' | 'error';
}
export interface ChatEntry {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text?: string;
  tool?: ToolEntry;
}
export interface TodoItem { id: string; content: string; status: string }

// Defensive view of the OrchestratorStreamEvent union (renderer doesn't import main types).
interface RawEvent {
  type?: string;
  requestId?: string;
  accumulated?: string;
  delta?: string;
  data?: { subType?: string };
  toolCallId?: string;
  toolId?: string;
  name?: string;
  args?: unknown;
  input?: unknown;
  result?: unknown;
  toolCall?: {
    id?: string;
    toolCallId?: string;
    toolId?: string;
    name?: string;
    input?: unknown;
    args?: unknown;
  };
  toolCalls?: Array<{ id?: string; name?: string; toolId?: string; input?: unknown; args?: unknown }>;
  tasks?: Array<{ id?: string; content?: string; title?: string; status?: string }>;
}

const stringifyResult = (result: unknown): string => {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  const r = result as { output?: unknown; content?: unknown; error?: unknown };
  const pick = r.error ?? r.output ?? r.content;
  if (typeof pick === 'string') return pick;
  try { return JSON.stringify(result); } catch { return String(result); }
};
const isErrorResult = (result: unknown): boolean => {
  if (result && typeof result === 'object') {
    const r = result as { error?: unknown; ok?: unknown; success?: unknown };
    if (r.error) return true;
    if (r.ok === false || r.success === false) return true;
  }
  return false;
};

export interface ChatSendOptions { systemPromptOverride?: string; maxIterations?: number }

export function useChatSession(chatId: string, agentId: string, options?: ChatSendOptions) {
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0); // forces re-render while the in-progress bubble streams

  const current = useRef<{ id: string; text: string } | null>(null);
  const rootRequestIdRef = useRef<string | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const rafRef = useRef<number | null>(null);

  const scheduleTick = useCallback(() => {
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setTick(t => t + 1);
      });
    } else {
      setTick(t => t + 1);
    }
  }, []);

  const commitCurrent = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const c = current.current;
    current.current = null;
    if (c && c.text.trim()) {
      setEntries(prev => [...prev, { id: c.id, role: 'assistant', text: c.text }]);
    }
  }, []);

  useEffect(() => {
    const off = window.electronAPI.onChatOnceEvent((payload) => {
      if (payload.chatId !== chatId || !payload.event) return;
      const ev = payload.event as RawEvent;
      switch (ev.type) {
        case 'iteration': {
          if (ev.requestId && rootRequestIdRef.current === null) {
            rootRequestIdRef.current = ev.requestId;
          }
          if (!ev.requestId || !rootRequestIdRef.current || ev.requestId === rootRequestIdRef.current) {
            commitCurrent();
          }
          break;
        }
        case 'custom': {
          if (
            ev.data?.subType === 'attempt_reset' &&
            (!ev.requestId || !rootRequestIdRef.current || ev.requestId === rootRequestIdRef.current)
          ) {
            if (rafRef.current !== null) {
              cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            current.current = null;
            setTick(t => t + 1);
          }
          break;
        }
        case 'text': {
          if (typeof ev.delta === 'string') {
            if (!current.current) current.current = { id: genId(), text: ev.delta };
            else current.current.text += ev.delta;
            scheduleTick();
          } else {
            const acc = ev.accumulated ?? '';
            if (!current.current) current.current = { id: genId(), text: acc };
            else if (acc.length < current.current.text.length) { commitCurrent(); current.current = { id: genId(), text: acc }; }
            else current.current.text = acc;
            scheduleTick();
          }
          break;
        }
        case 'tool_call_start': {
          commitCurrent();
          const tc = ev.toolCall;
          const id = tc?.id ?? tc?.toolCallId ?? ev.toolCallId ?? genId();
          const name = tc?.toolId ?? tc?.name ?? ev.toolId ?? ev.name ?? 'tool';
          const args = tc?.input ?? tc?.args ?? ev.input ?? ev.args;
          setEntries(prev => [...prev, { id, role: 'tool', tool: { id, name, args, status: 'running' } }]);
          break;
        }
        case 'tool_call_end': {
          const endId = ev.toolCallId ?? ev.toolCall?.id ?? ev.toolCall?.toolCallId;
          setEntries(prev => {
            // Prefer matching by id; fall back to the last still-running tool so a tool
            // never gets stuck on "running…" when ids don't line up.
            let idx = endId ? prev.findIndex(e => e.tool && e.tool.id === endId && e.tool.status === 'running') : -1;
            if (idx === -1) {
              for (let k = prev.length - 1; k >= 0; k--) { const tk = prev[k].tool; if (tk && tk.status === 'running') { idx = k; break; } }
            }
            if (idx === -1) return prev;
            const next = [...prev];
            const t = next[idx].tool;
            if (t) next[idx] = { ...next[idx], tool: { ...t, status: isErrorResult(ev.result) ? 'error' : 'done', result: stringifyResult(ev.result) } };
            return next;
          });
          break;
        }
        case 'tool_calls': {
          commitCurrent();
          const calls = ev.toolCalls ?? [];
          setEntries(prev => [...prev, ...calls.map(tc => {
            const id = tc.id ?? genId();
            return { id, role: 'tool' as const, tool: { id, name: tc.toolId ?? tc.name ?? 'tool', args: tc.input ?? tc.args, status: 'done' as const } };
          })]);
          break;
        }
        case 'task_update': {
          const tasks = ev.tasks ?? [];
          setTodos(tasks.map(t => ({ id: t.id ?? genId(), content: t.content ?? t.title ?? '', status: t.status ?? 'pending' })));
          break;
        }
        case 'done':
          commitCurrent();
          // Never leave a tool stuck on "running…" once the turn ends.
          setEntries(prev => prev.some(e => e.tool && e.tool.status === 'running')
            ? prev.map(e => e.tool && e.tool.status === 'running' ? { ...e, tool: { ...e.tool, status: 'done' } } : e)
            : prev);
          break;
        default:
          break;
      }
    });
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      off();
    };
  }, [chatId, commitCurrent, scheduleTick]);

  // Sends a turn and returns the final assistant text (callers like Tutor parse/grade it).
  // `pushUser=false` lets one-shot panels (scaffold/explain) skip a user bubble.
  const send = useCallback(async (promptToSend: string, userDisplay: string, pushUser = true): Promise<string> => {
    if (pushUser) setEntries(prev => [...prev, { id: genId(), role: 'user', text: userDisplay }]);
    current.current = null;
    rootRequestIdRef.current = null;
    setBusy(true);
    try {
      const r = await window.electronAPI.orchestratorChatOnce(chatId, promptToSend, agentId, optionsRef.current);
      commitCurrent();
      const finalText = r.success ? (r.text ?? '') : `Error: ${r.error ?? 'request failed'}`;
      if (!r.success) {
        setEntries(prev => [...prev, { id: genId(), role: 'assistant', text: finalText }]);
      } else if (finalText.trim()) {
        // Ensure the final answer is present even if no trailing text event arrived.
        setEntries(prev => (prev.length && prev[prev.length - 1].role === 'assistant' && prev[prev.length - 1].text === finalText)
          ? prev
          : [...prev, { id: genId(), role: 'assistant', text: finalText }]);
      }
      return finalText;
    } catch (err: unknown) {
      const msg = `Error: ${err instanceof Error ? err.message : String(err)}`;
      setEntries(prev => [...prev, { id: genId(), role: 'assistant', text: msg }]);
      return msg;
    } finally {
      setBusy(false);
      current.current = null;
      rootRequestIdRef.current = null;
      setEntries(prev => prev.some(e => e.tool && e.tool.status === 'running')
        ? prev.map(e => e.tool && e.tool.status === 'running' ? { ...e, tool: { ...e.tool, status: 'done' } } : e)
        : prev);
    }
  }, [chatId, agentId, commitCurrent]);

  const stop = useCallback(() => { void window.electronAPI.orchestratorChatOnceAbort(chatId); }, [chatId]);
  const reset = useCallback(() => { setEntries([]); setTodos([]); current.current = null; }, []);
  // Replace the transcript wholesale — used to restore persisted history when a
  // panel re-mounts or switches context (e.g. Tutor switching lessons).
  const hydrate = useCallback((nextEntries: ChatEntry[], nextTodos: TodoItem[] = []) => {
    current.current = null;
    setEntries(nextEntries);
    setTodos(nextTodos);
  }, []);

  return { entries, todos, busy, streamingText: current.current?.text ?? '', send, stop, reset, hydrate };
}

// ─── Renderer ────────────────────────────────────────────────────────────────

// Strip tool-call + task-list representations from assistant prose so it renders cleanly
// like the Orchestrator (which extracts these out of the text and shows them separately).
// Handles {tool,args} JSON (brace-matched, since it nests), XML task/tool tags, and ⟫/⎘ markers.
const stripToolJson = (s: string): string => {
  let out = ''; let i = 0;
  while (i < s.length) {
    if (s[i] === '{' && /^\{\s*"(tool|name)"\s*:/.test(s.slice(i, i + 40))) {
      let depth = 0, inStr = false, esc = false, j = i;
      for (; j < s.length; j++) {
        const c = s[j];
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === '"') inStr = !inStr;
        else if (!inStr && c === '{') depth++;
        else if (!inStr && c === '}') { depth--; if (depth === 0) { j++; break; } }
      }
      i = j;
    } else { out += s[i]; i++; }
  }
  return out;
};
export const cleanAssistantText = (s: string): string =>
  stripToolJson(s)
    .replace(/<task_list>[\s\S]*?<\/task_list>/gi, '')
    .replace(/<task\b[^>]*>[\s\S]*?<\/task>/gi, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool>[\s\S]*?<\/tool>/gi, '')
    .replace(/⟫[^\n]*\n?⎘[^\n]*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// Tool call rendered to match the Orchestrator's inline ToolCallBlock (yellow call header
// + arg body + green result), with live running/done/error state.
const ToolBlock: React.FC<{ tool: ToolEntry }> = React.memo(({ tool }) => {
  const complete = isCompletion(tool.name);
  const argStr = tool.args == null ? '' : (typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args, null, 0));
  return (
    <div className={`my-1 rounded border overflow-hidden font-mono text-[11px] ${complete ? 'border-green/25 bg-green/5' : 'border-yellow/25 bg-yellow/5'}`}>
      <div className={`flex items-center justify-between px-2 py-0.5 border-b ${complete ? 'bg-green/10 border-green/20' : 'bg-yellow/10 border-yellow/20'}`}>
        <span className={`text-[9px] font-bold uppercase tracking-widest ${complete ? 'text-green/80' : 'text-yellow/80'}`}>⟫ {tool.name.replace(/_/g, ' ')}</span>
        {tool.status === 'running' && <span className="text-[9px] text-subtext0 animate-pulse">running…</span>}
        {tool.status === 'error' && <span className="text-[9px] text-red">✗ error</span>}
        {tool.status === 'done' && <span className="text-[9px] text-green/70">✓</span>}
      </div>
      {complete ? <CompletionSummary value={summaryText(tool.args)} /> : argStr && <pre className="px-2 py-1 whitespace-pre-wrap break-all m-0 bg-transparent text-yellow/90">{argStr.slice(0, 1000)}</pre>}
      {tool.result && (complete ? <CompletionSummary value={tool.result} /> : <pre className="px-2 py-1 text-green/90 whitespace-pre-wrap break-all m-0 bg-green/5 border-t border-green/15 max-h-48 overflow-y-auto">{tool.result.slice(0, 2000)}</pre>)}
    </div>
  );
});
ToolBlock.displayName = 'ToolBlock';

const TranscriptEntryRow: React.FC<{ entry: ChatEntry }> = React.memo(({ entry }) => {
  if (entry.role === 'tool' && entry.tool) return <ToolBlock tool={entry.tool} />;
  if (entry.role === 'user') return (
    <div className="flex justify-end">
      <div className="max-w-[90%] rounded-2xl rounded-tr-none bg-mauve text-base p-3 text-sm whitespace-pre-wrap">
        <PromptContent content={entry.text ?? ''} />
      </div>
    </div>
  );
  const clean = cleanAssistantText(entry.text ?? '');
  if (!clean) return null; // all tool-calls / no prose → no empty bubble
  return (
    <div className="flex justify-start">
      <div className="max-w-[90%] rounded-2xl rounded-tl-none bg-surface0 text-text border border-surface1 p-3 shadow">
        <AssistantContent content={clean} />
      </div>
    </div>
  );
});
TranscriptEntryRow.displayName = 'TranscriptEntryRow';

export const ChatTranscript: React.FC<{
  entries: ChatEntry[];
  todos?: TodoItem[];
  streamingText?: string;
  busy?: boolean;
}> = ({ entries, todos, streamingText, busy }) => {
  const cleanStream = cleanAssistantText(streamingText ?? '');
  return (
    <div className="space-y-3">
      {todos && todos.length > 0 && (
        <div className="sticky top-0 z-10 rounded border border-mauve/30 bg-mantle/95 backdrop-blur p-2 shadow">
          <div className="text-[10px] font-semibold text-mauve mb-1">TODO ({todos.filter(t => t.status === 'completed').length}/{todos.length})</div>
          {todos.map(t => (
            <div key={t.id} className="text-[11px] flex items-center gap-1.5">
              <span>{t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'}</span>
              <span className={t.status === 'completed' ? 'line-through text-subtext0' : 'text-text'}>{t.content}</span>
            </div>
          ))}
        </div>
      )}
      {entries.map(e => <TranscriptEntryRow key={e.id} entry={e} />)}
      {busy && cleanStream && (
        <div className="flex justify-start">
          <div className="max-w-[90%] rounded-2xl rounded-tl-none bg-surface0 text-text border border-surface1 p-3 shadow">
            <AssistantContent content={cleanStream} />
            <span className="inline-block w-0.5 h-[1em] bg-mauve ml-0.5 align-text-bottom animate-pulse" />
          </div>
        </div>
      )}
      {busy && !cleanStream && (
        <div className="flex items-center gap-2 text-sm text-subtext0">
          <span className="w-1.5 h-1.5 bg-mauve rounded-full animate-pulse" /> Working…
        </div>
      )}
    </div>
  );
};
