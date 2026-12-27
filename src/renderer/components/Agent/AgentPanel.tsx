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

type AgentMode = 'orchestrator' | 'mythos' | 'legacy' | 'hermesagent' | 'claudecode-local' | 'qwencode-local' | 'claudecode-direct' | 'qwencode-direct' | 'pi' | 'cli' | 'hardware' | 'insights' | 'feedback' | 'resources';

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
    const saved = localStorage.getItem('vibe_panel_mode') as string | null;
    if (saved === 'claudecode') return 'claudecode-local'; // Migration
    return (saved as AgentMode | null) ?? 'orchestrator';
  });
  const [visitedPersistent, setVisitedPersistent] = useState<Set<AgentMode>>(() => new Set([mode]));
  const [expanded, setExpanded] = useState(false);

  // Persist mode selection to localStorage and keep visited CLI/Mux tabs alive
  useEffect(() => {
    localStorage.setItem('vibe_panel_mode', mode);
    setVisitedPersistent(prev => (prev.has(mode) ? prev : new Set(prev).add(mode)));
  }, [mode]);

  const handleExpand = (expand: boolean) => {
    setExpanded(expand);
    onExpand?.(expand);
  };

  return (
    <div className={`h-full flex flex-col ${expanded ? 'flex-1' : ''}`}>
      {/* Compact mode toggle */}
      <div className="flex items-center justify-between px-2 py-0.5 border-b border-surface0 bg-crust flex-shrink-0">
        <div className="flex items-center gap-2">
          {/* Group 1: Vibe's agentic frameworks */}
          <div className="flex gap-0.5">
            {(['orchestrator', 'mythos', 'legacy'] as const).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === m
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {m === 'orchestrator' ? 'Orchestrator' :
                 m === 'mythos' ? 'OpenMythos' :
                 'Legacy'}
              </button>
            ))}
          </div>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 2: Open source based (local models) */}
          <div className="flex gap-0.5">
            {(['hermesagent', 'claudecode-local', 'qwencode-local', 'pi'] as const).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === m
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {m === 'hermesagent' ? 'HermesAgent' :
                 m === 'claudecode-local' ? 'ClaudeCode' :
                 m === 'qwencode-local' ? 'QwenCode' :
                 'Pi.dev'}
              </button>
            ))}
          </div>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 3: Cloud/subscription services */}
          <div className="flex gap-0.5">
            {(['claudecode-direct', 'qwencode-direct'] as const).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === m
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {m === 'claudecode-direct' ? 'ClaudeCode-Direct' :
                 'QwenCode-Direct'}
              </button>
            ))}
          </div>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 4: Terminal multiplexer */}
          <button
            onClick={() => setMode('cli')}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
              mode === 'cli'
                ? 'bg-mauve/80 text-crust font-semibold'
                : 'text-subtext0 hover:text-text hover:bg-surface0'
            }`}
          >
            ⬡ Mux
          </button>

          <div className="w-px h-4 bg-surface2" />

          {/* Group 5: Hardware, Resources, Insights and Prompt Feedback */}
          <div className="flex gap-0.5">
            {(['hardware', 'resources', 'insights', 'feedback'] as const).map(m => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`text-[10px] px-2 py-0.5 rounded transition-colors ${
                  mode === m
                    ? 'bg-mauve/80 text-crust font-semibold'
                    : 'text-subtext0 hover:text-text hover:bg-surface0'
                }`}
              >
                {m === 'hardware' ? '⚡ HW' : m === 'resources' ? '📈 Resources' : m === 'feedback' ? '✍️ Feedback' : 'Insights'}
              </button>
            ))}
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
        {/* defaultAgentId MUST be a REAL agent id from agents.ts (sisyphus is the
            spec'd default orchestrator agent). 'pi-agent'/'mythos-agent'/'legacy-agent'
            do not exist — passing them broke agent name, model chip, and every send
            (getAgent threw before any provider call). Engines are set independently. */}
        {mode === 'orchestrator'      && <OrchestratorPanel defaultAgentId="sisyphus" defaultEngine="pi" />}
        {mode === 'mythos'            && <OrchestratorPanel defaultAgentId="sisyphus" defaultEngine="mythos" />}
        {mode === 'legacy'            && <OrchestratorPanel defaultAgentId="sisyphus" defaultEngine="legacy" />}
        <Suspense fallback={<ModeFallback />}>
          {visitedPersistent.has('hermesagent') && (
            <div className="h-full" style={{ display: mode === 'hermesagent' ? 'block' : 'none' }}>
              <HermesAgentPanel />
            </div>
          )}
          {mode === 'claudecode-local'  && <OrchestratorPanel defaultAgentId="claude-code" defaultEngine="claude_code" />}
          {mode === 'qwencode-local'    && <OrchestratorPanel defaultAgentId="qwen-code" defaultEngine="qwen_code" />}
          {mode === 'pi'                && <OrchestratorPanel defaultAgentId="sisyphus" defaultEngine="pi" />}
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
