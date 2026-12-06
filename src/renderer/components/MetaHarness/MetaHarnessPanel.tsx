import React, { useEffect, useState, useCallback } from 'react';
import NumberInput from '../common/NumberInput';
import { useMetaHarnessStore } from '../../stores/metaHarnessStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

// ─── Shared Style Objects ──────────────────────────────────────────────────

const C = {
  bg: '#1a1b26', bgSurf: '#24283b', text: '#c0caf5', dim: '#565f89',
  accent: '#7aa2f7', ok: '#9ece6a', warn: '#e0af68', err: '#f7768e',
  border: '#292e42', btnBg: '#292e42',
};

const card: React.CSSProperties = {
  background: C.bg, border: `1px solid ${C.border}`, borderRadius: 8, padding: 16, marginBottom: 12,
};
const lbl: React.CSSProperties = { color: C.dim, fontSize: 12, marginBottom: 4, display: 'block' };
const inp: React.CSSProperties = {
  background: C.btnBg, border: `1px solid ${C.border}`, borderRadius: 6,
  color: C.text, padding: '6px 10px', fontSize: 13, width: '100%', fontFamily: 'monospace',
};
const sel: React.CSSProperties = { ...inp, cursor: 'pointer' };
const btnBase: React.CSSProperties = {
  border: 'none', borderRadius: 6, padding: '8px 16px', fontSize: 13,
  fontWeight: 600, cursor: 'pointer', transition: 'background 0.15s',
};
const btnP: React.CSSProperties = { ...btnBase, background: C.accent, color: C.bg };
const btnD: React.CSSProperties = { ...btnBase, background: C.err, color: C.bg };
const btnG: React.CSSProperties = { ...btnBase, background: C.btnBg, color: C.text };
const mono: React.CSSProperties = { fontFamily: 'monospace', fontSize: 13 };
const hd: React.CSSProperties = { color: C.text, fontSize: 16, fontWeight: 700, margin: 0 };
const hdSm: React.CSSProperties = { ...hd, fontSize: 14, marginBottom: 8 };
const sub: React.CSSProperties = { color: C.dim, fontSize: 13, margin: '4px 0 12px' };
const bdg = (bg: string, fg: string): React.CSSProperties => ({
  display: 'inline-block', padding: '2px 8px', borderRadius: 4, fontSize: 11,
  fontWeight: 600, background: bg, color: fg, marginRight: 4,
});
const tc: React.CSSProperties = { padding: '6px 10px', borderBottom: `1px solid ${C.border}`, fontSize: 12, color: C.text };
const th: React.CSSProperties = {
  ...tc, color: C.dim, fontWeight: 600, fontSize: 11, textTransform: 'uppercase' as const, letterSpacing: 0.5,
};

// ─── Helpers ───────────────────────────────────────────────────────────────

const PHASE_LABELS: Record<string, string> = {
  initializing: 'Initializing', evaluating_baseline: 'Evaluating Baseline',
  proposing: 'Proposing Mutations', generating: 'Generating Variants',
  evaluating_candidates: 'Evaluating Candidates', selecting: 'Selecting Best',
  converged: 'Converged', idle: 'Idle',
};

function statusColor(s: string): string {
  if (s === 'running') return C.accent;
  if (s === 'converged' || s === 'completed') return C.ok;
  if (s === 'cancelled') return C.warn;
  if (s === 'error') return C.err;
  return C.dim;
}

function mutBadge(type: string): { bg: string; fg: string } {
  if (type.startsWith('prompt_') || type === 'preamble_inject') return { bg: '#7aa2f720', fg: C.accent };
  if (type === 'param_change') return { bg: '#e0af6820', fg: C.warn };
  if (type === 'tool_add') return { bg: '#9ece6a20', fg: C.ok };
  if (type === 'tool_remove') return { bg: '#f7768e20', fg: C.err };
  return { bg: '#565f8920', fg: C.dim };
}

function fmtDate(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
      ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  } catch { return iso; }
}

function trunc(t: string, n: number): string { return t.length > n ? t.slice(0, n) + '...' : t; }

// ─── Sparkline ─────────────────────────────────────────────────────────────

