import { isCompletion, summaryText } from '../../utils/taskCompletion';
import { logger } from '../../utils/logger';
const log = logger;
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import NumberInput from '../common/NumberInput';
import { useOrchestratorStore, type AgentId, type OrchestratorEngine, type MultimodalAttachment } from '../../stores/orchestratorStore';
import { useAIStore } from '../../stores/aiStore';
import { useEditorStore } from '../../stores/editorStore';
import type { CustomPersonaConfig } from '../../types/electron';
import ThinkingIndicator, { type ThinkingStatus } from './ThinkingIndicator';
import { usePromptHistory } from '../../hooks/usePromptHistory';
import {
  UserPrompt,
  CompletionSummary,
  AssistantContent,
  StructuredToolCallBlock,
  formatStructuredToolArgs,
  hasInlineXmlToolCall,
} from '../shared/MarkdownMessage';
import MemoryPanel from './MemoryPanel';
import ConversationTree from './ConversationTree';
import DebugTimeline from './DebugTimeline';
import SessionComparison from './SessionComparison';
import AutoDiagnostic from './AutoDiagnostic';
import ModelPerformance from './ModelPerformance';
import { extractPastedImages, toImagePayload, type PastedImage } from './sharedAgentUtils';
import { ArenaCheckpointBar } from './ArenaCheckpointBar';
import { ParallelSessionsBar } from './ParallelSessionsBar';
import SlashCommandPalette, {
  applyWorkflowPrefix,
  buildSlashCommandItems,
  detectActiveWorkflowPrefix,
  extractSlashQuery,
  filterSlashCommands,
  isProtectedPlanInput,
  stripWorkflowPrefix,
  type SlashCommandItem,
} from './SlashCommandPalette';
import BackgroundActivityMonitor from './BackgroundActivityMonitor';
import { Skydive } from './Skydive';
import {
  groupModelsForQuickPicker,
  getComposerRunOptionBadges,
} from '../../utils/orchestratorComposerUtils';

// ─── Knowledge Graph Section ────────────────────────────────────────────────────
const KnowledgeGraphSection: React.FC = React.memo(() => {
  const { graphifyStatus, isGraphifyBuilding, graphifyRebuild, fetchGraphifyStatus, getProviderSettings, saveProviderSettings, cwd } = useOrchestratorStore(
    useShallow((s) => ({
      graphifyStatus: s.graphifyStatus,
      isGraphifyBuilding: s.isGraphifyBuilding,
      graphifyRebuild: s.graphifyRebuild,
      fetchGraphifyStatus: s.fetchGraphifyStatus,
      getProviderSettings: s.getProviderSettings,
      saveProviderSettings: s.saveProviderSettings,
      cwd: s.cwd,
    })),
  );
  const [rebuilding, setRebuilding] = React.useState(false);
  const [backend, setBackend] = React.useState<'ollama' | 'openai' | 'anthropic' | 'none'>('ollama');

  React.useEffect(() => {
    fetchGraphifyStatus();
    // Load current backend setting
    (async () => {
      try {
        const result = await getProviderSettings();
        if (result?.settings?.graphifyBackend) {
          setBackend(result.settings.graphifyBackend as 'ollama' | 'openai' | 'anthropic' | 'none');
        }
      } catch { /* use default */ }
    })();
  }, [fetchGraphifyStatus, getProviderSettings]);

  const handleRebuild = async () => {
    setRebuilding(true);
    try {
      await graphifyRebuild(backend);
    } finally {
      setRebuilding(false);
      fetchGraphifyStatus();
    }
  };

  const handleBackendChange = async (val: 'ollama' | 'openai' | 'anthropic' | 'none') => {
    setBackend(val);
    try {
      const result = await getProviderSettings();
      if (result?.settings) {
        result.settings.graphifyBackend = val;
        await saveProviderSettings(result.settings as unknown as Record<string, unknown>);
      }
    } catch { /* silently fail — setting persists in memory */ }
  };

  const building = isGraphifyBuilding || rebuilding;

  return (
    <div className="space-y-1.5">
      {graphifyStatus ? (
        <div className="text-[10px] space-y-1">
          <div className="flex items-center gap-2">
            <span className={graphifyStatus.installed ? 'text-green' : 'text-overlay0'}>
              {graphifyStatus.installed ? '\u25CF' : '\u25CB'}
            </span>
            <span className="text-subtext0">{graphifyStatus.installed ? 'Installed' : 'Not installed'}</span>
          </div>
          {graphifyStatus.installed && (
            <>
              <div className="flex items-center gap-2">
                <span className={graphifyStatus.graphBuilt ? 'text-green' : 'text-overlay0'}>
                  {graphifyStatus.graphBuilt ? '\u25CF' : '\u25CB'}
                </span>
                <span className="text-subtext0">{graphifyStatus.graphBuilt ? 'Graph built' : 'No graph'}</span>
              </div>
              {graphifyStatus.graphBuilt && (
                <div className="flex items-center gap-2">
                  <span className={graphifyStatus.serverRunning ? 'text-green' : 'text-overlay0'}>
                    {graphifyStatus.serverRunning ? '\u25CF' : '\u25CB'}
                  </span>
                  <span className="text-subtext0">
                    {graphifyStatus.serverRunning ? 'Server running' : 'Server stopped'}
                  </span>
                  <span className="text-overlay0">
                    ({graphifyStatus.nodeCount} nodes, {graphifyStatus.edgeCount} edges)
                  </span>
                </div>
              )}
            </>
          )}
          {!graphifyStatus.installed && (
            <p className="text-overlay0 text-[9px]">
              Install with: <code className="text-mauve">uv tool install graphifyy</code>
            </p>
          )}
        </div>
      ) : (
        <p className="text-overlay0 text-[10px]">Checking status{'\u2026'}</p>
      )}
      <div className="flex items-center gap-2">
        <span className="text-subtext0 text-[10px]">Backend:</span>
        <select
          value={backend}
          onChange={e => handleBackendChange(e.target.value as 'ollama' | 'openai' | 'anthropic' | 'none')}
          className="flex-1 bg-surface0 border border-surface1 rounded px-1.5 py-1 text-[10px] font-mono text-text outline-none focus:border-mauve"
        >
          <option value="ollama">Ollama (local)</option>
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
          <option value="none">None (code-only)</option>
        </select>
      </div>
      <button
        onClick={handleRebuild}
        disabled={building || !cwd}
        title={!cwd ? 'Open a project folder in the Explorer first' : undefined}
        className={`w-full px-2 py-1.5 rounded border text-xs font-medium transition-colors ${
          building
            ? 'border-mauve/40 bg-mauve/10 text-mauve cursor-wait'
            : !cwd
            ? 'border-surface1 bg-surface0 text-overlay0 opacity-40 cursor-not-allowed'
            : 'border-surface1 bg-surface0 text-overlay0 hover:border-surface2 hover:text-text'
        }`}
      >
        {building ? 'Building\u2026' : 'Rebuild Knowledge Graph'}
      </button>
      {!cwd && (
        <p className="text-red/70 text-[9px]">No project loaded — open a folder in the Explorer first.</p>
      )}
      <p className="text-overlay0 text-[9px]">
        Extracts code structure (imports, calls, uses) into a queryable knowledge graph. Agents use it for architectural awareness.
      </p>
    </div>
  );
});

