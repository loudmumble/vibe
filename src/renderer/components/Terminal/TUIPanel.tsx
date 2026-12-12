import React, { useState, useEffect, useRef, useCallback } from 'react';
import NumberInput from '../common/NumberInput';
import { useOrchestratorStore, type AgentId } from '../../stores/orchestratorStore';
import { useAIStore } from '../../stores/aiStore';

// ── Types ──────────────────────────────────────────────────────────────────

interface TUIPanelProps {
  initialCwd?: string;
}

interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  agentId?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

// ── Style constants (matching OrchestratorScopeDrawer) ─────────────────────

const TOGGLE_ACTIVE: Record<string, string> = {
  mauve: 'bg-mauve/15 text-mauve border-mauve/40',
  green: 'bg-green/15 text-green border-green/40',
  red:   'bg-red/15 text-red border-red/40',
  blue:  'bg-blue/15 text-blue border-blue/40',
  teal:  'bg-teal/15 text-teal border-teal/40',
};

const toggleCls = (active: boolean, color: string) =>
  `flex items-center gap-2 cursor-pointer text-xs px-2 py-1.5 rounded border transition-colors ${
    active ? (TOGGLE_ACTIVE[color] ?? 'bg-mauve/15 text-mauve border-mauve/40') : 'bg-surface0 text-overlay0 border-surface1 hover:border-surface2'
  }`;

const labelCls = 'text-subtext0 block mb-1 font-semibold';
const inputCls = 'w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve';

// ── TUIPanel Component ────────────────────────────────────────────────────

