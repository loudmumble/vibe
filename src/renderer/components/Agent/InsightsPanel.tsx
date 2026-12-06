import React, { useState, useEffect, useCallback } from 'react';

// ─── Types (must match session-insights-engine.ts InsightReport) ────────────

interface FrictionEvent {
  type: string;
  timestamp: number;
  context: string;
  agentId?: string;
  messageId?: string;
  severity: 'low' | 'medium' | 'high';
}

interface SuccessPattern {
  type: string;
  description: string;
  evidence: string;
  promptSnippet?: string;
  agentId?: string;
  timestamp: number;
}

interface SessionAnalytics {
  sessionId: string;
  startTime: number;
  endTime: number;
  durationMinutes: number;
  messageCount: number;
  userMessageCount: number;
  agentMessageCount: number;
  toolCallCount: number;
  toolNames: Record<string, number>;
  primaryAgent: string;
  agentsUsed: string[];
  modelsUsed: string[];
  category: string;
  outcome: string;
  sentiment: string;
  frictionEvents: FrictionEvent[];
  successPatterns: SuccessPattern[];
  languages: string[];
  filesTouched: number;
  estimatedTokensUsed: number;
}

interface InsightReport {
  generatedAt: number;
  period: { from: number; to: number };
  totalSessions: number;
  totalMessages: number;
  totalToolCalls: number;
  summary: string;
  impressiveThings: string[];
  whereThingsGoWrong: {
    theme: string;
    description: string;
    frequency: number;
    recommendation: string;
  }[];
  howYouUseIt: {
    agentsUsed: Record<string, number>;
    toolsUsed: Record<string, number>;
    categoriesWorked: Record<string, number>;
    avgSessionDuration: number;
    avgMessagesPerSession: number;
    peakHours: number[];
    multiSessionOverlap: number;
  };
  whatYouWorkOn: {
    category: string;
    description: string;
    sessionCount: number;
    percentage: number;
  }[];
  frictionSummary: {
    totalFrictionEvents: number;
    topFrictionTypes: { type: string; count: number; severity: string }[];
    frustratedSignals: number;
    satisfiedSignals: number;
    correctiveSignals: number;
  };
  outcomeSummary: {
    achieved: number;
    partially: number;
    notAchieved: number;
    unknown: number;
  };
  featuresToTry: {
    feature: string;
    description: string;
    example: string;
  }[];
  claudeMdRules: string[];
  onTheHorizon: string[];
  topSessions: {
    sessionId: string;
    category: string;
    outcome: string;
    summary: string;
    messageCount: number;
    durationMinutes: number;
    frictionCount: number;
    successCount: number;
  }[];
  timeline: { date: string; sessions: number; messages: number }[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const OUTCOME_COLORS: Record<string, { bg: string; text: string; label: string }> = {
  achieved: { bg: 'bg-emerald-500/20', text: 'text-emerald-400', label: '✓ Achieved' },
  partially_achieved: { bg: 'bg-yellow-500/20', text: 'text-yellow-400', label: '◐ Partial' },
  not_achieved: { bg: 'bg-red-500/20', text: 'text-red-400', label: '✗ Not Achieved' },
  unknown: { bg: 'bg-gray-500/20', text: 'text-gray-400', label: '? Unknown' },
};

const SEVERITY_COLORS: Record<string, string> = {
  low: 'text-yellow-400',
  medium: 'text-orange-400',
  high: 'text-red-400',
};

const FRICTION_ICONS: Record<string, string> = {
  wrong_approach: '🔄',
  buggy_code: '🐛',
  false_completion: '⚠️',
  unauthorized_change: '🚫',
  repeated_attempt: '🔁',
  speculative_debug: '🔍',
  context_degradation: '📉',
  tool_failure: '🔧',
  excessive_exploration: '📖',
  slow_response: '🐌',
};

const CATEGORY_LABELS: Record<string, string> = {
  bug_fix: '🐛 Bug Fix',
  feature_development: '✨ Feature Dev',
  verification: '✅ Verification',
  refactoring: '♻️ Refactoring',
  research: '🔬 Research',
  exploration: '🗺️ Exploration',
  planning: '📋 Planning',
  configuration: '⚙️ Config',
  multi_task: '🔀 Multi-Task',
  unknown: '❓ Unknown',
};

const fmt = (n: number): string => {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
};

const fmtTime = (mins: number): string => {
  if (mins < 60) return `${Math.round(mins)}m`;
  return `${(mins / 60).toFixed(1)}h`;
};

const fmtDate = (ts: number): string => {
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

// ─── Component ────────────────────────────────────────────────────────────────

export const InsightsPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'overview' | 'sessions' | 'friction' | 'recommendations'>('overview');
  const [report, setReport] = useState<InsightReport | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedRule, setCopiedRule] = useState<number | null>(null);

  const loadReport = useCallback(async () => {
    setIsAnalyzing(true);
    setError(null);
    try {
      const result = await window.electronAPI.insightsGetReport();
      if (result?.success && result.report) {
        setReport(result.report as unknown as InsightReport);
      } else {
        setError(result?.error ?? 'No insights data yet. Use the orchestrator to build session history.');
      }
    } catch (err) {
      console.error('Failed to load insights:', err);
      setError('Failed to load insights. Use the orchestrator to build session history first.');
    } finally {
      setIsAnalyzing(false);
    }
  }, []);

  const analyzeCurrentSession = useCallback(async () => {
    setIsAnalyzing(true);
    setError(null);
    try {
      const result = await window.electronAPI.insightsAnalyzeSession();
      if (result?.success) {
        await loadReport();
      } else {
        setError(result?.error ?? 'No active session to analyze.');
      }
    } catch (err) {
      console.error('Failed to analyze session:', err);
      setError('Failed to analyze session.');
    } finally {
      setIsAnalyzing(false);
    }
  }, [loadReport]);

  const copyRule = useCallback(async (rule: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(rule);
      setCopiedRule(idx);
      setTimeout(() => setCopiedRule(null), 2000);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => { loadReport(); }, [loadReport]);

  // ─── Overview Tab ──────────────────────────────────────────────────────────

  const renderOverview = () => {
    if (!report) return null;
    const r = report;
    const maxAgentUsage = Math.max(...Object.values(r.howYouUseIt.agentsUsed), 1);
    const maxToolUsage = Math.max(...Object.values(r.howYouUseIt.toolsUsed), 1);

    return (
      <div className="flex flex-col gap-4 p-3 overflow-y-auto">
        {/* Summary */}
        <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
          <p className="text-xs text-[var(--text-primary)] leading-relaxed">{r.summary}</p>
        </div>

        {/* Stats Row */}
        <div className="grid grid-cols-4 gap-2">
          {[
            { label: 'Sessions', value: r.totalSessions, icon: '📊' },
            { label: 'Messages', value: fmt(r.totalMessages), icon: '💬' },
            { label: 'Tool Calls', value: fmt(r.totalToolCalls), icon: '🔧' },
            { label: 'Avg Duration', value: fmtTime(r.howYouUseIt.avgSessionDuration), icon: '⏱️' },
          ].map(s => (
            <div key={s.label} className="p-2 bg-[var(--bg-tertiary)] rounded text-center">
              <div className="text-[10px] text-[var(--text-muted)]">{s.icon} {s.label}</div>
              <div className="text-sm font-medium text-[var(--text-primary)]">{s.value}</div>
            </div>
          ))}
        </div>

        {/* Impressive Things */}
        {r.impressiveThings.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-emerald-500/20 rounded">
            <h3 className="text-xs font-medium text-emerald-400 mb-2">✨ Impressive Things You Did</h3>
            <ul className="flex flex-col gap-1.5">
              {r.impressiveThings.map((thing, i) => (
                <li key={i} className="text-xs text-[var(--text-primary)] leading-relaxed">{thing}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Where Things Go Wrong */}
        {r.whereThingsGoWrong.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-orange-500/20 rounded">
            <h3 className="text-xs font-medium text-orange-400 mb-2">⚠ Where Things Go Wrong</h3>
            <ul className="flex flex-col gap-2">
              {r.whereThingsGoWrong.map((w, i) => (
                <li key={i} className="text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[var(--text-primary)]">{w.theme}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-400">{w.frequency}×</span>
                  </div>
                  <div className="text-[var(--text-muted)] mt-0.5">{w.description}</div>
                  <div className="text-emerald-400 mt-0.5">→ {w.recommendation}</div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* What You Work On */}
        {r.whatYouWorkOn.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">📂 What You Work On</h3>
            <div className="flex flex-col gap-1.5">
              {r.whatYouWorkOn.slice(0, 6).map(w => (
                <div key={w.category} className="flex items-center justify-between p-1.5 bg-[var(--bg-tertiary)] rounded">
                  <span className="text-xs text-[var(--text-primary)]">
                    {CATEGORY_LABELS[w.category] ?? w.category}
                  </span>
                  <div className="flex items-center gap-2">
                    <div className="w-24 h-1.5 bg-[var(--bg-primary)] rounded-full overflow-hidden">
                      <div className="h-full bg-[var(--accent-primary)]" style={{ width: `${w.percentage}%` }} />
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)]">{w.sessionCount} sessions ({w.percentage}%)</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Agent Usage */}
        {Object.keys(r.howYouUseIt.agentsUsed).length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">🤖 Agent Usage</h3>
            <div className="flex flex-col gap-1">
              {Object.entries(r.howYouUseIt.agentsUsed)
                .sort(([, a], [, b]) => b - a)
                .slice(0, 8)
                .map(([agent, count]) => (
                  <div key={agent} className="flex items-center gap-2">
                    <span className="text-xs text-[var(--text-secondary)] w-20 truncate">{agent}</span>
                    <div className="flex-1 h-1.5 bg-[var(--bg-tertiary)] rounded-full overflow-hidden">
                      <div className="h-full bg-blue-400" style={{ width: `${(count / maxAgentUsage) * 100}%` }} />
                    </div>
                    <span className="text-[10px] text-[var(--text-muted)]">{count}</span>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* Outcome Summary */}
        <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
          <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">📈 Session Outcomes</h3>
          <div className="grid grid-cols-4 gap-2">
            {Object.entries(r.outcomeSummary).map(([key, count]) => {
              const style = OUTCOME_COLORS[key] ?? OUTCOME_COLORS.unknown;
              return (
                <div key={key} className={`p-2 ${style.bg} rounded text-center`}>
                  <div className={`text-lg font-medium ${style.text}`}>{count}</div>
                  <div className="text-[9px] text-[var(--text-muted)]">{style.label}</div>
                </div>
              );
            })}
          </div>
        </div>

        {/* On The Horizon */}
        {r.onTheHorizon.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-blue-500/20 rounded">
            <h3 className="text-xs font-medium text-blue-400 mb-2">🔮 On The Horizon</h3>
            <ul className="flex flex-col gap-1.5">
              {r.onTheHorizon.map((h, i) => (
                <li key={i} className="text-xs text-[var(--text-primary)] leading-relaxed">{h}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  // ─── Sessions Tab ──────────────────────────────────────────────────────────

  const renderSessions = () => {
    if (!report) return null;
    const sessions = report.topSessions;

    return (
      <div className="flex flex-col gap-2 p-3 overflow-y-auto">
        <div className="flex items-center justify-between mb-1">
          <span className="text-xs text-[var(--text-secondary)]">{sessions.length} top sessions</span>
          <button
            onClick={analyzeCurrentSession}
            disabled={isAnalyzing}
            className="px-2 py-1 text-[10px] bg-[var(--accent-primary)] text-white rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
          >
            {isAnalyzing ? 'Analyzing...' : 'Analyze Current Session'}
          </button>
        </div>

        {sessions.length === 0 ? (
          <div className="text-xs text-[var(--text-muted)] text-center py-8">
            No session data yet. Use the orchestrator to build insights over time.
          </div>
        ) : (
          sessions.map((s) => {
            const outcomeStyle = OUTCOME_COLORS[s.outcome] ?? OUTCOME_COLORS.unknown;
            return (
              <div key={s.sessionId} className="p-2.5 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-medium ${outcomeStyle.bg} ${outcomeStyle.text}`}>
                      {outcomeStyle.label}
                    </span>
                    <span className="text-[10px] text-[var(--text-muted)]">
                      {CATEGORY_LABELS[s.category] ?? s.category}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                    <span>💬 {s.messageCount}</span>
                    <span>⏱ {fmtTime(s.durationMinutes)}</span>
                    {s.frictionCount > 0 && <span className="text-orange-400">⚠ {s.frictionCount}</span>}
                    {s.successCount > 0 && <span className="text-emerald-400">✓ {s.successCount}</span>}
                  </div>
                </div>
                <div className="text-xs text-[var(--text-primary)]">{s.summary}</div>
              </div>
            );
          })
        )}

        {/* Timeline */}
        {report.timeline.length > 0 && (
          <div className="mt-2 p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">📅 Activity Timeline</h3>
            <div className="flex items-end gap-1 h-16">
              {report.timeline.slice(-14).map(t => {
                const maxS = Math.max(...report.timeline.map(x => x.sessions), 1);
                const height = (t.sessions / maxS) * 100;
                return (
                  <div key={t.date} className="flex-1 flex flex-col items-center gap-0.5">
                    <div
                      className="w-full bg-[var(--accent-primary)] rounded-t"
                      style={{ height: `${Math.max(height, 4)}%`, minHeight: 2 }}
                    />
                    <span className="text-[8px] text-[var(--text-muted)]">{t.date.slice(5)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  // ─── Friction Tab ─────────────────────────────────────────────────────────

  const renderFriction = () => {
    if (!report) return null;
    const f = report.frictionSummary;

    return (
      <div className="flex flex-col gap-3 p-3 overflow-y-auto">
        {/* Sentiment Overview */}
        <div className="grid grid-cols-4 gap-2">
          {[
            { label: '😤 Frustrated', count: f.frustratedSignals, color: 'text-red-400' },
            { label: '🛑 Corrective', count: f.correctiveSignals, color: 'text-orange-400' },
            { label: '😊 Satisfied', count: f.satisfiedSignals, color: 'text-emerald-400' },
            { label: '⚡ Total Events', count: f.totalFrictionEvents, color: 'text-[var(--text-primary)]' },
          ].map(s => (
            <div key={s.label} className="p-2 bg-[var(--bg-tertiary)] rounded text-center">
              <div className={`text-sm font-medium ${s.color}`}>{s.count}</div>
              <div className="text-[9px] text-[var(--text-muted)]">{s.label}</div>
            </div>
          ))}
        </div>

        {/* Top Friction Types */}
        {f.topFrictionTypes.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">Top Friction Types</h3>
            <div className="flex flex-col gap-1.5">
              {f.topFrictionTypes.map((ft, i) => (
                <div key={i} className="flex items-center justify-between p-1.5 bg-[var(--bg-tertiary)] rounded">
                  <div className="flex items-center gap-2">
                    <span className="text-sm">{FRICTION_ICONS[ft.type] ?? '⚠️'}</span>
                    <span className="text-xs text-[var(--text-primary)]">{ft.type.replace(/_/g, ' ')}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`text-xs ${SEVERITY_COLORS[ft.severity] ?? 'text-yellow-400'}`}>
                      {ft.count}× {ft.severity}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Error Level Distribution */}
        {f.totalFrictionEvents > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">Where Things Go Wrong →</h3>
            <ul className="flex flex-col gap-2">
              {report.whereThingsGoWrong.map((w, i) => (
                <li key={i} className="p-2 bg-[var(--bg-tertiary)] rounded">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[var(--text-primary)]">{w.theme}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-400">{w.frequency}×</span>
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)] mt-1">{w.description}</div>
                  <div className="text-[10px] text-emerald-400 mt-0.5">💡 {w.recommendation}</div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  // ─── Recommendations Tab ───────────────────────────────────────────────────

  const renderRecommendations = () => {
    if (!report) return null;

    return (
      <div className="flex flex-col gap-3 p-3 overflow-y-auto">
        {/* Features to Try */}
        {report.featuresToTry.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-blue-500/20 rounded">
            <h3 className="text-xs font-medium text-blue-400 mb-2">🚀 Features to Try</h3>
            <div className="flex flex-col gap-2">
              {report.featuresToTry.map((f, i) => (
                <div key={i} className="p-2 bg-[var(--bg-tertiary)] rounded">
                  <div className="text-xs font-medium text-[var(--text-primary)]">{f.feature}</div>
                  <div className="text-[10px] text-[var(--text-muted)] mt-0.5">{f.description}</div>
                  <div className="mt-1 p-1.5 bg-[var(--bg-primary)] rounded text-[10px] text-emerald-400 font-mono">
                    {f.example.slice(0, 200)}{f.example.length > 200 ? '...' : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* CLAUDE.md Rules */}
        {report.claudeMdRules.length > 0 && (
          <div className="p-3 bg-[var(--bg-secondary)] border border-[var(--border-primary)] rounded">
            <h3 className="text-xs font-medium text-[var(--text-primary)] mb-2">📋 Generated Project Rules</h3>
            <div className="text-[10px] text-[var(--text-muted)] mb-2">
              Copy these into your project instructions to improve agent behavior:
            </div>
            <div className="flex flex-col gap-1.5">
              {report.claudeMdRules.map((rule, i) => (
                <div key={i} className="flex items-start gap-2 p-2 bg-[var(--bg-tertiary)] rounded group">
                  <span className="text-xs text-[var(--text-primary)] flex-1 leading-relaxed">{rule}</span>
                  <button
                    onClick={() => copyRule(rule, i)}
                    className="text-[9px] text-[var(--accent-primary)] hover:underline shrink-0 opacity-60 group-hover:opacity-100 transition-opacity"
                  >
                    {copiedRule === i ? '✓' : 'Copy'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Refresh Button */}
        <div className="flex gap-2 mt-2">
          <button
            onClick={loadReport}
            disabled={isAnalyzing}
            className="px-3 py-1.5 bg-[var(--accent-primary)] text-white text-xs rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
          >
            {isAnalyzing ? 'Refreshing...' : 'Refresh Insights'}
          </button>
          <button
            onClick={analyzeCurrentSession}
            disabled={isAnalyzing}
            className="px-3 py-1.5 bg-[var(--bg-tertiary)] text-[var(--text-primary)] text-xs rounded hover:bg-[var(--border-primary)] disabled:opacity-50"
          >
            {isAnalyzing ? 'Analyzing...' : 'Analyze Current Session'}
          </button>
        </div>
      </div>
    );
  };

  // ─── Empty State ───────────────────────────────────────────────────────────

  if (!report && !isAnalyzing && !error) {
    return (
      <div className="flex flex-col h-full items-center justify-center bg-[var(--bg-primary)] p-6 text-center">
        <div className="text-4xl mb-4">📊</div>
        <h2 className="text-sm font-medium text-[var(--text-primary)] mb-2">Session Insights</h2>
        <p className="text-xs text-[var(--text-muted)] mb-4 max-w-[280px]">
          Analyze your orchestration sessions to discover what went well, what went wrong,
          and how to improve your prompting and workflows.
        </p>
        <button
          onClick={analyzeCurrentSession}
          disabled={isAnalyzing}
          className="px-4 py-2 bg-[var(--accent-primary)] text-white text-xs rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
        >
          {isAnalyzing ? 'Analyzing...' : 'Analyze Current Session'}
        </button>
      </div>
    );
  }

  if (error && !report) {
    return (
      <div className="flex flex-col h-full items-center justify-center bg-[var(--bg-primary)] p-6 text-center">
        <div className="text-4xl mb-4">📊</div>
        <h2 className="text-sm font-medium text-[var(--text-primary)] mb-2">No Insights Yet</h2>
        <p className="text-xs text-[var(--text-muted)] mb-4 max-w-[280px]">{error}</p>
        <button
          onClick={analyzeCurrentSession}
          disabled={isAnalyzing}
          className="px-4 py-2 bg-[var(--accent-primary)] text-white text-xs rounded hover:bg-[var(--accent-primary-hover)] disabled:opacity-50"
        >
          {isAnalyzing ? 'Analyzing...' : 'Analyze Current Session'}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[var(--bg-primary)]">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--border-primary)]">
        <h2 className="text-xs font-medium text-[var(--text-primary)]">Insights</h2>
        {report && (
          <span className="text-[10px] text-[var(--text-muted)]">
            {report.totalSessions} sessions · {fmt(report.totalMessages)} messages
          </span>
        )}
      </div>

      {/* Tabs */}
      <div className="flex border-b border-[var(--border-primary)]">
        {(['overview', 'sessions', 'friction', 'recommendations'] as const).map(tab => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`px-3 py-1.5 text-[10px] capitalize transition-colors ${
              activeTab === tab
                ? 'text-[var(--accent-primary)] border-b-2 border-[var(--accent-primary)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-auto">
        {isAnalyzing && !report ? (
          <div className="flex items-center justify-center h-full">
            <div className="text-xs text-[var(--text-muted)]">Analyzing sessions...</div>
          </div>
        ) : report ? (
          activeTab === 'overview' ? renderOverview() :
          activeTab === 'sessions' ? renderSessions() :
          activeTab === 'friction' ? renderFriction() :
          renderRecommendations()
        ) : null}
      </div>
    </div>
  );
};

export default InsightsPanel;