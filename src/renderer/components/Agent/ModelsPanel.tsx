/**
 * ModelsPanel.tsx
 *
 * Unified model configuration panel — lives in the right-panel tab group
 * between Spec-Kit and Memory.  Consolidates every model-selection surface
 * that was previously scattered across SettingsPanel (AI tab), AIPanel inline
 * dropdowns, OrchestratorPanel Agent Config section, and ClaudeCodePanel.
 *
 * Sections (top → bottom):
 *   1. Default provider / model selector
 *   2. Local Model Mode + context / temp / max-tokens + Probe Model
 *   3. Best Fit Hardware Optimizer
 *   4. Local — Advanced (Parallel Inference + KV Cache)
 *   5. At-a-glance agent model matrix (compact, all agents visible at once)
 *   6. ClaudeCode direct model selector
 */

import React, { useState, useEffect, useCallback } from 'react';
import NumberInput from '../common/NumberInput';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useAIStore } from '../../stores/aiStore';
import type {
  BestFitDeviceProfile,
  BestFitModelFitResult,
  BestFitDualRecommendation,
} from '../../types/electron';
import { LlamaServerPresets } from '../Settings/LlamaServerPresets';

// ─── Constants ────────────────────────────────────────────────────────────────

const PROVIDER_COLORS: Record<string, string> = {
  ollama:      'text-green',
  anthropic:   'text-yellow',
  openai:      'text-blue',
  google:      'text-red',
  openrouter:  'text-mauve',
  llamacpp:   'text-rose',
};

// ─── Types ────────────────────────────────────────────────────────────────────

type KvCacheType = 'f16' | 'q8_0' | 'q4_0';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fitColor(fit: BestFitModelFitResult): string {
  if (!fit.fits) return 'bg-red';
  if (fit.headroomMB > 4096) return 'bg-green';
  if (fit.headroomMB > 1024) return 'bg-yellow';
  return 'bg-peach';
}

// ─── Component ────────────────────────────────────────────────────────────────

