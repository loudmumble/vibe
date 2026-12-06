import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type {
  ModelProbeResultData,
  DualModelRecommendationData,
  ProbeProgressData,
  ProbeCapabilityScoresData,
} from '../../types/electron';

// ─── Types ────────────────────────────────────────────────────────────────────

interface BenchmarkCategory {
  id: string;
  label: string;
}

interface BenchmarkMetrics {
  ttftMs: number;
  totalLatencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
}

interface BenchmarkTaskResult {
  taskId: string;
  category: string;
  modelId: string;
  provider: string;
  response: string;
  score: number;
  maxScore: number;
  scoreDetails: Record<string, unknown>;
  metrics: BenchmarkMetrics;
  error?: string;
}

interface BenchmarkModelResult {
  modelId: string;
  provider: string;
  displayName: string;
  isLocal: boolean;
  overallScore: number;
  categoryScores: Record<string, number>;
  avgTtftMs: number;
  avgTokensPerSecond: number;
  totalLatencyMs: number;
  estimatedTotalCostUsd: number | null;
  taskResults: BenchmarkTaskResult[];
  completedAt: string;
}

interface BenchmarkRun {
  id: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  modelResults: BenchmarkModelResult[];
  error?: string;
}

interface BenchmarkProgress {
  runId: string;
  status: string;
  currentModel: string;
  currentTask: string;
  completedTasks: number;
  totalTasks: number;
  completedModels: number;
  totalModels: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const CATEGORIES: BenchmarkCategory[] = [
  { id: 'code_generation', label: 'Code Gen' },
  { id: 'bug_fixing', label: 'Bug Fix' },
  { id: 'tool_use', label: 'Tool Use' },
  { id: 'instruction_following', label: 'Instruct' },
  { id: 'code_explanation', label: 'Explain' },
  { id: 'security_reasoning', label: 'Security' },
];

const MODEL_COLORS = [
  '#cba6f7',
  '#f5c2e7',
  '#89b4fa',
  '#a6e3a1',
  '#fab387',
  '#f38ba8',
];

type ViewMode = 'accuracy' | 'speed' | 'value';

type SortKey = 'displayName' | 'overallScore' | 'avgTtftMs' | 'avgTokensPerSecond' | 'estimatedTotalCostUsd' | string;

interface SortState {
  key: SortKey;
  dir: 'asc' | 'desc';
}

// ─── Utility Functions ────────────────────────────────────────────────────────

function computeAdjustedScore(result: BenchmarkModelResult, mode: ViewMode): number {
  if (mode === 'accuracy') {
    return result.overallScore;
  }
  if (mode === 'speed') {
    return result.overallScore * (1 / Math.log(result.avgTtftMs + 2));
  }
  return result.overallScore / (result.estimatedTotalCostUsd || 0.001);
}

function formatMs(ms: number): string {
  if (ms < 1000) return ms.toFixed(0) + 'ms';
  return (ms / 1000).toFixed(2) + 's';
}

function formatCost(result: BenchmarkModelResult): string {
  if (result.isLocal) return 'Free';
  if (result.estimatedTotalCostUsd === null) return '\u2014';
  return '$' + result.estimatedTotalCostUsd.toFixed(4);
}

function formatEfficiency(result: BenchmarkModelResult): string {
  if (result.isLocal) return '\u221e';
  if (!result.estimatedTotalCostUsd) return '\u221e';
  return (result.overallScore / result.estimatedTotalCostUsd).toFixed(1);
}

function scoreColor(score: number): string {
  if (score >= 0.8) return 'text-green';
  if (score >= 0.5) return 'text-yellow';
  return 'text-red';
}

function ttftColor(ms: number): string {
  if (ms < 500) return 'text-green';
  if (ms <= 2000) return 'text-yellow';
  return 'text-red';
}

function formatElapsed(startedAt: string): string {
  const elapsed = Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000);
  const m = Math.floor(elapsed / 60);
  const s = elapsed % 60;
  return (m > 0 ? m + 'm ' : '') + s + 's';
}

// ─── Radar Chart ──────────────────────────────────────────────────────────────

interface RadarChartProps {
  models: BenchmarkModelResult[];
  mode: ViewMode;
}

function RadarChart({ models, mode }: RadarChartProps) {
  const size = 280;
  const cx = size / 2;
  const cy = size / 2;
  const r = 100;
  const n = CATEGORIES.length;
  const rings = [0.25, 0.5, 0.75, 1.0];

  function polarPoint(catIdx: number, pct: number): [number, number] {
    const angle = (Math.PI * 2 * catIdx) / n - Math.PI / 2;
    return [cx + pct * r * Math.cos(angle), cy + pct * r * Math.sin(angle)];
  }

  function ringPath(pct: number): string {
    return CATEGORIES.map((_, i) => {
      const [x, y] = polarPoint(i, pct);
      return (i === 0 ? 'M' : 'L') + ' ' + x.toFixed(2) + ' ' + y.toFixed(2);
    }).join(' ') + ' Z';
  }

  function modelPolygon(result: BenchmarkModelResult): string {
    return CATEGORIES.map((cat, i) => {
      let val = (result.categoryScores[cat.id] ?? 0);
      if (mode === 'speed') {
        val = val * (1 / Math.log(result.avgTtftMs + 2));
        val = Math.min(1, val);
      } else if (mode === 'value') {
        const eff = result.isLocal ? 1 : val / (result.estimatedTotalCostUsd || 0.001);
        val = Math.min(1, eff / 10);
      }
      const [x, y] = polarPoint(i, Math.min(1, Math.max(0, val)));
      return (i === 0 ? 'M' : 'L') + ' ' + x.toFixed(2) + ' ' + y.toFixed(2);
    }).join(' ') + ' Z';
  }

  return (
    <svg width={size} height={size} viewBox={'0 0 ' + size + ' ' + size} className="overflow-visible">
      {rings.map((pct) => (
        <path
          key={pct}
          d={ringPath(pct)}
          fill="none"
          stroke="#45475a"
          strokeWidth="1"
          strokeDasharray={pct === 1.0 ? undefined : '3,3'}
        />
      ))}
      {CATEGORIES.map((_, i) => {
        const [x, y] = polarPoint(i, 1);
        return (
          <line
            key={i}
            x1={cx}
            y1={cy}
            x2={x.toFixed(2)}
            y2={y.toFixed(2)}
            stroke="#45475a"
            strokeWidth="1"
          />
        );
      })}
      {rings.map((pct) => {
        const [x, y] = polarPoint(0, pct);
        return (
          <text
            key={'label-' + pct}
            x={(x + 4).toFixed(2)}
            y={(y - 2).toFixed(2)}
            fontSize="8"
            fill="#585b70"
            fontFamily="'JetBrains Mono', monospace"
          >
            {Math.round(pct * 100) + '%'}
          </text>
        );
      })}
      {CATEGORIES.map((cat, i) => {
        const [x, y] = polarPoint(i, 1.22);
        const anchor = x < cx - 4 ? 'end' : x > cx + 4 ? 'start' : 'middle';
        return (
          <text
            key={cat.id}
            x={x.toFixed(2)}
            y={(y + 4).toFixed(2)}
            fontSize="10"
            fill="#a6adc8"
            textAnchor={anchor}
            fontFamily="'JetBrains Mono', monospace"
          >
            {cat.label}
          </text>
        );
      })}
      {models.map((result, mi) => {
        const color = MODEL_COLORS[mi % MODEL_COLORS.length];
        return (
          <path
            key={result.modelId + '-' + result.provider}
            d={modelPolygon(result)}
            fill={color}
            fillOpacity="0.15"
            stroke={color}
            strokeWidth="2"
            strokeLinejoin="round"
          />
        );
      })}
      {models.map((result, mi) => {
        const color = MODEL_COLORS[mi % MODEL_COLORS.length];
        return CATEGORIES.map((cat, i) => {
          let val = (result.categoryScores[cat.id] ?? 0);
          if (mode === 'speed') {
            val = Math.min(1, val * (1 / Math.log(result.avgTtftMs + 2)));
          } else if (mode === 'value') {
            const eff = result.isLocal ? 1 : val / (result.estimatedTotalCostUsd || 0.001);
            val = Math.min(1, eff / 10);
          }
          const [x, y] = polarPoint(i, Math.min(1, Math.max(0, val)));
          return (
            <circle
              key={result.modelId + '-' + cat.id}
              cx={x.toFixed(2)}
              cy={y.toFixed(2)}
              r="3"
              fill={color}
              stroke="#1e1e2e"
              strokeWidth="1"
            />
          );
        });
      })}
    </svg>
  );
}

