import { isCompletion } from '../../utils/taskCompletion';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useGameStore } from '../../stores/gameStore';
import { useAIStore, trimMessagesByCharBudget } from '../../stores/aiStore';
import ThinkingIndicator from './ThinkingIndicator';
import { usePromptHistory } from '../../hooks/usePromptHistory';
import MarkdownMessage, { UserPrompt, StructuredToolCallBlock, CompletionSummary } from '../shared/MarkdownMessage';
import {
  type ToolUseBlock,
  type ToolResultBlock,
  type ContentBlock,
  type StreamBlock,
  type SSEEvent,
  type HistoryMessage,
  type AgentMsg,
  type PendingConfirmation,
  type ParsedToolCall,
  AGENT_TOOLS,
  FULL_SYSTEM_PROMPT,
  LOCAL_SYSTEM_PROMPT,
  LOCAL_NATIVE_TOOLS_PROMPT,
  OLLAMA_TOOL_DEFINITIONS,
  EXAMPLE_TASKS,
  AGENT_CLOUD_HISTORY_BUDGET,
  getClassicThinkingStatus,
  resolveAtMentions,
  parseTextToolCalls,
  getAgentLocalHistoryBudget,
  trimAgentHistory,
  extractPastedImages,
  toImagePayload,
  type TextBlock,
  type ImageBlock,
  type PastedImage,
} from './sharedAgentUtils';

// ─── Classic Scope Drawer ──────────────────────────────────────────────────────
const ClassicScopeDrawer: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const {
    model, setModel, provider, setProvider, temperature, setTemperature,
    systemPrompt, setSystemPrompt, contextBudget, setContextBudget,
    availableModels, localModelMode,
  } = useAIStore();

  const inputCls = 'w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve';
  const labelCls = 'text-subtext0 block mb-1 font-semibold';

  const handleModelSelect = (encoded: string) => {
    const sep = encoded.indexOf('::');
    if (sep !== -1) {
      const nextProv = encoded.slice(0, sep);
      const nextModel = encoded.slice(sep + 2);
      setProvider(nextProv as Parameters<typeof setProvider>[0]);
      setModel(nextModel);
    } else {
      setModel(encoded);
    }
  };

  return (
    <div className="flex flex-col h-full bg-mantle border-l border-surface0 text-xs">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
        <span className="font-semibold text-text">Scope &amp; Config</span>
        <button onClick={onClose} className="text-subtext0 hover:text-text px-1">{'\u2715'}</button>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {/* Model */}
        <div>
          <label className={labelCls}>Model</label>
          <select value={`${provider}::${model}`} onChange={e => handleModelSelect(e.target.value)} className={inputCls}>
            {Object.entries(availableModels).flatMap(([prov, models]) =>
              (models ?? []).map((m: string) => (
                <option key={`${prov}-${m}`} value={`${prov}::${m}`}>{m}{prov !== 'ollama' ? ` (${prov})` : ''}</option>
              ))
            )}
          </select>
          <p className="text-overlay0 text-[9px] mt-0.5">{provider}{localModelMode ? ' (local)' : ''}</p>
        </div>

        {/* Temperature */}
        <div>
          <label className={labelCls}>Temperature <span className="text-mauve font-mono">{temperature.toFixed(2)}</span></label>
          <input
            type="range" min="0" max="1" step="0.05" value={temperature}
            onChange={e => setTemperature(parseFloat(e.target.value))}
            className="w-full accent-mauve"
          />
          <div className="flex justify-between text-overlay0 text-[9px]">
            <span>Precise</span><span>Creative</span>
          </div>
        </div>

        {/* Context Budget */}
        <div>
          <label className={labelCls}>Context budget <span className="text-mauve font-mono">{Math.round(contextBudget / 1000)}k chars</span></label>
          <input
            type="range" min="2000" max="200000" step="2000" value={contextBudget}
            onChange={e => setContextBudget(parseInt(e.target.value, 10))}
            className="w-full accent-mauve"
          />
          <div className="flex justify-between text-overlay0 text-[9px]">
            <span>Tight</span><span>Large</span>
          </div>
        </div>

        {/* System Prompt Override */}
        <div>
          <label className={labelCls}>System prompt override</label>
          <textarea
            value={systemPrompt}
            onChange={e => setSystemPrompt(e.target.value)}
            rows={6}
            className={inputCls + ' resize-y'}
            placeholder="Leave default or customize..."
          />
          <p className="text-overlay0 text-[9px] mt-0.5">Controls agent persona and behavior.</p>
        </div>
      </div>
    </div>
  );
};

