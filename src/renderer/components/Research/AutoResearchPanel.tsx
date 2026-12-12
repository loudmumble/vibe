import React, { useEffect, useRef, useState } from 'react';
import NumberInput from '../common/NumberInput';
import { useAutoResearchStore, DEFAULT_CONFIG } from '../../stores/autoResearchStore';
import { DEFAULT_PROGRAM_MD } from '../../../main/orchestrator/autoresearch-types';
import type { Experiment } from '../../../main/orchestrator/autoresearch-types';
import { AUTORESEARCH_EVAL_PRESETS } from '../../../main/orchestrator/autoresearch-presets';

const PHASE_LABELS: Record<string, string> = {
  idle: 'Idle',
  starting: 'Starting…',
  baseline: 'Measuring baseline',
  proposing: 'Proposing change',
  evaluating: 'Evaluating',
  committing: 'Committed',
  reverting: 'Reverted',
  done: 'Done',
  error: 'Error',
};

const PHASE_COLORS: Record<string, string> = {
  idle: 'text-[var(--text-muted)]',
  starting: 'text-blue-400',
  baseline: 'text-blue-400',
  proposing: 'text-yellow-400',
  evaluating: 'text-orange-400',
  committing: 'text-emerald-400',
  reverting: 'text-red-400',
  done: 'text-emerald-400',
  error: 'text-red-400',
};

const PHASE_BG: Record<string, string> = {
  baseline: 'bg-blue-500/10 border-blue-500/30 text-blue-400',
  proposing: 'bg-yellow-500/10 border-yellow-500/30 text-yellow-400',
  evaluating: 'bg-orange-500/10 border-orange-500/30 text-orange-400',
  committing: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400',
  reverting: 'bg-red-500/10 border-red-500/30 text-red-400',
  done: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400',
  error: 'bg-red-500/10 border-red-500/30 text-red-400',
};

// Mini section header with colored left accent
function SectionLabel({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <div className={`flex items-center gap-2 text-[9px] font-semibold uppercase tracking-widest ${color} mb-2`}>
      <div className={`w-0.5 h-3 rounded-full bg-current opacity-70`} />
      {children}
    </div>
  );
}

function FieldHint({ children }: { children: React.ReactNode }) {
  return <p className="mt-0.5 text-[9px] text-[var(--text-muted)] leading-relaxed">{children}</p>;
}

const INPUT_CLS = 'w-full px-2 py-1.5 text-xs bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-primary)] transition-colors';
const SELECT_CLS = 'w-full px-2 py-1.5 text-xs bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)] transition-colors';

function ExperimentRow({ exp, expanded, onToggle, metricDirection }: {
  exp: Experiment;
  expanded: boolean;
  onToggle: () => void;
  metricDirection: 'lower' | 'higher';
}) {
  const delta = exp.metricBefore !== null && exp.metricAfter !== null
    ? (exp.metricAfter - exp.metricBefore).toFixed(4)
    : null;
  const numericDelta = delta !== null ? parseFloat(delta) : null;
  const improved = numericDelta !== null && (metricDirection === 'higher' ? numericDelta > 0 : numericDelta < 0);
  const regressed = numericDelta !== null && (metricDirection === 'higher' ? numericDelta < 0 : numericDelta > 0);
  return (
    <div className={`border rounded overflow-hidden text-xs transition-colors ${exp.kept ? 'border-emerald-500/20' : 'border-[var(--border-primary)]'}`}>
      <button
        onClick={onToggle}
        className="w-full flex items-center gap-2 px-2 py-1.5 text-left hover:bg-[var(--bg-tertiary)] bg-[var(--bg-secondary)]"
      >
        <span className={`shrink-0 text-[10px] w-4 text-center ${exp.kept ? 'text-emerald-400' : 'text-red-400'}`}>
          {exp.kept ? '✓' : '✗'}
        </span>
        <span className="text-[var(--text-muted)] w-5 shrink-0 text-[10px]">#{exp.iteration}</span>
        <span className="flex-1 truncate text-[var(--text-primary)]">{exp.agentProposal}</span>
        {delta !== null && (
          <span className={`shrink-0 font-mono text-[10px] ${improved ? 'text-emerald-400' : regressed ? 'text-red-400' : 'text-[var(--text-muted)]'}`}>
            {numericDelta !== null && numericDelta > 0 ? '+' : ''}{delta}
          </span>
        )}
        <span className="text-[var(--text-muted)] shrink-0 text-[9px]">{expanded ? '▾' : '▸'}</span>
      </button>
      {expanded && (
        <div className="p-2 border-t border-[var(--border-primary)] bg-[var(--bg-primary)] flex flex-col gap-2">
          <div className="flex gap-4 text-[10px] text-[var(--text-muted)]">
            <span>Before: <span className="text-[var(--text-primary)] font-mono">{exp.metricBefore ?? 'N/A'}</span></span>
            <span>After: <span className={`font-mono ${exp.kept ? 'text-emerald-400' : 'text-[var(--text-primary)]'}`}>{exp.metricAfter ?? 'N/A'}</span></span>
            <span>Time: <span className="text-[var(--text-primary)] font-mono">{(exp.durationMs / 1000).toFixed(1)}s</span></span>
          </div>
          {exp.diff && (
            <pre className="text-[10px] font-mono overflow-x-auto bg-[var(--bg-tertiary)] p-2 rounded max-h-48 overflow-y-auto whitespace-pre border border-[var(--border-primary)]">
              {exp.diff}
            </pre>
          )}
          {exp.evalOutput && (
            <pre className="text-[10px] font-mono overflow-x-auto bg-[var(--bg-secondary)] p-2 rounded max-h-32 overflow-y-auto whitespace-pre text-[var(--text-muted)] border border-[var(--border-primary)]">
              {exp.evalOutput.slice(-2000)}
            </pre>
          )}
          {exp.error && (
            <div className="text-red-400 text-[10px] bg-red-500/10 border border-red-500/20 rounded px-2 py-1">{exp.error}</div>
          )}
        </div>
      )}
    </div>
  );
}