// ─── Progress Bar ─────────────────────────────────────────────────────────────

interface ProgressBarProps {
  value: number;
  max: number;
  color?: string;
}

function ProgressBar({ value, max, color = '#cba6f7' }: ProgressBarProps) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className="relative h-2 bg-surface0 rounded-full overflow-hidden border border-surface1">
      <div
        className="absolute left-0 top-0 h-full rounded-full transition-all duration-500"
        style={{ width: pct + '%', backgroundColor: color }}
      />
    </div>
  );
}

// ─── Score Cell ───────────────────────────────────────────────────────────────

interface ScoreCellProps {
  score: number;
  isBest: boolean;
}

function ScoreCell({ score, isBest }: ScoreCellProps) {
  const pct = (score * 100).toFixed(1) + '%';
  const colorCls = scoreColor(score);
  return (
    <td
      className={'px-2 py-2 text-center text-xs font-mono ' + colorCls}
      style={isBest ? { textShadow: '0 0 8px currentColor' } : undefined}
    >
      {pct}
    </td>
  );
}

// ─── Probe Dimension Labels ───────────────────────────────────────────────────

const PROBE_DIMENSIONS: Array<{ key: keyof ProbeCapabilityScoresData; label: string }> = [
  { key: 'tool_calling', label: 'Tool Call' },
  { key: 'reasoning', label: 'Reasoning' },
  { key: 'code_generation', label: 'Code Gen' },
  { key: 'instruction_following', label: 'Instruct' },
  { key: 'context_retention', label: 'Context' },
  { key: 'planning', label: 'Planning' },
  { key: 'speed', label: 'Speed' },
];

const PROBE_BAR_COLORS: Record<string, string> = {
  tool_calling: '#89b4fa',
  reasoning: '#cba6f7',
  code_generation: '#a6e3a1',
  instruction_following: '#fab387',
  context_retention: '#f5c2e7',
  planning: '#f38ba8',
  speed: '#94e2d5',
};

function probeScoreColor(score: number): string {
  if (score >= 0.8) return 'text-green';
  if (score >= 0.5) return 'text-yellow';
  return 'text-red';
}

// ─── Deep Probe Section ───────────────────────────────────────────────────────