// ─── Orchestrator Scope Drawer ──────────────────────────────────────────────────
const OrchestratorScopeDrawer: React.FC<{
  onClose: () => void;
  ralphLoopEnabled: boolean; setRalphLoopEnabled: (v: boolean) => Promise<boolean>;
  ultraworkEnabled: boolean; setUltraworkEnabled: (v: boolean) => Promise<boolean>;
  gstackEnabled: boolean; setGstackEnabled: (v: boolean) => Promise<boolean>;
  useFullSystemPrompt: boolean; setUseFullSystemPrompt: (v: boolean) => void;
  mythosLoopCount: number; setMythosLoopCount: (v: number) => void;
  autoGitCommit: boolean; setAutoGitCommit: (v: boolean) => void;
  maxIterOverride: number | null;
  setMaxIterOverride: (n: number | null) => void;
  maxIterations: number;
  defaultMaxIterations: number;
  dualModelEnabled: boolean; setDualModelEnabled: (v: boolean) => Promise<boolean>;
  singleGpuParallelEnabled: boolean; setSingleGpuParallelEnabled: (v: boolean) => Promise<boolean>;
  ollamaMaxLoadedModels: number; setOllamaMaxLoadedModels: (v: number) => Promise<boolean>;
}> = ({
  onClose,
  ralphLoopEnabled, setRalphLoopEnabled,
  ultraworkEnabled, setUltraworkEnabled,
  gstackEnabled, setGstackEnabled,
  useFullSystemPrompt, setUseFullSystemPrompt,
  mythosLoopCount, setMythosLoopCount,
  autoGitCommit, setAutoGitCommit: setAGC,
  maxIterOverride,
  setMaxIterOverride,
  maxIterations,
  defaultMaxIterations,
  dualModelEnabled, setDualModelEnabled,
  singleGpuParallelEnabled, setSingleGpuParallelEnabled,
  ollamaMaxLoadedModels, setOllamaMaxLoadedModels,
}) => {
  const inputCls = 'w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text font-mono text-[10px] outline-none focus:border-mauve';
  const labelCls = 'text-subtext0 block mb-1 font-semibold';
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

  // ── Store-based model controls (read directly, no prop drilling) ──────
  const {
    providerModels,
    defaultProvider: storeDefaultProvider,
    defaultModel: storeDefaultModel,
    setDefaultProvider: storeSetDefaultProvider,
    maxContextBudget: storeMaxContextBudget,
    setMaxContextBudget: storeSetMaxContextBudget,
    compactionMode,
    setCompactionMode,
    contextUsage,
    contextLimit,
    goalWorkflowConfig,
    saveGoalWorkflowConfig,
    activeGoalContract,
    loadGoalWorkflowConfig,
    loadGoalContract,
  } = useOrchestratorStore(
    useShallow((s) => ({
      providerModels: s.providerModels,
      defaultProvider: s.defaultProvider,
      defaultModel: s.defaultModel,
      setDefaultProvider: s.setDefaultProvider,
      maxContextBudget: s.maxContextBudget,
      setMaxContextBudget: s.setMaxContextBudget,
      compactionMode: s.compactionMode,
      setCompactionMode: s.setCompactionMode,
      contextUsage: s.contextUsage,
      contextLimit: s.contextLimit,
      goalWorkflowConfig: s.goalWorkflowConfig,
      saveGoalWorkflowConfig: s.saveGoalWorkflowConfig,
      activeGoalContract: s.activeGoalContract,
      loadGoalWorkflowConfig: s.loadGoalWorkflowConfig,
      loadGoalContract: s.loadGoalContract,
    })),
  );

  React.useEffect(() => {
    void loadGoalWorkflowConfig();
    void loadGoalContract();
  }, [loadGoalWorkflowConfig, loadGoalContract]);
  const {
    temperature: storeTemperature,
    setTemperature: storeSetTemperature,
    maxTokens: storeMaxTokens,
    setMaxTokens: storeSetMaxTokens,
    setContextBudget: storeSetContextBudgetAI,
  } = useAIStore(
    useShallow((s) => ({
      temperature: s.temperature,
      setTemperature: s.setTemperature,
      maxTokens: s.maxTokens,
      setMaxTokens: s.setMaxTokens,
      setContextBudget: s.setContextBudget,
    })),
  );

  const scopeModels = providerModels.filter(m => m.provider === storeDefaultProvider);

  return (
    <div className="flex flex-col h-full bg-mantle border-l border-surface0 text-xs">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
        <span className="font-semibold text-text">Scope &amp; Optimization</span>
        <button onClick={onClose} className="text-subtext0 hover:text-text px-1">{'\u2715'}</button>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-4">

        {/* ── Quick Model Config ─────────────────────────────────────── */}
        <div>
          <label className={labelCls}>Model</label>
          <select
            value={storeDefaultModel}
            onChange={e => storeSetDefaultProvider(storeDefaultProvider, e.target.value)}
            className={inputCls}
          >
            {scopeModels.length === 0 && <option value="">No models available</option>}
            {scopeModels.map(m => (
              <option key={m.id} value={m.id}>{m.displayName || m.id}</option>
            ))}
          </select>
          <div className="mt-2 space-y-1.5">
            <label className="flex items-center justify-between">
              <span className="text-subtext0">Temperature</span>
              <div className="flex items-center gap-1.5">
                <input type="range" min={0} max={1} step={0.05}
                  value={storeTemperature}
                  onChange={e => {
                    const v = parseFloat(e.target.value);
                    storeSetTemperature(v);
                    window.electronAPI.orchestratorSetTemperatureOverride(v);
                  }}
                  className="w-16 accent-mauve" />
                <span className="text-text font-mono w-7 text-right">{storeTemperature.toFixed(2)}</span>
              </div>
            </label>
            <label className="flex items-center justify-between">
              <span className="text-subtext0">Context</span>
              <div className="flex items-center gap-1.5">
                <input type="range" min={4000} max={128000} step={4000}
                  value={storeMaxContextBudget}
                  onChange={e => {
                    const val = parseInt(e.target.value);
                    storeSetContextBudgetAI(val * 4);
                    storeSetMaxContextBudget(val);
                  }}
                  className="w-16 accent-mauve" />
                <span className="text-text font-mono w-7 text-right">{(storeMaxContextBudget / 1000).toFixed(0)}k</span>
              </div>
            </label>
            <label className="flex items-center justify-between">
              <span className="text-subtext0">Max Tokens</span>
              <NumberInput
                value={storeMaxTokens}
                onChange={v => {
                  if (v >= 256 && v <= 32000) {
                    storeSetMaxTokens(v);
                    window.electronAPI.orchestratorSetMaxTokensOverride(v);
                  }
                }}
                className={`${inputCls} w-20 text-right`}
                min={256} max={32000}
              />
            </label>
          </div>
        </div>

        {/* Optimization Toggles — clean 2-column grid reclaiming horizontal space */}
        <div>
          <label className={labelCls}>Optimizations</label>
          <div className="space-y-1.5">
            <div className="grid grid-cols-2 gap-1.5">
              <label className={toggleCls(ralphLoopEnabled, 'green')} title="Auto-continue until done">
                <input type="checkbox" checked={ralphLoopEnabled}
                  onChange={() => { setRalphLoopEnabled(!ralphLoopEnabled); }}
                  className="accent-green shrink-0" />
                <span className="truncate">{'\uD83D\uDD04'} Ralph Loop</span>
              </label>
              <label className={toggleCls(ultraworkEnabled, 'red')} title="Maximum-intensity execution directives">
                <input type="checkbox" checked={ultraworkEnabled}
                  onChange={() => { setUltraworkEnabled(!ultraworkEnabled); }}
                  className="accent-red shrink-0" />
                <span className="truncate">{'\uD83D\uDD25'} Ultrawork</span>
              </label>
              <label className={toggleCls(gstackEnabled, 'blue')} title="Review checklists & quality directives">
                <input type="checkbox" checked={gstackEnabled}
                  onChange={() => { setGstackEnabled(!gstackEnabled); }}
                  className="accent-blue shrink-0" />
                <span className="truncate">{'\uD83C\uDFD7\uFE0F'} gstack</span>
              </label>
              <label className={toggleCls(useFullSystemPrompt, 'purple')} title="Override condensed prompt auto-detection">
                <input type="checkbox" checked={useFullSystemPrompt}
                  onChange={() => { setUseFullSystemPrompt(!useFullSystemPrompt); }}
                  className="accent-purple shrink-0" />
                <span className="truncate">{'\uD83D\uDCDD'} Full Prompt</span>
              </label>
              <label className={`${toggleCls(autoGitCommit, 'teal')} col-span-2`} title="Automatically create a local git commit on completion">
                <input type="checkbox" checked={autoGitCommit}
                  onChange={() => setAGC(!autoGitCommit)}
                  className="accent-teal shrink-0" />
                <span className="truncate">Auto git commit on completion</span>
              </label>
            </div>
            <div className="flex items-center justify-between px-2 py-1 text-xs bg-surface0/50 rounded border border-surface1/60">
              <span className="text-subtext0">{'\uD83D\uDD04'} Mythos Depth</span>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setMythosLoopCount(Math.max(1, mythosLoopCount - 1))}
                  className="w-5 h-5 rounded bg-surface1 text-subtext0 hover:text-text flex items-center justify-center"
                >−</button>
                <span className="w-7 text-center font-mono text-xs text-mauve">{mythosLoopCount}</span>
                <button
                  onClick={() => setMythosLoopCount(Math.min(50, mythosLoopCount + 1))}
                  className="w-5 h-5 rounded bg-surface1 text-subtext0 hover:text-text flex items-center justify-center"
                >+</button>
              </div>
            </div>
          </div>
        </div>

        {/* Goal Workflow Quick Toggles */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-subtext0 font-semibold">{'\uD83C\uDFAF'} /goal Pipeline</label>
            <span className="text-[9px] font-mono text-overlay0">
              {activeGoalContract ? activeGoalContract.phase : goalWorkflowConfig.gateStrictness}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <label
              className={toggleCls(goalWorkflowConfig.autoEnrichContext, 'blue')}
              title="Auto-enrich /goal runs with git state, manifests, ICM & pinned folders"
            >
              <input
                type="checkbox"
                checked={goalWorkflowConfig.autoEnrichContext}
                onChange={() => void saveGoalWorkflowConfig({ autoEnrichContext: !goalWorkflowConfig.autoEnrichContext })}
                className="accent-blue shrink-0"
              />
              <span className="truncate">Auto-Enrich</span>
            </label>
            <label
              className={toggleCls(goalWorkflowConfig.geometricGateEnabled, 'mauve')}
              title="Verify /goal runs via 3-axis Geometric Reasoner gate before completion"
            >
              <input
                type="checkbox"
                checked={goalWorkflowConfig.geometricGateEnabled}
                onChange={() => void saveGoalWorkflowConfig({ geometricGateEnabled: !goalWorkflowConfig.geometricGateEnabled })}
                className="accent-mauve shrink-0"
              />
              <span className="truncate">Geo Gate</span>
            </label>
          </div>
          <div className="text-[9px] text-overlay0 mt-1">
            Full rules &amp; retries in Settings ▸ Goals &amp; Prompts.
          </div>
        </div>

        {/* Model Routing */}
        <div>
          <label className={labelCls}>Model Routing</label>
          <p className="text-[9px] text-subtext0 mb-1">Routes Planning (Tier 1) and Building (Tier 2) across Pi, sub-agents, and Legacy. Models on separate local endpoints run with zero VRAM swap; single-GPU setups need Parallel mode.</p>
          <div className="space-y-1.5">
            <label className={toggleCls(dualModelEnabled, 'mauve')}>
              <input type="checkbox" checked={dualModelEnabled}
                onChange={() => {
                  const next = !dualModelEnabled;
                  setDualModelEnabled(next);
                  if (!next && singleGpuParallelEnabled) setSingleGpuParallelEnabled(false);
                }}
                className="accent-mauve" />
              <span>{'\u26A1'} Dual Model (heavy plans, light executes)</span>
            </label>
            <label className={toggleCls(singleGpuParallelEnabled, 'green')}>
              <input type="checkbox" checked={singleGpuParallelEnabled}
                onChange={() => {
                  const next = !singleGpuParallelEnabled;
                  setSingleGpuParallelEnabled(next);
                  if (next && !dualModelEnabled) setDualModelEnabled(true);
                  if (next && ollamaMaxLoadedModels < 2) setOllamaMaxLoadedModels(2);
                }}
                className="accent-green" />
              <span>{'\uD83D\uDE80'} Single-GPU Parallel (two models, one GPU)</span>
            </label>
          </div>
        </div>

        {/* Max Iterations */}
        {(() => {
          const defaultLabel = defaultMaxIterations === 0 ? '∞' : String(defaultMaxIterations);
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
                  defaultValue={defaultMaxIterations}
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

{/* ── Context Monitor ─────────────────────────────────────── */}
        <div>
          <label className={labelCls}>Context Monitor</label>
          {(() => {
            const pct = contextLimit > 0 ? Math.min(100, Math.round((contextUsage / contextLimit) * 100)) : 0;
            const barColor = pct > 90 ? 'bg-red' : pct > 70 ? 'bg-orange-400' : pct > 50 ? 'bg-yellow' : 'bg-green';
            const textColor = pct > 90 ? 'text-red' : pct > 70 ? 'text-orange-400' : pct > 50 ? 'text-yellow' : 'text-green';
            const [compacting, setCompacting] = React.useState(false);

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
                    Context nearing limit — compact or start a new session to avoid truncation.
                  </p>
                )}
                {pct > 60 && pct <= 85 && (
                  <p className="text-orange-400 text-[9px]">
                    Context usage elevated — compaction recommended.
                  </p>
                )}
                {pct <= 60 && (
                  <p className="text-overlay0 text-[9px]">
                    {compactionMode === 'model'
                      ? 'Context healthy. Model manages compaction via compact_context (90% safety guard).'
                      : compactionMode === 'deterministic'
                        ? 'Context healthy. Deterministic harness pruning runs automatically.'
                        : 'Context healthy. Auto-compaction runs at 60% threshold.'}
                  </p>
                )}
                <div className="space-y-1 pt-0.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-subtext0 font-medium">Compaction Mode</span>
                    <span className="text-[9px] text-overlay0 font-mono">
                      {compactionMode === 'deterministic' ? 'Harness' : compactionMode === 'model' ? 'Model' : 'Hybrid'}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1" role="group" aria-label="Compaction mode">
                    {(
                      [
                        { id: 'deterministic', label: 'Harness', title: 'Deterministic pruning & observation masking only (no LLM summarization calls)' },
                        { id: 'hybrid', label: 'Hybrid', title: 'Deterministic masking first, with automatic LLM summary fallback (default)' },
                        { id: 'model', label: 'Model', title: 'Model self-compacts via compact_context tool; harness safety guard at 90%' },
                      ] as const
                    ).map((opt) => {
                      const active = compactionMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          title={opt.title}
                          onClick={() => void setCompactionMode(opt.id)}
                          className={`px-1.5 py-1 rounded border text-[10px] font-medium transition-colors ${
                            active
                              ? 'border-mauve/60 bg-mauve/15 text-mauve'
                              : 'border-surface1 bg-surface0 text-overlay0 hover:border-surface2 hover:text-text'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <button
                  onClick={async () => {
                    setCompacting(true);
                    try {
                      const result = await window.electronAPI.orchestratorCompact();
                      if (!result.success) {
                        log.warn('Compact failed:', result.error);
                      }
                    } finally {
                      setCompacting(false);
                    }
                  }}
                  disabled={compacting}
                  className={`w-full px-2 py-1.5 rounded border text-xs font-medium transition-colors ${
                    compacting
                      ? 'border-mauve/40 bg-mauve/10 text-mauve cursor-wait'
                      : 'border-surface1 bg-surface0 text-overlay0 hover:border-surface2 hover:text-text'
                  }`}
                >
                  {compacting ? 'Compacting…' : 'Compact Context'}
                </button>
                <p className="text-overlay0 text-[9px]">
                  {compactionMode === 'deterministic'
                    ? 'Harness only — deterministic observation masking (0 extra LLM calls).'
                    : compactionMode === 'model'
                      ? 'Model-driven — agent calls compact_context when ready (safety guard at 90%).'
                      : 'Observation masking (free) + LLM summarization if needed. Auto-fires at 60% threshold.'}
                </p>
              </div>
            );
          })()}
        </div>

        {/* ── Knowledge Graph ─────────────────────────────────────── */}
        <div>
          <label className={labelCls}>Knowledge Graph</label>
          <KnowledgeGraphSection />
        </div>
      </div>
    </div>
  );
};

export const OrchestratorPanel: React.FC<{
  defaultAgentId?: string;
  defaultEngine?: 'legacy' | 'pi' | 'mythos' | 'claude_code' | 'qwen_code' | 'hermes_agent';
}> = ({ defaultAgentId, defaultEngine }) => {
  const [orchInput,             setOrchInput]             = useState('');
  const [orchImages,            setOrchImages]            = useState<PastedImage[]>([]);
  const [orchAttachments,       setOrchAttachments]       = useState<MultimodalAttachment[]>([]);
  const attachFileInputRef = useRef<HTMLInputElement>(null);

  const handleAttachFiles = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const MAX_BYTES = 15 * 1024 * 1024;
    const added: MultimodalAttachment[] = [];
    for (const file of Array.from(files)) {
      if (file.size > MAX_BYTES) continue;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const data = btoa(binary);
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        added.push({ type: 'document', name: file.name, source: { type: 'base64', media_type: 'application/pdf', data } });
      } else if (file.type.startsWith('audio/') || file.type.startsWith('video/')) {
        added.push({ type: 'media', name: file.name, source: { type: 'base64', media_type: file.type, data } });
      }
    }
    if (added.length) setOrchAttachments((prev) => [...prev, ...added]);
  }, []);

  const activePinnedCwd = useOrchestratorStore((s) => s.cwd);
  const [pinnedContextState, setPinnedContextState] = useState<{ cwd: string | null; folders: string[] }>({
    cwd: null,
    folders: [],
  });
  const pinnedListSeqRef = useRef(0);
  const pinnedContextFolders =
    activePinnedCwd && pinnedContextState.cwd === activePinnedCwd ? pinnedContextState.folders : [];

  const refreshPinnedContextFolders = useCallback(async (targetCwd: string | null) => {
    const seq = ++pinnedListSeqRef.current;
    if (!targetCwd) {
      setPinnedContextState({ cwd: null, folders: [] });
      return;
    }
    // Immediately clear stale workspace folders while loading the new workspace
    setPinnedContextState((prev) => (prev.cwd === targetCwd ? prev : { cwd: null, folders: [] }));
    try {
      const res = await window.electronAPI?.orchestratorPinnedContextList?.();
      if (seq !== pinnedListSeqRef.current) return;
      if (res?.success && Array.isArray(res.folders)) {
        if (res.cwd && res.cwd !== targetCwd) return;
        setPinnedContextState({ cwd: res.cwd ?? targetCwd, folders: res.folders });
      }
    } catch {
      // ignore if IPC unavailable
    }
  }, []);

  const handlePinContextFolder = useCallback(async () => {
    const startCwd = activePinnedCwd;
    if (!startCwd) return;
    try {
      const picked = await window.electronAPI?.openFileDialog?.({ properties: ['openDirectory'] });
      if (!picked || picked.canceled || !picked.filePaths?.[0]) return;
      const res = await window.electronAPI?.orchestratorPinnedContextAdd?.(picked.filePaths[0], startCwd);
      if (res?.success) {
        setPinnedContextState({ cwd: startCwd, folders: res.folders });
      } else if (res?.error) {
        setOrchExportStatus(`❌ ${res.error}`);
        setTimeout(() => setOrchExportStatus(''), 5000);
      }
    } catch (err: unknown) {
      setOrchExportStatus(`❌ ${err instanceof Error ? err.message : String(err)}`);
      setTimeout(() => setOrchExportStatus(''), 5000);
    }
  }, [activePinnedCwd]);

  const handleUnpinContextFolder = useCallback(async (folderPath: string) => {
    const startCwd = activePinnedCwd;
    if (!startCwd) return;
    try {
      const res = await window.electronAPI?.orchestratorPinnedContextRemove?.(folderPath, startCwd);
      if (res?.success) setPinnedContextState({ cwd: startCwd, folders: res.folders });
    } catch {
      // ignore
    }
  }, [activePinnedCwd]);
  const [showAgentDropdown,     setShowAgentDropdown]     = useState(false);
  const [showModelAssignments,  setShowModelAssignments]  = useState(false);
  const [editingAgent,          setEditingAgent]          = useState<string | null>(null);
  const [editProvider,          setEditProvider]          = useState('');
  const [editModel,             setEditModel]             = useState('');
  const [showPersonaEditor,     setShowPersonaEditor]     = useState(false);
  const [editingPersonaId,      setEditingPersonaId]      = useState<string | null>(null);
  const [personaName,           setPersonaName]           = useState('');
  const [personaDescription,    setPersonaDescription]    = useState('');
  const [personaSystemPrompt,   setPersonaSystemPrompt]   = useState('');
  const [personaColor,          setPersonaColor]          = useState('#cba6f7');
  const [personaTemperature,    setPersonaTemperature]    = useState(0.7);
  const [personaTopP,           setPersonaTopP]           = useState(0.9);
  const [personaMaxIterations,  setPersonaMaxIterations]  = useState(500);
  const [personaThinkingBudget, setPersonaThinkingBudget] = useState(0);
  const [personaDefaultModel,   setPersonaDefaultModel]   = useState('');
  const [personaFormError,      setPersonaFormError]      = useState('');
  const [personaDeleteConfirm,  setPersonaDeleteConfirm]  = useState<string | null>(null);
  const [showExportDropdown,    setShowExportDropdown]    = useState(false);
  const [orchExportStatus,      setOrchExportStatus]      = useState('');
  const [showMemoryPanel,       setShowMemoryPanel]       = useState(false);
  const [showTreeView,          setShowTreeView]          = useState(false);
  const [thoughtsCollapsed,     setThoughtsCollapsed]     = useState(false);
  const [showTaskList,          setShowTaskList]          = useState(false);
  const [autoGitCommit,         setAutoGitCommit]         = useState(false);
  const pendingMessages            = useOrchestratorStore(s => s.pendingMessages);
  const pendingMessagesSessionId   = useOrchestratorStore(s => s.pendingMessagesSessionId);
  const restoredInputDraft         = useOrchestratorStore(s => s.restoredInputDraft);
  const restoredDraftQueue         = useOrchestratorStore(s => s.restoredDraftQueue);
  const enqueuePendingMessage      = useOrchestratorStore(s => s.enqueuePendingMessage);
  const unshiftPendingMessage      = useOrchestratorStore(s => s.unshiftPendingMessage);
  const shiftPendingMessage        = useOrchestratorStore(s => s.shiftPendingMessage);
  const clearPendingMessages       = useOrchestratorStore(s => s.clearPendingMessages);
  const consumeRestoredInputDraft  = useOrchestratorStore(s => s.consumeRestoredInputDraft);
  const pushRestoredDraft          = useOrchestratorStore(s => s.pushRestoredDraft);
  const pushRestoredDraftForSession = useOrchestratorStore(s => s.pushRestoredDraftForSession);
  const consumeNextRestoredDraft   = useOrchestratorStore(s => s.consumeNextRestoredDraft);
  const clearRestoredDraftQueue    = useOrchestratorStore(s => s.clearRestoredDraftQueue);
  const pendingApprovals           = useOrchestratorStore(s => s.pendingApprovals);
  const respondApproval            = useOrchestratorStore(s => s.respondApproval);
  const activeGoalContract         = useOrchestratorStore(s => s.activeGoalContract);
  const clearGoalContract          = useOrchestratorStore(s => s.clearGoalContract);
  const [goalBarExpanded,        setGoalBarExpanded]        = useState(false);
  const [showScope,             setShowScope]             = useState(false);
  // Inline prompt rewind (Esc Esc when idle -> ←/→ pick turn -> Enter forks & loads into composer)
  const [rewindIndex,           setRewindIndex]           = useState<number | null>(null);
  const lastIdleEscAtRef                                  = useRef<number>(0);
  // Pending MCP elicitation/create request modal
  const [pendingElicitation,    setPendingElicitation]    = useState<{
    requestId: string;
    serverId: string;
    message: string;
    requestedSchema?: Record<string, unknown>;
  } | null>(null);
  const [elicitFormValues,      setElicitFormValues]      = useState<Record<string, string>>({});
  const [elicitError,           setElicitError]           = useState<string | null>(null);
  const approvalRequest = pendingApprovals[0] ?? null;
  /** Which offered rule "Allow for this run" / "Always allow" keeps. */
  const [approvalOptionId,      setApprovalOptionId]      = useState<string>('');
  useEffect(() => {
    setApprovalOptionId(approvalRequest?.options[0]?.id ?? '');
  }, [approvalRequest?.approvalId]);
  const [debugFilterCategory,   setDebugFilterCategory]   = useState<string>('all');
  const [debugFilterText,       setDebugFilterText]       = useState('');
  const [showTimeline,          setShowTimeline]          = useState(false);
  const [showComparison,        setShowComparison]        = useState(false);
  const [showDiagnostic,        setShowDiagnostic]        = useState(false);
  const [showPerformance,       setShowPerformance]       = useState(false);
  const [debugExpanded,         setDebugExpanded]         = useState(false);

  const orchInputRef        = useRef<HTMLTextAreaElement>(null);
  const orchMessagesEndRef  = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const userScrolledRef = useRef(false);
  const [showScrollBtn, setShowScrollBtn] = useState(false);
  const workflowButtonRef   = useRef<HTMLButtonElement>(null);
  const workflowDropdownRef = useRef<HTMLDivElement>(null);
  const exportButtonRef     = useRef<HTMLButtonElement>(null);
  const exportDropdownRef   = useRef<HTMLDivElement>(null);
  const modelChipRef        = useRef<HTMLButtonElement>(null);
  const modelPickerRef      = useRef<HTMLDivElement>(null);
  const runOptionsTriggerRef = useRef<HTMLButtonElement>(null);
  const runOptionsPopoverRef = useRef<HTMLDivElement>(null);
  const [agentDropdownPos, setAgentDropdownPos] = useState<{ top: number; left: number } | null>(null);

  const [exportDropdownPos, setExportDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [modelPickerQuery, setModelPickerQuery] = useState('');
  const [modelPickerPos, setModelPickerPos] = useState<{ top: number; left: number } | null>(null);
  const [showRunOptions, setShowRunOptions] = useState(false);
  
  const [activeFramework, setActiveFramework] = useState<'Native' | 'OMO' | 'Manus'>('Native');

  const promptHistory = usePromptHistory();

// ── Inline Prompt Quality State ──────────────────────────────────────────
const [promptQuality, setPromptQuality] = useState<{
  score: number;
  suggestions: string[];
  analyzing: boolean;
} | null>(null);

// Session Quality Score from localStorage history
const [sessionQuality, setSessionQuality] = useState<{ avg: number; count: number; trend: 'up' | 'down' | 'stable' } | null>(null);

useEffect(() => {
  try {
    const saved = localStorage.getItem('vibe_prompt_history');
    if (saved) {
      const history = JSON.parse(saved) as Array<{ score: number; timestamp: number }>;
      if (history.length >= 3) {
        const avg = Math.round(history.reduce((s, h) => s + h.score, 0) / history.length);
        const recent = history.slice(0, Math.min(5, history.length));
        const older = history.slice(Math.min(5, history.length));
        const recentAvg = recent.reduce((s, h) => s + h.score, 0) / recent.length;
        const olderAvg = older.length > 0 ? older.reduce((s, h) => s + h.score, 0) / older.length : recentAvg;
        const trend = recentAvg > olderAvg + 5 ? 'up' : recentAvg < olderAvg - 5 ? 'down' : 'stable';
        setSessionQuality({ avg, count: history.length, trend });
      }
    }
  } catch { /* ignore */ }
}, []);

  // Debounced prompt analysis
  useEffect(() => {
    if (!orchInput.trim() || orchInput.length < 10) {
      setPromptQuality(null);
      return;
    }

    const timeoutId = setTimeout(async () => {
      setPromptQuality(prev => prev ? { ...prev, analyzing: true } : { score: 0, suggestions: [], analyzing: true });
      try {
        const result = await window.electronAPI.promptFeedbackAnalyze(orchInput, 'orchestrator');
        if (result.success && result.feedback) {
          setPromptQuality({
            score: result.feedback.qualityScore.overall,
            suggestions: result.feedback.suggestions.slice(0, 3),
            analyzing: false,
          });
        }
      } catch {
        setPromptQuality(null);
      }
    }, 500);

    return () => clearTimeout(timeoutId);
  }, [orchInput]);

  // ── Quick Templates & Composer Workflows State ───────────────────────────
  const [showTemplates, setShowTemplates] = useState(false);
  const templatesRef = useRef<HTMLDivElement>(null);
  const [showWorkflowMenu, setShowWorkflowMenu] = useState(false);
  const workflowMenuRef = useRef<HTMLDivElement>(null);
  const workflowTriggerRef = useRef<HTMLButtonElement>(null);
  const composerBoxRef = useRef<HTMLDivElement>(null);
  const QUICK_TEMPLATES = [
    { name: 'Generate Function', prompt: 'Write a [language] function that [does X]. Include error handling, input validation, and unit tests. Follow [project] coding style.' },
    { name: 'Debug Error', prompt: 'I\'m getting this error:\n```\n[paste error]\n```\n\nIn <file:line>. I\'ve tried [things you tried]. The expected behavior is [what should happen]. Help me debug this.' },
    { name: 'Code Review', prompt: 'Review the following code for:\n1. Bugs and edge cases\n2. Security vulnerabilities\n3. Performance issues\n4. Code style and readability\n\n```\n[paste code]\n```' },
    { name: 'Refactor', prompt: 'Refactor [file/function] to [goal]. Constraints:\n- Keep the same public API\n- Follow [patterns]\n- Add tests for changed behavior' },
    { name: 'Explain Code', prompt: 'Explain what this code does, step by step:\n\n```\n[paste code]\n```\n\nFocus on the algorithm/approach, not syntax.' },
    { name: 'Plan Implementation', prompt: 'I need to implement [feature]. Current codebase uses [technologies/patterns]. Plan the implementation with:\n1. File changes needed\n2. Data flow\n3. Edge cases\n4. Testing strategy' },
    { name: 'Binary Triage → PoC (Sandboxed)', prompt: 'Perform a closed-loop security triage on target binary [path]:\n1. Run `binary_analyze` to inspect architecture, checksec mitigations (NX/PIE/Canary/RELRO), and dangerous imports.\n2. Run `decompile` on suspect entry/input functions to identify memory corruption or logic flaws.\n3. Draft a minimal PoC input and verify the crash/behavior inside the offline sandbox.\n4. Report root cause, exploitability assessment, and a clean reproduction script.' },
  ];

  // Allow cross-panel tools (Decompiler, GDB, CallGraph) to pre-populate the orchestrator prompt
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt?: string; agentId?: string }>).detail;
      if (detail?.prompt) {
        setOrchInput(detail.prompt);
      }
      if (detail?.agentId) {
        useOrchestratorStore.getState().switchAgent(detail.agentId as Parameters<ReturnType<typeof useOrchestratorStore.getState>['switchAgent']>[0]);
      }
    };
    window.addEventListener('vibe:agent-prompt', handler);
    return () => window.removeEventListener('vibe:agent-prompt', handler);
  }, []);

  // Close templates dropdown on outside click
  useEffect(() => {
    if (!showTemplates) return;
    const handler = (e: MouseEvent) => {
      if (templatesRef.current && !templatesRef.current.contains(e.target as Node)) {
        setShowTemplates(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showTemplates]);

  // Close composer workflows popover on outside click or Escape
  useEffect(() => {
    if (!showWorkflowMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (workflowMenuRef.current && !workflowMenuRef.current.contains(e.target as Node)) {
        setShowWorkflowMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShowWorkflowMenu(false);
        workflowTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [showWorkflowMenu]);

  // Close portal dropdowns on outside click
  useEffect(() => {
    if (!showAgentDropdown) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!workflowButtonRef.current?.contains(t) && !workflowDropdownRef.current?.contains(t)) {
        setShowAgentDropdown(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showAgentDropdown]);
  useEffect(() => {
    if (!showExportDropdown) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!exportButtonRef.current?.contains(t) && !exportDropdownRef.current?.contains(t)) {
        setShowExportDropdown(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showExportDropdown]);

  useEffect(() => {
    if (!showModelPicker) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!modelChipRef.current?.contains(t) && !modelPickerRef.current?.contains(t)) {
        setShowModelPicker(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShowModelPicker(false);
        modelChipRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [showModelPicker]);

  useEffect(() => {
    if (!showRunOptions) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!runOptionsTriggerRef.current?.contains(t) && !runOptionsPopoverRef.current?.contains(t)) {
        setShowRunOptions(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setShowRunOptions(false);
        runOptionsTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [showRunOptions]);

  const openAgentDropdown = useCallback(() => {
    if (workflowButtonRef.current) {
      const r = workflowButtonRef.current.getBoundingClientRect();
      setAgentDropdownPos({ top: r.bottom + 4, left: r.left });
    }
    setShowAgentDropdown(true);
  }, []);

  const openExportDropdown = useCallback(() => {
    if (exportButtonRef.current) {
      const r = exportButtonRef.current.getBoundingClientRect();
      // Right-align: position so right edge of dropdown aligns with right edge of button
      setExportDropdownPos({ top: r.bottom + 4, left: r.right - 208 });
    }
    setShowExportDropdown(true);
  }, []);

  // ── Orchestrator store ───────────────────────────────────────────────────
  const {
    initError,
    activeAgent,
    agents,
    activeSessionId,
    sessions,
    messages:            orchMessages,
    toolCalls,
    isRunning:           orchIsRunning,
    currentIteration,
    maxIterations,
    streamingText,
    streamingThoughts,
    availableModels,
    modelAssignments,
    loadedExtensions,
    loadedSkills,
    availableTemplates,
    showSessionBrowser,
    cwd,
    initialize,
    sendMessage:         sendMessageToAgent,
    abort:               orchAbort,
    switchAgent,
    loadSession,
    newSession,
    clearSessions,
    toggleSessionBrowser,
    toggleToolCallCollapse,
    dismissToolCall,
    // Provider state (for model assignment UI)
    providers,
    providerModels,
    agentModelOverrides,
    defaultProvider,
    defaultModel,
    setDefaultProvider,
    setAgentOverride,
    removeAgentOverride,
    loadProviderModels,
    disabledAgents,
    toggleAgentEnabled,
    customPersonas,
    loadCustomPersonas,
    addCustomPersona,
    updateCustomPersona,
    deleteCustomPersona,
    forkSession,
    undoTurns,
    undoTurn,
    loadUndoTurns,
    agentThinkingOverrides,
    setThinkingOverride,
    agentTimeoutOverrides,
    setTimeoutOverride,
    browserVerify,
    setBrowserVerify,
    maxIterOverride,
    setMaxIterOverride,
    autoApprove,
    setAutoApprove,
    pathJailOverride,
    setPathJailOverride,
    secretRedactionEnabled,
    setSecretRedactionEnabled,
    tasks,
    debugMode,
    setDebugMode,
    verboseLogging,
    setVerboseLogging,
    debugLogs,
    clearDebugLogs,
    addDebugLog,
    // Scope drawer (persisted)
    ralphLoopEnabled,
    setRalphLoopEnabled,
    ultraworkEnabled,
    setUltraworkEnabled,
    gstackEnabled,
    setGstackEnabled,
    useFullSystemPrompt,
    setUseFullSystemPrompt,
    mythosLoopCount,
    setMythosLoopCount,
    showToolSteps,
    setShowToolSteps,
    // Thinking & display settings
    showThinkingBubble,
    setShowThinkingBubble,
    showGenerationStats,
    setShowGenerationStats,
    // Dual-model & single-GPU parallel (scope drawer)
    dualModelEnabled,
    setDualModelEnabled,
    singleGpuParallelEnabled,
    setSingleGpuParallelEnabled,
    ollamaMaxLoadedModels,
    setOllamaMaxLoadedModels,
    activeEngine,
    setActiveEngine,
    modelChangeToast,
  } = useOrchestratorStore();

  const openModelPicker = useCallback(() => {
    if (modelChipRef.current) {
      const r = modelChipRef.current.getBoundingClientRect();
      const clampedLeft = Math.max(8, Math.min(r.left, window.innerWidth - 296));
      setModelPickerPos({ top: r.bottom + 4, left: clampedLeft });
    }
    setModelPickerQuery('');
    setShowModelPicker(true);
    if (providerModels.length === 0) {
      void loadProviderModels();
    }
  }, [providerModels.length, loadProviderModels]);

  const groupedQuickPickerModels = useMemo(
    () => groupModelsForQuickPicker(providerModels, providers, modelPickerQuery),
    [providerModels, providers, modelPickerQuery],
  );

  const undoTurnsById = useMemo(
    () => new Map(undoTurns.map((t) => [t.turnEntryId, t] as const)),
    [undoTurns],
  );

  // ── Unified Slash Command & Workflow Palette ─────────────────────────────
  const [slashSelectedIdx, setSlashSelectedIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashBrowseOpen, setSlashBrowseOpen] = useState(false);

  const allSlashCommands = useMemo(
    () => buildSlashCommandItems(availableTemplates, loadedSkills),
    [availableTemplates, loadedSkills],
  );

  const slashQuery = useMemo(() => extractSlashQuery(orchInput), [orchInput]);

  const matchingSlashCommands = useMemo(
    () => (slashQuery !== null ? filterSlashCommands(allSlashCommands, slashQuery) : []),
    [allSlashCommands, slashQuery],
  );

  const effectiveSlashItems = slashBrowseOpen ? allSlashCommands : matchingSlashCommands;
  const slashPaletteOpen = !slashDismissed && effectiveSlashItems.length > 0 && (slashBrowseOpen || slashQuery !== null);

  useEffect(() => {
    if (!slashBrowseOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (composerBoxRef.current && !composerBoxRef.current.contains(e.target as Node)) {
        setSlashBrowseOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSlashBrowseOpen(false);
        setSlashDismissed(true);
        orchInputRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [slashBrowseOpen]);

  const composerQuickButtons = useMemo(() => {
    const priority = ['plan', 'goal', 'review', 'simplify'];
    return allSlashCommands
      .filter((item) => item.composerButton)
      .sort((a, b) => {
        const ia = priority.indexOf(a.name.toLowerCase());
        const ib = priority.indexOf(b.name.toLowerCase());
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        }
        return a.name.localeCompare(b.name);
      });
  }, [allSlashCommands]);

  const activeWorkflowPrefix = useMemo(
    () => detectActiveWorkflowPrefix(orchInput, composerQuickButtons),
    [orchInput, composerQuickButtons],
  );

  const handleSelectSlashCommand = useCallback((item: SlashCommandItem) => {
    setOrchInput((prev) =>
      extractSlashQuery(prev) !== null
        ? `/${item.name} `
        : applyWorkflowPrefix(prev, item.name, allSlashCommands),
    );
    setSlashBrowseOpen(false);
    setSlashDismissed(true);
    setSlashSelectedIdx(0);
    orchInputRef.current?.focus();
  }, [allSlashCommands]);

  // ── Orchestrator init on mount ───────────────────────────────────────────
  // initialize() is idempotent — it checks the `initialized` flag internally.
  // Do NOT send unannounced warmup prompts to the backend LLM server on mount;
  // every backend LLM call must be user-initiated or explicitly visible & controllable.
  useEffect(() => {
    initialize().catch((err: unknown) => {
      log.error('Orchestrator init failed:', err);
    });
    loadCustomPersonas().catch((err: unknown) => {
      log.error('Load custom personas failed:', err);
    });
    loadUndoTurns().catch((err: unknown) => {
      log.error('Load undo turns failed:', err);
    });
  }, [initialize, loadCustomPersonas, loadUndoTurns]);

  // ── Apply default agent/engine only on mount or when tab default props change ──
  // Do NOT depend on activeAgent / activeEngine here, or user selections in the
  // in-panel agent/engine dropdown immediately snap back to the tab defaults.
  const appliedDefaultsRef = useRef<{ agent?: string; engine?: string } | null>(null);
  useEffect(() => {
    const prev = appliedDefaultsRef.current;
    const isInitial = prev === null;
    const { activeAgent: curAgent, activeEngine: curEngine } = useOrchestratorStore.getState();
    if (defaultAgentId && (isInitial || prev.agent !== defaultAgentId) && curAgent !== defaultAgentId) {
      switchAgent(defaultAgentId as AgentId);
    }
    if (defaultEngine && (isInitial || prev.engine !== defaultEngine) && curEngine !== defaultEngine) {
      setActiveEngine(defaultEngine);
    }
    appliedDefaultsRef.current = { agent: defaultAgentId, engine: defaultEngine };
  }, [defaultAgentId, defaultEngine, switchAgent, setActiveEngine]);

  // ── Auto-scroll orchestrator messages (paused when user scrolls up) ──────
  useEffect(() => {
    if (userScrolledRef.current) return;
    if (streamingText && messagesContainerRef.current) {
      messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
    } else {
      orchMessagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [orchMessages, streamingText]);

  // ── Track user-initiated scrolling — scrolling up pauses auto-scroll,
  //    scrolling back to bottom resumes it (even while agent is running) ──────
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    const onScroll = () => {
      const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
      const scrolledUp = !atBottom;
      userScrolledRef.current = scrolledUp;
      setShowScrollBtn(scrolledUp);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, []);

  // ── Ctrl+L global shortcut: focus orchestrator input ─────────────────────
  useEffect(() => {
    const handleCtrlL = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        const active = document.activeElement;
        if (active && (active.closest('.xterm') || active.closest('.monaco-editor'))) {
          return;
        }
        e.preventDefault();
        orchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleCtrlL);
    return () => window.removeEventListener('keydown', handleCtrlL);
  }, []);

  useEffect(() => {
    if (!orchIsRunning) {
      userScrolledRef.current = false;
      setShowScrollBtn(false);
      orchMessagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [orchIsRunning]);

  // ── Auto-expand task list when the agent starts populating tasks ──────────
  useEffect(() => {
    if (tasks.length > 0) setShowTaskList(true);
  }, [tasks.length]);


  // Tool approval requests & queued_message_injected are handled persistently in
  // orchestratorStore (via OrchestratorBackground) so panel switches never drop approvals.

  const orchInputLatestRef = useRef(orchInput);
  orchInputLatestRef.current = orchInput;

  // ── Orchestrator submit ──────────────────────────────────────────────────
  const orchSendMessage = useCallback(async (
    msg: string,
    images: PastedImage[] = [],
    attachments: MultimodalAttachment[] = [],
    options?: { quietOnBusy?: boolean; expectedSessionId?: string | null },
  ) => {
    const trimmed = msg.trim();
    if (!trimmed) return false;

    let finalMsg = trimmed;
    const notes: string[] = [];
    
    if (autoGitCommit) {
      notes.push('After completing the task, commit and push all changes to git.');
    }
    
    if (browserVerify) {
      notes.push('Please verify the correctness of your output using the browser tools. If you created a web page or UI, navigate to it, take a screenshot, and verify it looks/works as expected.');
    }

    if (notes.length > 0) {
      finalMsg += '\n\n[Auto-instructions:\n' + notes.map(n => `- ${n}`).join('\n') + ']';
    }
    
    return sendMessageToAgent(
      finalMsg,
      images.length ? toImagePayload(images) : undefined,
      attachments.length ? attachments : undefined,
      undefined,
      options,
    );
  }, [autoGitCommit, browserVerify, sendMessageToAgent]);

  const orchSubmit = useCallback(() => {
    const trimmed = orchInput.trim();
    if (!trimmed) return;
    setSlashBrowseOpen(false);

    if (orchIsRunning) {
      // Track in store as the fallback (drained when the run finishes). For ordinary
      // follow-ups, also hand the message to the main process so the agent loop can
      // inject it at its next iteration. Protected `/plan` turns must NOT be injected
      // mid-run under the active turn's permissions — leave them in pendingMessages
      // so they launch as a fresh read-only turn once the current run finishes.
      enqueuePendingMessage(trimmed);
      setOrchInput('');
      if (!isProtectedPlanInput(trimmed, allSlashCommands)) {
        window.electronAPI.orchestratorQueueMessage(trimmed).catch((err: unknown) => {
          log.error('Queue mid-run message failed (will send when agent finishes):', err);
        });
      }
      return;
    }
    promptHistory.addToHistory(trimmed);
    setOrchInput('');
    const imagesToSend = orchImages;
    const attachmentsToSend = orchAttachments;
    setOrchImages([]);
    setOrchAttachments([]);
    userScrolledRef.current = false; // re-enable auto-scroll when user sends a new message
    let msg = trimmed;
    // Auto-inject active file context unless already included via @file
    if (!msg.includes('@file')) {
      const { files, activeFileId } = useEditorStore.getState();
      const activeFile = files.find(f => f.id === activeFileId);
      if (activeFile?.path) {
        msg = msg + `\n\n[Active file: ${activeFile.name}] ${activeFile.path}`;
      }
    }
    orchSendMessage(msg, imagesToSend, attachmentsToSend).catch((err: unknown) => {
      log.error('Send orchestrator message failed:', err);
    });
  }, [orchInput, orchImages, orchAttachments, orchIsRunning, orchSendMessage, promptHistory, enqueuePendingMessage, allSlashCommands]);

  // ── Stop ─────────────────────────────────────────────────────────────────
  // orchAbort() atomically clears both store & main queued messages and stores
  // any cancelled queued text in restoredInputDraft so neither this Stop button
  // nor App.tsx's Emergency Stop can restart the agent with stale queued text.
  const handleStop = useCallback(() => {
    orchAbort().catch((err: unknown) => log.error('Abort failed:', err));
  }, [orchAbort]);

  // Restore any queued messages cleared by Stop back into the input box without
  // merging a protected `/plan` draft with an ordinary composer draft.
  useEffect(() => {
    if (!restoredInputDraft) return;
    const draft = consumeRestoredInputDraft();
    if (!draft) return;
    const current = orchInputLatestRef.current;
    if (!current.trim()) {
      setOrchInput(draft);
    } else if (
      isProtectedPlanInput(draft, allSlashCommands) ||
      isProtectedPlanInput(current, allSlashCommands)
    ) {
      pushRestoredDraft(draft);
    } else {
      setOrchInput(draft + '\n\n' + current);
    }
  }, [restoredInputDraft, consumeRestoredInputDraft, pushRestoredDraft, allSlashCommands]);

  // Escape stops the active orchestrator run when no modal/dropdown is open.
  useEffect(() => {
    if (!orchIsRunning) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (
        showPersonaEditor ||
        showModelAssignments ||
        showAgentDropdown ||
        showExportDropdown ||
        showMemoryPanel ||
        showTreeView ||
        showScope ||
        showTemplates ||
        showWorkflowMenu ||
        slashBrowseOpen ||
        showTimeline ||
        showComparison ||
        showDiagnostic ||
        showPerformance
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) {
        return;
      }
      e.preventDefault();
      handleStop();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    orchIsRunning,
    handleStop,
    showPersonaEditor,
    showModelAssignments,
    showAgentDropdown,
    showExportDropdown,
    showMemoryPanel,
    showTreeView,
    showScope,
    showTemplates,
    showWorkflowMenu,
    slashBrowseOpen,
    showTimeline,
    showComparison,
    showDiagnostic,
    showPerformance,
  ]);

  // Subscribe to MCP elicitation/create requests from main process
  useEffect(() => {
    const unsub = window.electronAPI.onMcpElicitationRequest?.((req) => {
      setPendingElicitation(req);
      setElicitFormValues({});
      setElicitError(null);
    });
    return () => { unsub?.(); };
  }, []);

  // Inline prompt rewind (Esc Esc within 600ms while idle):
  //   ← / ↑ walks older user turns, → / ↓ walks newer, Enter forks session at
  //   that turn (non-destructive) and loads prompt into composer, Esc cancels.
  const userMessageIndices = useMemo(() => {
    const indices: number[] = [];
    orchMessages.forEach((m, i) => {
      if (m.role === 'user' && m.content?.trim()) indices.push(i);
    });
    return indices;
  }, [orchMessages]);

  const commitPromptRewind = useCallback(async (userListPos: number) => {
    const msgIdx = userMessageIndices[userListPos];
    if (msgIdx === undefined) {
      setRewindIndex(null);
      return;
    }
    const targetMsg = orchMessages[msgIdx];
    const priorEntryMsg = orchMessages.slice(0, msgIdx).reverse().find((m) => m.entryId);
    setRewindIndex(null);
    if (priorEntryMsg?.entryId) {
      await forkSession(priorEntryMsg.entryId);
    }
    setOrchInput(targetMsg.content);
    setTimeout(() => orchInputRef.current?.focus(), 0);
  }, [userMessageIndices, orchMessages, forkSession]);

  useEffect(() => {
    if (orchIsRunning) {
      if (rewindIndex !== null) setRewindIndex(null);
      if (showWorkflowMenu) setShowWorkflowMenu(false);
      if (slashBrowseOpen) setSlashBrowseOpen(false);
      return;
    }
    const onIdleKeyDown = (e: KeyboardEvent) => {
      if (
        showPersonaEditor ||
        showModelAssignments ||
        showAgentDropdown ||
        showExportDropdown ||
        showModelPicker ||
        showRunOptions ||
        showMemoryPanel ||
        showTreeView ||
        showScope ||
        showTemplates ||
        showWorkflowMenu ||
        slashBrowseOpen ||
        showTimeline ||
        showComparison ||
        showDiagnostic ||
        showPerformance ||
        pendingElicitation
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;

      if (rewindIndex !== null) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setRewindIndex(null);
          return;
        }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          setRewindIndex((idx) => (idx === null ? null : Math.max(0, idx - 1)));
          return;
        }
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          setRewindIndex((idx) => (idx === null ? null : Math.min(userMessageIndices.length - 1, idx + 1)));
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitPromptRewind(rewindIndex);
          return;
        }
        return;
      }

      if (e.key === 'Escape' && userMessageIndices.length > 0) {
        const now = Date.now();
        if (now - lastIdleEscAtRef.current <= 600) {
          e.preventDefault();
          lastIdleEscAtRef.current = 0;
          setRewindIndex(userMessageIndices.length - 1);
        } else {
          lastIdleEscAtRef.current = now;
        }
      }
    };
    window.addEventListener('keydown', onIdleKeyDown);
    return () => window.removeEventListener('keydown', onIdleKeyDown);
  }, [
    orchIsRunning,
    rewindIndex,
    userMessageIndices,
    commitPromptRewind,
    showPersonaEditor,
    showModelAssignments,
    showAgentDropdown,
    showExportDropdown,
    showModelPicker,
    showRunOptions,
    showMemoryPanel,
    showTreeView,
    showScope,
    showTemplates,
    showWorkflowMenu,
    slashBrowseOpen,
    showTimeline,
    showComparison,
    showDiagnostic,
    showPerformance,
    pendingElicitation,
  ]);

  // ── Drain pending message queue when agent finishes ──────────────────────
  const drainingPendingRef = useRef(false);
  const drainRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panelUnmountedRef = useRef(false);

  useEffect(() => {
    panelUnmountedRef.current = false;
    return () => {
      panelUnmountedRef.current = true;
      drainingPendingRef.current = false;
      if (drainRetryTimerRef.current !== null) {
        clearTimeout(drainRetryTimerRef.current);
        drainRetryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (orchIsRunning || pendingMessages.length === 0 || drainingPendingRef.current) return;
    // Never dispatch a queued prompt into a different session than the one that queued it.
    if (pendingMessagesSessionId !== activeSessionId) {
      clearPendingMessages();
      return;
    }

    drainingPendingRef.current = true;
    const MAX_BUSY_RETRIES = 40;

    const attemptDrain = async (attempt: number, originSessionId: string | null) => {
      if (panelUnmountedRef.current) {
        drainingPendingRef.current = false;
        return;
      }
      const store = useOrchestratorStore.getState();
      if (store.isRunning || store.pendingMessages.length === 0) {
        drainingPendingRef.current = false;
        return;
      }
      if (store.activeSessionId !== originSessionId || store.pendingMessagesSessionId !== originSessionId) {
        drainingPendingRef.current = false;
        return;
      }
      const startAbortEpoch = store.abortEpoch;
      const startQueueGen = store.pendingMessagesGeneration;
      const next = shiftPendingMessage();
      if (!next) {
        drainingPendingRef.current = false;
        return;
      }

      try {
        const started = await orchSendMessage(next, [], [], {
          quietOnBusy: true,
          expectedSessionId: originSessionId ?? undefined,
        });
        const afterStore = useOrchestratorStore.getState();
        if (!started && afterStore.lastSendWasSessionMismatch) {
          pushRestoredDraftForSession(next, originSessionId);
          drainingPendingRef.current = false;
          return;
        }
        if (!started && afterStore.lastSendWasBusy) {
          if (afterStore.activeSessionId !== originSessionId) {
            pushRestoredDraftForSession(next, originSessionId);
            drainingPendingRef.current = false;
            return;
          }
          if (afterStore.abortEpoch !== startAbortEpoch) {
            // Stop was clicked while waiting for main's busy response; preserve as draft without retrying.
            pushRestoredDraft(next);
            drainingPendingRef.current = false;
            return;
          }
          if (afterStore.pendingMessagesGeneration !== startQueueGen) {
            // Queue was explicitly cleared while in-flight; neither restore nor retry.
            drainingPendingRef.current = false;
            return;
          }
          // Main process may still be awaiting a Stop hook while runLock releases.
          // Restore the prompt to this session's queue even if the panel unmounted in-flight,
          // without scheduling a timer from an unmounted component.
          unshiftPendingMessage(next, originSessionId);
          if (panelUnmountedRef.current) {
            drainingPendingRef.current = false;
            return;
          }
          if (attempt < MAX_BUSY_RETRIES) {
            drainRetryTimerRef.current = setTimeout(() => {
              drainRetryTimerRef.current = null;
              void attemptDrain(attempt + 1, originSessionId);
            }, 150);
            return;
          }
          log.warn('Deferred prompt stayed busy after retries; restored to composer draft');
          const restored = shiftPendingMessage();
          if (restored) pushRestoredDraft(restored);
          drainingPendingRef.current = false;
          return;
        }
        if (panelUnmountedRef.current) {
          drainingPendingRef.current = false;
          return;
        }
      } catch (err: unknown) {
        log.error('Send queued message failed:', err);
      }

      // If another prompt was queued while the drained run executed, continue draining it now
      // rather than leaving it stranded when drainingPendingRef flips back to false.
      const tail = useOrchestratorStore.getState();
      if (
        !panelUnmountedRef.current &&
        !tail.isRunning &&
        tail.pendingMessages.length > 0 &&
        tail.pendingMessagesSessionId === tail.activeSessionId &&
        tail.abortEpoch === startAbortEpoch
      ) {
        void attemptDrain(0, tail.activeSessionId);
        return;
      }
      drainingPendingRef.current = false;
    };

    void attemptDrain(0, activeSessionId);
  }, [
    orchIsRunning,
    pendingMessages.length,
    pendingMessagesSessionId,
    activeSessionId,
    clearPendingMessages,
    shiftPendingMessage,
    unshiftPendingMessage,
    pushRestoredDraft,
    pushRestoredDraftForSession,
    orchSendMessage,
  ]);

  // ── Orchestrator export ──────────────────────────────────────────────────
  const handleOrchExport = async (format: 'md' | 'txt' | 'html') => {
    setShowExportDropdown(false);
    const exportable = orchMessages.filter(m => m.role === 'user' || m.role === 'assistant');
    if (exportable.length === 0) return;
    const ts = Date.now();

    // Calculate session metadata
    const firstTimestamp = exportable[0]?.timestamp || ts;
    const lastTimestamp = exportable[exportable.length - 1]?.timestamp || ts;
    const durationMs = lastTimestamp - firstTimestamp;
    const durationMin = Math.round(durationMs / 60000);
    const totalChars = exportable.reduce((sum, m) => sum + m.content.length, 0);
    const estimatedTokens = Math.round(totalChars / 4); // rough estimate
    const errorCount = debugLogs.filter(l => l.category === 'general' && l.message.includes('error')).length;
    const modelChanges = debugLogs.filter(l => l.category === 'session' && l.message.includes('MODEL CHANGE')).length;

    // Session metadata header
    const metadata = {
      exportedAt: new Date(ts).toISOString(),
      agent: activeAgent,
      framework: activeEngine || 'pi',
      messageCount: exportable.length,
      durationMinutes: durationMin,
      estimatedTokens,
      errorCount,
      modelChanges,
      verboseLogging,
    };

    let content = '';

    if (format === 'md') {
      const header = `# Agent Session Export\n\n**Exported:** ${metadata.exportedAt}\n**Agent:** ${metadata.agent}\n**Framework:** ${metadata.framework}\n**Messages:** ${metadata.messageCount}\n**Duration:** ${metadata.durationMinutes} min\n**Est. Tokens:** ${metadata.estimatedTokens}\n**Errors:** ${metadata.errorCount}\n**Model Changes:** ${metadata.modelChanges}\n\n---\n\n`;
      content = header + exportable.map(m => {
        if (m.role === 'user') return `## User\n\n${m.content}\n\n---\n`;
        return `## Assistant${m.agentId ? ` (${m.agentId})` : ''}${m.model ? ` [${m.model}]` : ''}\n\n${m.content}\n\n---\n`;
      }).join('\n');
    } else if (format === 'txt') {
      const header = `=== Agent Session Export ===\nExported: ${metadata.exportedAt}\nAgent: ${metadata.agent}\nFramework: ${metadata.framework}\nMessages: ${metadata.messageCount}\nDuration: ${durationMin} min\nEst. Tokens: ${estimatedTokens}\nErrors: ${errorCount}\nModel Changes: ${modelChanges}\n${'='.repeat(50)}\n\n`;
      content = header + exportable.map(m => {
        if (m.role === 'user') return `[User]: ${m.content}\n`;
        return `[Assistant${m.agentId ? ` (${m.agentId})` : ''}${m.model ? ` [${m.model}]` : ''}]: ${m.content}\n`;
      }).join('\n');
    } else {
      const rows = exportable.map(m => {
        const cls = m.role === 'user' ? 'user' : 'assistant';
        const label = m.role === 'user' ? 'User' : `Assistant${m.agentId ? ` (${m.agentId})` : ''}`;
        const escaped = m.content
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/\n/g, '<br>');
        return `<div class="${cls}"><div class="label">${label}</div><div class="body">${escaped}</div></div>`;
      }).join('\n');
      const metadataHtml = `<div class="metadata"><h1>Agent Session Export</h1><ul><li><strong>Exported:</strong> ${metadata.exportedAt}</li><li><strong>Agent:</strong> ${metadata.agent}</li><li><strong>Framework:</strong> ${metadata.framework}</li><li><strong>Messages:</strong> ${metadata.messageCount}</li><li><strong>Duration:</strong> ${metadata.durationMinutes} min</li><li><strong>Est. Tokens:</strong> ${metadata.estimatedTokens}</li><li><strong>Errors:</strong> ${metadata.errorCount}</li><li><strong>Model Changes:</strong> ${metadata.modelChanges}</li></ul></div><hr>`;
      content = [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head><meta charset="UTF-8"><title>Agent Session Export</title>',
        '<style>',
        '  body { background: #1e1e2e; color: #cdd6f4; font-family: ui-monospace, monospace; max-width: 820px; margin: 40px auto; padding: 0 20px; line-height: 1.65; }',
        '  .metadata { background: #313244; border-radius: 6px; padding: 16px; margin-bottom: 20px; }',
        '  .metadata h1 { color: #cba6f7; margin-top: 0; font-size: 18px; }',
        '  .metadata ul { margin: 0; padding-left: 20px; }',
        '  .metadata li { margin: 4px 0; font-size: 13px; }',
        '  .user { background: #313244; border-left: 3px solid #cba6f7; border-radius: 6px; padding: 12px 16px; margin: 14px 0; }',
        '  .assistant { background: #181825; border-left: 3px solid #89b4fa; border-radius: 6px; padding: 12px 16px; margin: 14px 0; }',
        '  .label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; margin-bottom: 8px; }',
        '  .user .label { color: #cba6f7; }',
        '  .assistant .label { color: #89b4fa; }',
        '  .body { white-space: pre-wrap; word-break: break-word; }',
        '  code { background: #313244; padding: 2px 5px; border-radius: 3px; font-size: 0.875em; color: #a6e3a1; }',
        '  pre { background: #313244; padding: 12px; border-radius: 6px; overflow-x: auto; }',
        '  pre code { background: none; padding: 0; }',
        '  hr { border: none; border-top: 1px solid #45475a; margin: 20px 0; }',
        '</style>',
        '</head><body>',
        metadataHtml,
        rows,
        '</body></html>',
      ].join('\n');
    }

    const r = await window.electronAPI.saveFileDialog({
      title: 'Export Chat',
      defaultPath: `agent-session-${ts}.${format}`,
      filters: [{ name: format === 'md' ? 'Markdown' : format === 'txt' ? 'Text' : 'HTML', extensions: [format] }],
    });
    if (r.canceled || !r.filePath) return;
    const result = await window.electronAPI.writeFile(r.filePath, content);
    if (result.success) {
      setOrchExportStatus(`\u2705 Exported ${exportable.length} messages to ${r.filePath}`);
    } else {
      setOrchExportStatus(`\u274C ${result.error ?? 'Export failed'}`);
    }
    setTimeout(() => setOrchExportStatus(''), 5000);
  };

  useEffect(() => {
    void refreshPinnedContextFolders(cwd || null);
  }, [cwd, refreshPinnedContextFolders]);

  const handleExportTrainingJsonl = async () => {
    setShowExportDropdown(false);
    const startSessionId = activeSessionId || 'session';
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const r = await window.electronAPI.saveFileDialog({
      title: 'Export Redacted Training Trace (JSONL)',
      defaultPath: `training-trace-${ts}.jsonl`,
      filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
    });
    if (r.canceled || !r.filePath) return;
    const res = await window.electronAPI.orchestratorExportTraining(startSessionId, r.filePath);
    if (res.success) {
      setOrchExportStatus(`✅ Exported ${res.rowCount ?? 0} redacted training pairs to ${res.path ?? r.filePath}`);
    } else {
      setOrchExportStatus(`❌ ${res.error ?? 'JSONL trace export failed'}`);
    }
    setTimeout(() => setOrchExportStatus(''), 5000);
  };

  const handleExportDirsJsonl = async () => {
    setShowExportDropdown(false);
    const startCwd = cwd || undefined;
    let dirs = startCwd && pinnedContextState.cwd === startCwd ? pinnedContextState.folders : [];
    if (dirs.length === 0) {
      const picked = await window.electronAPI.openFileDialog({ properties: ['openDirectory', 'multiSelections'] });
      if (picked.canceled || !picked.filePaths?.length) return;
      dirs = picked.filePaths;
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const save = await window.electronAPI.saveFileDialog({
      title: 'Export Redacted Directory Corpus (JSONL)',
      defaultPath: `corpus-${ts}.jsonl`,
      filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
    });
    if (save.canceled || !save.filePath) return;
    const res = await window.electronAPI.orchestratorExportDirJsonl({
      directories: dirs,
      outputPath: save.filePath,
      expectedCwd: startCwd,
    });
    if (res.success) {
      setOrchExportStatus(`✅ Exported ${res.rowCount} redacted docs (${res.skippedCount} skipped) to ${res.path ?? save.filePath}`);
    } else {
      setOrchExportStatus(`❌ ${res.error ?? 'Directory JSONL export failed'}`);
    }
    setTimeout(() => setOrchExportStatus(''), 5000);
  };

  // ── Persona editor helpers ────────────────────────────────────────────────
  const generatePersonaId = (name: string): string => {
    const base = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
    return base ? `custom-${base}` : '';
  };

  const resetPersonaForm = () => {
    setPersonaName('');
    setPersonaDescription('');
    setPersonaSystemPrompt('');
    setPersonaColor('#cba6f7');
    setPersonaTemperature(0.7);
    setPersonaTopP(0.9);
    setPersonaMaxIterations(500);
    setPersonaThinkingBudget(0);
    setPersonaDefaultModel('');
    setPersonaFormError('');
    setEditingPersonaId(null);
  };

  const openCreatePersona = () => {
    resetPersonaForm();
    setShowPersonaEditor(true);
  };

  const openEditPersona = (persona: CustomPersonaConfig) => {
    setEditingPersonaId(persona.id);
    setPersonaName(persona.name);
    setPersonaDescription(persona.description);
    setPersonaSystemPrompt(persona.systemPrompt);
    setPersonaColor(persona.color);
    setPersonaTemperature(persona.temperature);
    setPersonaTopP(persona.topP);
    setPersonaMaxIterations(persona.maxIterations);
    setPersonaThinkingBudget(persona.thinkingBudget);
    setPersonaDefaultModel(persona.defaultModel ?? '');
    setPersonaFormError('');
    setShowPersonaEditor(true);
  };

  const submitPersonaForm = async (): Promise<void> => {
    if (!personaName.trim()) {
      setPersonaFormError('Name is required.');
      return;
    }
    const generatedId = generatePersonaId(personaName.trim());
    if (!generatedId) {
      setPersonaFormError('Name must contain at least one alphanumeric character.');
      return;
    }
    let result: { success: boolean; error?: string };
    if (editingPersonaId) {
      const updates: Partial<CustomPersonaConfig> = {
        name: personaName.trim(),
        description: personaDescription.trim(),
        systemPrompt: personaSystemPrompt.trim(),
        color: personaColor,
        temperature: personaTemperature,
        topP: personaTopP,
        maxIterations: personaMaxIterations,
        thinkingBudget: personaThinkingBudget,
        tools: [],
      };
      if (personaDefaultModel.trim()) {
        updates.defaultModel = personaDefaultModel.trim();
      }
      result = await updateCustomPersona(editingPersonaId, updates);
    } else {
      const config: CustomPersonaConfig = {
        id: generatedId,
        name: personaName.trim(),
        description: personaDescription.trim(),
        systemPrompt: personaSystemPrompt.trim(),
        color: personaColor,
        temperature: personaTemperature,
        topP: personaTopP,
        maxIterations: personaMaxIterations,
        thinkingBudget: personaThinkingBudget,
        tools: [],
        createdAt: '',
        updatedAt: '',
      };
      if (personaDefaultModel.trim()) {
        config.defaultModel = personaDefaultModel.trim();
      }
      result = await addCustomPersona(config);
    }
    if (!result.success) {
      setPersonaFormError(result.error ?? 'Failed to save persona.');
      return;
    }
    setShowPersonaEditor(false);
    resetPersonaForm();
  };

  // ── Derived state ────────────────────────────────────────────────────────
  const activeAgentInfo     = agents.find(a => a.id === activeAgent);
  const activeAssignment    = modelAssignments.find(m => m.agentId === activeAgent);
  const activeOverride      = agentModelOverrides[activeAgent];
  const activeModelName     = activeAssignment?.modelName ?? activeOverride?.model ?? defaultModel ?? '';
  const activeModelInfo     = availableModels.find(m => m.name === activeModelName);
  const activeModelProvider = activeAssignment?.provider ?? activeOverride?.provider ?? defaultProvider ?? '';
  const activeSession       = sessions.find(s => s.id === activeSessionId);

  // Derived state for the thinking indicator
  const orchRunningTc = toolCalls.find(tc => tc.state === 'running');
  const orchThinkingStatus: ThinkingStatus = orchRunningTc ? 'tool_running' : 'thinking';

  // -----------------------------------------------------------------------
  // ORCHESTRATOR MODE RENDER
  // -----------------------------------------------------------------------

  // ── Agent classification ──────────────────────────────────────────────────
  // Filter agents by the currently selected framework ('Native' | 'OMO' | 'Manus')
  
  // Keep Sisyphus and Atlas at top of OMO, Build at top of Native
  const frameworkAgentOrder = ['sisyphus', 'atlas', 'build', 'coder', 'security', 'tutor', 'explore', 'manus'];

  const filteredAgents = agents
    .filter(a => a.framework === activeFramework && !a.hidden && !disabledAgents.includes(a.id))
    .sort((a, b) => {
      const ai = frameworkAgentOrder.indexOf(a.id);
      const bi = frameworkAgentOrder.indexOf(b.id);
      if (ai === -1 && bi === -1) return a.name.localeCompare(b.name);
      if (ai === -1) return 1;
      if (bi === -1) return -1;
      return ai - bi;
    });

  const isCustomPersona  = customPersonas.some(p => p.id === activeAgent);

  useEffect(() => {
    if (activeAgentInfo && activeAgentInfo.framework) {
      if (activeAgentInfo.framework !== activeFramework && !isCustomPersona) {
        setActiveFramework(activeAgentInfo.framework);
      }
    }
  }, [activeAgentInfo, activeFramework, isCustomPersona]);

  /** Badge shown next to framework name */
  const frameworkBadge = (fw: string): string => {
    if (fw === 'OMO') return '🔷 OMO';
    if (fw === 'Manus') return '🟣 Manus';
    return '🔶 Native';
  };

  const switchEngineForAgent = (agentId: string | AgentId) => {
    const id = typeof agentId === 'string' ? agentId : String(agentId);
    const engineMap: Record<string, string> = {
      'pi-agent': 'pi',
      'pi': 'pi',
      'mythos-agent': 'mythos',
      'claude-code': 'claude_code',
      'qwen-code': 'qwen_code',
      'hermes-agent': 'hermes_agent',
    };
    const engine = engineMap[id] ?? 'pi';
    if (engine !== activeEngine) {
      setActiveEngine(engine as OrchestratorEngine);
    }
  };

  
  return (
    <div className="flex flex-col h-full bg-base text-text relative">

      {/* ── Model Change Toast ──────────────────────────────────────────── */}
      {modelChangeToast && (
        <div className="absolute top-2 right-2 z-50 bg-surface0 border border-peach/40 rounded-lg px-3 py-2 shadow-lg animate-pulse">
          <div className="flex items-center gap-2">
            <span className="text-peach">🔄</span>
            <span className="text-xs text-text">
              Model switched: <span className="font-mono text-peach">{modelChangeToast.previousModel}</span>
              {' → '}
              <span className="font-mono text-green">{modelChangeToast.newModel}</span>
              {modelChangeToast.provider && <span className="text-subtext0 ml-1">({modelChangeToast.provider})</span>}
            </span>
            <button
              onClick={() => useOrchestratorStore.setState({ modelChangeToast: null })}
              className="text-subtext0 hover:text-text ml-2"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-mantle/50 border-b border-surface0 flex-shrink-0 gap-2 overflow-x-auto scrollbar-none">

        {/* Left cluster */}
        <div className="flex items-center gap-1.5 min-w-0 flex-nowrap">
          {/* Unified agent selector (grouped by framework) */}
          <div className="relative flex-shrink-0">
            <button
              ref={workflowButtonRef}
              onClick={() => showAgentDropdown ? setShowAgentDropdown(false) : openAgentDropdown()}
              className="flex items-center gap-1 text-xs bg-surface0 border border-surface1 rounded px-2 py-0.5 text-text hover:border-mauve transition-colors"
              title="Select Agent"
            >
              <span className="text-subtext0 text-[9px]">{frameworkBadge(activeFramework).split(' ')[0]}</span>
              <span className="text-mauve font-medium">{activeAgentInfo?.name ?? activeAgent}</span>
              <span className="text-subtext0">▾</span>
            </button>
          </div>

          {/* Agent dropdown portal — grouped by framework */}
          {showAgentDropdown && agentDropdownPos && createPortal(
            <div
              ref={workflowDropdownRef}
              className="fixed bg-mantle border border-surface1 rounded-lg shadow-2xl overflow-y-auto max-h-96"
              style={{ top: agentDropdownPos.top, left: agentDropdownPos.left, zIndex: 9999 }}
            >
              {(['Native', 'OMO', 'Manus'] as const).map(fw => {
                const fwAgents = agents.filter(a => a.framework === fw && !a.hidden && !disabledAgents.includes(a.id));
                if (fwAgents.length === 0) return null;
                return (
                  <div key={fw}>
                    <div className="px-3 py-1.5 bg-surface0/30 border-b border-surface1 flex justify-between items-center sticky top-0 z-10">
                      <span className="text-[10px] text-subtext0 uppercase tracking-wide">{frameworkBadge(fw)}</span>
                    </div>
                    {fwAgents.map(a => (
                      <button
                        key={a.id}
                        onClick={() => { setActiveFramework(fw); switchAgent(a.id as AgentId); setShowAgentDropdown(false); switchEngineForAgent(a.id); }}
                        className={`w-full text-left px-3 py-2 text-xs hover:bg-surface0 transition-colors ${a.id === activeAgent ? 'bg-mauve/10 border-l-2 border-l-mauve' : ''}`}
                      >
                        <div className="flex items-center gap-1.5 justify-between">
                          <span className={`font-semibold ${a.id === activeAgent ? 'text-mauve' : 'text-text'}`}>
                            {a.id === 'sisyphus' ? '⭐ ' : ''}{a.name}
                          </span>
                          <span className="text-[9px] px-1 py-0.5 rounded bg-surface1 text-subtext0 flex-shrink-0">
                            {a.mode}
                          </span>
                        </div>
                        <div className="text-subtext0 text-[10px] mt-0.5 leading-snug">{a.description}</div>
                      </button>
                    ))}
                  </div>
                );
              })}
              {customPersonas.length > 0 && (
                <div>
                  <div className="border-t border-surface1/60" />
                  <div className="px-3 py-1.5 bg-surface0/30 border-b border-surface1 flex justify-between items-center">
                    <span className="text-[10px] text-subtext0 uppercase tracking-wide">⭐ Custom</span>
                  </div>
                  {customPersonas.map(persona => (
                    <button
                      key={persona.id}
                      onClick={() => { switchAgent(persona.id as AgentId); setShowAgentDropdown(false); switchEngineForAgent(persona.id); }}
                      className={`w-full text-left px-3 py-2 text-xs hover:bg-surface0 transition-colors last:rounded-b-lg ${persona.id === activeAgent ? 'bg-mauve/10 border-l-2 border-l-mauve' : ''}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: persona.color }} />
                        <span className={`font-semibold ${persona.id === activeAgent ? 'text-mauve' : 'text-text'}`}>{persona.name}</span>
                      </div>
                      {persona.description && (
                        <div className="text-subtext0 text-[10px] mt-0.5 leading-snug pl-3.5">{persona.description}</div>
                      )}
                    </button>
                  ))}
                </div>
              )}
              <div className="border-t border-surface1/60" />
              <div className="px-3 py-1.5 bg-surface0/30 border-b border-surface1">
                <span className="text-[10px] text-subtext0 uppercase tracking-wide">Engines</span>
              </div>
              {([
                { id: 'pi', label: 'Pi.dev', icon: '🥧' },
                { id: 'mythos', label: 'OpenMythos', icon: '🎭' },
                { id: 'claude_code', label: 'ClaudeCode', icon: '🤖' },
                { id: 'qwen_code', label: 'QwenCode', icon: '🐉' },
                { id: 'hermes_agent', label: 'HermesAgent', icon: '⚕️' },
                { id: 'legacy', label: 'LegacyAgentLoop', icon: '⚡' },
              ] as const).map(eng => (
                <button
                  key={eng.id}
                  onClick={() => { setActiveEngine(eng.id as OrchestratorEngine); setShowAgentDropdown(false); }}
                  className={`w-full text-left px-3 py-2 text-xs hover:bg-surface0 transition-colors ${activeEngine === eng.id ? 'bg-mauve/10 border-l-2 border-l-mauve' : ''}`}
                >
                  <div className="flex items-center gap-1.5">
                    <span>{eng.icon}</span>
                    <span className={`font-semibold ${activeEngine === eng.id ? 'text-mauve' : 'text-text'}`}>{eng.label}</span>
                  </div>
                </button>
              ))}
            </div>,
            document.body
          )}

          {/* Model chip — 1-click quick model & endpoint picker */}
          <div className="relative flex-shrink-0">
            <button
              ref={modelChipRef}
              type="button"
              onClick={() => (showModelPicker ? setShowModelPicker(false) : openModelPicker())}
              aria-haspopup="listbox"
              aria-expanded={showModelPicker}
              className={`flex items-center gap-1 text-[10px] border rounded px-1.5 py-0.5 transition-colors truncate max-w-[160px] ${
                showModelPicker
                  ? 'bg-mauve/15 border-mauve/50 text-mauve'
                  : 'bg-surface0/60 border-surface1 text-subtext0 hover:text-mauve hover:border-mauve/40'
              }`}
              title={`Active model: ${activeModelProvider ? `${activeModelProvider} / ` : ''}${activeModelName || defaultModel || 'none'} — click to switch model`}
            >
              <span className="text-overlay0">·</span>
              <span className="truncate">{activeModelName || defaultModel || 'no model'}</span>
              <span className="text-[8px] opacity-70 flex-shrink-0">▾</span>
            </button>
          </div>
          {showModelPicker && modelPickerPos && createPortal(
            <div
              ref={modelPickerRef}
              role="listbox"
              aria-label="Select model"
              className="fixed bg-mantle border border-surface1 rounded-lg shadow-2xl w-72 overflow-hidden flex flex-col"
              style={{ top: modelPickerPos.top, left: modelPickerPos.left, zIndex: 9999, maxHeight: '60vh' }}
            >
              <div className="px-2.5 py-1.5 border-b border-surface0 flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-subtext0">
                  Switch Model
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => { void loadProviderModels(); }}
                    className="text-[10px] text-subtext0 hover:text-text px-1 py-0.5 rounded hover:bg-surface0 transition-colors"
                    title="Refresh available models"
                  >
                    ↻
                  </button>
                  <button
                    type="button"
                    onClick={() => { setShowModelPicker(false); setShowScope(true); }}
                    className="text-[10px] text-mauve hover:underline"
                    title="Open Scope & Optimization settings"
                  >
                    Scope
                  </button>
                </div>
              </div>
              {activeOverride && (
                <div className="px-2.5 py-1 bg-yellow/10 border-b border-surface0 flex items-center justify-between gap-2 text-[10px]">
                  <span className="text-yellow truncate">
                    Per-agent override ({activeAgentInfo?.name ?? activeAgent})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void removeAgentOverride(activeAgent);
                      setShowModelPicker(false);
                    }}
                    className="text-subtext0 hover:text-text underline flex-shrink-0"
                  >
                    Reset
                  </button>
                </div>
              )}
              {providerModels.length > 6 && (
                <div className="p-1.5 border-b border-surface0">
                  <input
                    type="text"
                    value={modelPickerQuery}
                    onChange={e => setModelPickerQuery(e.target.value)}
                    placeholder="Filter models or endpoints…"
                    autoFocus
                    className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-[11px] text-text placeholder:text-overlay0 outline-none focus:border-mauve"
                  />
                </div>
              )}
              <div className="overflow-y-auto flex-1 py-1">
                {groupedQuickPickerModels.length === 0 ? (
                  <div className="px-3 py-4 text-center text-[11px] text-subtext0">
                    {providerModels.length === 0
                      ? 'No models discovered yet. Configure a provider in Settings or refresh.'
                      : 'No models match your filter.'}
                  </div>
                ) : (
                  groupedQuickPickerModels.map((group) => (
                    <div key={group.groupKey} className="mb-1 last:mb-0">
                      <div className="px-2.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-overlay1">
                        {group.groupLabel}
                      </div>
                      {group.models.map((m) => {
                        const isSelected = m.provider === activeModelProvider && m.id === activeModelName;
                        return (
                          <button
                            key={`${m.provider}:${m.id}`}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            onClick={() => {
                              if (activeOverride) {
                                void setAgentOverride(activeAgent, m.provider, m.id);
                              } else {
                                void setDefaultProvider(m.provider, m.id);
                              }
                              setShowModelPicker(false);
                            }}
                            className={`w-full text-left px-2.5 py-1.5 text-[11px] flex items-center justify-between gap-2 transition-colors ${
                              isSelected
                                ? 'bg-mauve/15 text-mauve font-medium'
                                : 'text-text hover:bg-surface0'
                            }`}
                            title={`${m.provider} / ${m.id}`}
                          >
                            <span className="truncate">{m.displayName || m.id}</span>
                            {isSelected && <span className="text-[10px] flex-shrink-0">✓</span>}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>,
            document.body
          )}

          <button
            onClick={() => setShowScope(s => !s)}
            className={`text-[10px] px-2 py-0.5 rounded transition-colors ${showScope ? 'bg-mauve text-base' : 'bg-surface1 text-subtext0 hover:bg-surface2'}`}
            title="Scope & Optimization settings"
          >
            {'\u2699'} Scope
          </button>

          {/* Session name */}
          {activeSession && (
            <span className="text-[10px] text-subtext0 truncate max-w-[80px]" title={activeSession.name ?? activeSession.id}>
              {activeSession.name ?? activeSession.id.slice(0, 8)}
            </span>
          )}
        </div>

        {/* Right cluster */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Export dropdown — portalled to body */}
          <div className="relative">
            <button
              ref={exportButtonRef}
              onClick={() => showExportDropdown ? setShowExportDropdown(false) : openExportDropdown()}
              className="text-xs px-2 py-0.5 rounded text-subtext0 hover:text-text transition-colors"
              title="Export conversation"
            >
              ↓ Export
            </button>
          </div>
          {showExportDropdown && exportDropdownPos && createPortal(
            <div
              ref={exportDropdownRef}
              className="fixed bg-mantle border border-surface1 rounded-lg shadow-2xl w-52 overflow-hidden"
              style={{ top: exportDropdownPos.top, left: exportDropdownPos.left, zIndex: 9999 }}
            >
              {([
                ['md',   'Markdown (.md)',    '📄'],
                ['txt',  'Plain text (.txt)', '📃'],
                ['html', 'HTML (.html)',       '🌐'],
              ] as const).map(([fmt, label, icon]) => (
                <button
                  key={fmt}
                  onClick={() => { handleOrchExport(fmt).catch((err: unknown) => { log.error('Export failed:', err); setOrchExportStatus('❌ Export failed'); }); setShowExportDropdown(false); }}
                  className="w-full text-left px-3 py-2 text-xs text-text hover:bg-surface0 transition-colors flex items-center gap-2"
                >
                  <span>{icon}</span>
                  <span>{label}</span>
                </button>
              ))}
              <div className="border-t border-surface1 my-0.5" />
              <button
                onClick={() => { handleExportTrainingJsonl().catch((err: unknown) => { log.error('JSONL trace export failed:', err); setOrchExportStatus('❌ Export failed'); }); }}
                className="w-full text-left px-3 py-2 text-xs text-text hover:bg-surface0 transition-colors flex items-center gap-2"
                title="Export redacted session instruction/output pairs as JSONL"
              >
                <span>📦</span>
                <span>Training Trace (.jsonl)</span>
              </button>
              <button
                onClick={() => { handleExportDirsJsonl().catch((err: unknown) => { log.error('JSONL dir export failed:', err); setOrchExportStatus('❌ Export failed'); }); }}
                className="w-full text-left px-3 py-2 text-xs text-text hover:bg-surface0 transition-colors flex items-center gap-2"
                title="Export pinned (or selected) directories as a redacted JSONL corpus"
              >
                <span>🗂️</span>
                <span>{pinnedContextFolders.length > 0 ? `Pinned Folders (${pinnedContextFolders.length}) .jsonl` : 'Folder Corpus (.jsonl)'}</span>
              </button>
            </div>,
            document.body
          )}

          <button
            onClick={() => setShowTreeView(v => !v)}
            className={`text-xs px-2 py-0.5 rounded ${showTreeView ? 'bg-mauve text-mantle' : 'bg-surface0 text-subtext0 hover:text-text'}`}
            title="Toggle conversation tree view"
          >
            🌳 Tree
          </button>
          <button
            onClick={toggleSessionBrowser}
            className={`text-xs px-2 py-0.5 rounded transition-colors ${showSessionBrowser ? 'bg-surface1 text-text' : 'text-subtext0 hover:text-text'}`}
          >
            ☰ Sessions
          </button>
          <button
            onClick={() => newSession().catch((err: unknown) => log.error('New session failed:', err))}
            className="text-xs text-subtext0 hover:text-text transition-colors"
          >
            + New
          </button>

          {/* Verbose logging indicator */}
          {verboseLogging && debugMode && (
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-peach/20 text-peach border border-peach/30 ml-auto" title="Verbose logging enabled - full config captured">
              📋 Verbose
            </span>
          )}
        </div>
      </div>

      {/* ── Running status bar ────────────────────────────────────────────── */}
      {(orchIsRunning || streamingText.length > 0) && (
        <div className="flex items-center gap-3 px-3 py-1.5 bg-red/10 border-b border-red/20 flex-shrink-0">
          <div className="flex items-center gap-1.5 text-xs text-red font-medium">
            <span className="w-2 h-2 bg-red rounded-full animate-pulse" />
            <span>Running — iteration {currentIteration} / {maxIterations === 0 ? '∞' : maxIterations}</span>
          </div>
          <div className="flex-1" />
          <button
            onClick={handleStop}
            className="px-3 py-1 rounded text-xs font-semibold bg-red text-mantle hover:bg-red/80 transition-colors"
            title="Abort running agent"
          >
            ■ Stop
          </button>
        </div>
      )}

      {/* ── Body: session browser + main content ───────────────────────── */}
      <div className="flex flex-1 min-h-0">

        {/* Session browser slide-out */}
        {showSessionBrowser && (
          <div className="w-56 bg-mantle border-r border-surface0 flex flex-col flex-shrink-0">
            <div className="flex items-center justify-between px-3 py-2 border-b border-surface0">
              <span className="text-xs font-semibold text-subtext0 uppercase tracking-wide">Sessions</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    if (confirm('Clear all sessions? This cannot be undone.')) {
                      clearSessions().catch((err: unknown) => log.error('Clear sessions failed:', err));
                    }
                  }}
                  className="text-[10px] text-red hover:text-red/80 transition-colors"
                  title="Clear all sessions"
                >
                  Clear
                </button>
                <button
                  onClick={() => newSession().catch((err: unknown) => log.error('New session failed:', err))}
                  className="text-xs text-mauve hover:text-mauve/80 transition-colors"
                >
                  + New
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto">
              {sessions.length === 0 && (
                <div className="text-xs text-subtext0 text-center py-4">No sessions yet</div>
              )}
              {sessions.map(session => (
                <button
                  key={session.id}
                  onClick={() => loadSession(session.id).catch((err: unknown) => log.error('Load session failed:', err))}
                  className={`w-full text-left px-3 py-2 text-xs border-b border-surface0/50 hover:bg-surface0 transition-colors ${
                    session.id === activeSessionId
                      ? 'bg-mauve/10 border-l-2 border-l-mauve'
                      : ''
                  }`}
                >
                  <div className={`font-medium truncate ${session.id === activeSessionId ? 'text-mauve' : 'text-text'}`}>
                    {session.name ?? session.id.slice(0, 12)}
                  </div>
                  <div className="text-subtext0 text-[10px] mt-0.5">
                    {new Date(session.created).toLocaleDateString()} · {session.messageCount} msgs
                  </div>
                  {session.firstMessage && (
                    <div className="text-subtext0 text-[10px] truncate mt-0.5 italic">
                      {session.firstMessage}
                    </div>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Main content column */}
        <div className="flex flex-col flex-1 min-w-0">

          {/* Init error banner */}
          {initError && (
            <div className="mx-3 mt-2 flex-shrink-0 text-xs bg-red/10 border border-red/30 text-red rounded px-3 py-2">
              ⚠ Initialization error: {initError}
            </div>
          )}

          {/* Model Assignments & Persona Toggles (collapsible)
               When open: participates in flex layout with bounded height so it never
               clips outside the panel — inner div scrolls within its allocated space. */}
          <div className={`mx-3 mt-2 min-h-0 ${showModelAssignments ? 'flex flex-col flex-shrink' : 'flex-shrink-0'}`}
               style={showModelAssignments ? { maxHeight: '44%' } : undefined}>
            <button
              onClick={() => setShowModelAssignments(!showModelAssignments)}
              className="flex items-center justify-between w-full text-xs text-subtext0 hover:text-text transition-colors flex-shrink-0"
            >
              <span>{'🔧 Agent Config & Models'}</span>
              <span>{showModelAssignments ? '▲' : '▼'}</span>
            </button>
            {showModelAssignments && (
              <div className="mt-1.5 flex-1 min-h-0 space-y-1.5 bg-surface0/40 rounded-lg p-2 overflow-y-auto">
                <div className="text-[10px] text-subtext0/70 italic px-1 pb-1">
                  Click ✎ on any agent row to change its model, then Save.
                </div>
                <div className="flex items-center justify-between">
                  <div className="text-[10px] text-subtext0">
                    {'Default: ' + defaultProvider + '/' + (defaultModel || 'auto')}
                  </div>
                  <button
                    onClick={() => {
                      if (showPersonaEditor && !editingPersonaId) {
                        setShowPersonaEditor(false);
                        resetPersonaForm();
                      } else {
                        openCreatePersona();
                      }
                    }}
                    className="text-[10px] text-mauve hover:text-mauve/80 transition-colors flex-shrink-0"
                  >
                    {showPersonaEditor && !editingPersonaId ? '\u2715 Cancel' : '\u2795 Create Persona'}
                  </button>
                </div>
                {showPersonaEditor && (
                  <div className="bg-mantle border border-surface1 rounded-lg p-2 space-y-2">
                    <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide">
                      {editingPersonaId ? '\u270E Edit Persona' : '\u2726 New Persona'}
                    </div>
                    <div className="space-y-0.5">
                      <input
                        type="text"
                        placeholder="Name"
                        value={personaName}
                        onChange={(e) => setPersonaName(e.target.value)}
                        className="input text-xs py-0.5 w-full"
                      />
                      <div className="text-[10px] text-subtext0 font-mono pl-1">
                        id: {generatePersonaId(personaName) || '\u2014'}
                      </div>
                    </div>
                    <input
                      type="text"
                      placeholder="Description (optional)"
                      value={personaDescription}
                      onChange={(e) => setPersonaDescription(e.target.value)}
                      className="input text-xs py-0.5 w-full"
                    />
                    <textarea
                      placeholder="System prompt…"
                      value={personaSystemPrompt}
                      onChange={(e) => setPersonaSystemPrompt(e.target.value)}
                      rows={4}
                      className="input text-xs py-1 w-full resize-none leading-snug"
                    />
                    <div>
                      <div className="text-[10px] text-subtext0 mb-1">Color</div>
                      <div className="flex gap-1.5 flex-wrap">
                        {['#cba6f7','#89b4fa','#a6e3a1','#f38ba8','#fab387','#f5c2e7','#94e2d5','#f9e2af'].map(c => (
                          <button
                            key={c}
                            onClick={() => setPersonaColor(c)}
                            style={{ backgroundColor: c }}
                            className={`w-5 h-5 rounded-full flex-shrink-0 border-2 transition-transform hover:scale-110 ${personaColor === c ? 'border-white scale-110' : 'border-transparent'}`}
                          />
                        ))}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-subtext0 flex justify-between">
                        <span>Temperature</span>
                        <span className="text-text font-mono">{personaTemperature.toFixed(2)}</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="2"
                        step="0.01"
                        value={personaTemperature}
                        onChange={(e) => setPersonaTemperature(parseFloat(e.target.value))}
                        className="w-full accent-mauve mt-0.5"
                        style={{ height: '4px' }}
                      />
                    </div>
                    <div>
                      <div className="text-[10px] text-subtext0 flex justify-between">
                        <span>Top P</span>
                        <span className="text-text font-mono">{personaTopP.toFixed(2)}</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.01"
                        value={personaTopP}
                        onChange={(e) => setPersonaTopP(parseFloat(e.target.value))}
                        className="w-full accent-mauve mt-0.5"
                        style={{ height: '4px' }}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <div>
                        <div className="text-[10px] text-subtext0 mb-0.5">Max Iterations (0 = ∞)</div>
                        <NumberInput
                          min={0}
                          defaultValue={500}
                          value={personaMaxIterations}
                          onChange={setPersonaMaxIterations}
                          title="Max iterations (0 = unlimited)"
                          className="input text-xs py-0.5 w-full"
                        />
                      </div>
                      <div>
                        <div className="text-[10px] text-subtext0 mb-0.5">Thinking Budget</div>
                        <NumberInput
                          min={0}
                          value={personaThinkingBudget}
                          onChange={setPersonaThinkingBudget}
                          className="input text-xs py-0.5 w-full"
                        />
                      </div>
                    </div>
                    <input
                      type="text"
                      placeholder="Default model (optional)"
                      value={personaDefaultModel}
                      onChange={(e) => setPersonaDefaultModel(e.target.value)}
                      className="input text-xs py-0.5 w-full"
                    />
                    {personaFormError && (
                      <div className="text-[10px] text-red">{personaFormError}</div>
                    )}
                    <div className="flex gap-1">
                      <button
                        onClick={() => {
                          submitPersonaForm().catch((err: unknown) => {
                            setPersonaFormError(err instanceof Error ? err.message : String(err));
                          });
                        }}
                        className="btn-primary text-[10px] px-2 py-0.5 flex-1"
                      >
                        {editingPersonaId ? 'Update' : 'Create'}
                      </button>
                      <button
                        onClick={() => { setShowPersonaEditor(false); resetPersonaForm(); }}
                        className="btn-secondary text-[10px] px-2 py-0.5"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                {agents.map((agent) => {
                  const agentId = agent.id;
                  const assignment = modelAssignments.find((a) => a.agentId === agentId);
                  const isEditing = editingAgent === agentId;
                  const isDisabled = disabledAgents.includes(agentId);
                  const providerColors: Record<string, string> = {
                    ollama: 'text-green',
                    anthropic: 'text-yellow',
                    openai: 'text-blue',
                    google: 'text-red',
                    openrouter: 'text-mauve',
                  };
                  const pColor = providerColors[assignment?.provider ?? ''] ?? 'text-subtext0';

                  return (
                    <div key={agentId} className={`bg-mantle rounded px-2 py-1 ${isDisabled ? 'opacity-50' : ''}`}>
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {/* Enable/disable toggle */}
                          <button
                            onClick={() => toggleAgentEnabled(agentId)}
                            className={`flex-shrink-0 w-7 h-3.5 rounded-full transition-colors relative ${isDisabled ? 'bg-surface1' : 'bg-green/60'}`}
                            title={isDisabled ? 'Enable agent' : 'Disable agent'}
                          >
                            <span className={`absolute top-0.5 w-2.5 h-2.5 rounded-full bg-white shadow transition-transform ${isDisabled ? 'left-0.5' : 'left-[14px]'}`} />
                          </button>
                          <span className="text-xs font-medium text-text truncate">{agent.name}</span>
                          <span className="text-[10px] text-subtext0">{agent.mode}</span>
                          {assignment && (
                            <>
                              <span className={'text-[10px] font-mono ' + pColor}>
                                {assignment.provider}
                              </span>
                              <span className="text-[10px] text-subtext0 truncate max-w-[80px]">
                                {assignment.modelName}
                              </span>
                            </>
                          )}
                        </div>
                        <button
                          onClick={() => {
                            if (isEditing) {
                              setEditingAgent(null);
                            } else {
                              setEditingAgent(agentId);
                              setEditProvider(assignment?.provider ?? defaultProvider);
                              setEditModel(assignment?.modelName ?? defaultModel);
                            }
                          }}
                          className="text-[10px] text-subtext0 hover:text-text flex-shrink-0"
                        >
                          {isEditing ? '\u2715' : '\u270E'}
                        </button>
                      </div>
                      {isEditing && (
                        <div className="mt-1.5 space-y-1">
                          <select
                            value={editProvider}
                            onChange={(e) => {
                              setEditProvider(e.target.value);
                              const models = providerModels.filter((m) => m.provider === e.target.value);
                              setEditModel(models.length > 0 ? models[0].id : '');
                            }}
                            className="input text-xs py-0.5 w-full"
                          >
                            {providers.map((p) => (
                              <option key={p.id} value={p.id}>{p.displayName}{!p.isConfigured ? ' (not configured)' : ''}</option>
                            ))}
                          </select>
                          <select
                            value={editModel}
                            onChange={(e) => setEditModel(e.target.value)}
                            className="input text-xs py-0.5 w-full"
                          >
                            {providerModels.filter((m) => m.provider === editProvider).map((m) => (
                              <option key={m.id} value={m.id}>{m.displayName || m.id}</option>
                            ))}
                          </select>
                          <div className="flex gap-1">
                            <button
                              onClick={() => {
                                setAgentOverride(agentId, editProvider, editModel);
                                setEditingAgent(null);
                              }}
                              className="btn-primary text-[10px] px-3 py-1 flex-1 font-semibold ring-1 ring-mauve/40"
                            >
                              Save
                            </button>
                            <button
                              onClick={() => {
                                removeAgentOverride(agentId);
                                setEditingAgent(null);
                              }}
                              className="btn-secondary text-[10px] px-2 py-0.5"
                            >
                              Reset
                            </button>
                          </div>
                        </div>
                      )}
                      {/* Thinking budget */}
                      <div className="mt-1 flex items-center gap-2">
                        <span className="text-[10px] text-subtext0 flex-shrink-0 w-12">
                          🧠 {(agentThinkingOverrides[agentId] ?? 0) === 0 ? 'auto' : `${((agentThinkingOverrides[agentId] ?? 0) / 1000).toFixed(0)}k`}
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={32000}
                          step={1000}
                          value={agentThinkingOverrides[agentId] ?? 0}
                          onChange={(e) => { setThinkingOverride(agentId, Number(e.target.value)).catch(() => {}); }}
                          className="flex-1 h-1 accent-mauve"
                          title="Thinking budget (0 = auto)"
                        />
                      </div>
                      {/* Per-agent timeout */}
                      <div className="mt-1 flex items-center gap-2">
                        <span className="text-[10px] text-subtext0 flex-shrink-0 w-12">
                          ⏱ {(agentTimeoutOverrides[agentId] ?? 0) === 0 ? 'none' : `${Math.round((agentTimeoutOverrides[agentId] ?? 0) / 60000)}m`}
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={1800000}
                          step={60000}
                          value={agentTimeoutOverrides[agentId] ?? 0}
                          onChange={(e) => { setTimeoutOverride(agentId, Number(e.target.value)); }}
                          className="flex-1 h-1 accent-teal"
                          title="Hard-stop timeout (0 = no limit)"
                        />
                      </div>
                    </div>
                  );
                })}
                {customPersonas.length > 0 && (
                  <div className="mt-1 pt-1.5 border-t border-surface1 space-y-1">
                    <div className="text-[10px] text-subtext0 uppercase tracking-wide px-1">Custom Personas</div>
                    {customPersonas.map(persona => (
                      <div key={persona.id} className="bg-mantle rounded px-2 py-1">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <div
                              className="w-2.5 h-2.5 rounded-full flex-shrink-0"
                              style={{ backgroundColor: persona.color }}
                            />
                            <span className="text-xs font-medium text-text truncate">{persona.name}</span>
                            <span className="text-[9px] bg-mauve/20 text-mauve px-1 rounded flex-shrink-0">custom</span>
                          </div>
                          <div className="flex items-center gap-1 flex-shrink-0">
                            <button
                              onClick={() => openEditPersona(persona)}
                              className="text-[10px] text-subtext0 hover:text-text transition-colors"
                              title="Edit persona"
                            >
                              {'\u270E'}
                            </button>
                            <button
                              onClick={() => setPersonaDeleteConfirm(persona.id)}
                              className="text-[10px] text-subtext0 hover:text-red transition-colors"
                              title="Delete persona"
                            >
                              {'\u{1F5D1}'}
                            </button>
                          </div>
                        </div>
                        {persona.description && (
                          <div className="text-[10px] text-subtext0 truncate mt-0.5 pl-4">{persona.description}</div>
                        )}
                        {personaDeleteConfirm === persona.id && (
                          <div className="mt-1.5 bg-red/10 border border-red/30 rounded px-2 py-1.5 text-[10px]">
                            <div className="text-red mb-1">Delete "{persona.name}"?</div>
                            <div className="flex gap-1">
                              <button
                                onClick={() => {
                                  deleteCustomPersona(persona.id).catch((err: unknown) => {
                                    log.error('Delete persona failed:', err);
                                  });
                                  setPersonaDeleteConfirm(null);
                                }}
                                className="text-[10px] px-2 py-0.5 bg-red/20 text-red border border-red/30 rounded hover:bg-red/30 flex-1"
                              >
                                {'\u2715'} Delete
                              </button>
                              <button
                                onClick={() => setPersonaDeleteConfirm(null)}
                                className="text-[10px] px-2 py-0.5 bg-surface1 text-subtext0 rounded hover:bg-surface2"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Memory Panel (collapsible) */}
          <div className="mx-3 mt-1 flex-shrink-0">
            <button
              onClick={() => setShowMemoryPanel(!showMemoryPanel)}
              className="flex items-center justify-between w-full text-xs text-subtext0 hover:text-text transition-colors"
            >
              <span>🧠 Memory</span>
              <span>{showMemoryPanel ? '▲' : '▼'}</span>
            </button>
            {showMemoryPanel && (
              <div className="mt-1.5 bg-surface0/40 rounded-lg p-2 max-h-[400px] overflow-y-auto">
                <MemoryPanel />
              </div>
            )}
          </div>

          {/* Export status */}
          {orchExportStatus && (
            <div className="mx-3 flex-shrink-0 text-xs text-green border-b border-surface0 bg-crust px-3 py-1">
              {orchExportStatus}
            </div>
          )}

          {/* Messages area */}
          <div className="relative flex-1 min-h-0">
          <div
            ref={messagesContainerRef}
            className="absolute inset-0 overflow-y-auto p-3 space-y-3"
            onClick={() => { setShowAgentDropdown(false); setShowExportDropdown(false); }}
          >
            {showTreeView ? (
              <ConversationTree
                messages={orchMessages}
                onFork={(entryId) => forkSession(entryId)}
                onMessageClick={() => {
                  setShowTreeView(false);
                }}
              />
            ) : (
              <>
            {orchMessages.length === 0 && !orchIsRunning && !streamingText && (

              <div className="text-center text-subtext0 text-sm mt-8 space-y-2">
                <div className="text-3xl">🎭</div>
                <div className="font-medium text-text">Orchestrator Mode</div>
                <div className="text-xs text-subtext0 max-w-xs mx-auto">
                  Multi-agent orchestration. Select an agent above and send a task.
                </div>
                {activeAgentInfo && (
                  <div className="text-xs bg-surface0/60 rounded-lg px-3 py-2 max-w-xs mx-auto text-left">
                    <span className="text-mauve font-semibold">{activeAgentInfo.name}</span>
                    <span className="text-subtext0 ml-1">· {activeAgentInfo.mode}</span>
                    <div className="text-subtext0 mt-1">{activeAgentInfo.description}</div>
                  </div>
                )}
              </div>
            )}

            {/* Render orchestrator messages */}
            {orchMessages.map(msg => (
              <div key={msg.id}>

                {/* User message — right-aligned, mauve background */}
                {msg.role === 'user' && (
                  <div className="flex justify-end group">
                    <div className="max-w-[85%] flex flex-col items-end gap-1">
                      <UserPrompt content={msg.content} />
                      {/* Inline action buttons - always under the bubble */}
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                        {msg.entryId && (
                          <button
                            onClick={() => { const id = msg.entryId; if (id) forkSession(id); }}
                            className="text-[10px] text-subtext0 hover:text-mauve px-1.5 py-0.5 rounded bg-surface1/70 flex-shrink-0"
                            title="Fork session from this point"
                          >
                            ⑂ Fork
                          </button>
                        )}
                        <button
                          onClick={() => { if (msg.content) orchSendMessage(msg.content); }}
                          className="text-[10px] text-subtext0 hover:text-green px-1.5 py-0.5 rounded bg-surface1/70 flex-shrink-0"
                          title="Repeat this message"
                        >
                          ↻ Repeat
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Assistant message — left-aligned with agent badge (renders prose and/or structured gold tool call blocks) */}
                {msg.role === 'assistant' && (msg.content || (msg.toolCalls && msg.toolCalls.length > 0)) && (() => {
                  const structuredCalls = (msg.toolCalls ?? []).filter(
                    (tc) => tc.function?.name && !hasInlineXmlToolCall(msg.content || '', tc.function.name),
                  );
                  if (!msg.content && structuredCalls.length === 0) return null;
                  return (
                  <div className="group">
                    <div className="flex gap-2 relative border-l-2 border-blue/20 pl-0.5 hover:border-blue/40 transition-colors rounded-sm">
                      {msg.entryId && (
                        <button
                          onClick={() => { const id = msg.entryId; if (id) forkSession(id); }}
                          className="opacity-0 group-hover:opacity-100 transition-opacity absolute right-0 top-0 text-[10px] text-subtext0 hover:text-mauve px-1 py-0.5 rounded"
                          title="Fork session from this point"
                        >
                          ⑂
                        </button>
                      )}
                      <div className="flex-shrink-0 flex flex-col items-center gap-0.5 pt-0.5">
                        <div className="w-5 h-5 bg-mauve/30 rounded-full flex items-center justify-center text-xs">
                          🤖
                        </div>
                        {msg.agentId && (
                          <span className="text-[9px] text-mauve font-semibold leading-none">
                            {msg.agentId}
                          </span>
                        )}
                        {msg.model && (
                          <span className="text-[9px] text-subtext0 font-mono">{msg.model}</span>
                        )}
                      </div>
                      <div className="flex-1 text-sm leading-relaxed text-text pr-6">
                        {msg.awaitingUser && (
                          <div className="mb-2 text-yellow font-semibold">❓ The agent needs your input:</div>
                        )}
                        {msg.thinking && showThinkingBubble && (
                          <div className="mb-2">
                            <details className="group/thinking">
                              <summary className="cursor-pointer text-[10px] text-mauve/70 hover:text-mauve flex items-center gap-1 select-none">
                                <span className="font-mono group-open/thinking:hidden">▶ 🧠 thinking</span>
                                <span className="font-mono hidden group-open/thinking:inline">▼ 🧠 reasoning</span>
                              </summary>
                              <div className="mt-1 p-2 bg-mauve/5 border border-mauve/20 rounded font-mono text-[10px] text-subtext1 whitespace-pre-wrap max-h-40 overflow-y-auto">
                                {msg.thinking}
                              </div>
                            </details>
                          </div>
                        )}
                        {msg.content && <AssistantContent content={msg.content} />}
                        {structuredCalls.map((tc, idx) => (
                          <StructuredToolCallBlock
                            key={tc.id || `${msg.id}-tc-${idx}`}
                            toolName={tc.function.name}
                            args={tc.function.arguments}
                          />
                        ))}
                        {msg.stats && showGenerationStats && (
                          <div className="mt-1 flex items-center gap-2 text-[9px] text-subtext0 font-mono">
                            <span>{msg.stats.tokensPerSecond.toFixed(1)} tok/s</span>
                            <span>·</span>
                            <span>{msg.stats.completionTokens} tok</span>
                            <span>·</span>
                            <span>{(msg.stats.durationMs / 1000).toFixed(1)}s</span>
                          </div>
                        )}
                      </div>
                    </div>
                    {(() => {
                      const matchingTurn = msg.entryId ? undoTurnsById.get(msg.entryId) : undefined;
                      if (!matchingTurn) return null;
                      return (
                        <div className="ml-7 mt-0.5 flex items-center gap-1">
                          <button
                            onClick={() => { undoTurn(matchingTurn.turnEntryId, 'conversation').catch(() => {}); }}
                            className="text-[10px] text-subtext0 hover:text-yellow px-1.5 py-0.5 rounded hover:bg-yellow/10 transition-colors"
                            title="Undo this turn (conversation only)"
                          >
                            ↶ Undo
                          </button>
                          {matchingTurn.fileCount > 0 && (
                            <button
                              onClick={() => { undoTurn(matchingTurn.turnEntryId, 'full').catch(() => {}); }}
                              className="text-[10px] text-subtext0 hover:text-red px-1.5 py-0.5 rounded hover:bg-red/10 transition-colors"
                              title={`Undo and revert ${matchingTurn.fileCount} file(s)`}
                            >
                              ↶ Undo + Files
                            </button>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                  );
                })()}

                {/* System / error message */}
                {msg.role === 'system' && (
                  <div className="text-xs text-subtext0 italic px-3 py-1.5 bg-surface0/40 rounded-lg border border-surface1/50">
                    {msg.content}
                  </div>
                )}

                {/* Tool message (green result block matching gold tool-call header) */}
                {msg.role === 'tool' && msg.content && (
                  <div className="ml-7 text-xs text-green bg-green/5 border border-green/20 rounded-lg px-3 py-1.5 font-mono">
                    {msg.toolName && (
                      <span className="font-bold mr-2 text-green/80">{msg.toolName}:</span>
                    )}
                    {isCompletion(msg.toolName, msg.content)
                      ? <CompletionSummary value={msg.content} />
                      : <span className="whitespace-pre-wrap break-all select-text text-green/90">{msg.content}</span>}
                  </div>
                )}
              </div>
            ))}

            {/* Live tool call cards — consistent gold call header/body + green result across all engines */}
            {toolCalls.map(tc => {
              const complete = isCompletion(tc.toolId);
              const formattedInput = formatStructuredToolArgs(tc.input);
              return (
              <div key={tc.id} className={`ml-7 border rounded overflow-hidden font-mono text-xs transition-colors ${
                tc.state === 'error'
                  ? 'border-red/35 bg-red/5'
                  : complete ? 'border-green/25 bg-green/5' : 'border-yellow/25 bg-yellow/5'
              }`}>

                {/* Gold card header: ⟫ tool name + live state badge + collapse toggle */}
                <div className={`w-full flex items-center gap-2 px-2 py-1 border-b ${complete ? 'bg-green/10 border-green/20' : 'bg-yellow/10 border-yellow/20'}`}>
                  <button
                    onClick={() => toggleToolCallCollapse(tc.id)}
                    className="flex items-center gap-2 flex-1 min-w-0 text-left hover:opacity-80 transition-opacity"
                  >
                    <span className={`text-[10px] font-bold uppercase tracking-widest truncate flex-1 flex items-center gap-1.5 ${complete ? 'text-green/90' : 'text-yellow/90'}`}>
                      <span>⟫ {tc.toolId.replace(/_/g, ' ')}</span>
                    </span>
                    <span
                      className={`flex-shrink-0 px-1.5 py-0.5 rounded text-[9px] font-semibold ${
                        complete && (tc.state === 'pending' || tc.state === 'running') ? 'bg-green/15 text-green' :
                        tc.state === 'pending'   ? 'bg-yellow/15 text-yellow/80' :
                        tc.state === 'running'   ? 'bg-yellow/20 text-yellow animate-pulse' :
                        tc.state === 'completed' ? 'bg-green/20 text-green'      :
                        tc.state === 'error'     ? 'bg-red/20 text-red'          :
                        'bg-surface1 text-subtext0'
                      }`}
                    >
                      {tc.state === 'running' ? 'running…' : tc.state === 'completed' ? '✓ done' : tc.state}
                    </span>
                    <span className={`flex-shrink-0 text-[10px] ${complete ? 'text-green/60' : 'text-yellow/60'}`}>
                      {tc.collapsed ? '▸' : '▾'}
                    </span>
                  </button>
                  <button
                    onClick={() => dismissToolCall(tc.id)}
                    className={`flex-shrink-0 hover:text-red transition-colors ml-1 text-[10px] ${complete ? 'text-green/50' : 'text-yellow/50'}`}
                    title="Dismiss"
                  >
                    ✕
                  </button>
                </div>

                {/* Collapsible body: gold command/args + green output */}
                {!tc.collapsed && (
                  <div>
                    {complete ? <CompletionSummary value={summaryText(tc.input)} /> : formattedInput && (
                      <pre className="px-2 py-1.5 whitespace-pre-wrap break-all overflow-x-auto max-h-40 overflow-y-auto leading-relaxed m-0 bg-transparent text-yellow/90">
                        {formattedInput}
                      </pre>
                    )}

                    {/* Green Output */}
                    {tc.output && (complete ? <CompletionSummary value={tc.output} /> :
                      <pre className="px-2 py-1.5 text-green/90 bg-green/5 border-t border-green/20 overflow-x-auto max-h-48 overflow-y-auto whitespace-pre-wrap break-all leading-relaxed m-0">
                        {tc.output}
                      </pre>
                    )}

                    {/* Red Error */}
                    {tc.error && (
                      <div className="px-2 py-1.5 text-xs text-red bg-red/5 border-t border-red/20 whitespace-pre-wrap break-all">
                        {tc.error}
                      </div>
                    )}
                  </div>
                )}
              </div>
              );
            })}

            {/* Streaming text with cursor */}
            {streamingText && (() => {
              // Strip text-based tool call XML so it doesn't appear as gibberish while streaming
              const displayText = streamingText
                .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
                .replace(/<tool>[\s\S]*?<\/tool>/g, '')
                .trimEnd();
              return (
                <div className="flex gap-2">
                  <div className="flex-shrink-0 flex flex-col items-center gap-0.5 pt-0.5">
                    <div className="w-5 h-5 bg-mauve/30 rounded-full flex items-center justify-center text-xs">
                      🤖
                    </div>
                    <span className="text-[9px] text-mauve font-semibold leading-none">{activeAgent}</span>
                  </div>
                  <div className="flex-1 min-w-0 text-sm leading-relaxed">
                    <AssistantContent content={displayText} />
                    <span className="inline-block w-0.5 h-[1em] bg-mauve ml-0.5 align-text-bottom animate-pulse" />
                  </div>
                </div>
              );
            })()}

            {/* Live thought stream — shows Qwen/Anthropic CoT in real time */}
{orchIsRunning && streamingThoughts && (
  <div className="mx-3 mb-2 rounded border border-mauve/20 bg-crust overflow-hidden">
    <button
      className="w-full flex items-center gap-1.5 px-2 py-1 text-[10px] text-mauve/70 hover:text-mauve hover:bg-mantle/40 transition-colors text-left"
      onClick={() => setThoughtsCollapsed(c => !c)}
    >
      <span className="font-mono">{thoughtsCollapsed ? '▶' : '▼'}</span>
      <span className="w-1.5 h-1.5 bg-mauve rounded-full animate-pulse" />
      <span className="font-semibold">🧠 thinking…</span>
      <span className="ml-auto text-subtext0">{thoughtsCollapsed ? 'expand' : 'collapse'}</span>
    </button>
    {!thoughtsCollapsed && (
      <div className="px-2 pb-2 pt-0 font-mono text-[10px] text-subtext1 leading-relaxed max-h-40 overflow-y-auto whitespace-pre-wrap border-t border-mauve/10">
        {streamingThoughts}
        <span className="inline-block w-0.5 h-[1em] bg-mauve/50 ml-0.5 align-text-bottom animate-pulse" />
      </div>
    )}
  </div>
)}

{/* Thinking indicator */}
{orchIsRunning && !streamingText && (
  <ThinkingIndicator
    isActive
    status={orchThinkingStatus}
    toolName={orchRunningTc?.toolId}
    iterCount={currentIteration > 0 ? currentIteration : undefined}
    maxIter={maxIterations}
    currentAgent={activeAgent}
  />
)}

            <div ref={orchMessagesEndRef} />
              </>
            )}
          </div>

          {/* Scroll-to-bottom button — appears when user scrolls up during agent run */}
          {showScrollBtn && orchIsRunning && (
            <button
              onClick={() => {
                userScrolledRef.current = false;
                setShowScrollBtn(false);
                orchMessagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 px-3 py-1.5 rounded-full bg-mauve/90 text-base text-xs font-medium shadow-lg hover:bg-mauve transition-colors backdrop-blur-sm"
            >
              Scroll to bottom
            </button>
          )}
          </div>

          {/* Input area */}
          <div className="border-t border-surface0 p-3 flex-shrink-0">

            {/* Task list toggle + panel (driven by agent via task_update events) */}
            <div className="mb-2">
              <div className="flex items-center gap-2 mb-1">
                <button
                  onClick={() => setShowTaskList(p => !p)}
                  className="text-[10px] text-subtext0 hover:text-mauve flex items-center gap-1 transition-colors"
                >
                  <span>{showTaskList ? '▼' : '▶'}</span>
                  <span>📋 Task List</span>
                  {tasks.length > 0 && (
                    <span className="bg-mauve/30 text-mauve rounded px-1">
                      {tasks.filter(t => t.status === 'completed').length}/{tasks.length}
                    </span>
                  )}
                  {orchIsRunning && <span className="text-[9px] text-yellow ml-1">⏸ agent running</span>}
                </button>
                <div className="flex-1"></div>
                {tasks.some(t => t.status === 'completed' || t.status === 'aborted') && (
                  <button
                    onClick={() => {
                      useOrchestratorStore.getState().clearTasksByStatus(['completed', 'aborted']);
                    }}
                    className="text-[10px] bg-surface1 text-subtext0 hover:bg-surface2 hover:text-text transition-colors px-2 py-0.5 rounded flex items-center gap-1"
                    title="Remove completed and aborted tasks"
                  >
                    <span>✓</span>
                    <span>Clear done</span>
                  </button>
                )}
                <button
                  onClick={() => {
                    useOrchestratorStore.getState().clearTasks();
                  }}
                  className="text-[10px] bg-red/20 text-red hover:bg-red/40 transition-colors px-2 py-0.5 rounded flex items-center gap-1"
                  title="Clear all tasks from the current session"
                >
                  <span>✕</span>
                  <span>Clear</span>
                </button>
                <button
                  onClick={() => {
                    if (!window.confirm('Clear ALL saved tasks for this project (every session)? This cannot be undone.')) return;
                    useOrchestratorStore.getState().clearProjectTasks();
                  }}
                  className="text-[10px] bg-red/10 text-red/80 hover:bg-red/30 transition-colors px-2 py-0.5 rounded flex items-center gap-1"
                  title="Clear all tasks for this project, across every session"
                >
                  <span>🗂</span>
                  <span>Clear project</span>
                </button>
                <button
                  onClick={async () => {
                    const success = await useOrchestratorStore.getState().compileBrain();
                    if (success) {
                      alert('Successfully compiled hybrid brain to /brain directory!');
                    } else {
                      alert('Failed to compile brain. See console for details.');
                    }
                  }}
                  className="text-[10px] bg-mauve/20 text-mauve hover:bg-mauve/40 transition-colors px-2 py-0.5 rounded flex items-center gap-1"
                  title="Compile OpenBrain memory and tasks into a readable Markdown Wiki for Obsidian/Grimoire"
                >
                  <span>🧠</span>
                  <span>Compile Brain</span>
                </button>
              </div>
              {showTaskList && (
                <div className="rounded border border-surface1/60 bg-surface0/40 backdrop-blur-sm max-h-40 overflow-y-auto">
                  {tasks.length === 0 ? (
                    <p className="text-[10px] text-subtext0 italic px-3 py-2">No tasks yet — the agent will populate this as it works.</p>
                  ) : (
                    <ul className="px-3 py-2 space-y-1">
                      {tasks.map((t) => (
                        <li key={t.id} className="group flex items-start gap-1.5 text-[10px]">
                          <span className="mt-0.5 flex-shrink-0">
                            {t.status === 'completed' ? '✅' : t.status === 'in_progress' ? '🔄' : t.status === 'aborted' ? '⛔' : '⬜'}
                          </span>
                          <div className="flex-1 min-w-0">
                            <span className={t.status === 'completed' ? 'line-through text-subtext0' : t.status === 'in_progress' ? 'text-mauve font-medium' : t.status === 'aborted' ? 'line-through text-red/70' : 'text-text'}>
                              {t.content}
                            </span>
                            {(t.agentId || t.model) && (
                              <div className="text-[9px] text-overlay0 mt-0.5">
                                {t.agentId && <span className="mr-1">🤖 {t.agentId}</span>}
                                {t.model && <span className="font-mono">{t.model}</span>}
                              </div>
                            )}
                          </div>
                          {t.priority && (
                            <span className={`ml-auto text-[9px] px-1 rounded ${
                              t.priority === 'high' ? 'bg-red/20 text-red' :
                              t.priority === 'medium' ? 'bg-yellow/20 text-yellow' :
                              'bg-surface1 text-subtext0'
                            }`}>
                              {t.priority}
                            </span>
                          )}
                          <button
                            onClick={() => {
                              useOrchestratorStore.getState().deleteTask(t.id);
                            }}
                            className={`${t.priority ? 'ml-1' : 'ml-auto'} flex-shrink-0 text-overlay0 hover:text-red opacity-0 group-hover:opacity-100 transition-opacity`}
                            title="Delete this task"
                          >
                            ✕
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {/* Debug mode toggle + log viewer */}
            <div className="mb-2">
              <div className="flex items-center gap-2 mb-1">
                <button
                  onClick={() => setDebugMode(!debugMode)}
                  className={`text-[10px] flex items-center gap-1 transition-colors ${
                    debugMode ? 'text-green hover:text-green/80' : 'text-subtext0 hover:text-text'
                  }`}
                >
                  <span>{debugMode ? '🟢' : '⚫'}</span>
                  <span>Debug Mode</span>
                </button>
                {debugMode && (
                  <>
                    <button
                      onClick={() => setVerboseLogging(!verboseLogging)}
                      className={`text-[10px] flex items-center gap-1 transition-colors ${
                        verboseLogging ? 'text-peach hover:text-peach/80' : 'text-subtext0 hover:text-text'
                      }`}
                      title="Verbose: captures full config in session banners"
                    >
                      <span>{verboseLogging ? '📋' : '📄'}</span>
                      <span>Verbose</span>
                    </button>
                    {debugLogs.length > 0 && (
                      <>
                        <button
                          onClick={() => setShowTimeline(true)}
                          className="text-[10px] flex items-center gap-1 text-blue hover:text-blue/80 transition-colors"
                          title="View visual timeline of debug events"
                        >
                          <span>📊</span>
                          <span>Timeline</span>
                        </button>
                        <button
                          onClick={() => setShowDiagnostic(true)}
                          className="text-[10px] flex items-center gap-1 text-green hover:text-green/80 transition-colors"
                          title="Run auto-diagnostic on debug logs"
                        >
                          <span>🔍</span>
                          <span>Diagnose</span>
                        </button>
                        <button
                          onClick={() => setShowPerformance(true)}
                          className="text-[10px] flex items-center gap-1 text-mauve hover:text-mauve/80 transition-colors"
                          title="View model performance metrics"
                        >
                          <span>📈</span>
                          <span>Performance</span>
                        </button>
                        <button
                          onClick={() => setShowComparison(true)}
                          className="text-[10px] flex items-center gap-1 text-yellow hover:text-yellow/80 transition-colors"
                          title="Compare with previous session"
                        >
                          <span>⚖️</span>
                          <span>Compare</span>
                        </button>
                      </>
                    )}
                  </>
                )}
                {debugLogs.length > 0 && (
                  <>
                    <button
                      onClick={() => {
                        // Build export with session header
                        const sessionHeader = [
                          '═══════════════════════════════════════════════════════════════',
                          `VIBE DEBUG LOG - Exported ${new Date().toISOString()}`,
                          `Session: ${activeAgent} / ${activeEngine || 'pi'}`,
                          `Total Entries: ${debugLogs.length}`,
                          '═══════════════════════════════════════════════════════════════',
                          '',
                        ].join('\n');

                        const logContent = debugLogs.map(log =>
                          `[${new Date(log.timestamp).toISOString()}] [${log.category}] ${log.message}${log.data ? ' ' + JSON.stringify(log.data) : ''}`
                        ).join('\n');

                        const content = sessionHeader + logContent;
                        const blob = new Blob([content], { type: 'text/plain' });
                        const url = URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = url;
                        a.download = `vibe-debug-log-${new Date().toISOString().slice(0,10)}.txt`;
                        a.click();
                        URL.revokeObjectURL(url);
                      }}
                      className="text-[9px] text-subtext0 hover:text-green ml-2"
                      title="Export debug logs"
                    >
                      Export
                    </button>
                    <button
                      onClick={() => clearDebugLogs()}
                      className="text-[9px] text-subtext0 hover:text-red ml-2"
                    >
                      Clear ({debugLogs.length})
                    </button>
                  </>
                )}
              </div>
              {debugMode && debugLogs.length > 0 && (
                <div className={`rounded border border-green/30 bg-green/5 overflow-y-auto ${debugExpanded ? 'max-h-56' : 'max-h-20'}`}>
                  <div className="px-2 py-1 text-[9px] text-green border-b border-green/20 font-mono flex items-center justify-between sticky top-0 bg-surface0/95 backdrop-blur z-10">
                    <span>Debug Log ({debugLogs.length} entries)</span>
                    <button 
                      onClick={() => setDebugExpanded(!debugExpanded)}
                      className="hover:text-green-300 px-1.5 py-0.5 rounded bg-green/10 transition-colors"
                    >
                      {debugExpanded ? 'Collapse' : 'Expand'}
                    </button>
                  </div>
                  {/* Filter controls */}
                  <div className={`px-2 py-1 border-b border-green/10 items-center gap-2 ${debugExpanded ? 'flex' : 'hidden'}`}>
                    <select
                      value={debugFilterCategory}
                      onChange={(e) => setDebugFilterCategory(e.target.value)}
                      className="text-[9px] bg-surface0 border border-surface1 rounded px-1 py-0.5 text-subtext0"
                    >
                      <option value="all">All</option>
                      <option value="session">Session</option>
                      <option value="task_list">Task List</option>
                      <option value="request_id">Request ID</option>
                      <option value="stream">Stream</option>
                      <option value="config">Config</option>
                      <option value="general">General</option>
                    </select>
                    <input
                      type="text"
                      placeholder="Search..."
                      value={debugFilterText}
                      onChange={(e) => setDebugFilterText(e.target.value)}
                      className="text-[9px] bg-surface0 border border-surface1 rounded px-1 py-0.5 text-subtext0 flex-1"
                    />
                  </div>
                  <div className="px-2 py-1 space-y-0.5">
                    {debugLogs
                      .filter(log => debugFilterCategory === 'all' || log.category === debugFilterCategory)
                      .filter(log => !debugFilterText || log.message.toLowerCase().includes(debugFilterText.toLowerCase()))
                      .slice(debugExpanded ? -100 : -5)
                      .map((log, idx) => (
                      <div key={idx} className="text-[9px] font-mono text-subtext0">
                        <span className="text-overlay0">{new Date(log.timestamp).toLocaleTimeString()}</span>
                        <span className={`ml-1 px-1 rounded ${
                          log.category === 'task_list' ? 'bg-mauve/20 text-mauve' :
                          log.category === 'request_id' ? 'bg-blue/20 text-blue' :
                          log.category === 'stream' ? 'bg-yellow/20 text-yellow' :
                          log.category === 'session' ? 'bg-teal/20 text-teal' :
                          log.category === 'config' ? 'bg-peach/20 text-peach' :
                          'bg-surface1 text-subtext0'
                        }`}>{log.category}</span>
                        <span className="ml-1">{log.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {debugMode && debugLogs.length === 0 && (
                <div className="text-[9px] text-subtext0 italic px-2">
                  Debug mode enabled. Waiting for agent activity...
                </div>
              )}
            </div>

            {(orchIsRunning || streamingText.length > 0) && (
              <div className="flex items-center gap-2 mb-1.5">
                <span className="text-xs text-subtext0">
                  Iteration {currentIteration} / {maxIterations === 0 ? '∞' : maxIterations}
                </span>
              </div>
            )}
            {/* Pending message queue indicator */}
            {pendingMessages.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs text-yellow bg-yellow/10 border border-yellow/20 rounded px-2 py-1 mb-1.5">
                <span className="w-1.5 h-1.5 bg-yellow rounded-full animate-pulse" />
                <span>{pendingMessages.length} message{pendingMessages.length > 1 ? 's' : ''} queued — agent picks up at next iteration</span>
                <button onClick={() => {
                  clearPendingMessages();
                  window.electronAPI.orchestratorClearQueuedMessages().catch((err: unknown) => {
                    log.error('Clear queued messages failed:', err);
                  });
                }} className="ml-auto text-red/60 hover:text-red text-[10px]">✕</button>
              </div>
            )}
            {/* Separated cancelled drafts (preserves /plan vs ordinary boundaries after Stop) */}
            {restoredDraftQueue.length > 0 && (
              <div className="flex items-center gap-2 text-[11px] text-subtext1 bg-surface0 border border-surface2 rounded px-2 py-1 mb-1.5">
                <span className="truncate">
                  {restoredDraftQueue.length} more cancelled draft{restoredDraftQueue.length > 1 ? 's' : ''}:{' '}
                  <span className="font-mono text-mauve">
                    {restoredDraftQueue[0].replace(/\s+/g, ' ').slice(0, 60)}
                    {restoredDraftQueue[0].length > 60 ? '…' : ''}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const next = consumeNextRestoredDraft();
                    if (next) {
                      const current = orchInputLatestRef.current.trim();
                      if (current) pushRestoredDraft(current);
                      setOrchInput(next);
                      orchInputRef.current?.focus();
                    }
                  }}
                  className="ml-auto px-1.5 py-0.5 rounded bg-mauve/15 text-mauve hover:bg-mauve/25 text-[10px] shrink-0"
                >
                  Load next
                </button>
                <button
                  type="button"
                  onClick={() => clearRestoredDraftQueue()}
                  className="text-subtext0 hover:text-red text-[10px] shrink-0"
                  title="Dismiss remaining cancelled drafts"
                >
                  ✕
                </button>
              </div>
            )}
            {toolCalls.filter(tc => tc.state === 'running' || tc.state === 'pending').map(tc => {
              // For delegate tool calls, show the sub-agent name and task preview
              const isDelegation = tc.toolId === 'delegate';
              const delegateAgent = isDelegation ? String((tc.input as Record<string, unknown>)?.agent_id ?? '') : '';
              const delegateTask = isDelegation ? String((tc.input as Record<string, unknown>)?.task ?? '').slice(0, 120) : '';
              return (
                <div key={tc.id} className="flex items-center gap-1.5 text-xs text-yellow bg-yellow/10 border border-yellow/25 rounded px-2 py-0.5 mb-1 font-mono">
                  <span className="w-1.5 h-1.5 bg-yellow rounded-full animate-pulse flex-shrink-0" />
                  <span className="truncate flex-1">
                    {isDelegation && delegateAgent
                      ? `→ ${delegateAgent}: ${delegateTask || 'working...'}`
                      : `⟫ ${tc.toolId.replace(/_/g, ' ')}`
                    }
                  </span>
                  <button
                    onClick={() => dismissToolCall(tc.id)}
                    className="ml-auto text-yellow/60 hover:text-red flex-shrink-0 transition-colors"
                    title="Dismiss"
                  >
                    ✕
                  </button>
                </div>
              );
            })}

            {/* Parallel Multi-Session Slots */}
            <ParallelSessionsBar cwd={cwd || ''} />

            {/* Multimodal PDF/Audio/Video attachment picker */}
            <input
              ref={attachFileInputRef}
              type="file"
              accept=".pdf,application/pdf,audio/*,video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                void handleAttachFiles(e.target.files);
                e.target.value = '';
              }}
            />

            {/* Unified compact toolbar: Attach Media + Checkpoints + Arena + Web Search + Plan Mode + Fork + Auto-Audit + Audit Diff */}
            <ArenaCheckpointBar
              cwd={cwd || ''}
              leadingActions={
                <>
                  <button
                    type="button"
                    onClick={() => attachFileInputRef.current?.click()}
                    className="text-[10px] px-2 py-0.5 rounded border border-surface1 bg-surface0 text-subtext0 hover:text-text hover:border-surface2"
                    title="Attach PDF (Claude/Gemini) or Audio/Video (Gemini) up to 15 MB"
                  >
                    📎 Attach PDF / Media
                  </button>
                  <button
                    type="button"
                    onClick={() => void handlePinContextFolder()}
                    className="text-[10px] px-2 py-0.5 rounded border border-surface1 bg-surface0 text-subtext0 hover:text-text hover:border-surface2"
                    title="Pin a local directory as read-only reference context for the model (and JSONL corpus export)"
                  >
                    📌 Context
                  </button>
                  {pinnedContextFolders.map((folderPath) => {
                    const label = folderPath.split(/[\\/]/).filter(Boolean).pop() || folderPath;
                    return (
                      <span
                        key={folderPath}
                        title={`Pinned context folder: ${folderPath}`}
                        className="inline-flex items-center gap-1 text-[10px] font-mono bg-mauve/10 border border-mauve/30 text-mauve rounded px-1.5 py-0.5"
                      >
                        📌 {label}
                        <button
                          type="button"
                          onClick={() => void handleUnpinContextFolder(folderPath)}
                          className="hover:text-red ml-0.5"
                          title={`Unpin ${label}`}
                        >
                          ✕
                        </button>
                      </span>
                    );
                  })}
                  {orchAttachments.map((att, idx) => (
                    <span
                      key={`${att.name}-${idx}`}
                      className="inline-flex items-center gap-1 text-[10px] font-mono bg-blue/10 border border-blue/30 text-blue rounded px-1.5 py-0.5"
                    >
                      {att.type === 'document' ? '📄' : '🎬'} {att.name}
                      <button
                        type="button"
                        onClick={() => setOrchAttachments((prev) => prev.filter((_, i) => i !== idx))}
                        className="hover:text-red ml-0.5"
                        title="Remove attachment"
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </>
              }
            />

            {/* Pasted image attachments */}
            {orchImages.length > 0 && (
              <div className="flex flex-wrap gap-2 mb-2">
                {orchImages.map(img => (
                  <div key={img.id} className="relative group">
                    <img src={img.dataUrl} alt="pasted attachment" className="h-16 w-16 object-cover rounded border border-surface2" />
                    <button
                      onClick={() => setOrchImages(prev => prev.filter(i => i.id !== img.id))}
                      className="absolute -top-1.5 -right-1.5 bg-surface0 border border-surface2 rounded-full w-5 h-5 text-[10px] text-subtext0 hover:text-red-400 flex items-center justify-center"
                      title="Remove image"
                    >✕</button>
                  </div>
                ))}
              </div>
            )}

            {/* Inline Esc-Esc Prompt Rewind bar */}
            {rewindIndex !== null && userMessageIndices[rewindIndex] !== undefined && (() => {
              const target = orchMessages[userMessageIndices[rewindIndex]];
              const preview = (target?.content ?? '').replace(/\s+/g, ' ').slice(0, 90);
              return (
                <div
                  className="mb-2 px-2.5 py-1.5 rounded border border-mauve/50 bg-mauve/10 flex items-center justify-between gap-2 text-[11px]"
                  data-testid="prompt-rewind-bar"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-semibold text-mauve shrink-0">
                      Rewind {rewindIndex + 1}/{userMessageIndices.length}
                    </span>
                    <span className="text-text truncate font-mono">
                      &ldquo;{preview}{(target?.content?.length ?? 0) > 90 ? '…' : ''}&rdquo;
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-[10px] text-subtext0">
                    <button
                      onClick={() => setRewindIndex((i) => (i === null ? null : Math.max(0, i - 1)))}
                      disabled={rewindIndex <= 0}
                      className="px-1.5 py-0.5 rounded bg-surface1 hover:bg-surface2 disabled:opacity-40"
                      title="Previous user prompt (←)"
                    >←</button>
                    <button
                      onClick={() => setRewindIndex((i) => (i === null ? null : Math.min(userMessageIndices.length - 1, i + 1)))}
                      disabled={rewindIndex >= userMessageIndices.length - 1}
                      className="px-1.5 py-0.5 rounded bg-surface1 hover:bg-surface2 disabled:opacity-40"
                      title="Next user prompt (→)"
                    >→</button>
                    <button
                      onClick={() => void commitPromptRewind(rewindIndex)}
                      className="px-2 py-0.5 rounded bg-mauve text-crust font-semibold hover:opacity-90"
                      title="Fork session at this turn and edit prompt (Enter)"
                    >Fork &amp; Edit ↵</button>
                    <button
                      onClick={() => setRewindIndex(null)}
                      className="px-1.5 py-0.5 rounded bg-surface1 hover:bg-surface2"
                      title="Cancel rewind (Esc)"
                    >Esc</button>
                  </div>
                </div>
              );
            })()}

            {/* MCP Elicitation request card */}
            {pendingElicitation && (() => {
              const schemaProps = (pendingElicitation.requestedSchema?.properties ?? {}) as Record<
                string,
                { type?: string; title?: string; description?: string }
              >;
              const requiredSet = new Set<string>(
                Array.isArray(pendingElicitation.requestedSchema?.required)
                  ? (pendingElicitation.requestedSchema?.required as string[])
                  : [],
              );
              const fields = Object.entries(schemaProps);
              const submitElicitation = async (action: 'accept' | 'decline' | 'cancel') => {
                const content: Record<string, unknown> = {};
                if (action === 'accept') {
                  for (const [k, spec] of fields) {
                    const raw = elicitFormValues[k] ?? '';
                    if (spec.type === 'number' || spec.type === 'integer') {
                      const num = Number(raw);
                      if (raw.trim() !== '' && Number.isFinite(num)) content[k] = num;
                    } else if (spec.type === 'boolean') {
                      content[k] = raw === 'true';
                    } else if (raw !== '') {
                      content[k] = raw;
                    }
                  }
                }
                const res = await window.electronAPI.mcpElicitationResponse?.(
                  pendingElicitation.requestId,
                  action === 'accept' ? { action, content } : { action },
                );
                if (res && !res.success && res.error) {
                  setElicitError(res.error);
                  return;
                }
                setPendingElicitation(null);
                setElicitFormValues({});
                setElicitError(null);
              };
              return (
                <div
                  role="dialog"
                  aria-modal="true"
                  className="mb-2 p-3 rounded-lg border border-sky/50 bg-mantle shadow-lg space-y-2 text-xs"
                  data-testid="mcp-elicitation-modal"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-sky">
                      MCP Input Request · {pendingElicitation.serverId}
                    </span>
                    <button
                      onClick={() => void submitElicitation('cancel')}
                      className="text-subtext0 hover:text-text text-[11px]"
                    >✕</button>
                  </div>
                  <p className="text-text">{pendingElicitation.message}</p>
                  {fields.length > 0 && (
                    <div className="space-y-1.5">
                      {fields.map(([key, spec]) => (
                        <label key={key} className="block text-[11px] text-subtext0">
                          <span>
                            {spec.title || key}
                            {requiredSet.has(key) && <span className="text-red ml-0.5">*</span>}
                          </span>
                          {spec.type === 'boolean' ? (
                            <select
                              value={elicitFormValues[key] ?? 'false'}
                              onChange={(e) => setElicitFormValues((prev) => ({ ...prev, [key]: e.target.value }))}
                              className="mt-0.5 w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text"
                            >
                              <option value="false">false</option>
                              <option value="true">true</option>
                            </select>
                          ) : (
                            <input
                              type={spec.type === 'number' || spec.type === 'integer' ? 'number' : 'text'}
                              value={elicitFormValues[key] ?? ''}
                              onChange={(e) => setElicitFormValues((prev) => ({ ...prev, [key]: e.target.value }))}
                              placeholder={spec.description || key}
                              className="mt-0.5 w-full bg-surface0 border border-surface1 rounded px-2 py-1 text-text"
                            />
                          )}
                        </label>
                      ))}
                    </div>
                  )}
                  {elicitError && <div className="text-[11px] text-red">{elicitError}</div>}
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      onClick={() => void submitElicitation('decline')}
                      className="px-2.5 py-1 rounded bg-surface1 text-subtext0 hover:text-text text-[11px]"
                    >Decline</button>
                    <button
                      onClick={() => void submitElicitation('accept')}
                      className="px-2.5 py-1 rounded bg-sky text-crust font-semibold text-[11px] hover:opacity-90"
                    >Submit</button>
                  </div>
                </div>
              );
            })()}

            {/* Collapsible Active /goal Contract Bar (hidden when no goal is active) */}
            {activeGoalContract && (() => {
              const metCount = activeGoalContract.successCriteria.filter((c) => c.met).length;
              const totalCount = activeGoalContract.successCriteria.length;
              const verdict = activeGoalContract.lastVerdict;
              const phaseTone =
                activeGoalContract.phase === 'completed'
                  ? 'bg-green/15 text-green border-green/40'
                  : activeGoalContract.phase === 'verify'
                    ? 'bg-yellow/15 text-yellow border-yellow/40'
                    : 'bg-mauve/15 text-mauve border-mauve/40';
              return (
                <div className="mb-1.5 rounded-lg border border-mauve/30 bg-surface0/70 px-2.5 py-1.5 text-[11px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => setGoalBarExpanded((v) => !v)}
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left hover:text-mauve transition-colors"
                      title="Toggle active /goal contract details"
                    >
                      <span className="shrink-0">{'\uD83C\uDFAF'}</span>
                      <span className={`px-1.5 py-0.5 rounded border text-[9px] font-mono uppercase shrink-0 ${phaseTone}`}>
                        {activeGoalContract.phase}
                      </span>
                      <span className="truncate font-medium text-text">{activeGoalContract.objective}</span>
                    </button>
                    <span className="text-[10px] font-mono text-subtext0 shrink-0" title="Criteria met">
                      {metCount}/{totalCount}
                    </span>
                    {verdict && (
                      <span
                        className={`text-[9px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${
                          verdict.status === 'pass'
                            ? 'bg-green/15 text-green border-green/40'
                            : verdict.status === 'advisory_warn'
                              ? 'bg-yellow/15 text-yellow border-yellow/40'
                              : 'bg-red/15 text-red border-red/40'
                        }`}
                        title={`Geometric Reasoner: coverage=${verdict.coverageScore.toFixed(2)}, constraints=${verdict.constraintScore.toFixed(2)}, coherence=${verdict.coherenceScore.toFixed(2)}`}
                      >
                        Geo {verdict.overallScore.toFixed(2)}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setGoalBarExpanded((v) => !v)}
                      className="text-[10px] text-subtext0 hover:text-text px-1 shrink-0"
                      aria-label={goalBarExpanded ? 'Collapse goal details' : 'Expand goal details'}
                    >
                      {goalBarExpanded ? '▾' : '▸'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void clearGoalContract()}
                      className="text-[10px] text-overlay0 hover:text-red px-1 shrink-0"
                      title="Clear active /goal contract"
                    >
                      {'\u2715'}
                    </button>
                  </div>
                  {goalBarExpanded && (
                    <div className="mt-2 pt-2 border-t border-surface1 space-y-1.5 text-[10px]">
                      {activeGoalContract.successCriteria.length > 0 && (
                        <div>
                          <div className="text-subtext0 font-semibold mb-0.5">Success Criteria</div>
                          <ul className="space-y-0.5">
                            {activeGoalContract.successCriteria.map((c) => (
                              <li key={c.id} className="flex items-start gap-1.5 text-text">
                                <span className={c.met ? 'text-green' : 'text-overlay0'}>{c.met ? '✓' : '○'}</span>
                                <span>
                                  <span className="font-mono text-subtext0 mr-1">{c.id}</span>
                                  {c.text}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {activeGoalContract.constraints.length > 0 && (
                        <div>
                          <div className="text-subtext0 font-semibold mb-0.5">Constraints</div>
                          <div className="text-subtext1">{activeGoalContract.constraints.join(' · ')}</div>
                        </div>
                      )}
                      {activeGoalContract.nonGoals.length > 0 && (
                        <div>
                          <div className="text-subtext0 font-semibold mb-0.5">Non-Goals</div>
                          <div className="text-red/90">{activeGoalContract.nonGoals.join(' · ')}</div>
                        </div>
                      )}
                      {verdict && (
                        <div className="flex items-center gap-3 pt-1 text-subtext0 font-mono">
                          <span>Coverage: {verdict.coverageScore.toFixed(2)}</span>
                          <span>Constraints: {verdict.constraintScore.toFixed(2)}</span>
                          <span>Coherence: {verdict.coherenceScore.toFixed(2)}</span>
                          <span>Round: {verdict.round}/{verdict.maxRounds}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Unified compact composer card: full-width textarea + single integrated bottom toolbar */}
            <div ref={composerBoxRef} className="relative">
              {slashPaletteOpen && (
                <SlashCommandPalette
                  items={effectiveSlashItems}
                  selectedIndex={Math.min(slashSelectedIdx, Math.max(0, effectiveSlashItems.length - 1))}
                  onHover={setSlashSelectedIdx}
                  onSelect={handleSelectSlashCommand}
                />
              )}
              <div
                className={`flex flex-col bg-surface0 border rounded-lg transition-colors focus-within:ring-1 ${
                  orchIsRunning
                    ? 'border-yellow/40 focus-within:border-yellow focus-within:ring-yellow/30'
                    : 'border-surface1 focus-within:border-mauve focus-within:ring-mauve/30'
                }`}
              >
                <textarea
                  ref={orchInputRef}
                  data-agent-input
                  value={orchInput}
                  onChange={e => {
                    setOrchInput(e.target.value);
                    setSlashBrowseOpen(false);
                    setSlashDismissed(false);
                    setSlashSelectedIdx(0);
                    if (showWorkflowMenu) setShowWorkflowMenu(false);
                  }}
                  onPaste={e => {
                    void extractPastedImages(e.clipboardData).then(imgs => {
                      if (imgs.length) setOrchImages(prev => [...prev, ...imgs]);
                    });
                  }}
                  onKeyDown={e => {
                    if (slashPaletteOpen) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setSlashSelectedIdx((i) => (i + 1) % effectiveSlashItems.length);
                        return;
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setSlashSelectedIdx((i) => (i - 1 + effectiveSlashItems.length) % effectiveSlashItems.length);
                        return;
                      }
                      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                        const chosen = effectiveSlashItems[Math.min(slashSelectedIdx, effectiveSlashItems.length - 1)];
                        if (chosen) {
                          e.preventDefault();
                          // If exact match on Enter (not browse mode), submit immediately; otherwise apply command
                          if (!slashBrowseOpen && e.key === 'Enter' && orchInput.trim().toLowerCase() === `/${chosen.name.toLowerCase()}`) {
                            setSlashDismissed(true);
                            orchSubmit();
                          } else {
                            handleSelectSlashCommand(chosen);
                          }
                          return;
                        }
                      }
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent.stopImmediatePropagation();
                        setSlashBrowseOpen(false);
                        setSlashDismissed(true);
                        return;
                      }
                    }
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); orchSubmit(); return; }
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                      const ta = e.currentTarget;
                      const lines = ta.value.split('\n');
                      const lineIndex = ta.value.slice(0, ta.selectionStart).split('\n').length - 1;
                      if (e.key === 'ArrowUp' && lineIndex !== 0) return;
                      if (e.key === 'ArrowDown' && lineIndex !== lines.length - 1) return;
                      if (e.key === 'ArrowUp') {
                        const prev = promptHistory.historyUp(orchInput);
                        if (prev !== null) { e.preventDefault(); setOrchInput(prev); }
                      } else {
                        const next = promptHistory.historyDown();
                        if (next !== null) { e.preventDefault(); setOrchInput(next); }
                      }
                    }
                  }}
                  placeholder={orchIsRunning
                    ? `Agent running… type to queue a follow-up`
                    : `Give the ${activeAgentInfo?.name ?? 'orchestrator'} a task, or type / for workflows\u2026`
                  }
                  className="w-full bg-transparent px-2.5 pt-2 pb-1 text-sm text-text placeholder-subtext0 resize-none outline-none"
                  rows={2}
                />

                {/* Single compact integrated bottom bar */}
                {(() => {
                  const defaultMaxIter = agents.find((a) => a.id === activeAgent)?.maxIterations ?? 500;
                  const effectiveMaxIter = maxIterOverride !== null ? maxIterOverride : maxIterations;
                  const activeBadges = getComposerRunOptionBadges({
                    pathJailOverride,
                    secretRedactionEnabled,
                    autoApprove,
                    autoGitCommit,
                    browserVerify,
                    maxIterOverride,
                    defaultMaxIter,
                  });
                  const hasDangerOverride = activeBadges.some((b) => b.tone === 'danger');

                  const workflowsAndTemplates = (
                    <>
                      {composerQuickButtons.length > 0 && (
                        <div ref={workflowMenuRef} className="relative inline-flex items-center gap-0.5">
                          <button
                            ref={workflowTriggerRef}
                            type="button"
                            disabled={orchIsRunning}
                            onClick={() => {
                              setShowWorkflowMenu((v) => !v);
                              setShowTemplates(false);
                              setShowRunOptions(false);
                              setSlashBrowseOpen(false);
                            }}
                            aria-haspopup="menu"
                            aria-expanded={showWorkflowMenu}
                            data-testid="composer-workflows-trigger"
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                              activeWorkflowPrefix
                                ? 'bg-mauve/15 border-mauve/40 text-mauve font-medium'
                                : showWorkflowMenu
                                  ? 'bg-surface1 border-mauve/50 text-mauve'
                                  : 'bg-surface1 border-transparent text-subtext0 hover:text-mauve hover:border-mauve/40'
                            }`}
                            title="Choose a workflow mode (/plan, /goal, /review, /simplify)"
                          >
                            <span>{activeWorkflowPrefix ? `/${activeWorkflowPrefix}` : '/ Workflows'}</span>
                            <span className="text-[8px] opacity-75">▾</span>
                          </button>
                          {activeWorkflowPrefix && !orchIsRunning && (
                            <button
                              type="button"
                              onClick={() => {
                                setOrchInput(stripWorkflowPrefix(orchInput, composerQuickButtons));
                                orchInputRef.current?.focus();
                              }}
                              className="px-0.5 py-0.5 rounded text-[10px] text-subtext0 hover:text-red transition-colors"
                              title={`Clear /${activeWorkflowPrefix} prefix`}
                              aria-label={`Clear /${activeWorkflowPrefix} prefix`}
                            >
                              ✕
                            </button>
                          )}
                          {showWorkflowMenu && !orchIsRunning && (
                            <div
                              role="menu"
                              aria-label="Quick workflows"
                              className="absolute left-0 bottom-full mb-1.5 w-80 bg-surface0 border border-surface2 rounded-lg shadow-xl z-50 overflow-hidden"
                            >
                              <div className="flex items-center justify-between px-3 py-1.5 bg-mantle border-b border-surface1 text-[10px] text-subtext0">
                                <span className="font-semibold text-mauve">Workflows</span>
                                <span>prefixes your prompt</span>
                              </div>
                              <div className="max-h-64 overflow-y-auto divide-y divide-surface1/40">
                                {composerQuickButtons.map((item) => {
                                  const isActive = activeWorkflowPrefix?.toLowerCase() === item.name.toLowerCase();
                                  return (
                                    <button
                                      key={`${item.kind}:${item.name}`}
                                      type="button"
                                      role="menuitem"
                                      onClick={() => {
                                        setOrchInput(applyWorkflowPrefix(orchInput, item.name, composerQuickButtons));
                                        setShowWorkflowMenu(false);
                                        setSlashBrowseOpen(false);
                                        setSlashDismissed(true);
                                        orchInputRef.current?.focus();
                                      }}
                                      className={`w-full text-left px-3 py-2 transition-colors ${
                                        isActive ? 'bg-mauve/15' : 'hover:bg-surface1'
                                      }`}
                                    >
                                      <div className="flex items-center gap-1.5">
                                        <span className="font-mono text-[11px] font-semibold text-mauve">
                                          /{item.name}
                                        </span>
                                        {item.kind === 'template' && item.source === 'builtin' && item.name.toLowerCase() === 'plan' && (
                                          <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-yellow/15 text-yellow border border-yellow/30">
                                            read-only
                                          </span>
                                        )}
                                        {item.hotkey && (
                                          <span className="text-[9px] font-mono px-1 py-0.2 rounded bg-surface1 text-subtext0 border border-surface2">
                                            {item.hotkey}
                                          </span>
                                        )}
                                        {isActive && (
                                          <span className="ml-auto text-[10px] text-mauve font-semibold">✓</span>
                                        )}
                                      </div>
                                      <div className="text-[10px] text-subtext0 mt-0.5 line-clamp-2">
                                        {item.description}
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setShowWorkflowMenu(false);
                                  setSlashBrowseOpen(true);
                                  setSlashDismissed(false);
                                  setSlashSelectedIdx(0);
                                  orchInputRef.current?.focus();
                                }}
                                className="w-full text-left px-3 py-1.5 bg-mantle border-t border-surface1 text-[10px] text-subtext0 hover:text-mauve transition-colors flex items-center justify-between"
                              >
                                <span>Browse all slash commands…</span>
                                <span className="font-mono text-overlay0">{allSlashCommands.length}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                      {/* Templates dropdown */}
                      <div ref={templatesRef} className="relative">
                        <button
                          type="button"
                          onClick={() => {
                            setShowTemplates(!showTemplates);
                            setShowWorkflowMenu(false);
                            setShowRunOptions(false);
                          }}
                          className="px-1.5 py-0.5 rounded text-[10px] bg-surface1 text-subtext0 hover:text-text hover:bg-surface2 whitespace-nowrap transition-colors"
                          title="Quick templates"
                        >
                          Templates
                        </button>
                        {showTemplates && (
                          <div className="absolute left-0 bottom-full mb-1.5 w-72 bg-surface0 border border-surface2 rounded-lg shadow-lg z-50 overflow-hidden">
                            <div className="p-2 text-[10px] text-subtext0 font-semibold border-b border-surface1">Quick Templates</div>
                            <div className="max-h-64 overflow-y-auto">
                              {QUICK_TEMPLATES.map((t, idx) => (
                                <button
                                  key={idx}
                                  onClick={() => { setOrchInput(t.prompt); setShowTemplates(false); }}
                                  className="w-full text-left px-3 py-2 text-[11px] text-text hover:bg-surface1 transition-colors border-b border-surface1/50 last:border-0"
                                >
                                  <div className="font-semibold">{t.name}</div>
                                  <div className="text-[9px] text-subtext0 truncate mt-0.5">{t.prompt.slice(0, 60)}...</div>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  );

                  return (
                    <div className="flex items-center justify-between gap-2 px-2 py-1 border-t border-surface1/60">
                      {/* Left compact controls cluster */}
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0 flex-1">
                        {activeEngine === 'pi' ? (
                          <Skydive
                            key={JSON.stringify([activeSessionId, activeAgent, activeModelProvider, activeModelName])}
                            model={activeModelName}
                            provider={activeModelProvider}
                            draft={orchInput}
                            blocked={orchIsRunning || activeEngine !== 'pi' || Boolean(orchImages.length || orchAttachments.length)}
                            secondaryTrailing={workflowsAndTemplates}
                            fill={text => {
                              setOrchInput(text);
                              setSlashDismissed(true);
                              orchInputRef.current?.focus();
                            }}
                            submit={async (text, id, speech) => {
                              const state = useOrchestratorStore.getState();
                              if (state.activeSessionId !== activeSessionId) return false;
                              if (state.isRunning || state.activeEngine !== 'pi') {
                                setOrchInput(text);
                                return false;
                              }
                              setSlashDismissed(true);
                              setOrchInput('');
                              userScrolledRef.current = false;
                              const sent = await sendMessageToAgent(text.trim(), undefined, undefined, { id, speech })
                                .catch(() => false);
                              if (sent) promptHistory.addToHistory(text.trim());
                              else if (useOrchestratorStore.getState().activeSessionId === activeSessionId) {
                                setOrchInput(current => current ? text + '\n\n' + current : text);
                              }
                              return sent;
                            }}
                          />
                        ) : (
                          <div className="inline-flex items-center gap-1.5 flex-wrap">
                            {workflowsAndTemplates}
                          </div>
                        )}

                        {/* Compact Run Options popover trigger + inline danger/override pills */}
                        <div className="relative inline-flex items-center gap-1 flex-wrap">
                          <button
                            ref={runOptionsTriggerRef}
                            type="button"
                            onClick={() => {
                              setShowRunOptions((prev) => !prev);
                              setShowWorkflowMenu(false);
                              setShowTemplates(false);
                            }}
                            aria-haspopup="dialog"
                            aria-expanded={showRunOptions}
                            className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border whitespace-nowrap transition-colors ${
                              showRunOptions
                                ? 'bg-mauve/15 border-mauve/50 text-mauve'
                                : hasDangerOverride
                                  ? 'bg-red/10 border-red/40 text-red hover:bg-red/15'
                                  : 'bg-surface1/80 border-transparent text-subtext0 hover:text-text hover:border-surface2'
                            }`}
                            title="Run options (auto-approve, git commit, browser verify, path jail, secret redaction, max iterations)"
                          >
                            <span>⚙</span>
                            <span>Options</span>
                            <span className="text-[8px] opacity-70">{showRunOptions ? '▴' : '▾'}</span>
                          </button>

                          {activeBadges.map((badge) => (
                            <button
                              key={badge.id}
                              type="button"
                              onClick={() => setShowRunOptions(true)}
                              title={badge.title}
                              className={`text-[10px] px-1.5 py-0.5 rounded border whitespace-nowrap transition-colors ${
                                badge.tone === 'danger'
                                  ? 'bg-red/15 border-red/50 text-red font-semibold hover:bg-red/25'
                                  : badge.tone === 'warn'
                                    ? 'bg-yellow/15 border-yellow/40 text-yellow hover:bg-yellow/25'
                                    : 'bg-surface1 border-surface2 text-subtext1 hover:text-text'
                              }`}
                            >
                              {badge.label}
                            </button>
                          ))}

                          {showRunOptions && (
                            <div
                              ref={runOptionsPopoverRef}
                              role="dialog"
                              aria-label="Run Options"
                              className="absolute bottom-full left-0 mb-1.5 z-40 w-72 bg-mantle border border-surface1 rounded-lg shadow-2xl p-2.5 space-y-2"
                            >
                              <div className="flex items-center justify-between border-b border-surface0 pb-1">
                                <span className="text-[10px] font-semibold uppercase tracking-wider text-subtext0">
                                  Run Options
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setShowRunOptions(false)}
                                  className="text-[11px] text-subtext0 hover:text-text px-1"
                                  aria-label="Close run options"
                                >
                                  ×
                                </button>
                              </div>

                              <div className="space-y-1.5">
                                <label className="flex items-center gap-2 text-[11px] text-subtext0 cursor-pointer hover:text-text transition-colors">
                                  <input
                                    type="checkbox"
                                    checked={autoGitCommit}
                                    onChange={e => setAutoGitCommit(e.target.checked)}
                                    className="accent-mauve"
                                  />
                                  Auto git commit &amp; push
                                </label>
                                <label className="flex items-center gap-2 text-[11px] text-subtext0 cursor-pointer hover:text-text transition-colors">
                                  <input
                                    type="checkbox"
                                    checked={browserVerify}
                                    onChange={e => setBrowserVerify(e.target.checked)}
                                    className="accent-mauve"
                                  />
                                  Verify with Browser
                                </label>
                                <label
                                  className="flex items-center gap-2 text-[11px] text-subtext0 cursor-pointer hover:text-text transition-colors"
                                  title="Bypass all tool approval gates — use with trusted agents only. Takes effect immediately, including for an agent that is already running."
                                >
                                  <input
                                    type="checkbox"
                                    checked={autoApprove}
                                    onChange={e => {
                                      const enabled = e.target.checked;
                                      setAutoApprove(enabled);
                                      if (enabled && pendingApprovals.length > 0) {
                                        for (const req of pendingApprovals) {
                                          if (req.autoReleasable) {
                                            respondApproval(req.approvalId, true);
                                          }
                                        }
                                      }
                                    }}
                                    className="accent-red"
                                  />
                                  Auto-approve tools
                                </label>
                                <label
                                  className="flex items-center gap-2 text-[11px] text-subtext0 cursor-pointer hover:text-text transition-colors"
                                  title="⚠️ SECURITY RISK: Allow file tools to access paths outside working directory. Only enable for trusted environments."
                                >
                                  <input
                                    type="checkbox"
                                    checked={pathJailOverride}
                                    onChange={async e => {
                                      await setPathJailOverride(e.target.checked);
                                    }}
                                    className="accent-red"
                                  />
                                  <span><span className="text-red">⚠️</span> Path Jail Override</span>
                                </label>
                                <label
                                  className="flex items-center gap-2 text-[11px] text-subtext0 cursor-pointer hover:text-text transition-colors"
                                  title="Mask API keys, tokens, and private keys in tool output, spill files, and stream events (recommended ON; toggle off only for local security/RE sessions — exports remain redacted)."
                                >
                                  <input
                                    type="checkbox"
                                    checked={secretRedactionEnabled}
                                    onChange={async e => {
                                      await setSecretRedactionEnabled(e.target.checked);
                                    }}
                                    className="accent-green"
                                  />
                                  Redact secrets
                                </label>
                              </div>

                              <div className="pt-1.5 border-t border-surface0 flex items-center justify-between gap-2 text-[11px] text-subtext0">
                                <span>Max iterations</span>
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
                                    className="w-20 bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-text outline-none focus:border-mauve text-[11px] text-center"
                                  />
                                  <span className="text-[10px] text-surface2" title="Set to 0 for unlimited steps">
                                    {effectiveMaxIter === 0 ? '∞' : '(0=∞)'}
                                  </span>
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Right compact action cluster: Quality + Stop + compact Send button */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        {sessionQuality && (
                          <div className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                            sessionQuality.avg >= 75 ? 'bg-emerald-500/20 text-emerald-400' :
                            sessionQuality.avg >= 50 ? 'bg-yellow-500/20 text-yellow-400' :
                            'bg-red-500/20 text-red-400'
                          }`} title={`Average prompt quality across ${sessionQuality.count} prompts`}>
                            {sessionQuality.trend === 'up' ? '↑' : sessionQuality.trend === 'down' ? '↓' : '→'} {sessionQuality.avg}
                          </div>
                        )}
                        {(orchIsRunning || streamingText.length > 0) && (
                          <button
                            type="button"
                            onClick={handleStop}
                            className="h-6 px-2 rounded font-medium text-[11px] bg-red/20 text-red border border-red/30 hover:bg-red/40 animate-pulse transition-colors whitespace-nowrap"
                            title="Abort running agent"
                          >
                            ■ Stop
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={orchSubmit}
                          disabled={!orchInput.trim()}
                          aria-label={orchIsRunning ? 'Queue message' : 'Send prompt'}
                          className={`h-6 px-2.5 min-w-[32px] rounded font-semibold text-xs inline-flex items-center justify-center transition-colors shrink-0 ${
                            orchIsRunning
                              ? 'bg-yellow/85 text-base hover:bg-yellow disabled:opacity-40 disabled:cursor-not-allowed'
                              : 'bg-mauve text-base hover:bg-mauve/85 disabled:opacity-40 disabled:cursor-not-allowed'
                          }`}
                          title={orchIsRunning ? 'Queue message (Enter)' : 'Send prompt (Enter)'}
                        >
                          {orchIsRunning ? '⏎ Queue' : '▶'}
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* Inline Prompt Quality Indicator */}
            {promptQuality && orchInput.trim().length >= 10 && (
              <div className={`mt-1 px-2 py-1 rounded text-[10px] flex items-center gap-2 ${
                promptQuality.analyzing
                  ? 'bg-surface1 text-subtext0'
                  : promptQuality.score >= 75
                    ? 'bg-green/10 text-green border border-green/20'
                    : promptQuality.score >= 50
                      ? 'bg-yellow/10 text-yellow border border-yellow/20'
                      : 'bg-red/10 text-red border border-red/20'
              }`}>
                {promptQuality.analyzing ? (
                  <span>Analyzing prompt quality...</span>
                ) : (
                  <>
                    <span className="font-mono font-semibold">Quality: {promptQuality.score}/100</span>
                    {promptQuality.suggestions.length > 0 && (
                      <span className="text-subtext0 truncate">— {promptQuality.suggestions[0]}</span>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Status bar */}
          <div className="flex items-center gap-2 px-3 py-1 bg-mantle border-t border-surface0 text-[10px] text-subtext0 flex-shrink-0">
            <BackgroundActivityMonitor />

            <div className="flex items-center gap-3 flex-1 min-w-0 overflow-x-auto">
              {/* Model + family */}
              {activeModelName && (
                <span className="flex-shrink-0">
                  {activeModelName}
                  {activeModelInfo?.capabilities.family
                    ? ` · ${activeModelInfo.capabilities.family}`
                    : ''}
                </span>
              )}

              {/* Tool support */}
              {activeModelInfo && (
                <span className={`flex-shrink-0 ${activeModelInfo.capabilities.supportsTools ? 'text-green' : 'text-subtext0'}`}>
                  tools: {activeModelInfo.capabilities.supportsTools ? '✓' : '✗'}
                </span>
              )}

              {/* Extensions */}
              {loadedExtensions.length > 0 && (
                <span className="flex-shrink-0">{loadedExtensions.length} ext</span>
              )}

              {/* Skills */}
              {loadedSkills.length > 0 && (
                <span className="flex-shrink-0">{loadedSkills.length} skills</span>
              )}

              {/* CWD */}
              {cwd && (
                <span className="truncate" title={cwd}>{cwd}</span>
              )}

              {/* Session ID */}
              {activeSessionId && (
                <span className="flex-shrink-0 ml-auto text-surface2">
                  {activeSessionId.slice(0, 8)}
                </span>
              )}
            </div>
          </div>

        </div>

        {/* Scope drawer */}
        {showScope && (
          <div className="w-64 flex-shrink-0">
            <OrchestratorScopeDrawer
              onClose={() => setShowScope(false)}
              ralphLoopEnabled={ralphLoopEnabled} setRalphLoopEnabled={setRalphLoopEnabled}
              ultraworkEnabled={ultraworkEnabled} setUltraworkEnabled={setUltraworkEnabled}
              gstackEnabled={gstackEnabled} setGstackEnabled={setGstackEnabled}
              useFullSystemPrompt={useFullSystemPrompt} setUseFullSystemPrompt={setUseFullSystemPrompt}
              mythosLoopCount={mythosLoopCount} setMythosLoopCount={setMythosLoopCount}
              autoGitCommit={autoGitCommit} setAutoGitCommit={setAutoGitCommit}
              maxIterOverride={maxIterOverride}
              setMaxIterOverride={setMaxIterOverride}
              maxIterations={maxIterations}
              defaultMaxIterations={agents.find((a) => a.id === activeAgent)?.maxIterations ?? 500}
              dualModelEnabled={dualModelEnabled} setDualModelEnabled={setDualModelEnabled}
              singleGpuParallelEnabled={singleGpuParallelEnabled} setSingleGpuParallelEnabled={setSingleGpuParallelEnabled}
              ollamaMaxLoadedModels={ollamaMaxLoadedModels} setOllamaMaxLoadedModels={setOllamaMaxLoadedModels}
            />
          </div>
        )}
      </div>

      {/* ── Tool approval dialog ─────────────────────────────────────────── */}
      {approvalRequest && createPortal(
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-mantle border border-surface1 rounded-xl shadow-2xl w-[520px] max-w-[92vw] overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-surface0 bg-crust">
              <span className="text-yellow text-base">{approvalRequest.reason === 'exfiltration' ? '🛡️' : '⚠️'}</span>
              <span className="text-sm font-semibold text-text">
                {approvalRequest.kind === 'path' ? 'Folder Access Requested'
                  : approvalRequest.reason === 'exfiltration' ? 'Possible Data Leak'
                  : 'Tool Approval Required'}
              </span>
              {pendingApprovals.length > 1 && (
                <span className="ml-auto text-[10px] font-mono px-1.5 py-0.5 rounded bg-yellow/20 text-yellow border border-yellow/30">
                  1 of {pendingApprovals.length} pending
                </span>
              )}
            </div>
            <div className="px-4 py-3 space-y-2">
              {approvalRequest.kind === 'path' ? (
                <>
                  <p className="text-xs text-subtext1">
                    The agent wants to {approvalRequest.access === 'write' ? 'write to' : 'read'} a location outside the
                    working directory and the temp folder (using <span className="font-mono text-mauve">{approvalRequest.toolName}</span>):
                  </p>
                  <div className="bg-surface0 rounded px-3 py-2 font-mono text-xs text-mauve break-all">
                    {approvalRequest.path}
                  </div>
                </>
              ) : (
                <>
                  <p className="text-xs text-subtext1">The agent wants to run:</p>
                  <div className="bg-surface0 rounded px-3 py-2 font-mono text-sm text-mauve font-semibold">
                    {approvalRequest.toolName}
                  </div>
                </>
              )}
              {approvalRequest.warning && (
                <p className="text-[11px] text-red bg-red/10 border border-red/30 rounded px-3 py-2">{approvalRequest.warning}</p>
              )}
              {Object.keys(approvalRequest.args).length > 0 && (
                <pre className="bg-crust rounded px-3 py-2 text-[11px] text-subtext1 overflow-auto max-h-48 font-mono whitespace-pre-wrap break-all">
                  {JSON.stringify(approvalRequest.args, null, 2)}
                </pre>
              )}
              {approvalRequest.supportsScopes && approvalRequest.options.length > 0 && (
                <label className="flex items-center gap-2 text-[11px] text-subtext0">
                  <span className="shrink-0">Allow for this run / always applies to:</span>
                  <select
                    value={approvalOptionId}
                    onChange={e => setApprovalOptionId(e.target.value)}
                    className="flex-1 min-w-0 bg-surface0 border border-surface1 rounded px-2 py-1 text-[11px] text-text"
                  >
                    {approvalRequest.options.map(o => (
                      <option key={o.id} value={o.id}>{o.label}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-2 px-4 py-3 border-t border-surface0 bg-crust">
              <button
                className="px-4 py-1.5 text-xs rounded bg-surface1 text-text hover:bg-red/80 hover:text-base transition-colors font-medium"
                onClick={() => respondApproval(approvalRequest.approvalId, false)}
              >
                Deny
              </button>
              <button
                className="px-4 py-1.5 text-xs rounded bg-green/20 text-green hover:bg-green/40 transition-colors font-medium border border-green/30"
                onClick={() => respondApproval(approvalRequest.approvalId, true, 'once')}
              >
                {approvalRequest.supportsScopes ? 'Allow once' : 'Approve'}
              </button>
              {approvalRequest.supportsScopes && approvalRequest.options.length > 0 && approvalOptionId && (
                <>
                  <button
                    className="px-4 py-1.5 text-xs rounded bg-blue/20 text-blue hover:bg-blue/40 transition-colors font-medium border border-blue/30"
                    title="Allow the selected rule until this agent run ends"
                    onClick={() => respondApproval(approvalRequest.approvalId, true, 'run', approvalOptionId)}
                  >
                    Allow for this run
                  </button>
                  <button
                    className="px-4 py-1.5 text-xs rounded bg-mauve/20 text-mauve hover:bg-mauve/40 transition-colors font-medium border border-mauve/30"
                    title="Save the selected rule. Review or revoke saved rules in Settings ▸ Permissions."
                    onClick={() => respondApproval(approvalRequest.approvalId, true, 'always', approvalOptionId)}
                  >
                    Always allow
                  </button>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* Debug Timeline Modal */}
      {showTimeline && (
        <DebugTimeline
          logs={debugLogs}
          onClose={() => setShowTimeline(false)}
        />
      )}

      {/* Session Comparison Modal */}
      {showComparison && (
        <SessionComparison
          currentLogs={debugLogs}
          onClose={() => setShowComparison(false)}
        />
      )}

      {/* Auto-Diagnostic Modal */}
      {showDiagnostic && (
        <AutoDiagnostic
          logs={debugLogs}
          onClose={() => setShowDiagnostic(false)}
        />
      )}

      {/* Model Performance Modal */}
      {showPerformance && (
        <ModelPerformance
          logs={debugLogs}
          onClose={() => setShowPerformance(false)}
        />
      )}
    </div>
  );
};
