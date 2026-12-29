import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { OrchestratorPanel } from './OrchestratorPanel';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

const ClaudeCodePanel = lazy(() => import('./ClaudeCodePanel').then((m) => ({ default: m.ClaudeCodePanel })));
const QwenCodePanel = lazy(() => import('./QwenCodePanel').then((m) => ({ default: m.QwenCodePanel })));
const HermesAgentPanel = lazy(() => import('./HermesAgentPanel').then((m) => ({ default: m.HermesAgentPanel })));
const InsightsPanel = lazy(() => import('./InsightsPanel').then((m) => ({ default: m.InsightsPanel })));
const HardwareOptimizationPanel = lazy(() => import('./HardwareOptimizationPanel').then((m) => ({ default: m.HardwareOptimizationPanel })));
const PromptFeedbackPanel = lazy(() => import('./PromptFeedbackPanel').then((m) => ({ default: m.PromptFeedbackPanel })));
const ResourceMonitorPanel = lazy(() => import('../Monitor/ResourceMonitorPanel'));
const TUIOrchestratorLayout = lazy(() => import('../Terminal/TUIOrchestratorLayout').then((m) => ({ default: m.TUIOrchestratorLayout })));

const ModeFallback = () => (
  <div className="h-full flex items-center justify-center text-xs text-subtext0">Loading panel...</div>
);

export type AgentMode =
  | 'orchestrator'
  | 'mythos'
  | 'hermesagent'
  | 'claudecode-direct'
  | 'qwencode-direct'
  | 'cli'
  | 'hardware'
  | 'insights'
  | 'feedback'
  | 'resources';

export type AgentToolMode = 'hardware' | 'resources' | 'insights' | 'feedback';

export const AGENT_TOOL_ITEMS: ReadonlyArray<{
  id: AgentToolMode;
  label: string;
  description: string;
}> = [
  { id: 'hardware', label: '⚡ HW', description: 'Hardware & GPU optimization' },
  { id: 'resources', label: '📈 Resources', description: 'Live CPU, GPU & memory monitor' },
  { id: 'insights', label: 'Insights', description: 'Session analytics & insights' },
  { id: 'feedback', label: '✍️ Feedback', description: 'Prompt feedback & evaluation' },
];

const VALID_AGENT_MODES = new Set<AgentMode>([
  'orchestrator',
  'mythos',
  'hermesagent',
  'claudecode-direct',
  'qwencode-direct',
  'cli',
  'hardware',
  'insights',
  'feedback',
  'resources',
]);

/**
 * Migrate and validate persisted `vibe_panel_mode` values so users upgrading from
 * removed or consolidated tabs (`legacy`, `pi`, `claudecode-local`, `qwencode-local`)
 * always land on a valid panel.
 */
export function normalizeAgentMode(saved: string | null | undefined): AgentMode {
  if (!saved) return 'orchestrator';
  if (saved === 'legacy' || saved === 'pi') return 'orchestrator';
  if (saved === 'claudecode' || saved === 'claudecode-local') return 'claudecode-direct';
  if (saved === 'qwencode' || saved === 'qwencode-local') return 'qwencode-direct';
  if (VALID_AGENT_MODES.has(saved as AgentMode)) return saved as AgentMode;
  return 'orchestrator';
}

export function isAgentToolMode(mode: AgentMode): mode is AgentToolMode {
  return mode === 'hardware' || mode === 'resources' || mode === 'insights' || mode === 'feedback';
}