function Sparkline({ values, height = 32 }: { values: number[]; height?: number }) {
  if (values.length === 0) return null;
  const mx = Math.max(...values, 0.01);
  const w = Math.max(4, Math.min(12, Math.floor(200 / values.length)));
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 1, height }}>
      {values.map((v, i) => (
        <span key={i} title={`Iter ${i + 1}: ${v.toFixed(3)}`} style={{
          display: 'inline-block', width: w, borderRadius: 2, transition: 'height 0.2s',
          height: Math.max(2, (v / mx) * height),
          background: i === values.length - 1 ? C.accent : C.dim,
        }} />
      ))}
    </div>
  );
}

// ─── Number Input Row ──────────────────────────────────────────────────────

function NumField({ label: l, value, min, max, step, disabled, onChange }: {
  label: string; value: number; min: number; max: number; step?: number;
  disabled: boolean; onChange: (n: number) => void;
}) {
  return (
    <div>
      <span style={lbl}>{l}</span>
      <NumberInput style={inp} min={min} max={max} step={step} value={value}
        onChange={onChange} disabled={disabled} />
    </div>
  );
}

// ─── Parameter Diff ────────────────────────────────────────────────────────

const PARAMS: Array<{ key: 'temperature' | 'topP' | 'maxIterations' | 'thinkingBudget' | 'maxTokens'; label: string }> = [
  { key: 'temperature', label: 'Temperature' }, { key: 'topP', label: 'Top P' },
  { key: 'maxIterations', label: 'Max Iterations' }, { key: 'thinkingBudget', label: 'Thinking Budget' },
  { key: 'maxTokens', label: 'Max Tokens' },
];