export const AutoResearchPanel: React.FC = () => {
  const store = useAutoResearchStore();
  const logRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<'config' | 'running' | 'history'>('config');
  const [expandedExp, setExpandedExp] = useState<string | null>(null);
  const [historyExps, setHistoryExps] = useState<Experiment[]>([]);
  const [programMd, setProgramMd] = useState('');
  const [programMdLoaded, setProgramMdLoaded] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [programMdOpen, setProgramMdOpen] = useState(false);

  const running = store.engineState?.status === 'running';
  const phase = store.progress?.phase ?? 'idle';

  useEffect(() => {
    const cleanup = window.electronAPI.onAutoresearchProgress((raw) => {
      store.handleProgress(raw as unknown as Parameters<typeof store.handleProgress>[0]);
    });
    return cleanup;
  }, []);

  useEffect(() => {
    if (running) setTab('running');
  }, [running]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: 'smooth' });
  }, [store.progressLog]);

  useEffect(() => {
    const wp = store.configForm.workspacePath;
    if (!wp || programMdLoaded) return;
    store.readProgramMd(wp).then(content => {
      const seeded = DEFAULT_PROGRAM_MD
        .replace(/\{metricName\}/g, store.configForm.metricName ?? DEFAULT_CONFIG.metricName)
        .replace(/\{targetFiles\}/g, (store.configForm.targetFiles ?? DEFAULT_CONFIG.targetFiles).join(', '));
      setProgramMd(content || seeded);
      setProgramMdLoaded(true);
    }).catch(() => {});
  }, [store.configForm.workspacePath]);

  const handleBrowse = async () => {
    const result = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
    if (!result.canceled && result.filePaths[0]) {
      store.setConfigForm({ workspacePath: result.filePaths[0] });
      setProgramMdLoaded(false);
    }
  };

  const handleStart = async () => {
    const wp = store.configForm.workspacePath;
    if (wp && programMd) {
      await store.writeProgramMd(wp, programMd);
      store.setConfigForm({ programMd });
    }
    await store.start();
  };

  const handleStop = async () => {
    await store.stop();
  };

  const handleLoadHistory = async () => {
    setTab('history');
    const exps = await store.loadHistory();
    setHistoryExps(exps);
  };

  const experiments = store.engineState?.experiments ?? [];
  const phaseBadge = PHASE_BG[phase];
  const keptCount = experiments.filter(e => e.kept).length;

  return (
    <div className="flex flex-col h-full bg-[var(--bg-primary)]">
      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-[var(--border-primary)] shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-[var(--text-primary)]">AutoResearch</span>
          <span className="text-[9px] px-1.5 py-0.5 bg-purple-500/10 border border-purple-500/20 rounded text-purple-400 font-mono">
            karpathy/autoresearch
          </span>
        </div>
        <div className="flex items-center gap-2">
          {phase !== 'idle' && phaseBadge && (
            <span className={`text-[10px] font-medium px-2 py-0.5 rounded border ${phaseBadge}`}>
              {PHASE_LABELS[phase] ?? phase}
            </span>
          )}
          {phase !== 'idle' && !phaseBadge && (
            <span className={`text-[10px] font-medium ${PHASE_COLORS[phase] ?? 'text-[var(--text-muted)]'}`}>
              {PHASE_LABELS[phase] ?? phase}
            </span>
          )}
          {running && (
            <button
              onClick={handleStop}
              className="px-2 py-0.5 text-[10px] bg-red-500/20 text-red-400 border border-red-500/30 rounded hover:bg-red-500/30 transition-colors"
            >
              ■ Stop
            </button>
          )}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-[var(--border-primary)] shrink-0">
        {(['config', 'running', 'history'] as const).map(t => (
          <button
            key={t}
            onClick={() => { if (t === 'history') handleLoadHistory(); else setTab(t); }}
            className={`px-3 py-1.5 text-xs capitalize transition-colors ${
              tab === t
                ? 'text-[var(--accent-primary)] border-b border-[var(--accent-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            {t}
            {t === 'running' && experiments.length > 0 && (
              <span className="ml-1 text-[9px] px-1 bg-[var(--bg-tertiary)] rounded text-[var(--text-muted)]">
                {experiments.length}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto">

        {/* ── Config tab ─────────────────────────────────────────────────────── */}
        {tab === 'config' && (
          <div className="p-4 flex flex-col gap-4">

            {/* How it works — collapsible guide */}
            <div className="rounded border border-[var(--border-primary)] overflow-hidden">
              <button
                onClick={() => setGuideOpen(v => !v)}
                className="w-full flex items-center justify-between px-3 py-2 text-left bg-[var(--bg-secondary)] hover:bg-[var(--bg-tertiary)] transition-colors"
              >
                <span className="text-[10px] font-medium text-[var(--text-muted)] flex items-center gap-1.5">
                  <span className="text-blue-400">ℹ</span> How AutoResearch works
                </span>
                <span className="text-[var(--text-muted)] text-[9px]">{guideOpen ? '▾' : '▸'}</span>
              </button>
              {guideOpen && (
                <div className="px-3 py-2.5 bg-[var(--bg-secondary)] border-t border-[var(--border-primary)] space-y-1.5 text-[10px] text-[var(--text-muted)] leading-relaxed">
                  <div className="flex gap-2">
                    <span className="text-blue-400 shrink-0 font-mono">1.</span>
                    <span><span className="text-[var(--text-primary)]">Baseline</span> — runs your eval command once to record the starting metric.</span>
                  </div>
                  <div className="flex gap-2">
                    <span className="text-yellow-400 shrink-0 font-mono">2.</span>
                    <span><span className="text-[var(--text-primary)]">Propose</span> — agent edits a target file based on <code className="bg-[var(--bg-tertiary)] px-0.5 rounded">program.md</code> research directions.</span>
                  </div>
                  <div className="flex gap-2">
                    <span className="text-orange-400 shrink-0 font-mono">3.</span>
                    <span><span className="text-[var(--text-primary)]">Evaluate</span> — runs eval again, compares metric.</span>
                  </div>
                  <div className="flex gap-2">
                    <span className="text-emerald-400 shrink-0 font-mono">4.</span>
                    <span>If improved → <span className="text-emerald-400">git commit</span>. If not → <span className="text-red-400">git checkout</span> (reverted). Repeat.</span>
                  </div>
                  <div className="mt-1.5 pt-1.5 border-t border-[var(--border-primary)] text-[9px]">
                    Commits land on your current branch. The eval command must print a number on stdout — the last parseable float is used as the metric.
                  </div>
                </div>
              )}
            </div>

            {/* Workspace */}
            <div>
              <SectionLabel color="text-blue-400">Workspace</SectionLabel>
              <label className="block text-[10px] text-[var(--text-muted)] mb-1">Git repository path</label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={store.configForm.workspacePath ?? ''}
                  onChange={e => {
                    store.setConfigForm({ workspacePath: e.target.value });
                    setProgramMdLoaded(false);
                  }}
                  placeholder="/path/to/your/ml/repo"
                  className={`${INPUT_CLS} flex-1`}
                />
                <button
                  onClick={handleBrowse}
                  className="px-2.5 py-1.5 text-[10px] bg-[var(--bg-tertiary)] border border-[var(--border-primary)] rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] transition-colors whitespace-nowrap shrink-0"
                >
                  Browse…
                </button>
              </div>
              <FieldHint>Must be a git repo — the agent commits improvements here directly on your current branch.</FieldHint>
            </div>

            {/* Eval config */}
            <div>
              <SectionLabel color="text-yellow-400">Evaluation</SectionLabel>
              <div className="flex flex-col gap-2.5">
                <div>
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Target files <span className="text-[var(--text-muted)] font-normal">(comma-separated allow-list — any files, any language; what the agent may edit)</span></label>
                  <input
                    type="text"
                    value={(store.configForm.targetFiles ?? DEFAULT_CONFIG.targetFiles).join(', ')}
                    onChange={e => store.setConfigForm({ targetFiles: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })}
                    placeholder="train.py, src/model.py   (one or many)"
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">
                    Quick Eval Presets <span className="font-normal">(fills command, metric &amp; direction)</span>
                  </label>
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {AUTORESEARCH_EVAL_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() =>
                          store.setConfigForm({
                            evalCommand: preset.evalCommand,
                            metricName: preset.metricName,
                            metricDirection: preset.metricDirection,
                          })
                        }
                        title={`${preset.description} (${preset.ecosystem})`}
                        className="px-2 py-0.5 text-[10px] rounded border border-[var(--border-primary)] bg-[var(--bg-secondary)] text-[var(--text-secondary)] hover:border-[var(--accent-primary)] hover:text-[var(--text-primary)] transition-colors"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Eval command <span className="text-[var(--text-muted)] font-normal">(any shell command — prints a metric)</span></label>
                  <input
                    type="text"
                    value={store.configForm.evalCommand ?? DEFAULT_CONFIG.evalCommand}
                    onChange={e => store.setConfigForm({ evalCommand: e.target.value })}
                    placeholder="python train.py   ·   npm test   ·   go test ./...   ·   cargo test"
                    className={INPUT_CLS}
                  />
                  <FieldHint>Run from the workspace root. Must print the metric as the last number on stdout (e.g. <code className="bg-[var(--bg-tertiary)] px-0.5 rounded">val_loss: 1.2345</code> or just <code className="bg-[var(--bg-tertiary)] px-0.5 rounded">1.2345</code>).</FieldHint>
                </div>
              </div>
            </div>

            {/* Metric */}
            <div>
              <SectionLabel color="text-purple-400">Metric</SectionLabel>
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Name</label>
                  <input
                    type="text"
                    value={store.configForm.metricName ?? DEFAULT_CONFIG.metricName}
                    onChange={e => store.setConfigForm({ metricName: e.target.value })}
                    placeholder="val_loss"
                    className={INPUT_CLS}
                  />
                </div>
                <div className="w-36 shrink-0">
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Goal</label>
                  <select
                    value={store.configForm.metricDirection ?? DEFAULT_CONFIG.metricDirection}
                    onChange={e => store.setConfigForm({ metricDirection: e.target.value as 'lower' | 'higher' })}
                    className={SELECT_CLS}
                  >
                    <option value="lower">↓ lower is better</option>
                    <option value="higher">↑ higher is better</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Run settings */}
            <div>
              <SectionLabel color="text-orange-400">Run settings</SectionLabel>
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Time limit per eval</label>
                  <select
                    value={store.configForm.timeLimitPerEvalMs ?? DEFAULT_CONFIG.timeLimitPerEvalMs}
                    onChange={e => store.setConfigForm({ timeLimitPerEvalMs: parseInt(e.target.value) })}
                    className={SELECT_CLS}
                  >
                    <option value={60_000}>1 min</option>
                    <option value={300_000}>5 min (default)</option>
                    <option value={600_000}>10 min</option>
                    <option value={1800_000}>30 min</option>
                    <option value={3600_000}>1 hour</option>
                  </select>
                </div>
                <div className="flex-1">
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Max iterations</label>
                  <NumberInput
                    min={0}
                    defaultValue={DEFAULT_CONFIG.maxIterations}
                    value={store.configForm.maxIterations ?? DEFAULT_CONFIG.maxIterations}
                    onChange={n => store.setConfigForm({ maxIterations: n })}
                    placeholder="0 = unlimited"
                    className={INPUT_CLS}
                  />
                </div>
                <div className="w-28 shrink-0">
                  <label className="block text-[10px] text-[var(--text-muted)] mb-1">Proposer agent</label>
                  <select
                    value={store.configForm.agentId ?? DEFAULT_CONFIG.agentId}
                    onChange={e => store.setConfigForm({ agentId: e.target.value })}
                    className={SELECT_CLS}
                  >
                    <option value="build">build</option>
                    <option value="sisyphus">sisyphus</option>
                    <option value="atlas">atlas</option>
                    <option value="junior">junior</option>
                  </select>
                </div>
              </div>
              <FieldHint>Max iterations 0 = run indefinitely. Time limit caps each eval run; the agent stops proposing if it exceeds this.</FieldHint>
            </div>

            {/* program.md */}
            <div>
              <button
                onClick={() => setProgramMdOpen(v => !v)}
                className="flex items-center gap-2 w-full text-left mb-2 group"
              >
                <SectionLabel color="text-emerald-400">Research directions (program.md)</SectionLabel>
                <span className="text-[var(--text-muted)] text-[9px] ml-auto">{programMdOpen ? '▾ collapse' : '▸ expand'}</span>
              </button>
              {programMdOpen ? (
                <>
                  <textarea
                    value={programMd}
                    onChange={e => setProgramMd(e.target.value)}
                    rows={12}
                    spellCheck={false}
                    className={`${INPUT_CLS} font-mono resize-none`}
                  />
                  <FieldHint>Written to <code className="bg-[var(--bg-tertiary)] px-0.5 rounded">program.md</code> in the workspace on start. Guide the agent with hypotheses, techniques to try, and things to avoid.</FieldHint>
                </>
              ) : (
                <div
                  onClick={() => setProgramMdOpen(true)}
                  className="px-2 py-1.5 text-[10px] text-[var(--text-muted)] bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded cursor-pointer hover:border-[var(--accent-primary)] transition-colors truncate"
                >
                  {programMd ? programMd.split('\n')[0] || '(empty)' : '(not loaded — set workspace path first)'}
                </div>
              )}
            </div>

            {/* Start button */}
            <button
              onClick={handleStart}
              disabled={running || !store.configForm.workspacePath}
              className={`px-4 py-2 rounded text-xs font-semibold transition-colors ${
                running || !store.configForm.workspacePath
                  ? 'bg-[var(--bg-tertiary)] text-[var(--text-muted)] cursor-not-allowed'
                  : 'bg-[var(--accent-primary)] text-white hover:bg-[var(--accent-primary-hover)] shadow-sm'
              }`}
            >
              {running ? '● Running…' : '▶ Start AutoResearch'}
            </button>
          </div>
        )}

        {/* ── Running tab ────────────────────────────────────────────────────── */}
        {tab === 'running' && (
          <div className="flex flex-col h-full">
            {/* Stats bar */}
            <div className="flex items-center gap-0 shrink-0 border-b border-[var(--border-primary)]">
              <div className="flex-1 flex flex-col items-center py-2 border-r border-[var(--border-primary)]">
                <span className="text-[9px] text-[var(--text-muted)] uppercase tracking-wide">Iteration</span>
                <span className="text-sm font-semibold text-[var(--text-primary)] font-mono leading-tight">
                  {store.engineState?.iteration ?? 0}
                  {(store.configForm.maxIterations ?? 0) > 0 && (
                    <span className="text-[10px] text-[var(--text-muted)] font-normal"> / {store.configForm.maxIterations}</span>
                  )}
                </span>
              </div>
              <div className="flex-1 flex flex-col items-center py-2 border-r border-[var(--border-primary)]">
                <span className="text-[9px] text-[var(--text-muted)] uppercase tracking-wide">Baseline</span>
                <span className="text-sm font-semibold text-blue-400 font-mono leading-tight">
                  {store.engineState?.baselineMetric ?? '—'}
                </span>
              </div>
              <div className="flex-1 flex flex-col items-center py-2 border-r border-[var(--border-primary)]">
                <span className="text-[9px] text-[var(--text-muted)] uppercase tracking-wide">Best</span>
                <span className="text-sm font-semibold text-emerald-400 font-mono leading-tight">
                  {store.engineState?.bestMetric ?? '—'}
                </span>
              </div>
              <div className="flex-1 flex flex-col items-center py-2">
                <span className="text-[9px] text-[var(--text-muted)] uppercase tracking-wide">Kept</span>
                <span className="text-sm font-semibold text-[var(--text-primary)] font-mono leading-tight">
                  <span className="text-emerald-400">{keptCount}</span>
                  <span className="text-[10px] text-[var(--text-muted)] font-normal"> / {experiments.length}</span>
                </span>
              </div>
            </div>

            {/* Phase pipeline strip */}
            {phase !== 'idle' && (
              <div className="flex items-center px-3 py-1.5 gap-1 border-b border-[var(--border-primary)] bg-[var(--bg-secondary)] shrink-0 overflow-x-auto">
                {(['baseline', 'proposing', 'evaluating', phase === 'reverting' ? 'reverting' : 'committing'] as const).map((p, i) => (
                  <React.Fragment key={p}>
                    {i > 0 && <span className="text-[var(--text-muted)] text-[9px] shrink-0">→</span>}
                    <span className={`text-[9px] px-1.5 py-0.5 rounded transition-all shrink-0 ${
                      phase === p
                        ? (PHASE_BG[p] ?? 'bg-[var(--bg-tertiary)] text-[var(--text-primary)]') + ' border font-medium'
                        : 'text-[var(--text-muted)]'
                    }`}>
                      {PHASE_LABELS[p]}
                    </span>
                  </React.Fragment>
                ))}
              </div>
            )}

            {/* Progress log */}
            <div
              ref={logRef}
              className="shrink-0 h-28 overflow-y-auto px-3 py-2 border-b border-[var(--border-primary)] font-mono text-[10px] text-[var(--text-muted)] bg-[var(--bg-secondary)]"
            >
              {store.progressLog.length === 0 && (
                <span className="text-[var(--text-muted)] italic">Waiting for run to start…</span>
              )}
              {store.progressLog.map((line, i) => (
                <div key={i} className="leading-relaxed">{line}</div>
              ))}
            </div>

            {/* Experiments list */}
            <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-1.5">
              {experiments.length === 0 && (
                <div className="text-xs text-[var(--text-muted)] text-center mt-10 leading-relaxed">
                  {running
                    ? <><span className="block text-orange-400 mb-1">● Running baseline…</span>First result will appear after baseline + first proposal.</>
                    : 'No experiments yet. Configure and start AutoResearch.'}
                </div>
              )}
              {[...experiments].reverse().map(exp => (
                <ExperimentRow
                  key={exp.id}
                  exp={exp}
                  expanded={expandedExp === exp.id}
                  onToggle={() => setExpandedExp(expandedExp === exp.id ? null : exp.id)}
                  metricDirection={store.configForm.metricDirection ?? DEFAULT_CONFIG.metricDirection}
                />
              ))}
            </div>
          </div>
        )}

        {/* ── History tab ────────────────────────────────────────────────────── */}
        {tab === 'history' && (
          <div className="p-3 flex flex-col gap-1.5">
            {historyExps.length === 0 && (
              <div className="text-xs text-[var(--text-muted)] text-center mt-10 leading-relaxed">
                No experiment history found.<br />
                <span className="text-[9px]">History is saved to <code className="bg-[var(--bg-tertiary)] px-0.5 rounded">~/.vibe/autoresearch/</code></span>
              </div>
            )}
            {[...historyExps].reverse().map(exp => (
              <ExperimentRow
                key={exp.id}
                exp={exp}
                expanded={expandedExp === exp.id}
                onToggle={() => setExpandedExp(expandedExp === exp.id ? null : exp.id)}
                metricDirection={store.configForm.metricDirection ?? DEFAULT_CONFIG.metricDirection}
              />
            ))}
            {historyExps.length > 0 && (
              <button
                onClick={() => {
                  const header = 'iteration\tmetric_before\tmetric_after\tkept\tproposal\n';
                  const rows = historyExps.map(e =>
                    [e.iteration, e.metricBefore ?? 'N/A', e.metricAfter ?? 'N/A', e.kept ? 'kept' : 'reverted', e.agentProposal.slice(0, 120)].join('\t')
                  ).join('\n');
                  const blob = new Blob([header + rows], { type: 'text/tab-separated-values' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = 'results.tsv';
                  a.click();
                  URL.revokeObjectURL(url);
                }}
                className="mt-2 px-3 py-1.5 text-xs bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] transition-colors"
              >
                Download results.tsv
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default AutoResearchPanel;