function DeepProbeSection() {
  const [expanded, setExpanded] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeProgress, setProbeProgress] = useState<ProbeProgressData | null>(null);
  const [probeResults, setProbeResults] = useState<ModelProbeResultData[]>([]);
  const [dualRecs, setDualRecs] = useState<DualModelRecommendationData[]>([]);
  const [roleAssignments, setRoleAssignments] = useState<Record<string, { modelId: string; providerId: string; score: number }>>({});
  const [applyStatus, setApplyStatus] = useState('');
  const [roleFitnessAgent, setRoleFitnessAgent] = useState('build');
  const [availableModels, setAvailableModels] = useState<Array<{ providerId: string; modelId: string; displayName: string }>>([]);
  const [selectedModelKeys, setSelectedModelKeys] = useState<Set<string>>(new Set());

  useEffect(() => {
    window.electronAPI.orchestratorModels?.().then((res: { success: boolean; models?: Array<{ provider: string; id: string; displayName?: string }> }) => {
      if (res.success && res.models) {
        setAvailableModels(res.models.map(m => ({ providerId: m.provider, modelId: m.id, displayName: m.displayName || m.id })));
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    const unsubscribe = window.electronAPI.onProbeProgress((progress: ProbeProgressData) => {
      setProbeProgress(progress);
      if (progress.phase === 'complete') {
        setProbing(false);
      }
    });
    return unsubscribe;
  }, []);

  const handleProbe = useCallback(async (probeSelected: boolean) => {
    setProbing(true);
    setProbeProgress(null);
    setApplyStatus('');
    try {
      const filter = probeSelected && selectedModelKeys.size > 0
        ? Array.from(selectedModelKeys).map(k => {
            const [providerId, modelId] = k.split('::', 2);
            return { providerId, modelId };
          })
        : undefined;
      const res = await window.electronAPI.orchestratorProbeCapabilities(filter);
      if (res.success && res.models) {
        setProbeResults(res.models);
        setDualRecs(res.dualModelRecommendations ?? []);
        setRoleAssignments(res.roleAssignments ?? {});
      }
    } catch (err: unknown) {
      console.error('Probe failed:', err);
    } finally {
      setProbing(false);
    }
  }, [selectedModelKeys]);

  const handleApply = useCallback(async () => {
    try {
      const res = await window.electronAPI.orchestratorApplyProbeAssignments();
      if (res.success) {
        setApplyStatus('Assignments applied successfully');
        if (res.assignments) setRoleAssignments(res.assignments);
        if (res.dualModel) setDualRecs(res.dualModel);
      } else {
        setApplyStatus('Failed: ' + (res.error ?? 'Unknown error'));
      }
    } catch (err: unknown) {
      setApplyStatus('Failed: ' + (err instanceof Error ? err.message : 'Unknown error'));
    }
    setTimeout(() => setApplyStatus(''), 5000);
  }, []);

  const agentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of probeResults) {
      for (const fit of r.roleFitness) {
        ids.add(fit.agentId);
      }
    }
    return Array.from(ids).sort();
  }, [probeResults]);

  const roleFitnessForAgent = useMemo(() => {
    if (!roleFitnessAgent || probeResults.length === 0) return [];
    return probeResults
      .map((r) => {
        const fit = r.roleFitness.find((f) => f.agentId === roleFitnessAgent);
        return { model: r, fit };
      })
      .filter((x) => x.fit !== undefined)
      .sort((a, b) => (a.fit?.rank ?? 999) - (b.fit?.rank ?? 999));
  }, [probeResults, roleFitnessAgent]);

  const probePct = probeProgress && probeProgress.total > 0
    ? Math.round((probeProgress.current / probeProgress.total) * 100)
    : 0;

  return (
    <div className="border-t border-surface1">
      <button
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-surface0 transition-colors text-left"
      >
        <div className="flex items-center gap-2">
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#a6adc8"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.15s' }}
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span className="text-subtext0 text-xs font-medium uppercase tracking-widest">Deep Model Probe</span>
        </div>
        <span className="text-xs text-mauve">
          {probeResults.length > 0 ? probeResults.length + ' models probed' : 'not run'}
        </span>
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-4">

          {availableModels.length > 0 && (
            <div className="bg-surface0 rounded-lg p-2.5 border border-surface1">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[10px] text-subtext0 uppercase font-bold tracking-wider">Select Models to Probe</span>
                <div className="flex gap-1.5">
                  <button onClick={() => setSelectedModelKeys(new Set(availableModels.map(m => m.providerId + '::' + m.modelId)))} className="text-[9px] text-mauve hover:underline">All</button>
                  <button onClick={() => setSelectedModelKeys(new Set())} className="text-[9px] text-subtext0 hover:underline">None</button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                {availableModels.map(m => {
                  const key = m.providerId + '::' + m.modelId;
                  const selected = selectedModelKeys.has(key);
                  return (
                    <button
                      key={key}
                      onClick={() => setSelectedModelKeys(prev => {
                        const next = new Set(prev);
                        if (next.has(key)) next.delete(key); else next.add(key);
                        return next;
                      })}
                      className={`text-[10px] px-2 py-0.5 rounded border transition-colors ${selected ? 'bg-mauve/20 border-mauve/40 text-mauve' : 'bg-base border-surface1 text-subtext0 hover:border-surface2'}`}
                    >
                      {m.displayName}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex items-center gap-3 flex-wrap">
            <button
              onClick={() => handleProbe(false)}
              disabled={probing}
              className="btn-primary flex items-center gap-1.5 text-xs"
            >
              {probing ? (
                <>
                  <div className="w-3 h-3 rounded-full border-2 border-base border-t-mauve animate-spin" />
                  Probing...
                </>
              ) : (
                '🔬 Probe All Models'
              )}
            </button>

            {selectedModelKeys.size > 0 && (
              <button
                onClick={() => handleProbe(true)}
                disabled={probing}
                className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1"
              >
                🎯 Probe Selected ({selectedModelKeys.size})
              </button>
            )}

            {probeResults.length > 0 && (
              <button
                onClick={handleApply}
                className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1"
              >
                Apply Recommendations
              </button>
            )}

            {applyStatus && (
              <span className="text-xs text-green">{applyStatus}</span>
            )}
          </div>

          {/* Progress */}
          {probing && probeProgress && (
            <div className="p-3 bg-mantle rounded-lg border border-surface1">
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <div className="w-2 h-2 rounded-full bg-mauve animate-pulse" />
                  <span className="text-xs text-mauve font-medium">
                    {probeProgress.modelName || 'Starting...'}
                  </span>
                </div>
                <span className="text-xs text-subtext0 font-mono">{probePct + '%'}</span>
              </div>
              <ProgressBar value={probeProgress.current} max={probeProgress.total} />
              {probeProgress.dimension && (
                <div className="text-xs text-subtext0 mt-1.5">
                  {'Testing: ' + probeProgress.dimension}
                </div>
              )}
            </div>
          )}

          {/* Capability Scores Table */}
          {probeResults.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-2">
                Capability Scores
              </div>
              <div className="bg-mantle rounded-xl border border-surface1 overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-surface1">
                      <th className="text-left px-3 py-2 text-subtext0 font-medium">Model</th>
                      {PROBE_DIMENSIONS.map((d) => (
                        <th key={d.key} className="px-2 py-2 text-subtext0 font-medium text-center whitespace-nowrap">
                          {d.label}
                        </th>
                      ))}
                      <th className="px-2 py-2 text-subtext0 font-medium text-center">Tier</th>
                      <th className="px-2 py-2 text-subtext0 font-medium text-center">Best Role</th>
                    </tr>
                  </thead>
                  <tbody>
                    {probeResults.map((result) => (
                      <tr key={result.providerId + '::' + result.modelId} className="border-b border-surface1 hover:bg-surface0 transition-colors">
                        <td className="px-3 py-2">
                          <div className="text-text font-medium whitespace-nowrap">{result.displayName}</div>
                          <div className="text-subtext0 text-xs">{result.providerId}</div>
                        </td>
                        {PROBE_DIMENSIONS.map((d) => {
                          const val = result.capabilities[d.key];
                          const pct = Math.round(val * 100);
                          return (
                            <td key={d.key} className="px-2 py-2">
                              <div className="flex items-center gap-1.5">
                                <div className="flex-1 h-2 bg-surface0 rounded-full overflow-hidden min-w-12">
                                  <div
                                    className="h-full rounded-full transition-all duration-300"
                                    style={{
                                      width: pct + '%',
                                      backgroundColor: PROBE_BAR_COLORS[d.key] ?? '#cba6f7',
                                    }}
                                  />
                                </div>
                                <span className={'font-mono text-xs w-8 text-right ' + probeScoreColor(val)}>
                                  {pct + '%'}
                                </span>
                              </div>
                            </td>
                          );
                        })}
                        <td className="px-2 py-2 text-center">
                          <span className={'inline-block px-1.5 py-0.5 rounded text-xs font-medium ' + (result.recommendedTier === 1 ? 'bg-mauve/15 text-mauve' : 'bg-blue/15 text-blue')}>
                            {'T' + result.recommendedTier}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-center">
                          <span className="text-xs text-text font-medium">{result.bestRole}</span>
                          <div className={'text-xs font-mono ' + probeScoreColor(result.bestRoleScore)}>
                            {(result.bestRoleScore * 100).toFixed(0) + '%'}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Role Fitness */}
          {probeResults.length > 0 && agentIds.length > 0 && (
            <div>
              <div className="flex items-center gap-3 mb-2">
                <span className="text-xs font-semibold text-subtext0 uppercase tracking-widest">
                  Role Fitness
                </span>
                <select
                  value={roleFitnessAgent}
                  onChange={(e) => setRoleFitnessAgent(e.target.value)}
                  className="input text-xs py-0.5 px-2"
                >
                  {agentIds.map((id) => (
                    <option key={id} value={id}>{id}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                {roleFitnessForAgent.map(({ model, fit }) => {
                  if (!fit) return null;
                  const assigned = roleAssignments[roleFitnessAgent];
                  const isAssigned = assigned?.modelId === model.modelId && assigned?.providerId === model.providerId;
                  return (
                    <div
                      key={model.providerId + '::' + model.modelId}
                      className={'flex items-center gap-3 p-2 rounded-lg border transition-colors ' +
                        (isAssigned ? 'bg-green/5 border-green/30' : 'bg-mantle border-surface1')}
                    >
                      <span className="text-xs font-mono text-subtext0 w-6 text-right shrink-0">
                        {'#' + fit.rank}
                      </span>
                      <div className="flex-1 min-w-0">
                        <span className="text-xs text-text font-medium truncate block">{model.displayName}</span>
                      </div>
                      <span className={'inline-block px-1.5 py-0.5 rounded text-xs font-medium ' + (fit.tier === 1 ? 'bg-mauve/15 text-mauve' : 'bg-blue/15 text-blue')}>
                        {'T' + fit.tier}
                      </span>
                      <span className={'text-xs font-mono w-12 text-right ' + probeScoreColor(fit.score)}>
                        {(fit.score * 100).toFixed(1) + '%'}
                      </span>
                      {isAssigned && (
                        <span className="text-green text-xs shrink-0">assigned</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Dual Model Recommendations */}
          {dualRecs.length > 0 && (
            <div>
              <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-2">
                Dual-Model Pairings (Top 3)
              </div>
              <div className="space-y-2">
                {dualRecs.slice(0, 3).map((rec, idx) => (
                  <div
                    key={idx}
                    className="p-3 bg-mantle rounded-lg border border-surface1"
                  >
                    <div className="flex items-center gap-3 mb-2 flex-wrap">
                      <div className="flex items-center gap-1.5">
                        <span className="inline-block px-1.5 py-0.5 rounded text-xs font-medium bg-mauve/15 text-mauve">T1</span>
                        <span className="text-xs text-text font-medium">{rec.tier1Model}</span>
                        <span className="text-xs text-subtext0">({rec.tier1Provider})</span>
                      </div>
                      <span className="text-subtext0 text-xs">+</span>
                      <div className="flex items-center gap-1.5">
                        <span className="inline-block px-1.5 py-0.5 rounded text-xs font-medium bg-blue/15 text-blue">T2</span>
                        <span className="text-xs text-text font-medium">{rec.tier2Model}</span>
                        <span className="text-xs text-subtext0">({rec.tier2Provider})</span>
                      </div>
                      <span className={'ml-auto text-xs font-mono font-bold ' + probeScoreColor(rec.compatibilityScore)}>
                        {(rec.compatibilityScore * 100).toFixed(0) + '%'}
                      </span>
                    </div>
                    <div className="text-xs text-subtext0 leading-relaxed">{rec.reasoning}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

const BenchmarkPanel: React.FC = () => {
  const { providerModels, providers, isBenchmarking, benchmarkProgress, activeBenchmarkRun, benchmarkRuns, loadBenchmarkHistory, loadLatestBenchmark } = useOrchestratorStore();

  const [viewMode, setViewMode] = useState<ViewMode>('accuracy');
  const [selectionOpen, setSelectionOpen] = useState(true);
  const [selectedModelKeys, setSelectedModelKeys] = useState<Set<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<SortState>({ key: 'overallScore', dir: 'desc' });

  // Derive isRunning / progress / history from store — no duplicate IPC listeners
  const isRunning = isBenchmarking;
  const progress = benchmarkProgress as BenchmarkProgress | null;
  const history = benchmarkRuns as BenchmarkRun[];
  // currentRun: selected history entry takes precedence; fall back to store's active run
  const [selectedHistoryId, setSelectedHistoryId] = useState<string>('');
  const selectedHistoryRun = useMemo(
    () => (selectedHistoryId ? (history.find(r => r.id === selectedHistoryId) ?? null) : null) as BenchmarkRun | null,
    [history, selectedHistoryId],
  );
  const currentRun: BenchmarkRun | null = selectedHistoryRun ?? (activeBenchmarkRun as BenchmarkRun | null);
  const [customTasks, setCustomTasks] = useState<Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }>>([]);
  const [showCustomTasks, setShowCustomTasks] = useState(false);
  const [exportStatus, setExportStatus] = useState('');
  const [warmupEnabled, setWarmupEnabled] = useState(true);
  const [useVibePreamble, setUseCgxPreamble] = useState(true);
  const [coldStartMode, setColdStartMode] = useState(false);
  // runStartedAt: derive from store's active run when benchmarking, track locally for accuracy
  const [runStartedAt, setRunStartedAt] = useState<string | null>(null);
  const [elapsedDisplay, setElapsedDisplay] = useState('0s');

  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // On mount, trigger store to load history + latest run
  useEffect(() => {
    void loadBenchmarkHistory();
    void loadLatestBenchmark();
  }, [loadBenchmarkHistory, loadLatestBenchmark]);

  // Sync runStartedAt from the store's active run whenever benchmarking state changes
  useEffect(() => {
    if (isBenchmarking && activeBenchmarkRun) {
      setRunStartedAt(activeBenchmarkRun.startedAt);
    } else {
      setRunStartedAt(null);
    }
  }, [isBenchmarking, activeBenchmarkRun]);

  useEffect(() => {
    if (isRunning && runStartedAt) {
      elapsedTimerRef.current = setInterval(() => {
        setElapsedDisplay(formatElapsed(runStartedAt));
      }, 1000);
    } else {
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current);
        elapsedTimerRef.current = null;
      }
    }
    return () => {
      if (elapsedTimerRef.current) {
        clearInterval(elapsedTimerRef.current);
      }
    };
  }, [isRunning, runStartedAt]);

  const groupedModels = useMemo(() => {
    const groups: Record<string, typeof providerModels> = {};
    for (const m of providerModels) {
      if (!groups[m.provider]) groups[m.provider] = [];
      groups[m.provider].push(m);
    }
    return groups;
  }, [providerModels]);

  const providerMap = useMemo(() => {
    const map: Record<string, typeof providers[0]> = {};
    for (const p of providers) {
      map[p.id] = p;
    }
    return map;
  }, [providers]);

  function modelKey(provider: string, id: string): string {
    return provider + '::' + id;
  }

  const toggleModel = useCallback((provider: string, id: string) => {
    setSelectedModelKeys(prev => {
      const next = new Set(prev);
      const k = modelKey(provider, id);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedModelKeys(new Set(providerModels.map(m => modelKey(m.provider, m.id))));
  }, [providerModels]);

  const deselectAll = useCallback(() => {
    setSelectedModelKeys(new Set());
  }, []);

  const handleRun = useCallback(async () => {
    if (selectedModelKeys.size === 0) return;
    const modelIds = Array.from(selectedModelKeys).map(k => {
      const [provider, model] = k.split('::');
      return { provider, model };
    });
    try {
      const validTasks = customTasks.filter(t => t.prompt.trim());
      const effectiveWarmup = coldStartMode ? false : warmupEnabled;
      const res = await window.electronAPI.orchestratorBenchmarkRun(modelIds, {
        warmup: effectiveWarmup,
        useVibePreamble,
        customTasks: validTasks.length > 0 ? validTasks : undefined,
      });
      if (res.success) {
        setRunStartedAt(new Date().toISOString());
        setSelectedHistoryId('');
      }
    } catch (loadErr: unknown) {
      console.error('Failed to load benchmark results:', loadErr);
    }
  }, [selectedModelKeys, customTasks, warmupEnabled, useVibePreamble, coldStartMode]);

  const handleAbort = useCallback(async () => {
    try {
      await window.electronAPI.orchestratorBenchmarkAbort();
    } catch (loadErr: unknown) {
      console.error('Failed to load benchmark results:', loadErr);
    }
  }, []);

  const handleHistoryChange = useCallback((runId: string) => {
    setSelectedHistoryId(runId);
  }, []);

  const handleDeleteRun = useCallback(async (runId: string) => {
    try {
      const { deleteBenchmarkRun } = useOrchestratorStore.getState();
      const ok = await deleteBenchmarkRun(runId);
      if (ok && selectedHistoryId === runId) {
        setSelectedHistoryId('');
      }
    } catch (loadErr: unknown) {
      console.error('Failed to delete benchmark run:', loadErr);
    }
  }, [selectedHistoryId]);

  const addCustomTask = useCallback(() => {
    setCustomTasks(prev => [...prev, { prompt: '', expectedKeywords: [] }]);
  }, []);

  const removeCustomTask = useCallback((idx: number) => {
    setCustomTasks(prev => prev.filter((_, i) => i !== idx));
  }, []);

  const updateCustomTask = useCallback((idx: number, field: string, value: string) => {
    setCustomTasks(prev => prev.map((t, i) => {
      if (i !== idx) return t;
      if (field === 'prompt') return { ...t, prompt: value };
      if (field === 'category') return { ...t, category: value || undefined };
      if (field === 'name') return { ...t, name: value || undefined };
      if (field === 'keywords') return { ...t, expectedKeywords: value ? value.split(',').map(k => k.trim()).filter(Boolean) : undefined };
      return t;
    }));
  }, []);

  const handleGenerateSelfplay = useCallback(async () => {
    try {
      const res = await window.electronAPI.orchestratorBenchmarkGenerateSelfplay({});
      if (res.success) {
        setExportStatus('Self-play tasks generated and queued');
      } else {
        setExportStatus('Failed: ' + (res.error ?? 'Unknown error'));
      }
    } catch (err: unknown) {
      setExportStatus('Failed: ' + (err instanceof Error ? err.message : 'Unknown error'));
    }
    setTimeout(() => setExportStatus(''), 5000);
  }, []);

  const handleExportTraining = useCallback(async () => {
    if (!currentRun) return;
    try {
      const res = await window.electronAPI.orchestratorBenchmarkExportTraining(currentRun.id);
      if (res.success) {
        const saveRes = await window.electronAPI.saveFileDialog({
          title: 'Export Training Data',
          defaultPath: `benchmark-training-${Date.now()}.jsonl`,
          filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
        });
        if (!saveRes.canceled && saveRes.filePath && res.jsonl) {
          await window.electronAPI.writeFile(saveRes.filePath, res.jsonl);
          setExportStatus(`\u2705 Exported ${res.rowCount} training rows to ${saveRes.filePath}`);
        }
      } else {
        setExportStatus(`\u274C ${res.error ?? 'Export failed'}`);
      }
    } catch (err: unknown) {
      setExportStatus(`\u274C ${err instanceof Error ? err.message : 'Export failed'}`);
    }
    setTimeout(() => setExportStatus(''), 5000);
  }, [currentRun]);

  const handleExportMojodojo = useCallback(async () => {
    if (!currentRun) return;
    try {
      const res = await window.electronAPI.orchestratorBenchmarkExportMojodojo(currentRun.id);
      if (res.success) {
        setExportStatus(`\u2705 ${res.message ?? 'Sent to mojodojo'}`);
      } else {
        setExportStatus(`\u274C ${res.error ?? 'Failed to send to mojodojo'}`);
      }
    } catch (err: unknown) {
      setExportStatus(`\u274C ${err instanceof Error ? err.message : 'Export failed'}`);
    }
    setTimeout(() => setExportStatus(''), 5000);
  }, [currentRun]);

  const handleSort = useCallback((key: SortKey) => {
    setSort(prev => ({
      key,
      dir: prev.key === key ? (prev.dir === 'asc' ? 'desc' : 'asc') : 'desc',
    }));
  }, []);

  const sortedResults = useMemo((): BenchmarkModelResult[] => {
    if (!currentRun) return [];
    const results = [...currentRun.modelResults];
    results.sort((a, b) => {
      let av = 0;
      let bv = 0;
      const k = sort.key;
      if (k === 'displayName') {
        return sort.dir === 'asc'
          ? a.displayName.localeCompare(b.displayName)
          : b.displayName.localeCompare(a.displayName);
      }
      if (k === 'overallScore') {
        av = computeAdjustedScore(a, viewMode);
        bv = computeAdjustedScore(b, viewMode);
      } else if (k === 'avgTtftMs') {
        av = a.avgTtftMs;
        bv = b.avgTtftMs;
      } else if (k === 'avgTokensPerSecond') {
        av = a.avgTokensPerSecond;
        bv = b.avgTokensPerSecond;
      } else if (k === 'estimatedTotalCostUsd') {
        av = a.isLocal ? 0 : (a.estimatedTotalCostUsd ?? 9999);
        bv = b.isLocal ? 0 : (b.estimatedTotalCostUsd ?? 9999);
      } else {
        av = a.categoryScores[k] ?? 0;
        bv = b.categoryScores[k] ?? 0;
      }
      return sort.dir === 'asc' ? av - bv : bv - av;
    });
    return results;
  }, [currentRun, sort, viewMode]);

  const bestValues = useMemo(() => {
    const results = sortedResults;
    if (results.length === 0) return {} as Record<string, string>;
    const best: Record<string, string> = {};
    const bestOverall = results.reduce((acc, r) =>
      computeAdjustedScore(r, viewMode) > computeAdjustedScore(acc, viewMode) ? r : acc, results[0]);
    best['overallScore'] = bestOverall.modelId + '::' + bestOverall.provider;
    for (const cat of CATEGORIES) {
      const bestCat = results.reduce((acc, r) =>
        (r.categoryScores[cat.id] ?? 0) > (acc.categoryScores[cat.id] ?? 0) ? r : acc, results[0]);
      best[cat.id] = bestCat.modelId + '::' + bestCat.provider;
    }
    const bestTtft = results.reduce((acc, r) => r.avgTtftMs < acc.avgTtftMs ? r : acc, results[0]);
    best['avgTtftMs'] = bestTtft.modelId + '::' + bestTtft.provider;
    const bestToks = results.reduce((acc, r) => r.avgTokensPerSecond > acc.avgTokensPerSecond ? r : acc, results[0]);
    best['avgTokensPerSecond'] = bestToks.modelId + '::' + bestToks.provider;
    return best;
  }, [sortedResults, viewMode]);

  function resultKey(r: BenchmarkModelResult): string {
    return r.modelId + '::' + r.provider;
  }

  function isBest(r: BenchmarkModelResult, col: string): boolean {
    return bestValues[col] === resultKey(r);
  }

  function toggleRow(key: string) {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function sortIcon(key: SortKey): string {
    if (sort.key !== key) return ' \u21d5';
    return sort.dir === 'asc' ? ' \u2191' : ' \u2193';
  }

  const progressPct = progress && progress.totalTasks > 0
    ? Math.round((progress.completedTasks / progress.totalTasks) * 100)
    : 0;

  function ProviderDot({ providerId }: { providerId: string }) {
    const info = providerMap[providerId];
    const ok = info?.isConfigured ?? false;
    return (
      <span
        className={'inline-block w-1.5 h-1.5 rounded-full mr-1.5 ' + (ok ? 'bg-green' : 'bg-surface1')}
        title={ok ? 'Configured' : 'Not configured'}
      />
    );
  }

  return (
    <div className="flex flex-col h-full bg-base overflow-hidden">

      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3 bg-mantle border-b border-surface1 shrink-0 flex-wrap">
        <div className="flex items-center gap-2 mr-auto">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#cba6f7" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 20V10" />
            <path d="M12 20V4" />
            <path d="M6 20v-6" />
          </svg>
          <span className="text-text font-semibold text-sm tracking-wide">Model Benchmark</span>
        </div>

        <div className="flex items-center gap-0.5 bg-surface0 rounded p-0.5 border border-surface1">
          {(['accuracy', 'speed', 'value'] as ViewMode[]).map(mode => {
            const label = mode === 'accuracy' ? 'Accuracy' : mode === 'speed' ? 'Speed' : 'Value';
            return (
              <button
                key={mode}
                onClick={() => setViewMode(mode)}
                className={'px-3 py-1 text-xs rounded transition-all ' + (viewMode === mode ? 'bg-mauve text-base font-medium' : 'text-subtext0 hover:text-text')}
              >
                {label}
              </button>
            );
          })}
        </div>

        {history.length > 0 && (
          <div className="flex items-center gap-1">
            <select
              className="input text-xs py-1 px-2 max-w-44"
              value={selectedHistoryId}
              onChange={e => handleHistoryChange(e.target.value)}
            >
              <option value="">History...</option>
              {history.map(run => (
                <option key={run.id} value={run.id}>
                  {new Date(run.startedAt).toLocaleDateString() + ' ' +
                    new Date(run.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) +
                    ' (' + run.modelResults.length + ' models)'}
                </option>
              ))}
            </select>
            {selectedHistoryId && (
              <button
                onClick={() => handleDeleteRun(selectedHistoryId)}
                className="text-subtext0 hover:text-red transition-colors p-1"
                title="Delete this run"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14H6L5 6" />
                  <path d="M10 11v6M14 11v6" />
                  <path d="M9 6V4h6v2" />
                </svg>
              </button>
            )}
          </div>
        )}

        {isRunning ? (
          <button onClick={handleAbort} className="btn-danger flex items-center gap-1.5">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
              <rect x="4" y="4" width="16" height="16" rx="2" />
            </svg>
            Abort
          </button>
        ) : (
          <button
            onClick={handleRun}
            disabled={selectedModelKeys.size === 0}
            className="btn-primary flex items-center gap-1.5"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="5 3 19 12 5 21 5 3" />
            </svg>
            Run Benchmark
          </button>
        )}
        {currentRun && currentRun.status === 'completed' && !isRunning && (
          <div className="flex items-center gap-1">
            <button
              onClick={handleExportTraining}
              className="btn-secondary text-xs py-1 px-2 flex items-center gap-1"
              title="Export as JSONL training data"
            >
              ↓ Training JSONL
            </button>
            <button
              onClick={handleExportMojodojo}
              className="btn-secondary text-xs py-1 px-2 flex items-center gap-1"
              title="Send to mojodojo for fine-tuning"
            >
              🚀 Mojodojo
            </button>
          </div>
        )}
      </div>

      {exportStatus && (
        <div className="px-4 py-1.5 bg-crust border-b border-surface1 text-xs text-green flex-shrink-0">
          {exportStatus}
        </div>
      )}

      {/* Scrollable body */}
      <div className="flex-1 overflow-y-auto">

        {/* Model Selection Panel */}
        <div className="border-b border-surface1">
          <button
            onClick={() => setSelectionOpen(prev => !prev)}
            className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-surface0 transition-colors text-left"
          >
            <div className="flex items-center gap-2">
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="#a6adc8"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ transform: selectionOpen ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.15s' }}
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <span className="text-subtext0 text-xs font-medium uppercase tracking-widest">Model Selection</span>
            </div>
            <span className="text-xs text-mauve">
              {selectedModelKeys.size > 0 ? selectedModelKeys.size + ' selected' : 'none selected'}
            </span>
          </button>

          {selectionOpen && (
            <div className="px-4 pb-4">
              <div className="flex gap-2 mb-3">
                <button onClick={selectAll} className="btn-secondary text-xs py-1 px-2">Select All</button>
                <button onClick={deselectAll} className="btn-secondary text-xs py-1 px-2">Deselect All</button>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-3 p-2.5 bg-surface0 rounded-lg border border-surface1">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={warmupEnabled && !coldStartMode}
                    disabled={coldStartMode}
                    onChange={(e) => setWarmupEnabled(e.target.checked)}
                    className="w-3.5 h-3.5 accent-mauve"
                  />
                  <span className={'text-xs ' + (coldStartMode ? 'text-subtext0 line-through' : 'text-text')}>Warm Up Models</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useVibePreamble}
                    onChange={(e) => setUseCgxPreamble(e.target.checked)}
                    className="w-3.5 h-3.5 accent-mauve"
                  />
                  <span className="text-xs text-text">Use Production Config</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={coldStartMode}
                    onChange={(e) => {
                      setColdStartMode(e.target.checked);
                      if (e.target.checked) setWarmupEnabled(false);
                    }}
                    className="w-3.5 h-3.5 accent-peach"
                  />
                  <span className="text-xs text-peach">Cold Start Mode</span>
                </label>
              </div>

              {Object.keys(groupedModels).length === 0 && (
                <p className="text-subtext0 text-xs italic">No models available. Configure providers first.</p>
              )}

              <div className="space-y-4">
                {Object.entries(groupedModels).map(([providerId, models]) => {
                  const pInfo = providerMap[providerId];
                  return (
                    <div key={providerId}>
                      <div className="flex items-center gap-1.5 mb-2">
                        <ProviderDot providerId={providerId} />
                        <span className="text-xs font-semibold text-text uppercase tracking-wider">
                          {pInfo?.displayName ?? providerId}
                        </span>
                        <span className="text-subtext0 text-xs">({'(' + models.length + ')'})</span>
                      </div>
                      <div className="grid grid-cols-1 gap-1 pl-3">
                        {models.map(m => {
                          const k = modelKey(m.provider, m.id);
                          const checked = selectedModelKeys.has(k);
                          const ctxK = m.contextLength >= 1000
                            ? Math.round(m.contextLength / 1000) + 'K'
                            : String(m.contextLength);
                          return (
                            <label
                              key={k}
                              className={'flex items-center gap-2.5 px-2.5 py-1.5 rounded cursor-pointer transition-colors ' +
                                (checked ? 'bg-mauve/10 border border-mauve/30' : 'hover:bg-surface0 border border-transparent')}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleModel(m.provider, m.id)}
                                className="w-3.5 h-3.5 accent-mauve shrink-0"
                              />
                              <div className="flex-1 min-w-0">
                                <div className="text-xs text-text font-medium truncate">{m.displayName}</div>
                                <div className="flex items-center gap-2 mt-0.5">
                                  {m.family && (
                                    <span className="text-subtext0 text-xs">{m.family}</span>
                                  )}
                                  <span className="text-subtext0 text-xs">{ctxK + ' ctx'}</span>
                                  {m.isFree && (
                                    <span className="text-green text-xs font-medium">Free</span>
                                  )}
                                  {m.supportsTools && (
                                    <span className="text-blue text-xs">Tools</span>
                                  )}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Custom Tasks Panel */}
        <div className="border-b border-surface1">
          <button
            onClick={() => setShowCustomTasks(prev => !prev)}
            className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-surface0 transition-colors text-left"
          >
            <div className="flex items-center gap-2">
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="#a6adc8"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ transform: showCustomTasks ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.15s' }}
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <span className="text-subtext0 text-xs font-medium uppercase tracking-widest">Custom Tasks</span>
            </div>
            <span className="text-xs text-mauve">{customTasks.length > 0 ? customTasks.length + ' tasks' : 'none'}</span>
          </button>
          {showCustomTasks && (
            <div className="px-4 pb-4 space-y-3">
              <div className="text-[10px] text-subtext0">
                Add your own prompts to benchmark. These run alongside the built-in tasks.
              </div>
              {customTasks.map((task, idx) => (
                <div key={idx} className="bg-mantle rounded-lg border border-surface1 p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-subtext0 font-semibold uppercase tracking-wide">Task {idx + 1}</span>
                    <button onClick={() => removeCustomTask(idx)} className="text-[10px] text-subtext0 hover:text-red transition-colors">✕ Remove</button>
                  </div>
                  <textarea
                    value={task.prompt}
                    onChange={(e) => updateCustomTask(idx, 'prompt', e.target.value)}
                    placeholder="Enter your benchmark prompt..."
                    rows={3}
                    className="w-full bg-surface0 border border-surface1 rounded px-3 py-2 text-xs text-text placeholder-subtext0 resize-none outline-none focus:border-mauve transition-colors"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="text-[10px] text-subtext0 mb-0.5">Category (optional)</div>
                      <select
                        value={task.category ?? ''}
                        onChange={(e) => updateCustomTask(idx, 'category', e.target.value)}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="">Auto</option>
                        {CATEGORIES.map(c => (
                          <option key={c.id} value={c.id}>{c.label}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <div className="text-[10px] text-subtext0 mb-0.5">Name (optional)</div>
                      <input
                        type="text"
                        value={task.name ?? ''}
                        onChange={(e) => updateCustomTask(idx, 'name', e.target.value)}
                        placeholder="Task name"
                        className="input text-xs py-0.5 w-full"
                      />
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-subtext0 mb-0.5">Expected keywords (comma-separated, optional)</div>
                    <input
                      type="text"
                      value={(task.expectedKeywords ?? []).join(', ')}
                      onChange={(e) => updateCustomTask(idx, 'keywords', e.target.value)}
                      placeholder="e.g. async, await, Promise"
                      className="input text-xs py-0.5 w-full"
                    />
                  </div>
                </div>
              ))}
              <div className="flex items-center gap-2">
                <button onClick={addCustomTask} className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1">
                  <span>+</span> Add Task
                </button>
                <button onClick={handleGenerateSelfplay} className="btn-secondary text-xs py-1.5 px-3 flex items-center gap-1">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                  </svg>
                  Generate from Codebase
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Progress Section */}
        {isRunning && (
          <div className="mx-4 my-4 p-4 bg-mantle rounded-lg border border-surface1">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-mauve animate-pulse" />
                <span className="text-xs font-semibold text-mauve uppercase tracking-wider">Running Benchmark</span>
              </div>
              <span className="text-xs text-subtext0 font-mono">{elapsedDisplay}</span>
            </div>

            {progress && (
              <>
                <div className="mb-2">
                  <div className="flex justify-between items-center mb-1">
                    <span className="text-xs text-subtext0 truncate max-w-xs">
                      {progress.currentModel ? progress.currentModel : 'Initializing...'}
                    </span>
                    <span className="text-xs text-mauve font-mono shrink-0 ml-2">
                      {progressPct + '%'}
                    </span>
                  </div>
                  <ProgressBar value={progress.completedTasks} max={progress.totalTasks} />
                </div>

                <div className="flex items-center gap-4 mt-2.5 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <span className="text-subtext0 text-xs">Models:</span>
                    <span className="text-text text-xs font-mono">
                      {progress.completedModels + ' / ' + progress.totalModels}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-subtext0 text-xs">Tasks:</span>
                    <span className="text-text text-xs font-mono">
                      {progress.completedTasks + ' / ' + progress.totalTasks}
                    </span>
                  </div>
                  {progress.currentTask && (
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-subtext0 text-xs shrink-0">Task:</span>
                      <span className="text-text text-xs font-mono truncate">{progress.currentTask}</span>
                    </div>
                  )}
                </div>
              </>
            )}

            {!progress && (
              <div className="text-subtext0 text-xs">Preparing benchmark tasks...</div>
            )}
          </div>
        )}

        {/* Results Section */}
        {currentRun && currentRun.modelResults.length > 0 && (
          <div className="px-4 py-4 space-y-6">

            {/* Run meta */}
            <div className="flex items-center gap-3 flex-wrap">
              <div className={'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ' + (
                currentRun.status === 'completed' ? 'bg-green/15 text-green' :
                currentRun.status === 'running' ? 'bg-mauve/15 text-mauve' :
                currentRun.status === 'cancelled' ? 'bg-yellow/15 text-yellow' :
                'bg-red/15 text-red'
              )}>
                <span className={'w-1.5 h-1.5 rounded-full ' + (
                  currentRun.status === 'completed' ? 'bg-green' :
                  currentRun.status === 'running' ? 'bg-mauve animate-pulse' :
                  currentRun.status === 'cancelled' ? 'bg-yellow' :
                  'bg-red'
                )} />
                {currentRun.status.charAt(0).toUpperCase() + currentRun.status.slice(1)}
              </div>
              <span className="text-subtext0 text-xs">
                {new Date(currentRun.startedAt).toLocaleString()}
              </span>
              {currentRun.completedAt && (
                <span className="text-subtext0 text-xs">
                  {'\u2014 ' + Math.round((new Date(currentRun.completedAt).getTime() - new Date(currentRun.startedAt).getTime()) / 1000) + 's total'}
                </span>
              )}
            </div>

            {/* Radar + Legend */}
            <div className="flex gap-6 items-start flex-wrap">
              <div className="bg-mantle rounded-xl border border-surface1 p-5 shrink-0">
                <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-4">
                  {viewMode === 'accuracy' ? 'Performance Radar' : viewMode === 'speed' ? 'Speed-Adjusted Radar' : 'Value Radar'}
                </div>
                <RadarChart models={sortedResults} mode={viewMode} />
              </div>

              <div className="flex-1 min-w-48">
                <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-3">Legend</div>
                <div className="space-y-2">
                  {sortedResults.map((result, mi) => {
                    const color = MODEL_COLORS[mi % MODEL_COLORS.length];
                    const adjScore = computeAdjustedScore(result, viewMode);
                    return (
                      <div key={resultKey(result)} className="flex items-center gap-3 p-2.5 bg-mantle rounded-lg border border-surface1">
                        <div className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: color }} />
                        <div className="flex-1 min-w-0">
                          <div className="text-xs text-text font-medium truncate">{result.displayName}</div>
                          <div className="text-xs text-subtext0">{result.provider}</div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className={'text-sm font-bold font-mono ' + scoreColor(result.overallScore)}>
                            {(result.overallScore * 100).toFixed(1) + '%'}
                          </div>
                          {viewMode !== 'accuracy' && (
                            <div className="text-xs text-subtext0 font-mono">
                              {viewMode === 'value'
                                ? (result.isLocal ? '\u221e eff' : adjScore.toFixed(1) + ' eff')
                                : adjScore.toFixed(3) + ' adj'}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Comparison Table */}
            <div>
              <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-3">Comparison Table</div>
              <div className="bg-mantle rounded-xl border border-surface1 overflow-x-auto">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-surface1">
                      <th
                        className="text-left px-3 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                        onClick={() => handleSort('displayName')}
                      >
                        {'Model' + sortIcon('displayName')}
                      </th>
                      <th
                        className="px-2 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                        onClick={() => handleSort('overallScore')}
                      >
                        {'Overall' + sortIcon('overallScore')}
                      </th>
                      {CATEGORIES.map(cat => (
                        <th
                          key={cat.id}
                          className="px-2 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                          onClick={() => handleSort(cat.id)}
                        >
                          {cat.label + sortIcon(cat.id)}
                        </th>
                      ))}
                      <th
                        className="px-2 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                        onClick={() => handleSort('avgTtftMs')}
                      >
                        {'TTFT' + sortIcon('avgTtftMs')}
                      </th>
                      <th
                        className="px-2 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                        onClick={() => handleSort('avgTokensPerSecond')}
                      >
                        {'Tok/s' + sortIcon('avgTokensPerSecond')}
                      </th>
                      <th
                        className="px-2 py-2.5 text-subtext0 font-medium cursor-pointer hover:text-text transition-colors whitespace-nowrap"
                        onClick={() => handleSort('estimatedTotalCostUsd')}
                      >
                        {'Cost' + sortIcon('estimatedTotalCostUsd')}
                      </th>
                      <th className="w-6" />
                    </tr>
                  </thead>
                  <tbody>
                    {sortedResults.map((result, mi) => {
                      const rk = resultKey(result);
                      const color = MODEL_COLORS[mi % MODEL_COLORS.length];
                      const isExpanded = expandedRows.has(rk);
                      const adjScore = computeAdjustedScore(result, viewMode);
                      const cappedAdj = adjScore > 1 ? 1 : adjScore;
                      return (
                        <React.Fragment key={rk}>
                          <tr
                            className={'border-b border-surface1 cursor-pointer hover:bg-surface0 transition-colors ' + (isExpanded ? 'bg-surface0' : '')}
                            onClick={() => toggleRow(rk)}
                          >
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-2">
                                <div className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: color }} />
                                <div>
                                  <div className="text-text font-medium whitespace-nowrap">{result.displayName}</div>
                                  <div className="text-subtext0 text-xs">{result.provider}</div>
                                </div>
                              </div>
                            </td>
                            <ScoreCell score={cappedAdj} isBest={isBest(result, 'overallScore')} />
                            {CATEGORIES.map(cat => (
                              <ScoreCell
                                key={cat.id}
                                score={result.categoryScores[cat.id] ?? 0}
                                isBest={isBest(result, cat.id)}
                              />
                            ))}
                            <td
                              className={'px-2 py-2 text-center font-mono ' + ttftColor(result.avgTtftMs)}
                              style={isBest(result, 'avgTtftMs') ? { textShadow: '0 0 8px currentColor' } : undefined}
                            >
                              {formatMs(result.avgTtftMs)}
                            </td>
                            <td
                              className={'px-2 py-2 text-center font-mono ' + (isBest(result, 'avgTokensPerSecond') ? 'text-green' : 'text-text')}
                              style={isBest(result, 'avgTokensPerSecond') ? { textShadow: '0 0 8px #a6e3a1' } : undefined}
                            >
                              {result.avgTokensPerSecond.toFixed(1)}
                            </td>
                            <td className={'px-2 py-2 text-center font-mono ' + (result.isLocal ? 'text-green' : 'text-text')}>
                              {viewMode === 'value' ? formatEfficiency(result) : formatCost(result)}
                            </td>
                            <td className="px-2 py-2 text-center text-subtext0">
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                style={{ transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 0.2s' }}
                              >
                                <polyline points="9 18 15 12 9 6" />
                              </svg>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr className="border-b border-surface1 bg-base">
                              <td colSpan={11} className="p-0">
                                <div className="px-4 py-3">
                                  <div className="text-xs font-semibold text-subtext0 uppercase tracking-widest mb-2">
                                    {'Task Results \u2014 ' + result.displayName}
                                  </div>
                                  <div className="space-y-2">
                                    {result.taskResults.map(task => {
                                      const taskPct = task.maxScore > 0 ? task.score / task.maxScore : 0;
                                      return (
                                        <div key={task.taskId} className="bg-mantle rounded-lg border border-surface1 p-3">
                                          <div className="flex items-start justify-between gap-4 mb-2 flex-wrap">
                                            <div className="flex items-center gap-2 min-w-0">
                                              <span className={'text-xs font-mono font-bold ' + scoreColor(taskPct)}>
                                                {(taskPct * 100).toFixed(0) + '%'}
                                              </span>
                                              <span className="text-xs text-text font-medium truncate">{task.taskId}</span>
                                              <span className="text-xs text-subtext0 px-1.5 py-0.5 bg-surface0 rounded shrink-0">{task.category}</span>
                                            </div>
                                            <div className="flex items-center gap-3 shrink-0 text-xs text-subtext0 font-mono flex-wrap">
                                              <span>{formatMs(task.metrics.ttftMs) + ' TTFT'}</span>
                                              <span>{formatMs(task.metrics.totalLatencyMs) + ' total'}</span>
                                              <span>{task.metrics.tokensPerSecond.toFixed(1) + ' tok/s'}</span>
                                            </div>
                                          </div>
                                          {task.error ? (
                                            <div className="text-xs text-red bg-red/10 rounded px-2 py-1.5 font-mono">
                                              {'Error: ' + task.error}
                                            </div>
                                          ) : (
                                            <div className="text-xs text-subtext0 font-mono bg-surface0 rounded px-2 py-1.5 leading-relaxed overflow-hidden" style={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical' }}>
                                              {task.response.length > 200 ? task.response.slice(0, 200) + '\u2026' : task.response}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                    {result.taskResults.length === 0 && (
                                      <div className="text-subtext0 text-xs italic">No task results available.</div>
                                    )}
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Deep Probe Section */}
        <DeepProbeSection />

        {/* Empty state */}
        {!isRunning && (!currentRun || currentRun.modelResults.length === 0) && (
          <div className="flex flex-col items-center justify-center py-20 px-8 text-center">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#45475a" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="mb-4">
              <path d="M18 20V10" />
              <path d="M12 20V4" />
              <path d="M6 20v-6" />
            </svg>
            <div className="text-text text-sm font-medium mb-1">No benchmark results</div>
            <div className="text-subtext0 text-xs max-w-xs">
              Select models from the panel above and run a benchmark to compare performance across all categories.
            </div>
          </div>
        )}

        {/* Error banner */}
        {currentRun && currentRun.status === 'error' && currentRun.error && (
          <div className="mx-4 my-4 p-4 bg-red/10 border border-red/30 rounded-lg">
            <div className="flex items-center gap-2 mb-1">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f38ba8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
              <span className="text-red text-xs font-semibold">Benchmark Error</span>
            </div>
            <div className="text-subtext0 text-xs font-mono">{currentRun.error}</div>
          </div>
        )}

      </div>
    </div>
  );
};

export default BenchmarkPanel;