function ParameterDiff({ a, b }: {
  a: { temperature: number; topP: number; maxIterations: number; thinkingBudget: number; maxTokens: number };
  b: { temperature: number; topP: number; maxIterations: number; thinkingBudget: number; maxTokens: number };
}) {
  const changed = PARAMS.filter((p) => a[p.key] !== b[p.key]);
  if (changed.length === 0) return null;
  return (
    <div style={{ marginBottom: 12 }}>
      <span style={{ ...lbl, marginBottom: 6 }}>Parameter Changes</span>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr><th style={th}>Parameter</th><th style={th}>Base</th><th style={th}>Mutated</th></tr></thead>
        <tbody>
          {changed.map(({ key, label: pl }) => (
            <tr key={key}>
              <td style={tc}>{pl}</td>
              <td style={{ ...tc, ...mono }}>{a[key]}</td>
              <td style={{ ...tc, ...mono, color: C.warn }}>{b[key]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Main Panel ────────────────────────────────────────────────────────────

// ─── Passive Learning Status Types ────────────────────────────────────────

interface PassiveImprovement {
  agentId: string;
  appliedAt: number;
  description: string;
  scoreImprovement: number;
  canRollback: boolean;
}

interface PassiveStatus {
  enabled: boolean;
  tracesCollected: Record<string, number>;
  lastOptimizationAt: number | null;
  nextOptimizationThreshold: number;
  optimizationRunning: boolean;
  appliedImprovements: PassiveImprovement[];
}

// ─── Passive Learning Dashboard ───────────────────────────────────────────

function PassiveLearningSection() {
  const [status, setStatus] = useState<PassiveStatus | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const res = await window.electronAPI.passiveOptimizerStatus();
        if (mounted && res.success && res.status) {
          setStatus(res.status as unknown as PassiveStatus);
        }
      } catch { /* ignore */ }
      if (mounted) setLoading(false);
    };
    load();
    // Refresh every 30s
    const interval = setInterval(load, 30_000);
    return () => { mounted = false; clearInterval(interval); };
  }, []);

  if (loading) {
    return (
      <div style={card}>
        <h2 style={hd}>Passive Learning</h2>
        <p style={{ ...sub, marginBottom: 0 }}>Loading status...</p>
      </div>
    );
  }

  if (!status) {
    return (
      <div style={card}>
        <h2 style={hd}>Passive Learning</h2>
        <p style={{ ...sub, color: C.warn, marginBottom: 0 }}>Passive optimizer not initialized</p>
      </div>
    );
  }

  const totalTraces = Object.values(status.tracesCollected).reduce((s, n) => s + n, 0);
  const agentEntries = Object.entries(status.tracesCollected).sort((a, b) => b[1] - a[1]);

  return (
    <div style={card}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <h2 style={hd}>Passive Learning</h2>
        <span style={bdg(
          status.optimizationRunning ? C.accent + '20' : C.ok + '20',
          status.optimizationRunning ? C.accent : C.ok,
        )}>
          {status.optimizationRunning ? 'Optimizing...' : 'Active'}
        </span>
      </div>
      <p style={sub}>
        The system automatically learns from every orchestrator session. No action needed.
      </p>

      {/* Stats row */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10, marginBottom: 14 }}>
        <div style={{ background: C.bgSurf, borderRadius: 6, padding: 10, textAlign: 'center' }}>
          <div style={{ ...mono, fontSize: 20, color: C.accent }}>{totalTraces}</div>
          <div style={{ ...lbl, marginBottom: 0, marginTop: 2 }}>Sessions Captured</div>
        </div>
        <div style={{ background: C.bgSurf, borderRadius: 6, padding: 10, textAlign: 'center' }}>
          <div style={{ ...mono, fontSize: 20, color: C.ok }}>{agentEntries.length}</div>
          <div style={{ ...lbl, marginBottom: 0, marginTop: 2 }}>Agents Tracked</div>
        </div>
        <div style={{ background: C.bgSurf, borderRadius: 6, padding: 10, textAlign: 'center' }}>
          <div style={{ ...mono, fontSize: 20, color: C.warn }}>{status.appliedImprovements.length}</div>
          <div style={{ ...lbl, marginBottom: 0, marginTop: 2 }}>Improvements Applied</div>
        </div>
      </div>

      {/* Per-agent trace counts */}
      {agentEntries.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <span style={{ ...lbl, marginBottom: 6 }}>Per-Agent Session Traces</span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {agentEntries.map(([agent, count]) => (
              <div key={agent} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ ...mono, fontSize: 12, color: C.text, width: 100, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {agent}
                </span>
                <div style={{ flex: 1, height: 6, background: C.btnBg, borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{
                    height: '100%', borderRadius: 3, transition: 'width 0.3s',
                    width: `${Math.min(100, (count / status.nextOptimizationThreshold) * 100)}%`,
                    background: count >= status.nextOptimizationThreshold ? C.ok : C.accent,
                  }} />
                </div>
                <span style={{ ...mono, fontSize: 11, color: C.dim, width: 50, textAlign: 'right' }}>
                  {count}/{status.nextOptimizationThreshold}
                </span>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginTop: 6 }}>
            Optimization auto-triggers at {status.nextOptimizationThreshold} sessions per agent
          </div>
        </div>
      )}

      {/* Applied improvements */}
      {status.appliedImprovements.length > 0 && (
        <div>
          <span style={{ ...lbl, marginBottom: 6 }}>Applied Improvements</span>
          {status.appliedImprovements.slice(-5).reverse().map((imp, i) => (
            <div key={i} style={{
              background: C.bgSurf, borderRadius: 6, padding: 8, marginBottom: 4,
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
            }}>
              <div>
                <span style={{ ...mono, fontSize: 12, color: C.text }}>{imp.agentId}</span>
                <span style={{ fontSize: 11, color: C.dim, marginLeft: 8 }}>{imp.description}</span>
              </div>
              {imp.scoreImprovement > 0 && (
                <span style={{ ...mono, fontSize: 12, color: C.ok }}>+{(imp.scoreImprovement * 100).toFixed(1)}%</span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Last optimization */}
      {status.lastOptimizationAt && (
        <div style={{ fontSize: 11, color: C.dim, marginTop: 8 }}>
          Last optimization: {fmtDate(new Date(status.lastOptimizationAt).toISOString())}
        </div>
      )}
    </div>
  );
}

function MetaHarnessPanel() {
  const store = useMetaHarnessStore();
  const agents = useOrchestratorStore((s) => s.agents);
  const [expandedRow, setExpandedRow] = useState<number | null>(null);

  // Init: load history + register progress listener
  useEffect(() => {
    store.loadHistory();
    const cleanup = window.electronAPI.onMetaHarnessProgress((data) => {
      store.handleProgress(data as unknown as Parameters<typeof store.handleProgress>[0]);
    });
    return cleanup;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStart = useCallback(() => { store.startRun(); }, [store]);
  const handleAbort = useCallback(() => { store.abortRun(); }, [store]);
  const handleApply = useCallback(() => {
    const run = store.activeRun;
    if (run) store.applyVariant(run.bestVariantId, run.id);
  }, [store]);
  const handleRevert = useCallback(() => {
    const run = store.activeRun;
    if (run) store.revertVariant(run.agentId);
  }, [store]);
  const handleViewDiff = useCallback((baseId: string, variantId: string) => {
    store.loadDiff(baseId, variantId);
  }, [store]);
  const handleHistoryClick = useCallback((runId: string) => {
    store.setSelectedRunId(runId);
    store.loadRun(runId);
  }, [store]);

  const { isRunning, progress, activeRun, history, variantDiff, error } = store;
  const hasProgress = isRunning || progress !== null;
  const iterations = activeRun?.iterations ?? [];

  return (
    <div style={{ padding: 16, height: '100%', overflowY: 'auto', color: C.text }}>

      {/* Error Banner */}
      {error && (
        <div style={{ ...card, background: '#f7768e15', border: `1px solid ${C.err}`,
          display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: C.err, fontSize: 13 }}>{error}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            {error.includes('Unexpected') && (
              <button style={btnG} onClick={store.resetMetaHarness}>Reset</button>
            )}
            <button style={btnG} onClick={store.clearError}>Dismiss</button>
          </div>
        </div>
      )}

      {/* Section 0: Passive Learning Dashboard */}
      <PassiveLearningSection />

      {/* Section 1: Manual Configuration (Advanced) */}
      <div style={card}>
        <h2 style={hd}>Manual Optimization (Advanced)</h2>
        <p style={sub}>Run targeted optimization against specific agents. The passive system handles this automatically — use manual mode for debugging or experimentation.</p>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <span style={lbl}>Target Agent</span>
            <select style={sel} value={store.targetAgentId}
              onChange={(e) => store.setTargetAgent(e.target.value)} disabled={isRunning}>
              {agents.filter((a) => !a.hidden).map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
              ))}
              {agents.length === 0 && <option value={store.targetAgentId}>{store.targetAgentId}</option>}
            </select>
          </div>
          <NumField label="Max Iterations" value={store.maxIterations} min={1} max={100}
            disabled={isRunning} onChange={store.setMaxIterations} />
          <NumField label="Candidates / Iteration" value={store.candidatesPerIteration} min={1} max={10}
            disabled={isRunning} onChange={store.setCandidatesPerIteration} />
          <NumField label="Convergence Epsilon" value={store.convergenceEpsilon} min={0} max={1} step={0.005}
            disabled={isRunning} onChange={store.setConvergenceEpsilon} />
          <NumField label="Convergence Patience" value={store.convergencePatience} min={1} max={20}
            disabled={isRunning} onChange={store.setConvergencePatience} />
          <div style={{ gridColumn: '1 / -1' }}>
            <NumField label="Evaluation Timeout (ms)" value={store.evaluationTimeoutMs} min={5000} max={600000}
              step={5000} disabled={isRunning} onChange={store.setEvaluationTimeout} />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
          <button style={{ ...btnP, opacity: isRunning ? 0.5 : 1 }} disabled={isRunning} onClick={handleStart}>
            Start Optimization
          </button>
          {isRunning && <button style={btnD} onClick={handleAbort}>Abort</button>}
        </div>
      </div>

      {/* Section 2: Progress */}
      {hasProgress && progress && (
        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <h3 style={hdSm}>Progress</h3>
            <span style={bdg(statusColor(progress.status) + '20', statusColor(progress.status))}>
              {progress.status}
            </span>
          </div>
          <div style={{ color: C.dim, fontSize: 12, marginBottom: 8 }}>
            Phase: <span style={{ color: C.text }}>{PHASE_LABELS[progress.phase] ?? progress.phase}</span>
          </div>
          <div style={{ ...mono, marginBottom: 8 }}>
            Iteration {progress.currentIteration} / {progress.maxIterations}
          </div>
          <div style={{ height: 6, background: C.btnBg, borderRadius: 3, overflow: 'hidden', marginBottom: 8 }}>
            <div style={{
              height: '100%', borderRadius: 3, transition: 'width 0.3s', background: C.accent,
              width: progress.totalEvals > 0 ? `${(progress.completedEvals / progress.totalEvals) * 100}%` : '0%',
            }} />
          </div>
          <div style={{ fontSize: 11, color: C.dim, marginBottom: 10 }}>
            {progress.completedEvals} / {progress.totalEvals} evaluations
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <div>
              <span style={lbl}>Best Score</span>
              <span style={{ ...mono, fontSize: 20, color: C.ok }}>{progress.bestScore.toFixed(3)}</span>
            </div>
            <div style={{ flex: 1 }}>
              <span style={lbl}>Score History</span>
              <Sparkline values={progress.scoreHistory} />
            </div>
          </div>
        </div>
      )}

      {/* Section 3: Results */}
      {iterations.length > 0 && activeRun && (
        <div style={card}>
          <h3 style={hdSm}>Results</h3>
          <div style={{
            background: C.bgSurf, borderRadius: 6, padding: 12, marginBottom: 12,
            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          }}>
            <div>
              <span style={lbl}>Best Score</span>
              <span style={{ ...mono, fontSize: 22, color: C.ok }}>{activeRun.bestScore.toFixed(3)}</span>
              {activeRun.scoreHistory.length > 1 && (
                <span style={{ ...mono, fontSize: 12, color: C.ok, marginLeft: 8 }}>
                  +{((activeRun.bestScore - activeRun.scoreHistory[0]) * 100).toFixed(1)}%
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button style={btnP} onClick={handleApply}>Apply Best Variant</button>
              <button style={btnG} onClick={handleRevert}>Revert</button>
            </div>
          </div>

          {/* Iteration table */}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={th}>#</th><th style={th}>Score</th><th style={th}>Improvement</th>
                  <th style={th}>Candidates</th><th style={th}>Diagnosis</th>
                </tr>
              </thead>
              <tbody>
                {iterations.map((iter, idx) => {
                  const it = iter as Record<string, unknown>;
                  const num = (it.iterationNumber ?? idx + 1) as number;
                  const score = (it.bestScore ?? 0) as number;
                  const imp = (it.scoreImprovement ?? 0) as number;
                  const cands = (it.candidateVariantIds ?? []) as string[];
                  const diag = (it.proposerDiagnosis ?? '') as string;
                  const baseVid = (it.baseVariantId ?? '') as string;
                  const bestVid = (it.bestVariantId ?? '') as string;
                  const open = expandedRow === idx;
                  return (
                    <React.Fragment key={idx}>
                      <tr style={{ cursor: 'pointer', background: open ? C.bgSurf : 'transparent' }}
                        onClick={() => setExpandedRow(open ? null : idx)}>
                        <td style={tc}>{num}</td>
                        <td style={{ ...tc, ...mono }}>{score.toFixed(3)}</td>
                        <td style={{ ...tc, ...mono, color: imp > 0 ? C.ok : imp < 0 ? C.err : C.dim }}>
                          {imp > 0 ? '+' : ''}{(imp * 100).toFixed(1)}%
                        </td>
                        <td style={tc}>{cands.length}</td>
                        <td style={{ ...tc, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {trunc(diag, 60)}
                        </td>
                      </tr>
                      {open && (
                        <tr>
                          <td colSpan={5} style={{ padding: '8px 10px', background: C.bgSurf, borderBottom: `1px solid ${C.border}` }}>
                            <div style={{ fontSize: 12, color: C.dim, marginBottom: 6 }}>
                              <strong style={{ color: C.text }}>Diagnosis:</strong> {diag || 'N/A'}
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {cands.map((cId) => (
                                <button key={cId} style={{ ...btnG, fontSize: 11, padding: '3px 8px' }}
                                  onClick={(e) => { e.stopPropagation(); handleViewDiff(baseVid, cId); }}>
                                  Diff: {trunc(cId, 12)}
                                </button>
                              ))}
                              {bestVid && bestVid !== baseVid && (
                                <button style={{ ...btnG, fontSize: 11, padding: '3px 8px', borderColor: C.ok }}
                                  onClick={(e) => { e.stopPropagation(); handleViewDiff(baseVid, bestVid); }}>
                                  View best diff
                                </button>
                              )}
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
      )}

      {/* Section 4: Variant Diff Viewer */}
      {variantDiff && (
        <div style={card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <h3 style={hdSm}>Variant Diff</h3>
            <button style={btnG} onClick={() => useMetaHarnessStore.setState({ variantDiff: null })}>Close</button>
          </div>
          <div style={{ display: 'flex', gap: 12, marginBottom: 12 }}>
            <span style={bdg(C.dim + '20', C.dim)}>Base</span>
            <span style={bdg(C.accent + '20', C.accent)}>Mutated</span>
          </div>

          {variantDiff.mutations.length > 0 && (
            <div style={{ marginBottom: 12 }}>
              <span style={{ ...lbl, marginBottom: 6 }}>Mutations</span>
              {variantDiff.mutations.map((m, i) => {
                const mo = m as Record<string, unknown>;
                const mt = (mo.type ?? 'unknown') as string;
                const md = (mo.description ?? '') as string;
                const { bg, fg } = mutBadge(mt);
                return (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <span style={bdg(bg, fg)}>{mt}</span>
                    <span style={{ fontSize: 12, color: C.text }}>{md}</span>
                  </div>
                );
              })}
            </div>
          )}

          {variantDiff.variantA && variantDiff.variantB && (
            <ParameterDiff a={variantDiff.variantA} b={variantDiff.variantB} />
          )}

          {(variantDiff.toolsAdded.length > 0 || variantDiff.toolsRemoved.length > 0) && (
            <div style={{ marginBottom: 12 }}>
              <span style={{ ...lbl, marginBottom: 6 }}>Tool Changes</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {variantDiff.toolsAdded.map((t) => (
                  <span key={`+${t}`} style={bdg('#9ece6a20', C.ok)}>+ {t}</span>
                ))}
                {variantDiff.toolsRemoved.map((t) => (
                  <span key={`-${t}`} style={bdg('#f7768e20', C.err)}>- {t}</span>
                ))}
              </div>
            </div>
          )}

          {variantDiff.rationale && (
            <div>
              <span style={lbl}>Proposer Rationale</span>
              <div style={{
                background: C.bgSurf, borderRadius: 6, padding: 10, fontSize: 12,
                color: C.text, lineHeight: 1.5, whiteSpace: 'pre-wrap',
              }}>
                {variantDiff.rationale}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Section 5: History */}
      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <h3 style={hdSm}>Run History</h3>
          <button style={{ ...btnG, fontSize: 11, padding: '4px 10px' }} onClick={() => store.loadHistory()}>
            Refresh
          </button>
        </div>
        {history.length === 0 && (
          <div style={{ color: C.dim, fontSize: 13, padding: '8px 0' }}>No previous runs.</div>
        )}
        {history.map((run) => {
          const isSel = store.selectedRunId === run.id;
          return (
            <div key={run.id} onClick={() => handleHistoryClick(run.id)} style={{
              display: 'flex', justifyContent: 'space-between', alignItems: 'center',
              padding: '8px 10px', borderRadius: 6, marginBottom: 4, cursor: 'pointer',
              background: isSel ? C.bgSurf : 'transparent', transition: 'background 0.15s',
              border: isSel ? `1px solid ${C.accent}40` : '1px solid transparent',
            }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ ...mono, fontSize: 11, color: C.dim }}>{trunc(run.id, 8)}</span>
                  <span style={bdg(statusColor(run.status) + '20', statusColor(run.status))}>{run.status}</span>
                  <span style={{ fontSize: 12, color: C.text }}>{run.agentId}</span>
                </div>
                <div style={{ fontSize: 11, color: C.dim, marginTop: 2 }}>
                  Best: <span style={{ ...mono, color: C.ok }}>{run.bestScore.toFixed(3)}</span>
                  {run.startedAt && <span style={{ marginLeft: 8 }}>{fmtDate(run.startedAt)}</span>}
                </div>
              </div>
              <button style={{ ...btnG, fontSize: 11, padding: '3px 8px', color: C.err }}
                onClick={(e) => { e.stopPropagation(); store.deleteRun(run.id); }}>
                Delete
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default MetaHarnessPanel;