const ModelStatusIndicator: React.FC = () => {
  const { isRunning, defaultProvider, defaultModel, providers } = useOrchestratorStore(
    useShallow((s) => ({
      isRunning: s.isRunning,
      defaultProvider: s.defaultProvider,
      defaultModel: s.defaultModel,
      providers: s.providers,
    })),
  );
  const [models, setModels] = useState<Array<{ name: string; loaded: boolean }>>([]);
  const [authError, setAuthError] = useState<string | null>(null);
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;

  const isLocalProvider = defaultProvider === 'ollama' || defaultProvider === 'llamacpp';
  const localProvInfo = isLocalProvider ? providers.find((p) => p.id === defaultProvider) : undefined;
  // Do not hammer a local server when its provider is disabled/unconfigured.
  const shouldPollLocal = isLocalProvider && (localProvInfo ? localProvInfo.isConfigured : providers.length === 0);

  useEffect(() => {
    if (!shouldPollLocal) {
      setModels([]);
      setAuthError(null);
      return;
    }
    let isActive = true;
    let iv: number | null = null;
    const stopPolling = () => {
      if (iv !== null) {
        window.clearInterval(iv);
        iv = null;
      }
    };
    const poll = async () => {
      try {
        const ps = await window.electronAPI.providerPs(defaultProvider);
        if (!isActive) return;
        if (ps?.authorized === false) {
          setModels([]);
          setAuthError(typeof ps.error === 'string' && ps.error ? ps.error : 'Unauthorized — check API key');
          stopPolling();
          return;
        }
        setAuthError(null);
        const loadedNames = (ps?.models ?? []).map((m: { name: string }) => m.name);
        setModels(loadedNames.map((name: string) => ({ name, loaded: true })));
      } catch (_err: unknown) {
        if (!isActive) return;
        setModels([]);
      }
    };
    void poll();
    // Poll calmly while idle and pause during active inference so we never
    // send status heartbeats mid-generation; re-arms automatically if providers change.
    iv = window.setInterval(() => {
      if (isRunningRef.current) return;
      void poll();
    }, 15_000);
    return () => {
      isActive = false;
      stopPolling();
    };
  }, [defaultProvider, shouldPollLocal, providers]);

  if (!isLocalProvider) {
    const provInfo = providers.find(p => p.id === defaultProvider);
    const configured = provInfo ? provInfo.isConfigured : Boolean(defaultModel);
    const dotColor = isRunning ? 'bg-green animate-pulse' : configured ? 'bg-blue' : 'bg-yellow';
    const label = defaultModel || defaultProvider || 'Cloud';
    return (
      <span className="flex items-center gap-1 text-[10px] text-subtext0" title={`${defaultProvider}: ${label}`}>
        <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${dotColor}`} />
        <span className="truncate max-w-[120px]">{label}</span>
      </span>
    );
  }

  if (models.length === 0) return (
    <span className="flex items-center gap-1 text-[10px] text-subtext0">
      <span className="inline-block w-1.5 h-1.5 rounded-full bg-red" title={authError || 'Disconnected'} />
      <span>{authError ? 'Auth error' : 'No model'}</span>
    </span>
  );

  return (
    <div className="flex items-center gap-2">
      {models.map(m => {
        const color = isRunning ? 'bg-green animate-pulse' : m.loaded ? 'bg-yellow' : 'bg-red';
        const title = isRunning ? 'Generating' : m.loaded ? 'Loaded (idle)' : 'Not loaded';
        return (
          <span key={m.name} className="flex items-center gap-1 text-[10px] text-subtext0">
            <span className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${color}`} title={title} />
            <span className="truncate max-w-[100px]">{m.name.split(':')[0]}</span>
          </span>
        );
      })}
    </div>
  );
};

interface AgentPanelProps {
  onExpand?: (expanded: boolean) => void;
  currentPath?: string | null;
}