export const ClassicAgentPanel: React.FC = () => {
  const [messages,        setMessages]        = useState<AgentMsg[]>([]);
  const [input,           setInput]           = useState('');
  const [classicImages,   setClassicImages]   = useState<PastedImage[]>([]);
  const [isRunning,       setIsRunning]       = useState(false);
  const [abortCtrl,       setAbortCtrl]       = useState<AbortController | null>(null);
  const [expanded,        setExpanded]        = useState<Set<string>>(new Set());
  const [fullyExpanded,   setFullyExpanded]   = useState<Set<string>>(new Set());
  const [iterCount,       setIterCount]       = useState(0);
  const [pendingConfirm,  setPendingConfirm]  = useState<PendingConfirmation | null>(null);
  const [showScope,       setShowScope]       = useState(false);
  const messagesEndRef  = useRef<HTMLDivElement>(null);
  const classicInputRef = useRef<HTMLTextAreaElement>(null);

  const { addXP, incrementAction } = useGameStore();
  const promptHistory = usePromptHistory();

  const aiProvider           = useAIStore(s => s.provider);
  const aiModel              = useAIStore(s => s.model);
  const aiLocalModelMode     = useAIStore(s => s.localModelMode);
  const aiModelSupportsTools = useAIStore(s => s.modelSupportsTools);
  const aiAvailableModels    = useAIStore(s => s.availableModels);
  const setAiModel           = useAIStore(s => s.setModel);
  const setAiProvider        = useAIStore(s => s.setProvider);

  // ---- Auto-scroll to bottom on new messages ----
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // ── Ctrl+L global shortcut: focus classic input ─────────────────────────
  useEffect(() => {
    const handleCtrlL = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'l') {
        e.preventDefault();
        classicInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleCtrlL);
    return () => window.removeEventListener('keydown', handleCtrlL);
  }, []);

  // ---- Helpers ----
  const addMsg = useCallback((msg: Omit<AgentMsg, 'id' | 'ts'>) => {
    setMessages(prev => [...prev, { ...msg, id: crypto.randomUUID(), ts: Date.now() }]);
  }, []);

  const toggle = (id: string) => {
    setExpanded(prev => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  };

  const toggleFullExpand = (id: string) => {
    setFullyExpanded(prev => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  };

  // ---- Main agent loop ----
  const runAgent = useCallback(async (userMsg: string, images: PastedImage[] = []) => {
    const aiState = useAIStore.getState();
    const currentProvider = aiState.provider;
    const currentModel = aiState.model;
    const isLocalMode = aiState.localModelMode;
    const supportsTools = aiState.modelSupportsTools;

    // Validate we can actually make requests (Anthropic key is validated in main process)
    if (currentProvider === 'ollama' && aiState.ollamaStatus !== 'connected') {
      addMsg({ role: 'assistant', content: '\u26A0\uFE0F Ollama is not connected. Check Settings.', isError: true });
      return;
    }

    const abort = new AbortController();
    setAbortCtrl(abort);
    setIsRunning(true);
    setIterCount(0);

    // Resolve @ mentions (e.g. @file) before sending
    const resolvedMsg = resolveAtMentions(userMsg);
    addMsg({ role: 'user', content: userMsg });
    incrementAction('aiInteractions');

    const systemPrompt = aiState.systemPrompt
      || (isLocalMode ? LOCAL_SYSTEM_PROMPT : FULL_SYSTEM_PROMPT);

    // -- Confirmation gate for dangerous tools --
    const confirmTool = (name: string, toolInput: Record<string, string>): Promise<boolean> => {
      return new Promise(resolve => {
        if (abort.signal.aborted) {
          resolve(false);
          return;
        }
        const abortHandler = () => {
          resolve(false);
          setPendingConfirm(null);
        };
        abort.signal.addEventListener('abort', abortHandler, { once: true });
        setPendingConfirm({
          toolName: name,
          toolInput,
          resolve: (approved: boolean) => {
            abort.signal.removeEventListener('abort', abortHandler);
            resolve(approved);
          },
        });
      });
    };

    // -- Tool executor (with confirmation for write_file / run_command) --
    const executeTool = async (name: string, toolInput: Record<string, string>): Promise<string> => {
      switch (name) {
        case 'read_file': {
          const r = await window.electronAPI.agentReadFile(toolInput.path);
          return r.success ? (r.content ?? '') : `Error: ${r.error}`;
        }
        case 'write_file': {
          const approved = await confirmTool('write_file', toolInput);
          if (!approved) return 'User denied file write.';
          const r = await window.electronAPI.agentWriteFile(toolInput.path, toolInput.content);
          return r.success ? `Wrote ${toolInput.path}` : `Error: ${r.error}`;
        }
        case 'run_command': {
          const approved = await confirmTool('run_command', toolInput);
          if (!approved) return 'User denied command execution.';
          const r = await window.electronAPI.agentRunCommand(toolInput.command, toolInput.cwd);
          if (r.success) {
            const out = [r.stdout?.trim(), r.stderr?.trim()].filter(Boolean).join('\n--- stderr ---\n');
            return out || '(no output)';
          }
          return `Exit error: ${r.error}\n${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
        }
        case 'search_code': {
          const r = await window.electronAPI.agentSearchCode(toolInput.query, toolInput.directory, toolInput.file_pattern);
          return r.success ? (r.result ?? '(no matches)') : `Error: ${r.error}`;
        }
        case 'analyze_binary': {
          const r = await window.electronAPI.agentAnalyzeBinary(toolInput.path);
          return r.success ? (r.result ?? '') : `Error: ${r.error}`;
        }
        default:
          return `Unknown tool: ${name}`;
      }
    };

    // -- SSE streaming response handler (Anthropic via IPC — API key stays in main process) --
    const streamAgentResponse = async (
      body: { model: string; max_tokens: number; system: string; tools: unknown[]; messages: Array<{ role: string; content: unknown }> },
      signal: AbortSignal,
    ): Promise<{ content: ContentBlock[]; stop_reason: string; assistantMsgId: string | null }> => {
      const requestId = crypto.randomUUID();
      const contentBlocks = new Map<number, StreamBlock>();
      let stopReason = 'end_turn';
      let currentStreamingMsgId: string | null = null;
      let firstAssistantMsgId: string | null = null;

      // Collect SSE events from main process via IPC listener
      const eventQueue: string[] = [];
      let resolveWait: (() => void) | null = null;
      let streamDone = false;
      let ipcError: unknown = null;

      const wakeWait = () => {
        if (resolveWait) {
          const fn = resolveWait;
          resolveWait = null;
          fn();
        }
      };

      const onAbort = () => {
        wakeWait();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const cleanupListener = window.electronAPI.onClassicStreamEvent((rid, eventJson) => {
        if (rid !== requestId) return;
        eventQueue.push(eventJson);
        wakeWait();
      });

      // Fire the IPC call (returns when streaming is complete)
      const ipcPromise = window.electronAPI.classicChatStream({
        model: body.model,
        system: body.system,
        messages: body.messages,
        tools: body.tools as Array<Record<string, unknown>>,
        temperature: useAIStore.getState().temperature,
        maxTokens: body.max_tokens,
        requestId,
      }).then(result => {
        streamDone = true;
        wakeWait();
        return result;
      }).catch(err => {
        ipcError = err;
        streamDone = true;
        wakeWait();
        return null;
      });

      // Coalesce high-frequency text_delta updates to 1 React render per animation frame
      let textRafId: number | null = null;
      let pendingMsgUpdate: { msgId: string; text: string } | null = null;
      const flushTextUpdate = () => {
        if (textRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(textRafId);
        }
        textRafId = null;
        const next = pendingMsgUpdate;
        if (!next) return;
        pendingMsgUpdate = null;
        setMessages(prev => prev.map(m =>
          m.id === next.msgId ? { ...m, content: next.text } : m,
        ));
      };

      // Process events as they arrive
      const processEvent = (jsonStr: string) => {
        try {
          const event = JSON.parse(jsonStr) as SSEEvent;

          switch (event.type) {
            case 'content_block_start': {
              if (event.content_block && event.index !== undefined) {
                contentBlocks.set(event.index, { ...event.content_block });
                if (event.content_block.type === 'text') {
                  flushTextUpdate();
                  const msgId = crypto.randomUUID();
                  currentStreamingMsgId = msgId;
                  if (!firstAssistantMsgId) firstAssistantMsgId = msgId;
                  setMessages(prev => [...prev, {
                    id:   msgId,
                    role: 'assistant' as const,
                    content: '',
                    ts:   Date.now(),
                  }]);
                }
              }
              break;
            }

            case 'content_block_delta': {
              if (event.delta && event.index !== undefined) {
                const block = contentBlocks.get(event.index);

                if (event.delta.type === 'text_delta' && event.delta.text) {
                  if (block) {
                    block.text = (block.text ?? '') + event.delta.text;
                  }
                  if (currentStreamingMsgId) {
                    pendingMsgUpdate = { msgId: currentStreamingMsgId, text: block?.text ?? '' };
                    if (textRafId === null) {
                      if (typeof requestAnimationFrame === 'function') {
                        textRafId = requestAnimationFrame(flushTextUpdate);
                      } else {
                        flushTextUpdate();
                      }
                    }
                  }
                } else if (event.delta.type === 'input_json_delta' && event.delta.partial_json) {
                  if (block) {
                    block.partial_json = (block.partial_json ?? '') + event.delta.partial_json;
                  }
                }
              }
              break;
            }

            case 'content_block_stop': {
              if (event.index !== undefined) {
                const block = contentBlocks.get(event.index);
                if (block?.type === 'tool_use' && block.partial_json) {
                  try {
                    block.input = JSON.parse(block.partial_json) as Record<string, string>;
                  } catch (parseErr: unknown) {
                    console.warn('Failed to parse tool input JSON:', parseErr);
                    block.input = {};
                  }
                  delete block.partial_json;
                }
                if (block?.type === 'text') {
                  flushTextUpdate();
                  currentStreamingMsgId = null;
                }
              }
              break;
            }

            case 'message_delta': {
              if (event.delta?.stop_reason) {
                stopReason = event.delta.stop_reason;
              }
              break;
            }
          }
        } catch (parseErr: unknown) {
          console.warn('Malformed SSE chunk:', parseErr);
        }
      };

      // Drain event queue until IPC call completes or signal aborts
      try {
        while (!streamDone || eventQueue.length > 0) {
          if (signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          while (eventQueue.length > 0) {
            processEvent(eventQueue.shift()!);
          }
          if (!streamDone) {
            await new Promise<void>(resolve => {
              if (signal.aborted || streamDone || eventQueue.length > 0) {
                resolve();
              } else {
                resolveWait = resolve;
              }
            });
          }
        }
      } finally {
        flushTextUpdate();
        signal.removeEventListener('abort', onAbort);
        cleanupListener();
      }

      // Check if the IPC call itself returned an error
      if (ipcError) throw ipcError;
      const result = await ipcPromise;
      if (!result || !result.success) {
        throw new Error(result?.error || 'Classic chat stream failed');
      }

      // Convert accumulated streaming blocks -> typed ContentBlock[]
      const content: ContentBlock[] = Array.from(contentBlocks.entries())
        .sort(([a], [b]) => a - b)
        .map(([, block]): ContentBlock => {
          if (block.type === 'tool_use') {
            return {
              type: 'tool_use',
              id:    block.id ?? '',
              name:  block.name ?? '',
              input: block.input ?? {},
            };
          }
          return { type: 'text', text: block.text ?? '' };
        });

      return { content, stop_reason: stopReason, assistantMsgId: firstAssistantMsgId };
    };

    // =====================================================================
    // OLLAMA / LOCAL AGENT LOOP
    // Supports two modes:
    //   A) Native tool calling (model supports tools) — uses chatOllamaAgent
    //   B) Text-based tool calling (fallback) — uses chatOllamaAgent for streaming
    // Both modes support streaming text + abort.
    // =====================================================================

    if (currentProvider === 'ollama') {
      // Generate a unique request ID for abort support
      const requestId = crypto.randomUUID();
      const useNativeTools = supportsTools && currentProvider === 'ollama';

      // Select appropriate system prompt
      const ollamaSystemPrompt = useNativeTools ? LOCAL_NATIVE_TOOLS_PROMPT : systemPrompt;

      // Build Ollama message history
      type OllamaMsg = {
        role: 'user' | 'assistant' | 'system' | 'tool';
        content: string;
        tool_calls?: Array<{ function: { name: string; arguments: Record<string, string> } }>;
        tool_name?: string;
      };

      const ollamaHistory: OllamaMsg[] = [];

      // Rebuild history from existing UI messages
      for (const m of messages) {
        if (m.role === 'user') {
          ollamaHistory.push({ role: 'user', content: m.content });
        } else if (m.role === 'assistant') {
          ollamaHistory.push({ role: 'assistant', content: m.content });
        } else if (m.role === 'tool_result' && m.toolName) {
          if (useNativeTools) {
            // Ollama native format: role 'tool' with tool_name
            ollamaHistory.push({ role: 'tool', content: m.content, tool_name: m.toolName });
          } else {
            ollamaHistory.push({ role: 'user', content: `[Tool result for ${m.toolName}]: ${m.content}` });
          }
        }
      }
      ollamaHistory.push({ role: 'user', content: resolvedMsg });

      // Trim to context budget
      const charBudget = isLocalMode ? getAgentLocalHistoryBudget() : AGENT_CLOUD_HISTORY_BUDGET;
      const trimmedOllama = trimMessagesByCharBudget(
        ollamaHistory.map(m => ({ role: m.role, content: m.content })),
        charBudget,
      ) as OllamaMsg[];

      // Wire up abort: pressing Stop calls abortOllama via IPC
      const originalAbort = abort.signal.addEventListener('abort', () => {
        window.electronAPI.abortOllama(requestId).catch(() => { /* best effort */ });
      }, { once: true });
      void originalAbort; // Ensure cleanup reference is captured

      // Set up streaming listener for real-time text updates (rAF-batched)
      let currentStreamMsgId: string | null = null;
      let pendingStreamText: string | null = null;
      let streamRafId: number | null = null;

      const flushPendingStreamText = () => {
        if (streamRafId !== null) {
          window.cancelAnimationFrame(streamRafId);
          streamRafId = null;
        }
        if (pendingStreamText === null) return;
        const text = pendingStreamText;
        pendingStreamText = null;
        if (!currentStreamMsgId) {
          const msgId = crypto.randomUUID();
          currentStreamMsgId = msgId;
          setMessages(prev => [...prev, {
            id: msgId,
            role: 'assistant' as const,
            content: text,
            ts: Date.now(),
          }]);
        } else {
          const msgId = currentStreamMsgId;
          setMessages(prev => prev.map(m =>
            m.id === msgId ? { ...m, content: text } : m,
          ));
        }
      };

      const streamCleanup = window.electronAPI.onOllamaAgentStream((rid, data) => {
        if (rid !== requestId) return;
        if (data.type === 'text' && data.accumulated) {
          pendingStreamText = data.accumulated;
          if (streamRafId === null) {
            streamRafId = window.requestAnimationFrame(flushPendingStreamText);
          }
        }
      });

      const MAX_ITER = 15;
      let iter = 0;

      try {
        while (iter < MAX_ITER && !abort.signal.aborted) {
          // Reset streaming message for this iteration
          flushPendingStreamText();
          currentStreamMsgId = null;

          const fullMessages: OllamaMsg[] = [
            { role: 'system', content: ollamaSystemPrompt },
            ...trimmedOllama,
          ];

          // Call Ollama via IPC — with native tools if supported
          const result = await window.electronAPI.chatOllamaAgent(
            requestId,
            fullMessages,
            currentModel,
            useNativeTools ? OLLAMA_TOOL_DEFINITIONS : null,
            undefined,
            iter === 0 && images.length ? toImagePayload(images) : undefined,
          );
          flushPendingStreamText();

          if (!result.success) {
            if (result.aborted) break;
            throw new Error(result.error || 'Ollama request failed');
          }

          const responseText = result.response ?? '';

          // Determine tool calls based on mode
          let toolCalls: ParsedToolCall[] = [];

          if (useNativeTools && result.toolCalls && result.toolCalls.length > 0) {
            // Native tool calls from Ollama API
            toolCalls = (result.toolCalls as Array<{ name: string; arguments: Record<string, string> }>).map((tc) => ({
              name: tc.name,
              input: tc.arguments,
            }));
          } else if (!useNativeTools && responseText) {
            // Parse text-based tool calls from response
            const parsed = parseTextToolCalls(responseText);
            toolCalls = parsed.toolCalls;
            // If streaming already showed the full text, update with cleaned version
            if (parsed.textWithoutTools !== responseText && currentStreamMsgId) {
              const msgId = currentStreamMsgId;
              setMessages(prev => prev.map(m =>
                m.id === msgId ? { ...m, content: parsed.textWithoutTools } : m,
              ));
            }
          }

          // If streaming didn't create a message (e.g. only tool calls), add one
          if (!currentStreamMsgId && responseText) {
            const cleanText = useNativeTools ? responseText : parseTextToolCalls(responseText).textWithoutTools;
            if (cleanText) {
              addMsg({ role: 'assistant', content: cleanText });
            }
          }

          // Add to history for next iteration
          if (useNativeTools && toolCalls.length > 0) {
            // For native tools: add assistant message with tool_calls
            trimmedOllama.push({
              role: 'assistant',
              content: responseText,
              tool_calls: toolCalls.map(tc => ({
                function: { name: tc.name, arguments: tc.input },
              })),
            });
          } else if (responseText) {
            trimmedOllama.push({ role: 'assistant', content: responseText });
          }

          addXP(15, 'Agent response');
          setIterCount(i => i + 1);

          // No tool calls → done
          if (toolCalls.length === 0) break;

          // Execute tool calls
          for (const tc of toolCalls) {
            if (abort.signal.aborted) break;

            const callId = crypto.randomUUID();
            setMessages(prev => [...prev, {
              id: callId,
              role: 'tool_call' as const,
              content: JSON.stringify(tc.input, null, 2),
              toolName: tc.name,
              toolInput: tc.input,
              toolId: callId,
              ts: Date.now(),
            }]);

            const toolResult = await executeTool(tc.name, tc.input);

            setMessages(prev => [...prev, {
              id: crypto.randomUUID(),
              role: 'tool_result' as const,
              content: toolResult,
              toolId: callId,
              toolName: tc.name,
              ts: Date.now(),
            }]);

            // Truncate for context
            const truncatedResult = toolResult.length > 5000
              ? toolResult.slice(0, 5000) + `\n[TRUNCATED: ${toolResult.length} bytes]`
              : toolResult;

            if (useNativeTools) {
              // Ollama native: tool result as role 'tool' with tool_name
              trimmedOllama.push({ role: 'tool', content: truncatedResult, tool_name: tc.name });
            } else {
              trimmedOllama.push({ role: 'user', content: `[Tool result for ${tc.name}]: ${truncatedResult}` });
            }
          }

          iter++;
        }

        if (iter >= MAX_ITER) {
          addMsg({ role: 'assistant', content: '\u26A0\uFE0F Max iterations reached. Agent stopped.' });
        } else if (!abort.signal.aborted) {
          addXP(50, 'Agent task completed');
        }
      } catch (err: unknown) {
        const isAbortErr = err instanceof Error && err.name === 'AbortError';
        if (!isAbortErr) {
          const message = err instanceof Error ? err.message : String(err);
          addMsg({ role: 'assistant', content: `Error: ${message}`, isError: true });
        }
      } finally {
        flushPendingStreamText();
        // Clean up only this run's streaming listener instead of nuking all listeners
        if (typeof streamCleanup === 'function') {
          streamCleanup();
        }
        setIsRunning(false);
        setAbortCtrl(null);
      }
      return;
    }

    // =====================================================================
    // CLOUD AGENT LOOP (Anthropic/OpenAI with native tool_use)
    // =====================================================================
    const history: HistoryMessage[] = [];
    for (const m of messages) {
      if (m.rawContent && m.rawContent.length > 0) {
        if (m.role === 'assistant') {
          history.push({ role: 'assistant', content: m.rawContent });
        } else if (m.role === 'tool_result') {
          history.push({ role: 'user', content: m.rawContent });
        }
      } else if (m.role === 'user') {
        history.push({ role: 'user', content: m.content });
      }
    }
    if (images.length) {
      const parts: ContentBlock[] = [
        { type: 'text', text: resolvedMsg } as TextBlock,
        ...images.map((im): ImageBlock => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } })),
      ];
      history.push({ role: 'user', content: parts });
    } else {
      history.push({ role: 'user', content: resolvedMsg });
    }

    // Bug fix #2: Trim history to token-aware sliding window
    const trimmedHistory = trimAgentHistory(history, isLocalMode);

    const MAX_ITER = 15;
    let iter = 0;

    try {
      while (iter < MAX_ITER && !abort.signal.aborted) {
        const { content, stop_reason, assistantMsgId } = await streamAgentResponse({
          model:      currentModel,
          max_tokens: useAIStore.getState().maxTokens,
          system:     systemPrompt,
          tools:      AGENT_TOOLS,
          messages:   trimmedHistory,
        }, abort.signal);

        // Attach rawContent to the streamed assistant message for future history
        if (assistantMsgId) {
          setMessages(prev => prev.map(m =>
            m.id === assistantMsgId ? { ...m, rawContent: content } : m,
          ));
        } else {
          setMessages(prev => [...prev, {
            id:         crypto.randomUUID(),
            role:       'assistant' as const,
            content:    '',
            rawContent: content,
            ts:         Date.now(),
          }]);
        }

        trimmedHistory.push({ role: 'assistant', content });
        setIterCount(i => i + 1);

        const hasText = content.some(b => b.type === 'text');
        if (hasText) {
          addXP(15, 'Agent response');
        }

        if (stop_reason === 'end_turn') break;

        if (stop_reason === 'tool_use') {
          const toolUses = content.filter((b): b is ToolUseBlock => b.type === 'tool_use');
          const toolResults: ToolResultBlock[] = [];
          let lastToolResultId = '';

          for (const tu of toolUses) {
            const callId = crypto.randomUUID();
            setMessages(prev => [...prev, {
              id:        callId,
              role:      'tool_call' as const,
              content:   JSON.stringify(tu.input, null, 2),
              toolName:  tu.name,
              toolInput: tu.input,
              toolId:    tu.id,
              ts:        Date.now(),
            }]);

            if (abort.signal.aborted) break;

            const result = await executeTool(tu.name, tu.input);

            const resultId = crypto.randomUUID();
            lastToolResultId = resultId;
            setMessages(prev => [...prev, {
              id:       resultId,
              role:     'tool_result' as const,
              content:  result,
              toolId:   tu.id,
              toolName: tu.name,
              ts:       Date.now(),
            }]);

            const truncated = result.length > 10000;
            const truncatedResult = truncated
              ? result.slice(0, 10000) + `\n\n[TRUNCATED: output was ${result.length} bytes, showing first 10000]`
              : result;

            toolResults.push({
              type:        'tool_result',
              tool_use_id: tu.id,
              content:     truncatedResult,
            });
          }

          if (abort.signal.aborted) break;

          if (lastToolResultId && toolResults.length > 0) {
            const rawContent: ContentBlock[] = toolResults.map(tr => ({
              type:        'tool_result' as const,
              tool_use_id: tr.tool_use_id,
              content:     tr.content,
            }));
            setMessages(prev => prev.map(m =>
              m.id === lastToolResultId ? { ...m, rawContent } : m,
            ));
          }

          trimmedHistory.push({ role: 'user', content: toolResults });
        }

        iter++;
      }

      if (iter >= MAX_ITER) {
        addMsg({ role: 'assistant', content: '\u26A0\uFE0F Max iterations reached. Agent stopped.' });
      } else if (!abort.signal.aborted) {
        addXP(50, 'Agent task completed');
      }
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (!isAbort) {
        const message = err instanceof Error ? err.message : String(err);
        addMsg({ role: 'assistant', content: `Error: ${message}`, isError: true });
      }
    } finally {
      setIsRunning(false);
      setAbortCtrl(null);
    }
  }, [messages, addMsg, addXP, incrementAction]);

  const submit = () => {
    if (!input.trim() || isRunning) return;
    const msg = input.trim();
    const imagesToSend = classicImages;
    promptHistory.addToHistory(msg);
    setInput('');
    setClassicImages([]);
    runAgent(msg, imagesToSend);
  };

  const toolSummary = (msg: AgentMsg): string => {
    switch (msg.toolName) {
      case 'run_command':      return msg.toolInput?.command ?? '';
      case 'read_file':
      case 'write_file':
      case 'analyze_binary':   return msg.toolInput?.path ?? '';
      case 'search_code':      return msg.toolInput?.query ?? '';
      default:                 return '';
    }
  };

  // -----------------------------------------------------------------------
  // CLASSIC MODE RENDER
  // -----------------------------------------------------------------------
  return (
    <div className="flex h-full bg-base text-text">
      <div className="flex flex-col flex-1 min-w-0 relative">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 bg-mantle border-b border-surface0 flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-mauve font-bold text-sm">{'\u{1F916}'} Agent</span>
          <select
            value={`${aiProvider}::${aiModel}`}
            onChange={(e) => {
              const encoded = e.target.value;
              const sep = encoded.indexOf('::');
              if (sep !== -1) {
                setAiProvider(encoded.slice(0, sep) as Parameters<typeof setAiProvider>[0]);
                setAiModel(encoded.slice(sep + 2));
              } else {
                setAiModel(encoded);
              }
            }}
            className="input text-xs py-0.5 max-w-[140px]"
          >
            {Object.entries(aiAvailableModels).flatMap(([prov, models]) =>
              (models ?? []).map((m: string) => (
                <option key={`${prov}-${m}`} value={`${prov}::${m}`}>{m}{prov !== 'ollama' ? ` (${prov})` : ''}</option>
              ))
            )}
          </select>
          <span className="text-[10px] text-subtext0">
            {aiLocalModelMode ? 'ollama (local)' : aiProvider}
          </span>
          {isRunning && (
            <div className="flex items-center gap-2">
              <ThinkingIndicator
                isActive={true}
                status={getClassicThinkingStatus(messages)}
                iterCount={iterCount}
                maxIter={aiLocalModelMode ? 10 : 15}
              />
              <span className="text-xs text-subtext0 animate-pulse">
                iter {iterCount} / {aiLocalModelMode ? 10 : 15}
              </span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          {isRunning && (
            <button
              onClick={() => abortCtrl?.abort()}
              className="text-xs px-2 py-1 bg-red/20 text-red border border-red/30 rounded hover:bg-red/30"
            >
              {'\u25A0'} Stop
            </button>
          )}
          <button
            onClick={() => setShowScope(s => !s)}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${showScope ? 'bg-mauve text-base' : 'bg-surface1 text-subtext0 hover:bg-surface2'}`}
          >
            {'\u2699'} Scope
          </button>
          <button
            onClick={() => { setMessages([]); setExpanded(new Set()); setFullyExpanded(new Set()); }}
            className="text-xs text-subtext0 hover:text-text"
          >
            Clear
          </button>
        </div>
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3 min-h-0">
        {messages.length === 0 && (
          <div className="text-center text-subtext0 text-sm mt-6 space-y-3">
            <div className="text-3xl">{'\u{1F916}'}</div>
            <div className="font-medium text-text">Vibe Agent</div>
            <div className="text-xs text-subtext0 max-w-xs mx-auto">
              Autonomous AI that reads files, runs commands, analyzes binaries, and writes exploits.
              Unlike the AI chat panel — this agent <em>acts</em>.
              {aiLocalModelMode && (
                <span className="block mt-1 text-yellow">
                  Local mode: {aiModelSupportsTools ? 'native tool calling' : 'text-based tool calling'} for {aiModel}
                </span>
              )}
            </div>
            <div className="space-y-1 text-left max-w-xs mx-auto mt-4">
              {EXAMPLE_TASKS.map(t => (
                <button
                  key={t.text}
                  onClick={() => setInput(t.text)}
                  className="w-full text-left bg-surface0/50 hover:bg-surface0 rounded px-2 py-1.5 text-xs flex items-start gap-2"
                >
                  <span className="flex-shrink-0">{t.icon}</span>
                  <span>{t.text}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map(msg => (
          <div key={msg.id}>
            {msg.role === 'user' && (
              <div className="flex justify-end">
                <UserPrompt content={msg.content} compact />
              </div>
            )}

            {msg.role === 'assistant' && msg.content && (
              <div className="flex gap-2">
                <div className="flex-shrink-0 w-5 h-5 bg-mauve/30 rounded-full flex items-center justify-center text-xs mt-0.5">
                  {'\u{1F916}'}
                </div>
                <div className={`flex-1 text-sm leading-relaxed ${msg.isError ? 'text-red' : 'text-text'}`}>
                  {msg.isError ? msg.content : <MarkdownMessage content={msg.content} />}
                </div>
              </div>
            )}

            {msg.role === 'tool_call' && isCompletion(msg.toolName) && (
              <StructuredToolCallBlock toolName="task_complete" args={msg.content} />
            )}

            {msg.role === 'tool_call' && !isCompletion(msg.toolName) && (
              <div className="border border-yellow/30 bg-yellow/5 rounded-lg overflow-hidden ml-7">
                <button
                  onClick={() => toggle(msg.id)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-yellow hover:bg-yellow/10"
                >
                  <span className="font-mono font-bold">{'\u2699'} {msg.toolName}</span>
                  <span className="flex-1 text-left truncate">{toolSummary(msg)}</span>
                  <span>{expanded.has(msg.id) ? '\u25BE' : '\u25B8'}</span>
                </button>
                {expanded.has(msg.id) && (
                  <pre className="text-xs text-yellow/90 px-3 pb-2 overflow-x-auto border-t border-yellow/20">
                    {msg.content}
                  </pre>
                )}
              </div>
            )}

            {msg.role === 'tool_result' && msg.content && (isCompletion(msg.toolName, msg.content) ? (
              <CompletionSummary value={msg.content} />
            ) :
              <div className="border border-green/20 bg-green/5 rounded-lg overflow-hidden ml-7">
                <button
                  onClick={() => toggle(msg.id)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-green hover:bg-green/10"
                >
                  <span>{'\u2713'} result</span>
                  <span className="flex-1 text-left truncate">
                    {msg.content.slice(0, 80).replace(/\n/g, ' ')}
                  </span>
                  <span>{expanded.has(msg.id) ? '\u25BE' : '\u25B8'}</span>
                </button>
                {expanded.has(msg.id) && (
                  <div className="text-xs text-green/90 px-3 pb-2 overflow-x-auto border-t border-green/20">
                    <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-all">
                      {fullyExpanded.has(msg.id) ? msg.content : msg.content.slice(0, 2000)}
                    </pre>
                    {msg.content.length > 2000 && !fullyExpanded.has(msg.id) && (
                      <button
                        onClick={() => toggleFullExpand(msg.id)}
                        className="mt-1 text-xs text-blue hover:text-blue/80"
                      >
                        {'\u25B8'} Show {(msg.content.length - 2000).toLocaleString()} more bytes
                      </button>
                    )}
                    {msg.content.length > 64 * 1024 && (
                      <div className="text-xs text-subtext0 mt-1">
                        ({msg.content.length.toLocaleString()} bytes total)
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {isRunning && (
          <ThinkingIndicator
            isActive
            status={getClassicThinkingStatus(messages)}
            toolName={
              messages[messages.length - 1]?.role === 'tool_call'
                ? messages[messages.length - 1]?.toolName
                : undefined
            }
            iterCount={iterCount}
            maxIter={aiLocalModelMode ? 10 : 15}
          />
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* ---- Confirmation modal (write_file / run_command gate) ---- */}
      {pendingConfirm && (
        <div className="absolute inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className="bg-crust border border-surface1 rounded-xl p-4 max-w-sm w-full mx-4 shadow-xl">
            <div className="text-sm font-bold text-yellow mb-2">
              {'\u26A0'} Agent wants to {pendingConfirm.toolName === 'write_file' ? 'write a file' : 'run a command'}
            </div>
            {pendingConfirm.toolName === 'run_command' && (
              <div className="bg-surface0 rounded p-2 text-xs font-mono text-text mb-3 break-all">
                {pendingConfirm.toolInput.command}
              </div>
            )}
            {pendingConfirm.toolName === 'write_file' && (
              <div className="mb-3">
                <div className="text-xs text-subtext0 mb-1">
                  File: <span className="text-blue font-mono">{pendingConfirm.toolInput.path}</span>
                </div>
                <pre className="bg-surface0 rounded p-2 text-xs text-text overflow-auto max-h-32">
                  {pendingConfirm.toolInput.content?.slice(0, 500)}
                  {(pendingConfirm.toolInput.content?.length ?? 0) > 500 ? '\n\u2026(preview truncated)' : ''}
                </pre>
              </div>
            )}
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => { pendingConfirm.resolve(false); setPendingConfirm(null); }}
                className="text-xs px-3 py-1.5 bg-red/20 text-red border border-red/30 rounded hover:bg-red/30"
              >
                {'\u2715'} Deny
              </button>
              <button
                onClick={() => { pendingConfirm.resolve(true); setPendingConfirm(null); }}
                className="text-xs px-3 py-1.5 bg-green/20 text-green border border-green/30 rounded hover:bg-green/30"
              >
                {'\u2713'} Approve
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Input */}
      <div className="border-t border-surface0 p-3 flex-shrink-0">
        {aiProvider === 'anthropic' && !aiModel && (
          <div className="text-xs text-yellow bg-yellow/10 border border-yellow/20 rounded px-2 py-1 mb-2">
            {'\u26A0'} Configure Anthropic provider in Settings {'\u2192'} Config
          </div>
        )}
        {classicImages.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2">
            {classicImages.map(img => (
              <div key={img.id} className="relative">
                <img src={img.dataUrl} alt="pasted attachment" className="h-14 w-14 object-cover rounded border border-surface2" />
                <button
                  onClick={() => setClassicImages(prev => prev.filter(i => i.id !== img.id))}
                  className="absolute -top-1.5 -right-1.5 bg-surface0 border border-surface2 rounded-full w-5 h-5 text-[10px] text-subtext0 hover:text-red-400 flex items-center justify-center"
                  title="Remove image"
                >✕</button>
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <textarea
            ref={classicInputRef}
            value={input}
            onChange={e => setInput(e.target.value)}
            onPaste={e => {
              void extractPastedImages(e.clipboardData).then(imgs => {
                if (imgs.length) setClassicImages(prev => [...prev, ...imgs]);
              });
            }}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); return; }
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                const ta = e.currentTarget;
                const lines = ta.value.split('\n');
                const lineIndex = ta.value.slice(0, ta.selectionStart).split('\n').length - 1;
                if (e.key === 'ArrowUp' && lineIndex !== 0) return;
                if (e.key === 'ArrowDown' && lineIndex !== lines.length - 1) return;
                if (e.key === 'ArrowUp') {
                  const prev = promptHistory.historyUp(input);
                  if (prev !== null) { e.preventDefault(); setInput(prev); }
                } else {
                  const next = promptHistory.historyDown();
                  if (next !== null) { e.preventDefault(); setInput(next); }
                }
              }
            }}
            placeholder="Give the agent a task... Use @file to include the current file"
            className="flex-1 bg-surface0 border border-surface1 rounded px-3 py-2 text-sm text-text placeholder-subtext0 resize-none outline-none focus:border-mauve"
            rows={3}
            disabled={isRunning}
          />
          <button
            onClick={submit}
            disabled={isRunning || !input.trim()}
            className="px-4 bg-mauve text-base rounded font-medium text-sm hover:bg-mauve/80 disabled:opacity-40 disabled:cursor-not-allowed self-end py-2"
          >
            {isRunning ? '\u2026' : '\u25B6'}
          </button>
        </div>
      </div>
      </div>{/* end flex-col inner */}
      {showScope && (
        <div className="w-64 flex-shrink-0">
          <ClassicScopeDrawer onClose={() => setShowScope(false)} />
        </div>
      )}
    </div>
  );
};