const ModelsPanel: React.FC = () => {
  // ── Orchestrator store ────────────────────────────────────────────────────
  const {
    agents,
    modelAssignments,
    agentModelOverrides,
    agentThinkingOverrides,
    agentTimeoutOverrides,
    providers,
    providerModels,
    defaultProvider,
    defaultModel,
    localModelMode: orchLocalModelMode,
    maxContextBudget: orchMaxContextBudget,
    compactionMode,
    ollamaParallelSlots,
    kvCacheType: storeKvCacheType,
    loadProviders,
    loadProviderModels,
    refreshModels,
    setDefaultProvider: setDefaultProv,
    setAgentOverride,
    removeAgentOverride,
    setLocalModelMode: setOrchLocalModelMode,
    setMaxContextBudget,
    setCompactionMode,
    setOllamaParallelSlots,
    setKvCacheType: setStoreKvCacheType,
    setThinkingOverride,
    setTimeoutOverride,
    dualModelEnabled,
    setDualModelEnabled,
    tierModel1,
    tierProvider1,
    tierModel2,
    tierProvider2,
    setDualModelConfig,
    singleGpuParallelEnabled,
    setSingleGpuParallelEnabled,
    ollamaMaxLoadedModels,
    setOllamaMaxLoadedModels,
    detectedGpuCount,
  } = useOrchestratorStore();

  // ── AI store ──────────────────────────────────────────────────────────────
  const {
    temperature,
    setTemperature,
    maxTokens,
    setMaxTokens,
    setLocalModelMode,
    setContextBudget,
    setModelSupportsTools,
    model: aiModel,
    provider: aiProvider,
  } = useAIStore();

  // ── Local UI state ────────────────────────────────────────────────────────
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [editProvider, setEditProvider] = useState('');
  const [editModel, setEditModel] = useState('');

  // Ollama endpoint (host:port, domain or full URL — normalised by the main process)
  const [ollamaEndpoint, setOllamaEndpoint] = useState('');
  const [ollamaEndpointDirty, setOllamaEndpointDirty] = useState(false);
  const [ollamaEndpointBusy, setOllamaEndpointBusy] = useState(false);
  const [ollamaEndpointMsg, setOllamaEndpointMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Dual-Model Secondary Endpoint (auto-detects Ollama / llama.cpp / OpenAI-compatible)
  const [secondaryEndpointUrl, setSecondaryEndpointUrl] = useState('');
  const [secondaryEndpointKey, setSecondaryEndpointKey] = useState('');
  const [showSecondaryKey, setShowSecondaryKey] = useState(false);
  const [secondaryBusy, setSecondaryBusy] = useState(false);
  const [secondaryStatus, setSecondaryStatus] = useState<{ ok: boolean; text: string } | null>(null);

  // Best Fit
  const [bestFitOpen, setBestFitOpen] = useState(false);
  const [bestFitLoading, setBestFitLoading] = useState(false);
  const [bestFitApplying, setBestFitApplying] = useState(false);
  const [bestFitDevices, setBestFitDevices] = useState<BestFitDeviceProfile[]>([]);
  const [bestFitSingle, setBestFitSingle] = useState<BestFitModelFitResult[]>([]);
  const [bestFitDual, setBestFitDual] = useState<BestFitDualRecommendation[]>([]);
  const [bestFitEndpoints, setBestFitEndpoints] = useState<{ url: string; vramGB: number }[]>([
    { url: 'http://localhost:11434', vramGB: 0 },
  ]);
  const [bestFitNewEndpoint, setBestFitNewEndpoint] = useState('');
  const [bestFitMsg, setBestFitMsg] = useState('');

  // Probe
  const [probeResult, setProbeResult] = useState('');

  // KV Cache — backed by persistent settings via orchestrator store
  const kvCacheType = (storeKvCacheType || 'f16') as KvCacheType;
  const setKvCacheType = (type: KvCacheType) => setStoreKvCacheType(type);

  // KV Cache restart state
  const [flashAttention, setFlashAttention] = useState(true);
  const [restarting, setRestarting] = useState(false);
  const [restartMsg, setRestartMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // GPU Routing section
  const [gpuRoutingOpen, setGpuRoutingOpen] = useState(false);
  
  const [contextGuideOpen, setContextGuideOpen] = useState(false);
  const [gpuRestartMsg, setGpuRestartMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [gpuRestarting, setGpuRestarting] = useState(false);

  // ClaudeCode model
  const [ccModel, setCcModel] = useState('');
  const [ccSaved, setCcSaved] = useState(false);

  // llama-server presets viewer
  const [showPresets, setShowPresets] = useState(false);

  // ── Init ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    const init = async () => {
      await loadProviders();
      await loadProviderModels();
      await refreshModels();
    };
    init();
  }, [loadProviders, loadProviderModels, refreshModels]);

  useEffect(() => {
    window.electronAPI.claudeCodeGetConfig?.().then((cfg) => {
      if (cfg?.model) setCcModel(cfg.model);
    }).catch(() => {/* noop if not available */});
  }, []);

  // ── Best Fit ──────────────────────────────────────────────────────────────
  const runBestFit = useCallback(async () => {
    const endpoints = bestFitEndpoints
      .filter(e => e.url.trim())
      .map(e => e.vramGB > 0 ? { url: e.url.trim(), vramOverrideMB: e.vramGB * 1024 } : e.url.trim());
    if (endpoints.length === 0) return;
    setBestFitLoading(true);
    setBestFitMsg('');
    try {
      const res = await window.electronAPI.orchestratorBestFit(endpoints);
      if (res.success) {
        setBestFitDevices(res.devices ?? []);
        setBestFitSingle(res.singleModelFits ?? []);
        setBestFitDual(res.dualModelRecommendations ?? []);
        setBestFitMsg(
          'Scan complete: ' + (res.devices?.length ?? 0) +
          ' device(s), ' + (res.singleModelFits?.length ?? 0) + ' model fits'
        );
      } else {
        setBestFitMsg('Error: ' + (res.error ?? 'unknown'));
      }
    } catch (err: unknown) {
      setBestFitMsg('Error: ' + (err instanceof Error ? err.message : String(err)));
    }
    setBestFitLoading(false);
    setTimeout(() => setBestFitMsg(''), 6000);
  }, [bestFitEndpoints]);

  const applyBestFitSingle = useCallback(async (fit: BestFitModelFitResult) => {
    setBestFitApplying(true);
    try {
      const res = await window.electronAPI.orchestratorApplyBestFit({
        mode: 'single',
        tier1Model: fit.model,
        tier1Url: fit.deviceUrl,
        tier1Context: fit.optimalContextWindow,
      });
      setBestFitMsg(res.success
        ? 'Applied: ' + fit.model + ' on ' + fit.device
        : 'Error: ' + (res.error ?? 'unknown'));
    } catch (err: unknown) {
      setBestFitMsg('Error: ' + (err instanceof Error ? err.message : String(err)));
    }
    setBestFitApplying(false);
    setTimeout(() => setBestFitMsg(''), 4000);
  }, []);

  const applyBestFitDual = useCallback(async (rec: BestFitDualRecommendation) => {
    setBestFitApplying(true);
    try {
      const res = await window.electronAPI.orchestratorApplyBestFit({
        mode: 'dual',
        tier1Model: rec.tier1.model,
        tier1Url: rec.tier1.url,
        tier1Context: rec.tier1.contextWindow,
        tier2Model: rec.tier2.model,
        tier2Url: rec.tier2.url,
        tier2Context: rec.tier2.contextWindow,
      });
      setBestFitMsg(res.success
        ? 'Applied dual: T1=' + rec.tier1.model + ', T2=' + rec.tier2.model
        : 'Error: ' + (res.error ?? 'unknown'));
    } catch (err: unknown) {
      setBestFitMsg('Error: ' + (err instanceof Error ? err.message : String(err)));
    }
    setBestFitApplying(false);
    setTimeout(() => setBestFitMsg(''), 4000);
  }, []);

  // ── Probe ────────────────────────────────────────────────────────────────
  const probeModel = async () => {
    if (defaultProvider !== 'ollama') return;
    setProbeResult('Probing...');
    try {
      const ollamaUrl = (providers.find(p => p.id === 'ollama')?.baseUrl) ?? undefined;
      const r = await window.electronAPI.ollamaShow(defaultModel, ollamaUrl);
      if (r.success && r.modelInfo) {
        const info = r.modelInfo;
        setModelSupportsTools(info.supportsTools);

        // Auto-configure settings from model capabilities
        if (info.supportsTools) {
          setLocalModelMode(false);
        } else {
          setLocalModelMode(true);
        }
        if (info.recommendedTemperature !== undefined) {
          setTemperature(info.recommendedTemperature);
          window.electronAPI.orchestratorSetTemperatureOverride(info.recommendedTemperature);
        }
        if (info.recommendedMaxTokens !== undefined) {
          setMaxTokens(info.recommendedMaxTokens);
          window.electronAPI.orchestratorSetMaxTokensOverride(info.recommendedMaxTokens);
        }
        if (info.recommendedContextBudget !== undefined) {
          setContextBudget(Math.min(info.recommendedContextBudget, 32000));
        }

        const lines = [
          `Model: ${defaultModel}`,
          `Family: ${info.family}${info.families?.length ? ' (' + info.families.join(', ') + ')' : ''} · Params: ${info.parameterSize}`,
          `Quantization: ${info.quantization}`,
          `Context Window: ${info.contextLength ? (info.contextLength / 1024).toFixed(0) + 'k tokens' : 'unknown'}`,
          `Tool Calling: ${info.supportsTools ? '✓ Supported — native JSON tool use' : '✗ Not supported — text fallback mode'}${info.toolDetectionSource ? ' [' + info.toolDetectionSource + ']' : ''}`,
          `Thinking: ${info.supportsThinking ? '✓ Supported' : '✗ Not detected'}`,
          '',
          '── Auto-configured ──',
          `Temperature: ${info.recommendedTemperature ?? '?'}`,
          `Max Tokens: ${info.recommendedMaxTokens ?? '?'}`,
          `Context Budget: ${info.recommendedContextBudget ? Math.min(info.recommendedContextBudget, 32000) : '?'}`,
          info.supportsTools ? '✓ Full orchestrator mode' : '⚠ Local Model Mode enabled (text fallback)',
        ].filter(Boolean).join('\n');

        setProbeResult(lines);
      } else {
        setProbeResult('Probe failed: ' + (r.error ?? 'model not found or Ollama offline'));
      }
    } catch (err: unknown) {
      setProbeResult('Error: ' + (err instanceof Error ? err.message : String(err)));
    }
    setTimeout(() => setProbeResult(''), 20000);
  };

  // ── ClaudeCode model save ────────────────────────────────────────────────
  const saveCcModel = async () => {
    try {
      await window.electronAPI.claudeCodeSetConfig?.({ model: ccModel.trim() || undefined });
      setCcSaved(true);
      setTimeout(() => setCcSaved(false), 2000);
    } catch (_e: unknown) { void _e; }
  };

  // ── Ollama endpoint ───────────────────────────────────────────────────────
  const savedOllamaEndpoint = providers.find(p => p.id === 'ollama')?.baseUrl ?? '';

  // Show the saved endpoint until the user starts typing their own.
  useEffect(() => {
    if (!ollamaEndpointDirty) setOllamaEndpoint(savedOllamaEndpoint);
  }, [savedOllamaEndpoint, ollamaEndpointDirty]);

  const describeOllamaCheck = (check: { running: boolean; models?: string[]; error?: string }, url: string) =>
    check.running
      ? { ok: true, text: `Connected to ${url} — ${check.models?.length ?? 0} model(s)` }
      : { ok: false, text: `Cannot reach ${url}${check.error ? ` (${check.error})` : ''}` };

  const testOllamaEndpoint = async () => {
    const typed = ollamaEndpoint.trim();
    setOllamaEndpointBusy(true);
    setOllamaEndpointMsg(null);
    try {
      const check = await window.electronAPI.checkOllama(typed || undefined);
      setOllamaEndpointMsg(describeOllamaCheck(check, check.url ?? (typed || 'the default endpoint')));
    } catch (err: unknown) {
      setOllamaEndpointMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setOllamaEndpointBusy(false);
    }
  };

  const applyOllamaEndpoint = async () => {
    setOllamaEndpointBusy(true);
    setOllamaEndpointMsg(null);
    try {
      // Saves the endpoint, enables Ollama and re-discovers its models.
      const result = await window.electronAPI.orchestratorConfigureProvider('ollama', {
        enabled: true,
        baseUrl: ollamaEndpoint.trim(),
      });
      if (!result.success) {
        setOllamaEndpointMsg({ ok: false, text: result.error ?? 'Failed to save endpoint' });
        return;
      }
      const url = result.baseUrl ?? ollamaEndpoint.trim();
      setOllamaEndpoint(url);
      setOllamaEndpointDirty(false);
      await loadProviders();
      await loadProviderModels();

      const check = await window.electronAPI.checkOllama(url);
      const { setOllamaStatus, setAvailableModels } = useAIStore.getState();
      setOllamaStatus(check.running ? 'connected' : 'disconnected');
      if (check.running) setAvailableModels('ollama', check.models ?? []);
      setOllamaEndpointMsg(
        check.running
          ? describeOllamaCheck(check, url)
          : { ok: false, text: `Saved ${url}, but it is not reachable${check.error ? ` (${check.error})` : ''}` },
      );
    } catch (err: unknown) {
      setOllamaEndpointMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setOllamaEndpointBusy(false);
    }
  };

  // ── Derived ───────────────────────────────────────────────────────────────
  const defaultProviderModels = providerModels.filter(m => m.provider === defaultProvider);
  const configuredProviders   = providers.filter(p => p.isConfigured);
  // Show ALL known providers in the dropdown, not just configured ones
  const allProviders = providers.length > 0 ? providers : [
    { id: 'ollama', displayName: 'Ollama (Local)', isConfigured: false },
    { id: 'anthropic', displayName: 'Anthropic (Claude)', isConfigured: false },
    { id: 'openai', displayName: 'OpenAI', isConfigured: false },
    { id: 'google', displayName: 'Google (Gemini)', isConfigured: false },
    { id: 'openrouter', displayName: 'OpenRouter', isConfigured: false },
    { id: 'llamacpp', displayName: 'llama.cpp (Local)', isConfigured: false },
  ];

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="h-full flex flex-col bg-mantle">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 bg-mantle flex-shrink-0">
        <span className="text-mauve" style={{ filter: 'drop-shadow(0 0 4px rgba(203,166,247,0.5))' }}>🎛️</span>
        <span className="font-semibold text-sm text-text">Models</span>
        <button
          onClick={() => refreshModels()}
          className="btn-secondary text-xs px-2 py-0.5 ml-auto hover:border-surface2 transition-colors"
        >
          🔄 Refresh
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4">

        {/* ── 0. Ollama Endpoint ──────────────────────────────────────────── */}
        <div className="panel p-3 space-y-2 hover:border-surface2 transition-colors">
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Ollama Endpoint</h3>
          <div className="flex items-center gap-2">
            <input
              value={ollamaEndpoint}
              onChange={e => { setOllamaEndpoint(e.target.value); setOllamaEndpointDirty(true); setOllamaEndpointMsg(null); }}
              onKeyDown={e => { if (e.key === 'Enter' && !ollamaEndpointBusy) void applyOllamaEndpoint(); }}
              placeholder="127.0.0.1:11434"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-label="Ollama endpoint"
              className="input text-xs py-0.5 flex-1 font-mono"
            />
            <button
              onClick={() => void testOllamaEndpoint()}
              disabled={ollamaEndpointBusy}
              className="btn-secondary text-xs px-2 py-0.5 disabled:opacity-50"
              title="Check this endpoint without saving it"
            >
              Test
            </button>
            <button
              onClick={() => void applyOllamaEndpoint()}
              disabled={ollamaEndpointBusy}
              className="btn-secondary text-xs px-2 py-0.5 disabled:opacity-50"
              title="Save this endpoint and reload its models"
            >
              {ollamaEndpointBusy ? '…' : 'Apply'}
            </button>
          </div>
          {ollamaEndpointMsg && (
            <div className={`text-[10px] ${ollamaEndpointMsg.ok ? 'text-green' : 'text-red'}`}>
              {ollamaEndpointMsg.text}
            </div>
          )}
          <div className="text-[10px] text-subtext0">
            IP, host:port, domain or full URL — e.g. <span className="font-mono">127.0.0.1:11434</span>,{' '}
            <span className="font-mono">0.0.0.0:11434</span>, <span className="font-mono">ollama.lan</span>,{' '}
            <span className="font-mono">https://ollama.example.com</span>. No scheme means http, no port means 11434. Leave empty for the default.
          </div>
        </div>

        {/* ── 1. Default Provider / Model ─────────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Default Provider</h3>
          <div className="flex items-center gap-2">
            <select
              value={defaultProvider}
              onChange={async (e) => {
                const pid = e.target.value;
                await refreshModels();
                await loadProviderModels();
                const freshModels = useOrchestratorStore.getState().providerModels.filter(m => m.provider === pid);
                setDefaultProv(pid, freshModels[0]?.id ?? '');
              }}
              className="input text-xs py-0.5 flex-1"
            >
              {allProviders.map(p => (
                <option key={p.id} value={p.id}>{p.displayName}{!p.isConfigured ? ' (not configured)' : ''}</option>
              ))}
            </select>
            <select
              value={defaultModel}
              onChange={e => setDefaultProv(defaultProvider, e.target.value)}
              className="input text-xs py-0.5 flex-1"
            >
              {defaultProviderModels.map(m => (
                <option key={m.id} value={m.id}>{m.displayName || m.id}</option>
              ))}
            </select>
          </div>
          <div className="text-[10px] text-subtext0">
            All agents without a specific override will use this provider/model.
          </div>
        </div>

        {/* ── 2. Local Model Mode ─────────────────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Local Model Mode</h3>
          <p className="text-[10px] text-subtext0">
            Optimizes for local models: compact prompts, text-based tool calling, smaller context.
            Auto-enabled when using Ollama.
          </p>
          <label className="flex items-center justify-between cursor-pointer">
            <span className="text-xs text-subtext0">Enable Local Model Mode</span>
            <input type="checkbox" checked={orchLocalModelMode}
              onChange={e => {
                setLocalModelMode(e.target.checked);
                setOrchLocalModelMode(e.target.checked);
              }} />
          </label>
          <label className="flex items-center justify-between">
            <span className="text-xs text-subtext0 flex items-center gap-1">
              Context Budget (tokens)
              <button
                onClick={() => setContextGuideOpen(!contextGuideOpen)}
                className="text-yellow hover:text-yellow/80 text-[10px] cursor-pointer"
                title="Context Window Guide"
              >
                ❓
              </button>
            </span>
            <div className="flex items-center gap-2">
              <input type="range" min={4000} max={128000} step={4000} value={orchMaxContextBudget}
                onChange={e => {
                  const val = parseInt(e.target.value);
                  setContextBudget(val * 4);
                  setMaxContextBudget(val);
                }} className="w-24" />
              <span className="text-xs text-text w-14">{(orchMaxContextBudget / 1000).toFixed(0)}k</span>
            </div>
          </label>
          <p className="text-[10px] text-overlay0 italic">Affects both AI Chat and Orchestrator agents</p>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Compaction Mode</span>
              <div className="inline-flex rounded border border-surface1 overflow-hidden" role="group" aria-label="Compaction mode">
                {(
                  [
                    { id: 'deterministic', label: 'Harness', title: 'Deterministic pruning & observation masking only (zero LLM calls)' },
                    { id: 'hybrid', label: 'Hybrid', title: 'Deterministic masking first + automatic LLM summarization fallback (default)' },
                    { id: 'model', label: 'Model', title: 'Model self-compacts via compact_context tool (90% overflow safety guard)' },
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
                      className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                        active
                          ? 'bg-mauve/20 text-mauve'
                          : 'bg-surface0 text-overlay0 hover:text-text'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <p className="text-[10px] text-overlay0 italic">
              {compactionMode === 'deterministic'
                ? 'Harness only — deterministic pruning/masking with no LLM summary calls.'
                : compactionMode === 'model'
                  ? 'Model self-compaction — agent calls compact_context when ready (90% safety guard).'
                  : 'Hybrid (default) — deterministic masking first, LLM summarization fallback at ~60%.'}
            </p>
          </div>
          <label className="flex items-center justify-between">
            <span className="text-xs text-subtext0">Temperature</span>
            <div className="flex items-center gap-2">
              <input type="range" min={0} max={1} step={0.05} value={temperature}
                onChange={e => { const v = parseFloat(e.target.value); setTemperature(v); window.electronAPI.orchestratorSetTemperatureOverride(v); }} className="w-20" />
              <span className="text-xs text-text w-8">{temperature.toFixed(2)}</span>
            </div>
          </label>
          <label className="flex items-center justify-between">
            <span className="text-xs text-subtext0">Max Tokens</span>
            <NumberInput value={maxTokens} onChange={v => { setMaxTokens(v); window.electronAPI.orchestratorSetMaxTokensOverride(v); }}
              className="input text-xs py-0.5 w-24" min={256} max={32000} />
          </label>
          {defaultProvider === 'ollama' && (
            <div className="space-y-1.5">
              <button onClick={probeModel} className="btn-secondary text-xs w-full">
                🔍 Probe Model Capabilities
              </button>
              {probeResult && (
                <div className="text-xs text-subtext0 bg-surface0 rounded p-2 whitespace-pre-line leading-relaxed">{probeResult}</div>
              )}
            </div>
          )}
        </div>

        {/* ── 3. Best Fit Hardware Optimizer ──────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <button
            onClick={() => setBestFitOpen(!bestFitOpen)}
            className="flex items-center justify-between w-full text-left"
          >
            <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Best Fit Hardware Optimizer</h3>
            <span className="text-xs text-subtext0">{bestFitOpen ? '▲' : '▼'}</span>
          </button>

          {bestFitOpen && (
            <div className="space-y-3">
              <p className="text-[10px] text-subtext0">
                Scans Ollama endpoints, detects GPUs, and recommends optimal model configurations.
              </p>

              {/* Endpoint management */}
              <div className="space-y-1.5">
                <span className="text-[10px] text-subtext0 block">Device Endpoints</span>
                {bestFitEndpoints.map((ep, idx) => (
                  <div key={idx} className="flex items-center gap-1">
                    <input
                      value={ep.url}
                      onChange={(e) => {
                        const updated = [...bestFitEndpoints];
                        updated[idx] = { ...ep, url: e.target.value };
                        setBestFitEndpoints(updated);
                      }}
                      className="input text-xs flex-1"
                      placeholder="http://host:11434"
                    />
                    <input
                      type="number"
                      value={ep.vramGB || ''}
                      onChange={(e) => {
                        const updated = [...bestFitEndpoints];
                        updated[idx] = { ...ep, vramGB: parseFloat(e.target.value) || 0 };
                        setBestFitEndpoints(updated);
                      }}
                      className="input text-xs w-16 text-center"
                      placeholder="VRAM"
                      title="GPU VRAM in GB (0 = auto-detect)"
                      min={0} max={192}
                    />
                    <span className="text-[10px] text-subtext0 w-5">GB</span>
                    {bestFitEndpoints.length > 1 && (
                      <button
                        onClick={() => setBestFitEndpoints(bestFitEndpoints.filter((_, i) => i !== idx))}
                        className="text-xs text-red hover:text-red/80 px-1"
                      >✕</button>
                    )}
                  </div>
                ))}
                <div className="flex items-center gap-1">
                  <input
                    value={bestFitNewEndpoint}
                    onChange={e => setBestFitNewEndpoint(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && bestFitNewEndpoint.trim()) {
                        setBestFitEndpoints([...bestFitEndpoints, { url: bestFitNewEndpoint.trim(), vramGB: 0 }]);
                        setBestFitNewEndpoint('');
                      }
                    }}
                    className="input text-xs flex-1"
                    placeholder="Add endpoint..."
                  />
                  <button
                    onClick={() => {
                      if (bestFitNewEndpoint.trim()) {
                        setBestFitEndpoints([...bestFitEndpoints, { url: bestFitNewEndpoint.trim(), vramGB: 0 }]);
                        setBestFitNewEndpoint('');
                      }
                    }}
                    className="btn-secondary text-xs px-2 py-0.5"
                  >+ Add</button>
                </div>
                <p className="text-[9px] text-overlay0">Set VRAM (GB) for remote endpoints. 0 = auto-detect (local) or default 24GB (remote).</p>
              </div>

              <button
                onClick={runBestFit}
                disabled={bestFitLoading}
                className="btn-primary text-xs w-full"
              >
                {bestFitLoading ? '⏳ Scanning...' : '🔍 Scan Hardware & Models'}
              </button>

              {bestFitMsg && (
                <div className={'text-xs rounded px-2 py-1 ' +
                  (bestFitMsg.startsWith('Error') ? 'text-red bg-red/10' : 'text-green bg-green/10')}>
                  {bestFitMsg}
                </div>
              )}

              {/* Detected devices */}
              {bestFitDevices.length > 0 && (
                <div className="space-y-2">
                  <span className="text-[10px] font-medium text-text block">Detected Devices</span>
                  {bestFitDevices.map((dev, idx) => (
                    <div key={idx} className="bg-surface0 rounded p-2 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-text">{dev.name}</span>
                        <span className="text-[10px] text-subtext0">{dev.url}</span>
                      </div>
                      {dev.gpus.map((gpu, gIdx) => (
                        <div key={gIdx} className="flex items-center gap-2">
                          <span className="text-[10px] text-subtext0 w-24 truncate">{gpu.name}</span>
                          <div className="flex-1 h-2 bg-mantle rounded-full overflow-hidden">
                            <div
                              className="h-full bg-gradient-to-r from-green to-yellow"
                              style={{ width: Math.round(((gpu.vramTotalMB - gpu.vramFreeMB) / Math.max(gpu.vramTotalMB, 1)) * 100) + '%' }}
                            />
                          </div>
                          <span className="text-[10px] text-text">
                            {Math.round(gpu.vramFreeMB / 1024 * 10) / 10}/{Math.round(gpu.vramTotalMB / 1024 * 10) / 10} GB
                          </span>
                        </div>
                      ))}
                      <span className="text-[10px] text-subtext0">
                        {dev.availableModels.length} models
                        {dev.loadedModels.length > 0 ? ', ' + dev.loadedModels.length + ' loaded' : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Single model fits */}
              {bestFitSingle.length > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[10px] font-medium text-text block">Single Model Fits</span>
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {bestFitSingle.slice(0, 20).map((fit, idx) => (
                      <div key={idx} className="flex items-center gap-2 bg-surface0 rounded px-2 py-1">
                        <span className={'w-2 h-2 rounded-full flex-shrink-0 ' + fitColor(fit)} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-text truncate">{fit.model}</span>
                            <span className="text-[10px] text-subtext0 flex-shrink-0 ml-1">{fit.device}</span>
                          </div>
                          <div className="text-[10px] text-subtext0">
                            {Math.round(fit.vramRequired / 1024 * 10) / 10} GB
                            {fit.fits ? ' | ctx ' + (fit.optimalContextWindow / 1024) + 'k | headroom ' + Math.round(fit.headroomMB / 1024 * 10) / 10 + ' GB' : ' | DOES NOT FIT'}
                          </div>
                        </div>
                        {fit.fits && (
                          <button
                            onClick={() => applyBestFitSingle(fit)}
                            disabled={bestFitApplying}
                            className="btn-secondary text-[10px] px-1.5 py-0.5 flex-shrink-0"
                          >Apply</button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Dual model recommendations */}
              {bestFitDual.length > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[10px] font-medium text-text block">Dual-Model Recommendations</span>
                  {bestFitDual.slice(0, 5).map((rec, idx) => (
                    <div key={idx} className="bg-surface0 rounded p-2 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-mauve">#{idx + 1} (score: {rec.score.toFixed(1)})</span>
                        <button
                          onClick={() => applyBestFitDual(rec)}
                          disabled={bestFitApplying}
                          className="btn-primary text-[10px] px-2 py-0.5"
                        >Apply Dual</button>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="bg-mantle rounded px-2 py-1">
                          <span className="text-[10px] text-green block">T1 (Heavy)</span>
                          <span className="text-xs text-text truncate block">{rec.tier1.model}</span>
                          <span className="text-[10px] text-subtext0">{rec.tier1.device} | ctx {rec.tier1.contextWindow / 1024}k</span>
                        </div>
                        <div className="bg-mantle rounded px-2 py-1">
                          <span className="text-[10px] text-blue block">T2 (Fast)</span>
                          <span className="text-xs text-text truncate block">{rec.tier2.model}</span>
                          <span className="text-[10px] text-subtext0">{rec.tier2.device} | ctx {rec.tier2.contextWindow / 1024}k</span>
                        </div>
                      </div>
                      <span className="text-[10px] text-surface2 block">{rec.reasoning}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── 3.5. GPU Model Routing ──────────────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <button
            className="flex items-center justify-between w-full text-left"
            onClick={() => setGpuRoutingOpen(!gpuRoutingOpen)}
          >
            <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">GPU Model Routing</h3>
            <span className="text-xs text-subtext0">{gpuRoutingOpen ? '\u25B2' : '\u25BC'}</span>
          </button>

          {gpuRoutingOpen && (() => {
            const activeLocalEndpoints =
              providers.find((p) => p.id === 'local_endpoint')?.localEndpoints?.filter((e) => e.enabled) ?? [];
            const encodeTierValue = (provider: string, model: string): string => {
              if (!model) return '';
              const matched = provider
                ? providerModels.find((m) => m.id === model && m.provider === provider)
                : providerModels.find((m) => m.id === model);
              const resolvedProv = matched?.provider || provider;
              return resolvedProv ? `${resolvedProv}::${model}` : model;
            };
            const decodeTierValue = (raw: string): { provider?: string; model: string } => {
              if (!raw) return { provider: undefined, model: '' };
              const sep = raw.indexOf('::');
              if (sep > 0) {
                return { provider: raw.slice(0, sep), model: raw.slice(sep + 2) };
              }
              return { provider: undefined, model: raw };
            };
            const renderTierOptions = () =>
              Object.entries(
                providerModels.reduce<Record<string, typeof providerModels>>((acc, m) => {
                  const groupLabel =
                    m.provider === 'local_endpoint' && m.metadata?.endpointName
                      ? `Local Endpoint · ${m.metadata.endpointName}`
                      : m.provider;
                  (acc[groupLabel] ??= []).push(m);
                  return acc;
                }, {}),
              ).map(([group, models]) => (
                <optgroup key={group} label={group}>
                  {models.map((m) => (
                    <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
                      {m.displayName || m.id}
                    </option>
                  ))}
                </optgroup>
              ));
            const tier1Val = encodeTierValue(tierProvider1, tierModel1);
            const tier2Val = encodeTierValue(tierProvider2, tierModel2);

            return (
            <div className="space-y-4">
              <p className="text-[10px] text-subtext0">
                Route different model tiers across multiple local devices, separate GPUs, or two models simultaneously on a single GPU.
                {detectedGpuCount > 0 && (
                  <span className="ml-1 text-green font-medium">Detected: {detectedGpuCount} GPU{detectedGpuCount > 1 ? 's' : ''}</span>
                )}
                {activeLocalEndpoints.length > 0 && (
                  <span className="ml-1.5 text-mauve font-medium">
                    · +{activeLocalEndpoints.length} local endpoint{activeLocalEndpoints.length === 1 ? '' : 's'}
                  </span>
                )}
              </p>

              {/* ── Dual-GPU / Multi-Device Mode ───────────────────────────── */}
              <div className={`rounded border p-3 space-y-2 ${dualModelEnabled ? 'border-mauve/40 bg-mauve/5' : 'border-surface1 bg-surface0/30'}`}>
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={dualModelEnabled}
                    onChange={() => {
                      const next = !dualModelEnabled;
                      setDualModelEnabled(next);
                      // Disabling dual-model also disables single-GPU parallel (it depends on tier routing)
                      if (!next && singleGpuParallelEnabled) setSingleGpuParallelEnabled(false);
                    }}
                    className="accent-mauve"
                  />
                  <span className="text-xs font-semibold text-text">Dual Model Tier Routing (Multi-Device / Dual-GPU)</span>
                </label>
                <p className="text-[10px] text-subtext0 pl-5">
                  Routes Planning &amp; Review (Tier 1) and Building &amp; Execution (Tier 2) across Pi, delegated sub-agents, and Legacy.
                  When Tier 1 and Tier 2 reside on different local endpoints (e.g. primary <span className="font-mono">llama-server</span> + a second device in Settings → Providers → Local Endpoints), both run concurrently with zero VRAM swap.
                  On a single GPU sharing one endpoint, enable Single-GPU Parallel below.
                </p>
                {dualModelEnabled && (
                  <div className="pl-5 space-y-2.5">
                    {/* Inline Secondary Endpoint (auto-detects Ollama / llama.cpp / OpenAI-compat) */}
                    <div className="rounded border border-surface1 bg-mantle/60 p-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold text-subtext1 uppercase tracking-wide">
                          Secondary Endpoint (Device 2 / Extra Server — auto-detected)
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowSecondaryKey((v) => !v)}
                          className="text-[10px] text-subtext0 hover:text-text"
                        >
                          {showSecondaryKey ? 'Hide API Key' : '+ API Key'}
                        </button>
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Paste any second server URL (even the same provider type on another GPU/machine) — Vibe automatically detects{' '}
                        <span className="font-mono text-text">llama.cpp</span>, <span className="font-mono text-text">Ollama</span>, or OpenAI-compatible and discovers its models for Tier 1 / Tier 2.
                      </p>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={secondaryEndpointUrl}
                          onChange={(e) => {
                            setSecondaryEndpointUrl(e.target.value);
                            if (secondaryStatus) setSecondaryStatus(null);
                          }}
                          placeholder={
                            activeLocalEndpoints[0]?.baseUrl
                              ? `Add another URL (active: ${activeLocalEndpoints[0].baseUrl})`
                              : 'http://192.168.1.50:9931 or http://192.168.1.50:11434'
                          }
                          spellCheck={false}
                          className="input text-xs py-1 flex-1 font-mono"
                        />
                        <button
                          type="button"
                          disabled={secondaryBusy || !secondaryEndpointUrl.trim()}
                          onClick={async () => {
                            const trimmed = secondaryEndpointUrl.trim();
                            if (!trimmed) return;
                            setSecondaryBusy(true);
                            setSecondaryStatus(null);
                            try {
                              const existingInfos =
                                providers.find((p) => p.id === 'local_endpoint')?.localEndpoints ?? [];
                              const existingMatch = existingInfos.find(
                                (ep) => ep.baseUrl.replace(/\/+$/, '') === trimmed.replace(/\/+$/, ''),
                              );
                              const existingIds = new Set(existingInfos.map((ep) => ep.id));
                              let epId = existingMatch?.id ?? 'secondary';
                              if (!existingMatch && existingIds.has(epId)) {
                                let n = 2;
                                while (existingIds.has(`secondary-${n}`)) n++;
                                epId = `secondary-${n}`;
                              }
                              const epName =
                                existingMatch?.name ??
                                (epId === 'secondary' ? 'Secondary Endpoint' : `Secondary ${epId.replace('secondary-', '')}`);

                              const probe = await window.electronAPI.orchestratorTestLocalEndpoint({
                                id: epId,
                                name: epName,
                                baseUrl: trimmed,
                                ...(secondaryEndpointKey.trim() ? { apiKey: secondaryEndpointKey.trim() } : {}),
                                enabled: true,
                              });
                              if (!probe.success || !probe.online || !probe.detectedProtocol) {
                                setSecondaryStatus({
                                  ok: false,
                                  text: probe.error || 'Could not reach secondary endpoint.',
                                });
                                return;
                              }

                              const nextList = [
                                ...existingInfos
                                  .filter((ep) => ep.id !== epId)
                                  .map((ep) => ({
                                    id: ep.id,
                                    name: ep.name,
                                    protocol: ep.protocol,
                                    baseUrl: ep.baseUrl,
                                    enabled: ep.enabled,
                                    contextSize: ep.contextSize,
                                  })),
                                {
                                  id: epId,
                                  name: epName,
                                  protocol: probe.detectedProtocol,
                                  baseUrl: probe.normalizedUrl || trimmed,
                                  ...(secondaryEndpointKey.trim() ? { apiKey: secondaryEndpointKey.trim() } : {}),
                                  enabled: true,
                                  contextSize: existingMatch?.contextSize ?? 32768,
                                },
                              ];

                              const saveRes = await window.electronAPI.orchestratorConfigureProvider(
                                'local_endpoint',
                                { enabled: true, localEndpoints: nextList },
                              );
                              if (!saveRes.success) {
                                setSecondaryStatus({
                                  ok: false,
                                  text: saveRes.error || 'Failed to save secondary endpoint.',
                                });
                                return;
                              }

                              await loadProviders();
                              await refreshModels();

                              const firstModel = probe.models?.[0];
                              if (firstModel && !tierModel2) {
                                await setDualModelConfig({
                                  tier1Model: tierModel1,
                                  tier1Provider: tierProvider1 || undefined,
                                  tier2Model: firstModel.id,
                                  tier2Provider: 'local_endpoint',
                                });
                              }

                              setSecondaryEndpointUrl('');
                              setSecondaryEndpointKey('');
                              setSecondaryStatus({
                                ok: true,
                                text: `Connected (${probe.detectedBackendLabel || probe.detectedProtocol} · ${probe.latencyMs ?? 0}ms · ${probe.models?.length ?? 0} model${(probe.models?.length ?? 0) === 1 ? '' : 's'})`,
                              });
                            } catch (err: unknown) {
                              setSecondaryStatus({
                                ok: false,
                                text: err instanceof Error ? err.message : String(err),
                              });
                            } finally {
                              setSecondaryBusy(false);
                            }
                          }}
                          className="btn-primary text-xs px-2.5 py-1 shrink-0 disabled:opacity-40"
                        >
                          {secondaryBusy ? 'Detecting…' : 'Detect & Connect'}
                        </button>
                      </div>
                      {showSecondaryKey && (
                        <input
                          type="password"
                          value={secondaryEndpointKey}
                          onChange={(e) => setSecondaryEndpointKey(e.target.value)}
                          placeholder="Optional Bearer API key for secondary endpoint"
                          className="input text-xs py-1 w-full font-mono"
                        />
                      )}
                      {activeLocalEndpoints.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {activeLocalEndpoints.map((ep) => (
                            <span
                              key={ep.id}
                              className="text-[10px] font-mono bg-surface0 border border-surface1 px-1.5 py-0.5 rounded text-subtext1"
                            >
                              {ep.name}: {ep.baseUrl} ({ep.protocol === 'ollama' ? 'Ollama' : 'llama.cpp/OAI'})
                            </span>
                          ))}
                        </div>
                      )}
                      {secondaryStatus && (
                        <p className={`text-[10px] ${secondaryStatus.ok ? 'text-green' : 'text-red'}`}>
                          {secondaryStatus.text}
                        </p>
                      )}
                    </div>

                    <div>
                      <label className="text-[10px] text-subtext0 block mb-0.5">Tier 1 — Planning &amp; Review (Primary / Device 1)</label>
                      <select
                        value={tier1Val}
                        onChange={(e) => {
                          const next = decodeTierValue(e.target.value);
                          setDualModelConfig({
                            tier1Model: next.model,
                            tier1Provider: next.provider,
                            tier2Model: tierModel2,
                            tier2Provider: tierProvider2 || undefined,
                          });
                        }}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="">Auto (best available)</option>
                        {renderTierOptions()}
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-subtext0 block mb-0.5">Tier 2 — Building &amp; Execution (Secondary / Device 2)</label>
                      <select
                        value={tier2Val}
                        onChange={(e) => {
                          const next = decodeTierValue(e.target.value);
                          setDualModelConfig({
                            tier1Model: tierModel1,
                            tier1Provider: tierProvider1 || undefined,
                            tier2Model: next.model,
                            tier2Provider: next.provider,
                          });
                        }}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="">Auto (best available)</option>
                        {renderTierOptions()}
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* ── Single-GPU Parallel Mode ───────────────────────────────── */}
              <div className={`rounded border p-3 space-y-2 ${singleGpuParallelEnabled ? 'border-green/40 bg-green/5' : 'border-surface1 bg-surface0/30'}`}>
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={singleGpuParallelEnabled}
                    onChange={() => {
                      const next = !singleGpuParallelEnabled;
                      setSingleGpuParallelEnabled(next);
                      // Single-GPU parallel needs tier routing enabled to actually route models
                      if (next && !dualModelEnabled) setDualModelEnabled(true);
                      if (next && ollamaMaxLoadedModels < 2) setOllamaMaxLoadedModels(2);
                    }}
                    className="accent-green"
                  />
                  <span className="text-xs font-semibold text-text">Single-GPU Parallel Mode</span>
                </label>
                <p className="text-[10px] text-subtext0 pl-5">
                  Loads two models on ONE GPU (KV-cache quantization + OLLAMA_MAX_LOADED_MODELS=2) — VRAM-dependent; on 24 GB only viable for small enough model pairs.
                  Not needed when Tier 1 and Tier 2 live on separate local endpoints.
                </p>
                {singleGpuParallelEnabled && (
                  <div className="pl-5 space-y-3">
                    <div>
                      <label className="text-[10px] text-subtext0 block mb-0.5">Primary Model (Planning &amp; Review)</label>
                      <select
                        value={tier1Val}
                        onChange={(e) => {
                          const next = decodeTierValue(e.target.value);
                          setDualModelConfig({
                            tier1Model: next.model,
                            tier1Provider: next.provider,
                            tier2Model: tierModel2,
                            tier2Provider: tierProvider2 || undefined,
                          });
                        }}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="">Auto (best available)</option>
                        {renderTierOptions()}
                      </select>
                    </div>
                    <div>
                      <label className="text-[10px] text-subtext0 block mb-0.5">Secondary Model (Building &amp; Execution)</label>
                      <select
                        value={tier2Val}
                        onChange={(e) => {
                          const next = decodeTierValue(e.target.value);
                          setDualModelConfig({
                            tier1Model: tierModel1,
                            tier1Provider: tierProvider1 || undefined,
                            tier2Model: next.model,
                            tier2Provider: next.provider,
                          });
                        }}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="">Auto (best available)</option>
                        {renderTierOptions()}
                      </select>
                    </div>

                    {/* Required Server Config */}
                    <div className="border-t border-surface1 pt-2 space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide">Required Server Config</div>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-subtext0">KV Cache Type</span>
                        <select
                          value={kvCacheType}
                          onChange={(e) => {
                            setKvCacheType(e.target.value as KvCacheType);
                            setGpuRestartMsg(null);
                          }}
                          className="input text-xs py-0.5 w-24"
                        >
                          <option value="f16">f16 (default)</option>
                          <option value="q8_0">q8_0 (~50% save)</option>
                          <option value="q4_0">q4_0 (~75% save)</option>
                        </select>
                      </div>
                      <label className="flex items-center gap-1.5 cursor-pointer select-none">
                        <input type="checkbox" checked={flashAttention} onChange={e => setFlashAttention(e.target.checked)} className="accent-green" />
                        <span className="text-[10px] text-text">Flash Attention (required for KV cache quant)</span>
                      </label>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-subtext0">Max Loaded Models</span>
                        <NumberInput
                          value={ollamaMaxLoadedModels}
                          onChange={val => { if (val >= 1 && val <= 4) setOllamaMaxLoadedModels(val); }}
                          className="input text-xs py-0.5 w-12 text-center"
                          min={1} max={4}
                        />
                      </div>
                      <div className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(
                          [
                            kvCacheType !== 'f16' ? `OLLAMA_KV_CACHE_TYPE=${kvCacheType}` : '',
                            flashAttention ? 'OLLAMA_FLASH_ATTENTION=1' : '',
                            ollamaMaxLoadedModels > 1 ? `OLLAMA_MAX_LOADED_MODELS=${ollamaMaxLoadedModels}` : '',
                            ollamaParallelSlots > 1 ? `OLLAMA_NUM_PARALLEL=${ollamaParallelSlots}` : '',
                            'ollama serve',
                          ].filter(Boolean).join(' ')
                        )}
                        title="Click to copy full restart command"
                      >
                        <p className="text-[10px] font-mono text-text break-all">
                          {[
                            kvCacheType !== 'f16' ? `OLLAMA_KV_CACHE_TYPE=${kvCacheType}` : '',
                            flashAttention ? 'OLLAMA_FLASH_ATTENTION=1' : '',
                            ollamaMaxLoadedModels > 1 ? `OLLAMA_MAX_LOADED_MODELS=${ollamaMaxLoadedModels}` : '',
                            ollamaParallelSlots > 1 ? `OLLAMA_NUM_PARALLEL=${ollamaParallelSlots}` : '',
                            'ollama serve',
                          ].filter(Boolean).join(' ')}
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy</p>
                      </div>
                      <button
                        onClick={async () => {
                          setGpuRestarting(true);
                          setGpuRestartMsg(null);
                          try {
                            const result = await window.electronAPI.ollamaRestartWithConfig({
                              kvCacheType,
                              flashAttention,
                              parallelSlots: ollamaParallelSlots ?? 1,
                              maxLoadedModels: ollamaMaxLoadedModels,
                            });
                            if (result.success) {
                              const applied = Object.entries(result.envApplied ?? {})
                                .map(([k, v]) => `${k}=${v}`)
                                .join(', ');
                              setGpuRestartMsg({ ok: true, text: 'Ollama restarted' + (applied ? ` with ${applied}` : '') });
                            } else {
                              setGpuRestartMsg({ ok: false, text: result.error ?? 'Unknown error' });
                            }
                          } catch (err: unknown) {
                            setGpuRestartMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
                          } finally {
                            setGpuRestarting(false);
                          }
                        }}
                        disabled={gpuRestarting}
                        className="btn btn-sm w-full text-[10px] flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {gpuRestarting ? (
                          <>
                            <span className="inline-block w-2.5 h-2.5 border border-current border-t-transparent rounded-full animate-spin" />
                            Restarting Ollama...
                          </>
                        ) : 'Apply & Restart Ollama'}
                      </button>
                      {gpuRestartMsg && (
                        <p className={`text-[10px] ${gpuRestartMsg.ok ? 'text-green' : 'text-red'}`}>
                          {gpuRestartMsg.text}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
            );
          })()}
        </div>

{/* ── 4. Local — Advanced ───────────────────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <button className="flex items-center justify-between w-full" onClick={() => setContextGuideOpen(!contextGuideOpen)}>
            <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Context Guide</h3>
            <span className="text-xs text-subtext0">{contextGuideOpen ? '\u25B2' : '\u25BC'}</span>
          </button>

          {contextGuideOpen && (
            <div className="bg-surface0 rounded p-2 mt-2 border border-yellow/20">
              <div className="text-[10px] font-semibold text-yellow mb-2">Context Window Sizes by Model Size</div>
              <div className="text-[10px] text-subtext0 space-y-1">
                <div className="grid grid-cols-2 gap-1">
                  <span>1B-2B:</span> <span className="text-text">4,096 tokens</span>
                  <span>3B:</span> <span className="text-text">8,192 tokens</span>
                  <span>7B-8B:</span> <span className="text-text">16,384 tokens</span>
                  <span>14B-22B:</span> <span className="text-text">32,768 tokens</span>
                  <span>35B-70B:</span> <span className="text-text">32,768 tokens</span>
                  <span>405B:</span> <span className="text-text">128,000 tokens</span>
                </div>
                <p className="text-[10px] text-overlay0 mt-2 italic">
                  These are default max context windows. Actual usable context depends on VRAM.
                  Smaller models lose quality at high context ratios — stay below 8K for 3B models.
                </p>
                <div className="text-[10px] text-yellow mt-2 font-medium">VRAM Estimates:</div>
                <div className="text-[10px] text-subtext0">
                  <div>7B @ 16K: ~4GB VRAM (f16)</div>
                  <div>7B @ 32K: ~8GB VRAM (f16)</div>
                  <div>14B @ 32K: ~12GB VRAM (Q4_K)</div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ── llama-server Presets ────────────────────────────────────────── */}
        <div className="panel p-3 space-y-2 hover:border-surface2 transition-colors">
          <button
            className="flex items-center justify-between w-full"
            onClick={() => setShowPresets(true)}
          >
            <div className="flex items-center gap-2">
              <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">llama-server Presets</h3>
              <span className="text-[9px] bg-sky/20 text-sky px-1.5 rounded">Optimized Commands</span>
            </div>
            <span className="text-xs text-sky hover:text-sky/80">📖 View</span>
          </button>
          <p className="text-[10px] text-subtext0">
            Optimized startup commands for coding, agentic, reasoning, and general use cases.
          </p>
        </div>

        {/* llama-server Presets Modal */}
        {showPresets && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
            <div className="bg-base border border-surface2 rounded-lg w-[700px] h-[600px] max-w-[90vw] max-h-[90vh] overflow-hidden shadow-xl">
              <LlamaServerPresets onClose={() => setShowPresets(false)} />
            </div>
          </div>
        )}

        {/* ── 5. At-a-Glance Agent Matrix ─────────────────────────────────── */}
        <div className="panel p-3 space-y-2 hover:border-surface2 transition-colors">
          <div className="flex items-center justify-between">
            <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">Agent Model Matrix</h3>
            <span className="text-[10px] text-subtext0">{agents.length} agents</span>
          </div>
          <p className="text-[10px] text-surface2 italic">
            Compact overview of every agent's current model. Click ✎ to override.
          </p>

          {/* Classic Chat AI */}
          <div className="bg-surface0/60 rounded px-2 py-1.5 border border-surface1/40">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-subtext0 w-20 truncate font-medium">Classic Chat</span>
                <span className={'text-[10px] font-mono ' + (PROVIDER_COLORS[aiProvider] ?? 'text-subtext0')}>
                  {aiProvider}
                </span>
                <span className="text-[10px] text-subtext0 truncate max-w-[90px]">{aiModel}</span>
              </div>
              <span className="text-[9px] bg-teal/20 text-teal px-1.5 rounded">AIPanel</span>
            </div>
          </div>

          {/* ClaudeCode */}
          <div className="bg-surface0/60 rounded px-2 py-1.5 border border-surface1/40">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-subtext0 w-20 truncate font-medium">ClaudeCode</span>
                <span className="text-[10px] text-subtext0 truncate max-w-[120px]">
                  {ccModel || '(auto / not set)'}
                </span>
              </div>
              <span className="text-[9px] bg-peach/20 text-peach px-1.5 rounded">CLI</span>
            </div>
          </div>

          {/* Orchestrator agents */}
          {agents.map((agent) => {
            const assignment = modelAssignments.find(a => a.agentId === agent.id);
            const override   = agentModelOverrides[agent.id];
            const isEditing  = editingAgent === agent.id;

            return (
              <div key={agent.id} className="bg-mantle rounded px-2 py-1.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[10px] text-text w-20 truncate font-medium">{agent.name}</span>
                    <span className={'text-[10px] font-mono ' + (PROVIDER_COLORS[assignment?.provider ?? defaultProvider] ?? 'text-subtext0')}>
                      {assignment?.provider ?? defaultProvider}
                    </span>
                    <span className="text-[10px] text-text truncate max-w-[90px] font-medium">
                      {assignment?.modelName ?? defaultModel}
                    </span>
                    {override && (
                      <span className="text-[9px] bg-mauve/20 text-mauve px-1 rounded flex-shrink-0">override</span>
                    )}
                  </div>
                  <button
                    onClick={() => {
                      if (isEditing) {
                        setEditingAgent(null);
                      } else {
                        setEditingAgent(agent.id);
                        setEditProvider(assignment?.provider ?? defaultProvider);
                        setEditModel(assignment?.modelName ?? defaultModel);
                      }
                    }}
                    className="text-[10px] text-subtext0 hover:text-text flex-shrink-0"
                  >
                    {isEditing ? '✕' : '✎'}
                  </button>
                </div>

                {isEditing && (
                  <div className="mt-1.5 space-y-1">
                    <div className="flex items-center gap-1">
                      <select
                        value={editProvider}
                        onChange={(e) => {
                          setEditProvider(e.target.value);
                          const models = providerModels.filter(m => m.provider === e.target.value);
                          setEditModel(models[0]?.id ?? '');
                        }}
                        className="input text-xs py-0.5 w-1/3 flex-shrink-0"
                      >
                        {configuredProviders.map(p => (
                          <option key={p.id} value={p.id}>{p.displayName}</option>
                        ))}
                      </select>
                      <select
                        value={editModel}
                        onChange={e => setEditModel(e.target.value)}
                        className="input text-xs py-0.5 flex-1 min-w-0"
                      >
                        {providerModels.filter(m => m.provider === editProvider).map(m => (
                          <option key={m.id} value={m.id}>{m.displayName || m.id}</option>
                        ))}
                      </select>
                    </div>
                    <div className="flex gap-1">
                      <button
                        onClick={() => { setAgentOverride(agent.id, editProvider, editModel); setEditingAgent(null); }}
                        className="btn-primary text-[10px] px-3 py-1 flex-1"
                      >Save</button>
                      <button
                        onClick={() => { removeAgentOverride(agent.id); setEditingAgent(null); }}
                        className="btn-secondary text-[10px] px-2 py-0.5"
                      >Reset</button>
                    </div>
                    {/* Thinking budget */}
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className="text-[10px] text-subtext0 w-14 flex-shrink-0">
                        🧠 {(agentThinkingOverrides[agent.id] ?? 0) === 0 ? 'auto' : ((agentThinkingOverrides[agent.id] ?? 0) / 1000).toFixed(0) + 'k'}
                      </span>
                      <input type="range" min={0} max={32000} step={1000}
                        value={agentThinkingOverrides[agent.id] ?? 0}
                        onChange={e => setThinkingOverride(agent.id, Number(e.target.value)).catch(() => {})}
                        className="flex-1 h-1 accent-mauve" title="Thinking budget (0=auto)" />
                    </div>
                    {/* Timeout */}
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-subtext0 w-14 flex-shrink-0">
                        ⏱ {(agentTimeoutOverrides[agent.id] ?? 0) === 0 ? 'none' : Math.round((agentTimeoutOverrides[agent.id] ?? 0) / 60000) + 'm'}
                      </span>
                      <input type="range" min={0} max={1800000} step={60000}
                        value={agentTimeoutOverrides[agent.id] ?? 0}
                        onChange={e => setTimeoutOverride(agent.id, Number(e.target.value))}
                        className="flex-1 h-1 accent-teal" title="Hard-stop timeout (0=none)" />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* ── 6. ClaudeCode Direct Model ───────────────────────────────────── */}
        <div className="panel p-3 space-y-3 hover:border-surface2 transition-colors">
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">ClaudeCode Direct</h3>
          <p className="text-[10px] text-subtext0">
            Passes <code className="font-mono text-text bg-surface0 px-1 rounded">--model</code> to the
            {' '}claude CLI. Leave blank to let Claude Code choose automatically.
          </p>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={ccModel}
              onChange={e => setCcModel(e.target.value)}
              placeholder="e.g. claude-sonnet-4-6 (blank = auto)"
              className="input text-xs flex-1"
            />
            <button
              onClick={saveCcModel}
              className={'btn-secondary text-xs px-2 py-0.5' + (ccSaved ? ' text-green' : '')}
            >
              {ccSaved ? '✓ Saved' : 'Save'}
            </button>
          </div>
          <div className="text-[10px] text-subtext0 space-y-0.5">
            <p className="font-semibold text-text">Available models (current as of 2025):</p>
            {[
              'claude-opus-4-6',
              'claude-sonnet-4-6',
              'claude-haiku-4-5',
              'claude-opus-4-5',
              'claude-sonnet-4-5',
            ].map(m => (
              <button
                key={m}
                onClick={() => setCcModel(m)}
                className={'text-[10px] font-mono block w-full text-left px-1 py-0.5 rounded hover:bg-surface0 ' +
                  (ccModel === m ? 'text-peach bg-surface0' : 'text-subtext0')}
              >
                {m}
              </button>
            ))}
          </div>
        </div>

      </div>
    </div>
  );
};

export default ModelsPanel;