const AgentPanel: React.FC<AgentPanelProps> = ({ onExpand, currentPath }) => {
  const [mode, setMode] = useState<AgentMode>(() => {
    try {
      return normalizeAgentMode(localStorage.getItem('vibe_panel_mode'));
    } catch {
      return 'orchestrator';
    }
  });
  const [visitedPersistent, setVisitedPersistent] = useState<Set<AgentMode>>(() => new Set([mode]));
  const [expanded, setExpanded] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const toolsMenuRef = useRef<HTMLDivElement>(null);
  const toolsTriggerRef = useRef<HTMLButtonElement>(null);

  const activeEngine = useOrchestratorStore((s) => s.activeEngine);
  const setActiveEngine = useOrchestratorStore((s) => s.setActiveEngine);
  const lastOrchestratorEngineRef = useRef<'legacy' | 'pi' | 'claude_code' | 'qwen_code' | 'hermes_agent'>(
    activeEngine === 'mythos' ? 'pi' : activeEngine,
  );
  useEffect(() => {
    if (activeEngine !== 'mythos') {
      lastOrchestratorEngineRef.current = activeEngine;
    }
  }, [activeEngine]);

  // Persist mode selection to localStorage and keep visited CLI/Mux tabs alive
  useEffect(() => {
    try {
      localStorage.setItem('vibe_panel_mode', mode);
    } catch {
      // ignore storage errors
    }
    setVisitedPersistent(prev => (prev.has(mode) ? prev : new Set(prev).add(mode)));
  }, [mode]);

  // Close Tools dropdown on outside click or Escape (restoring focus to trigger on Escape)
  useEffect(() => {
    if (!toolsMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target as Node)) {
        setToolsMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setToolsMenuOpen(false);
        toolsTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [toolsMenuOpen]);

  const selectMode = (next: AgentMode) => {
    // Switching between Orchestrator and OpenMythos syncs the active engine cleanly
    const currentEngine = useOrchestratorStore.getState().activeEngine;
    if (next === 'orchestrator' && currentEngine === 'mythos') {
      setActiveEngine(lastOrchestratorEngineRef.current);
    } else if (next === 'mythos' && currentEngine !== 'mythos') {
      setActiveEngine('mythos');
    }
    setMode(next);
    setToolsMenuOpen(false);
  };

  const handleExpand = (expand: boolean) => {
    setExpanded(expand);
    onExpand?.(expand);
  };

  const activeToolItem = isAgentToolMode(mode)
    ? AGENT_TOOL_ITEMS.find((t) => t.id === mode) ?? null
    : null;

  return (
    <div className={`h-full flex flex-col ${expanded ? 'flex-1' : ''}`}>
      {/* Compact mode toggle */}
      <div className="flex items-center justify-between px-2 py-0.5 border-b border-surface0 bg-crust flex-shrink-0">
        <div className="flex items-center gap-2">
          {/* Group 1: Vibe's agentic frameworks */}
          <div className="flex gap-0.5">
            {(['orchestrator', 'mythos'] as const).map(m => (
              <button
                key={m}
                onClick={() => selectMode(m)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === m
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {m === 'orchestrator' ? 'Orchestrator' : 'OpenMythos'}
              </button>
            ))}
          </div>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 2: Direct CLI agent panels */}
          <div className="flex gap-0.5">
            {([
              { id: 'claudecode-direct', label: 'ClaudeCode' },
              { id: 'qwencode-direct', label: 'QwenCode' },
              { id: 'hermesagent', label: 'HermesAgent' },
            ] as const).map(tab => (
              <button
                key={tab.id}
                onClick={() => selectMode(tab.id)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === tab.id
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 3: Terminal multiplexer */}
          <button
            onClick={() => selectMode('cli')}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
              mode === 'cli'
                ? 'bg-mauve/80 text-crust font-semibold'
                : 'text-subtext0 hover:text-text hover:bg-surface0'
            }`}
          >
            ⬡ Mux
          </button>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 4: Diagnostics & utility tools dropdown */}
          <div ref={toolsMenuRef} className="relative">
            <button
              ref={toolsTriggerRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={toolsMenuOpen}
              onClick={() => setToolsMenuOpen(o => !o)}
              className={`flex items-center gap-1 text-[10px] px-2 py-0.5 rounded transition-colors ${
                activeToolItem
                  ? 'bg-mauve/80 text-crust font-semibold'
                  : toolsMenuOpen
                    ? 'bg-surface0 text-text'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
              }`}
              title="Hardware, Resources, Insights, and Prompt Feedback"
            >
              <span>{activeToolItem ? activeToolItem.label : 'Tools'}</span>
              <span className="text-[8px] opacity-75">▾</span>
            </button>
            {toolsMenuOpen && (
              <div
                role="menu"
                aria-label="Agent tools"
                className="absolute left-0 top-full mt-1 z-50 w-52 bg-mantle border border-surface2 rounded-lg shadow-xl py-1"
              >
                {AGENT_TOOL_ITEMS.map((item) => {
                  const isActive = mode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitem"
                      onClick={() => selectMode(item.id)}
                      className={`w-full text-left px-2.5 py-1.5 transition-colors ${
                        isActive ? 'bg-mauve/15' : 'hover:bg-surface1'
                      }`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className={`text-[11px] font-medium ${isActive ? 'text-mauve' : 'text-text'}`}>
                          {item.label}
                        </span>
                        {isActive && (
                          <span className="ml-auto text-[10px] text-mauve font-semibold">✓</span>
                        )}
                      </div>
                      <div className="text-[10px] text-subtext0 mt-0.5">
                        {item.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ModelStatusIndicator />
          <button
            onClick={() => handleExpand(!expanded)}
            className="text-[10px] px-1.5 py-0.5 rounded text-subtext0 hover:text-text hover:bg-surface0 transition-colors"
            title={expanded ? 'Collapse' : 'Expand'}
          >
            {expanded ? '⤓' : '⤒'}
          </button>
        </div>
      </div>
      <div className="flex-1 min-h-0">
        {(mode === 'orchestrator' || mode === 'mythos') && (
          <OrchestratorPanel defaultEngine={mode === 'mythos' ? 'mythos' : undefined} />
        )}
        <Suspense fallback={<ModeFallback />}>
          {visitedPersistent.has('hermesagent') && (
            <div className="h-full" style={{ display: mode === 'hermesagent' ? 'block' : 'none' }}>
              <HermesAgentPanel />
            </div>
          )}
          {visitedPersistent.has('claudecode-direct') && (
            <div className="h-full" style={{ display: mode === 'claudecode-direct' ? 'block' : 'none' }}>
              <ClaudeCodePanel />
            </div>
          )}
          {visitedPersistent.has('qwencode-direct') && (
            <div className="h-full" style={{ display: mode === 'qwencode-direct' ? 'block' : 'none' }}>
              <QwenCodePanel />
            </div>
          )}
          {visitedPersistent.has('cli') && (
            <div className="h-full" style={{ display: mode === 'cli' ? 'block' : 'none' }}>
              <TUIOrchestratorLayout initialCwd={currentPath ?? undefined} />
            </div>
          )}
          {mode === 'hardware'          && <HardwareOptimizationPanel />}
          {mode === 'resources'         && <ResourceMonitorPanel />}
          {mode === 'insights'          && <InsightsPanel />}
          {mode === 'feedback'          && <PromptFeedbackPanel />}
        </Suspense>
      </div>
    </div>
  );
};
export default AgentPanel;