const TUIPanel: React.FC<TUIPanelProps> = ({ initialCwd }) => {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showSubagent, setShowSubagent] = useState(false);
  const [subagentTask, setSubagentTask] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // ── Store state ──────────────────────────────────────────────────────────
  const {
    isRunning,
    currentRequestId,
    activeAgent,
    agents,
    ralphLoopEnabled,
    setRalphLoopEnabled,
    ultraworkEnabled,
    setUltraworkEnabled,
    gstackEnabled,
    setGstackEnabled,
    dualModelEnabled,
    setDualModelEnabled,
    singleGpuParallelEnabled,
    setSingleGpuParallelEnabled,
    ollamaMaxLoadedModels,
    providerModels,
    defaultProvider,
    defaultModel,
    setDefaultProvider,
    maxContextBudget,
    setMaxContextBudget,
    contextUsage,
    contextLimit,
    maxIterations,
    maxIterOverride,
    setMaxIterOverride,
    useFullSystemPrompt,
    setUseFullSystemPrompt,
  } = useOrchestratorStore();

  const {
    temperature,
    setTemperature,
    maxTokens,
    setMaxTokens,
    setContextBudget: setAICtxBudget,
  } = useAIStore();

  // ── Local state for controls ─────────────────────────────────────────────
  const [autoGitCommit, setAutoGitCommit] = useState(false);

  // ── Derived values ───────────────────────────────────────────────────────
  const effectiveAgent = activeAgent || 'sisyphus';
  const scopeModels = providerModels.filter(m => m.provider === defaultProvider);

  // ── Handlers ────────────────────────────────────────────────────────────

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, scrollToBottom]);

  const handleSend = useCallback(async () => {
    if (!input.trim() || isProcessing) return;

    const userMessage: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: input.trim(),
      timestamp: Date.now(),
      agentId: effectiveAgent,
    };

    setMessages(prev => [...prev, userMessage]);
    setInput('');
    setIsProcessing(true);

    try {
      const override = useOrchestratorStore.getState().maxIterOverride;
      const maxIter = override !== null ? override : undefined;
      const result = await window.electronAPI.orchestratorPrompt(
        input.trim(),
        effectiveAgent,
        undefined,
        maxIter,
        undefined,
        undefined,
        'pi',
        useOrchestratorStore.getState().useFullSystemPrompt
      );

      if (result.success) {
        const assistantMessage: Message = {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: result.requestId || '',
          timestamp: Date.now(),
agentId: effectiveAgent,
        };
        setMessages(prev => [...prev, assistantMessage]);
      }
    } catch (error) {
      console.error('TUI error:', error);
      const errorMessage: Message = {
        id: (Date.now() + 1).toString(),
        role: 'system',
        content: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
        timestamp: Date.now(),
      };
      setMessages(prev => [...prev, errorMessage]);
    } finally {
      setIsProcessing(false);
    }
  }, [input, isProcessing, effectiveAgent]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend]);

  const spawnSubagent = useCallback(async () => {
    if (!subagentTask.trim()) return;
    try {
      const override = useOrchestratorStore.getState().maxIterOverride;
      const maxIter = override !== null ? override : undefined;
      await window.electronAPI.orchestratorPrompt(
        subagentTask.trim(),
        effectiveAgent,
        undefined,
        maxIter,
        undefined,
        undefined,
        'pi',
        useOrchestratorStore.getState().useFullSystemPrompt
      );
      setSubagentTask('');
      setShowSubagent(false);
    } catch (error) {
      console.error('Subagent spawn error:', error);
    }
  }, [subagentTask, effectiveAgent]);

  const handleCompact = useCallback(async () => {
    try {
      await window.electronAPI.orchestratorCompact();
    } catch (e) {
      console.warn('Compact failed:', e);
    }
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────

  return (
    <div className="h-full flex flex-col bg-base">
      {/* ── Header Bar ─────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-3 py-2 bg-mantle border-b border-surface0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-text">&#x1F916; Vibe TUI</span>
          <span className="text-[10px] text-subtext0 bg-surface0 px-2 py-0.5 rounded">
            {effectiveAgent}
          </span>
          {ralphLoopEnabled && <span className="text-[9px] bg-green/15 text-green border border-green/40 px-1.5 py-0.5 rounded">RALPH</span>}
          {ultraworkEnabled && <span className="text-[9px] bg-red/15 text-red border border-red/40 px-1.5 py-0.5 rounded">ULTRA</span>}
          {gstackEnabled && <span className="text-[9px] bg-blue/15 text-blue border border-blue/40 px-1.5 py-0.5 rounded">GSTACK</span>}
          {dualModelEnabled && <span className="text-[9px] bg-mauve/15 text-mauve border border-mauve/40 px-1.5 py-0.5 rounded">DUAL</span>}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => { setShowSettings(!showSettings); setShowSubagent(false); }}
            className={`text-xs px-2 py-1 rounded hover:bg-surface0 ${showSettings ? 'text-mauve' : 'text-subtext0 hover:text-text'}`}
            title="Settings"
          >
            &#x2699;&#xFE0F;
          </button>
          <button
            onClick={() => { setShowSubagent(!showSubagent); setShowSettings(false); }}
            className={`text-xs px-2 py-1 rounded hover:bg-surface0 ${showSubagent ? 'text-green' : 'text-subtext0 hover:text-green'}`}
            title="Spawn Subagent"
          >
            &#x2795;
          </button>
        </div>
      </div>

      {/* ── Settings Panel ──────────────────────────────────────────────── */}
      {showSettings && (
        <div className="px-3 py-3 bg-mantle border-b border-surface0 overflow-y-auto max-h-[60vh] space-y-4">

          {/* Agent Selector */}
          <div>
            <label className={labelCls}>Agent</label>
            <div className="grid grid-cols-3 gap-1">
              {agents.filter(a => !a.hidden).map(agent => (
                <button
                  key={agent.id}
                  onClick={() => useOrchestratorStore.setState({ activeAgent: agent.id as AgentId })}
                  className={`text-[10px] px-2 py-1 rounded border transition-colors ${
                    activeAgent === agent.id
                      ? 'bg-mauve/15 text-mauve border-mauve/40'
                      : 'bg-surface0 text-overlay0 border-surface1 hover:border-surface2'
                  }`}
                >
                  {agent.name}
                </button>
              ))}
            </div>
          </div>

          {/* Quick Model Config */}
          <div>
            <label className={labelCls}>Model</label>
            <select
              value={defaultModel}
              onChange={e => setDefaultProvider(defaultProvider, e.target.value)}
              className={inputCls}
            >
              {scopeModels.length === 0 && <option value="">No models available</option>}
              {scopeModels.map(m => (
                <option key={m.id} value={m.id}>{m.displayName || m.id}</option>
              ))}
            </select>
            <div className="mt-2 space-y-1.5">
              <label className="flex items-center justify-between">
                <span className="text-subtext0 text-xs">Temperature</span>
                <div className="flex items-center gap-1.5">
                  <input type="range" min={0} max={1} step={0.05}
                    value={temperature}
                    onChange={e => {
                      const v = parseFloat(e.target.value);
                      setTemperature(v);
                      window.electronAPI.orchestratorSetTemperatureOverride(v);
                    }}
                    className="w-16 accent-mauve" />
                  <span className="text-text font-mono w-7 text-right text-xs">{temperature.toFixed(2)}</span>
                </div>
              </label>
              <label className="flex items-center justify-between">
                <span className="text-subtext0 text-xs">Context</span>
                <div className="flex items-center gap-1.5">
                  <input type="range" min={4000} max={128000} step={4000}
                    value={maxContextBudget}
                    onChange={e => {
                      const val = parseInt(e.target.value);
                      setAICtxBudget(val * 4);
                      setMaxContextBudget(val);
                    }}
                    className="w-16 accent-mauve" />
                  <span className="text-text font-mono w-7 text-right text-xs">{(maxContextBudget / 1000).toFixed(0)}k</span>
                </div>
              </label>
              <label className="flex items-center justify-between">
                <span className="text-subtext0 text-xs">Max Tokens</span>
                <NumberInput
                  value={maxTokens}
                  onChange={v => {
                    if (v >= 256 && v <= 32000) {
                      setMaxTokens(v);
                      window.electronAPI.orchestratorSetMaxTokensOverride(v);
                    }
                  }}
                  className={`${inputCls} w-20 text-right`}
                  min={256} max={32000}
                />
              </label>
            </div>
          </div>

          {/* Optimization Toggles */}
          <div>
            <label className={labelCls}>Optimizations</label>
            <div className="space-y-1.5">
              <label className={toggleCls(ralphLoopEnabled, 'green')}>
                <input type="checkbox" checked={ralphLoopEnabled}
                  onChange={() => setRalphLoopEnabled(!ralphLoopEnabled)}
                  className="accent-green" />
                <span>&#x1F504; Ralph Loop (auto-continue)</span>
              </label>
              <label className={toggleCls(ultraworkEnabled, 'red')}>
                <input type="checkbox" checked={ultraworkEnabled}
                  onChange={() => setUltraworkEnabled(!ultraworkEnabled)}
                  className="accent-red" />
                <span>&#x1F525; Ultrawork (max intensity)</span>
              </label>
              <label className={toggleCls(gstackEnabled, 'blue')}>
                <input type="checkbox" checked={gstackEnabled}
                  onChange={() => setGstackEnabled(!gstackEnabled)}
                  className="accent-blue" />
                <span>&#x1F3D7;&#xFE0F; gstack (review checklists)</span>
              </label>
              <label className={toggleCls(useFullSystemPrompt, 'purple')}>
                <input type="checkbox" checked={useFullSystemPrompt}
                  onChange={() => setUseFullSystemPrompt(!useFullSystemPrompt)}
                  className="accent-purple" />
                <span>&#x1F4DD; Full Prompt (override auto)</span>
              </label>
              <label className={toggleCls(autoGitCommit, 'teal')}>
                <input type="checkbox" checked={autoGitCommit}
                  onChange={() => setAutoGitCommit(!autoGitCommit)}
                  className="accent-teal" />
                <span>Auto git commit</span>
              </label>
            </div>
          </div>

          {/* Model Routing */}
          <div>
            <label className={labelCls}>Model Routing</label>
            <div className="space-y-1.5">
              <label className={toggleCls(dualModelEnabled, 'mauve')}>
                <input type="checkbox" checked={dualModelEnabled}
                  onChange={() => {
                    const next = !dualModelEnabled;
                    setDualModelEnabled(next);
                    if (!next && singleGpuParallelEnabled) setSingleGpuParallelEnabled(false);
                  }}
                  className="accent-mauve" />
                <span>&#x26A1; Dual Model</span>
              </label>
              <label className={toggleCls(singleGpuParallelEnabled, 'green')}>
                <input type="checkbox" checked={singleGpuParallelEnabled}
                  onChange={() => {
                    const next = !singleGpuParallelEnabled;
                    setSingleGpuParallelEnabled(next);
                    if (next && !dualModelEnabled) setDualModelEnabled(true);
                    if (next && ollamaMaxLoadedModels < 2) useOrchestratorStore.setState({ ollamaMaxLoadedModels: 2 });
                  }}
                  className="accent-green" />
                <span>&#x1F680; Single-GPU Parallel</span>
              </label>
            </div>
          </div>

          {/* Max Iterations */}
          {(() => {
            const defaultMaxIter = agents.find((a) => a.id === effectiveAgent)?.maxIterations ?? 500;
            const defaultLabel = defaultMaxIter === 0 ? '∞' : String(defaultMaxIter);
            const effectiveMaxIter = maxIterOverride !== null ? maxIterOverride : maxIterations;
            const isUnlimited = effectiveMaxIter === 0;
            return (
              <div>
                <label className={labelCls}>
                  Max iterations{' '}
                  <span className="text-mauve font-mono">
                    {isUnlimited ? '∞ (unlimited)' : effectiveMaxIter}
                  </span>
                </label>
                <div className="flex items-center gap-1.5">
                  <NumberInput
                    min={0}
                    defaultValue={defaultMaxIter}
                    value={effectiveMaxIter}
                    onChange={v => {
                      if (v === effectiveMaxIter) return;
                      setMaxIterOverride(v);
                    }}
                    title="Max agent iterations (0 = unlimited)"
                    className={inputCls}
                  />
                  <button
                    type="button"
                    onClick={() => setMaxIterOverride(isUnlimited ? null : 0)}
                    title={isUnlimited ? `Reset to agent default (${defaultLabel})` : 'Set to 0 (unlimited steps)'}
                    className={`px-2 py-1 rounded border text-[10px] font-mono flex-shrink-0 transition-colors ${
                      isUnlimited
                        ? 'bg-mauve/20 text-mauve border-mauve/50'
                        : 'bg-surface0 text-subtext0 border-surface1 hover:border-surface2 hover:text-text'
                    }`}
                  >
                    ∞
                  </button>
                </div>
                <div className="text-overlay0 text-[9px] mt-0.5">
                  0 = unlimited · default {defaultLabel}
                </div>
              </div>
            );
          })()}

          {/* Context Monitor */}
          <div>
            <label className={labelCls}>Context Monitor</label>
            {(() => {
              const pct = contextLimit > 0 ? Math.min(100, Math.round((contextUsage / contextLimit) * 100)) : 0;
              const barColor = pct > 90 ? 'bg-red' : pct > 70 ? 'bg-orange-400' : pct > 50 ? 'bg-yellow' : 'bg-green';
              const textColor = pct > 90 ? 'text-red' : pct > 70 ? 'text-orange-400' : pct > 50 ? 'text-yellow' : 'text-green';
              return (
                <div className="space-y-2">
                  <div className="flex items-baseline justify-between">
                    <span className={`${textColor} font-mono text-sm font-bold tabular-nums`}>
                      {contextUsage.toLocaleString()}
                    </span>
                    <span className="text-overlay0 text-[10px]">/</span>
                    <span className="text-subtext0 font-mono text-xs tabular-nums">
                      {contextLimit.toLocaleString()} tok
                    </span>
                    <span className={`${textColor} font-bold text-xs ml-1 tabular-nums`}>({pct}%)</span>
                  </div>
                  <div className="w-full h-2 bg-surface1 rounded-full overflow-hidden border border-surface2/20">
                    <div className={`h-full transition-all duration-500 ${barColor}`} style={{ width: `${pct}%` }} />
                  </div>
                  {pct > 85 && (
                    <p className="text-red text-[9px] font-semibold">
                      Context nearing limit — compact or start a new session.
                    </p>
                  )}
                  {pct > 60 && pct <= 85 && (
                    <p className="text-orange-400 text-[9px]">
                      Context usage elevated — compaction recommended.
                    </p>
                  )}
                  {pct <= 60 && (
                    <p className="text-overlay0 text-[9px]">
                      Context healthy. Auto-compaction runs at 60% threshold.
                    </p>
                  )}
                  <button
                    onClick={handleCompact}
                    className="w-full px-2 py-1.5 rounded border text-xs font-medium transition-colors border-surface1 bg-surface0 text-overlay0 hover:border-surface2 hover:text-text"
                  >
                    Compact Context
                  </button>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ── Subagent Spawn Panel ───────────────────────────────────────── */}
      {showSubagent && (
        <div className="px-3 py-2 bg-mantle border-b border-surface0 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-text">Spawn Subagent</span>
            <button
              onClick={() => setShowSubagent(false)}
              className="text-subtext0 hover:text-text text-xs"
            >
              &#x2715;
            </button>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-[10px] text-subtext0 shrink-0">Agent:</label>
            <select
              value={effectiveAgent}
              onChange={e => useOrchestratorStore.setState({ activeAgent: e.target.value as AgentId })}
              className="flex-1 text-xs bg-surface0 text-text border border-surface1 rounded px-2 py-1"
            >
              {agents.filter(a => !a.hidden).map(agent => (
                <option key={agent.id} value={agent.id}>{agent.name} — {agent.description}</option>
              ))}
            </select>
          </div>
          <textarea
            value={subagentTask}
            onChange={e => setSubagentTask(e.target.value)}
            placeholder="Describe the task for the subagent..."
            className="w-full bg-surface0 text-text border border-surface1 rounded px-2 py-1 text-xs resize-none focus:outline-none focus:border-mauve"
            rows={2}
          />
          <button
            onClick={spawnSubagent}
            disabled={!subagentTask.trim()}
            className="w-full px-3 py-1.5 bg-green/80 text-white rounded text-xs font-medium hover:bg-green disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Spawn {effectiveAgent}
          </button>
        </div>
      )}

      {/* ── Messages Area ──────────────────────────────────────────────── */}
      <div className="flex-1 overflow-y-auto px-3 py-2 space-y-3">
        {messages.length === 0 && (
          <div className="text-center text-subtext0 text-sm py-8">
            <p>&#x1F916; Vibe TUI Ready</p>
            <p className="text-xs mt-2">Type a message, configure settings (&#x2699;&#xFE0F;), or spawn a subagent (&#x2795;)</p>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div
              className={`max-w-[80%] rounded-lg px-3 py-2 ${
                msg.role === 'user'
                  ? 'bg-blue text-white'
                  : msg.role === 'assistant'
                  ? 'bg-surface0 text-text'
                  : 'bg-red/20 text-red'
              }`}
            >
              <div className="text-xs text-subtext0 mb-1">
                {msg.role === 'user' ? 'You' : msg.agentId || 'Agent'}
              </div>
              <div className="text-sm whitespace-pre-wrap">{msg.content}</div>
              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="mt-2 text-xs text-subtext0">
                  &#x1F527; Used {msg.toolCalls.length} tool(s)
                </div>
              )}
            </div>
          </div>
        ))}

        {isProcessing && (
          <div className="flex justify-start">
            <div className="bg-surface0 rounded-lg px-3 py-2">
              <div className="flex items-center gap-2">
                <div className="w-2 h-2 bg-green rounded-full animate-pulse" />
                <span className="text-xs text-subtext0">Processing...</span>
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* ── Input Area ──────────────────────────────────────────────────── */}
      <div className="px-3 py-2 bg-mantle border-t border-surface0">
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type a message... (Enter to send, Shift+Enter for new line)"
            className="flex-1 bg-base text-text border border-surface0 rounded-lg px-3 py-2 text-sm resize-none focus:outline-none focus:border-blue"
            rows={2}
            disabled={isProcessing}
          />
          <button
            onClick={handleSend}
            disabled={!input.trim() || isProcessing}
            className="px-4 py-2 bg-blue text-white rounded-lg text-sm font-medium hover:bg-blue/80 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Send
          </button>
        </div>
      </div>
    </div>
  );
};

export default TUIPanel;