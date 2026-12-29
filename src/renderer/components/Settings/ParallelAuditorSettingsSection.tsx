import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

export interface AuditorSlotView {
  id: string;
  provider: string;
  model: string;
  label?: string;
  enabled: boolean;
}

interface AuditorConfigView {
  enabled: boolean;
  auditorProvider?: string;
  auditorModel?: string;
  auditors?: AuditorSlotView[];
  minSeverity: 'critical' | 'high' | 'medium' | 'low';
  maxRounds: number;
  autoRemediate: boolean;
}

interface AuditorRunResult {
  provider: string;
  model: string;
  label?: string;
  durationMs: number;
  findingsCount: number;
  error?: string;
}

export const ParallelAuditorSettingsSection: React.FC = () => {
  const providers = useOrchestratorStore((s) => s.providers);
  const providerModels = useOrchestratorStore((s) => s.providerModels);
  const setStoreAutoAudit = useOrchestratorStore((s) => s.setAutoAuditEnabled);
  const activeCwd = useOrchestratorStore((s) => s.cwd);

  const [config, setConfig] = useState<AuditorConfigView | null>(null);
  const [busy, setBusy] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastRunSummary, setLastRunSummary] = useState<{
    status: string;
    totalDurationMs: number;
    findings: number;
    auditorRuns: AuditorRunResult[];
    reason?: string;
  } | null>(null);

  const modelOptions = useMemo(() => {
    const providerNameById = new Map<string, string>(providers.map((p) => [p.id, p.displayName || p.id]));
    return providerModels.map((m) => {
      const endpointName = m.metadata?.endpointName?.trim();
      const providerLabel = endpointName
        ? `Local · ${endpointName}`
        : (providerNameById.get(m.provider) ?? m.provider);
      const label = `${providerLabel} — ${m.displayName || m.id}`;
      return {
        key: `${m.provider}::${m.id}`,
        provider: m.provider,
        model: m.id,
        label,
      };
    });
  }, [providers, providerModels]);

  const loadConfig = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.auditorGetConfig !== 'function') return;
      const res = await window.electronAPI.auditorGetConfig();
      if (res?.success && res.config) {
        setConfig(res.config);
        setStoreAutoAudit(res.config.enabled);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [setStoreAutoAudit]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const savePatch = useCallback(async (patch: Record<string, unknown>) => {
    if (typeof window.electronAPI?.auditorSetConfig !== 'function') return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.auditorSetConfig(patch);
      if (res?.success && res.config) {
        setConfig(res.config);
        setStoreAutoAudit(res.config.enabled);
      } else if (res?.error) {
        setError(res.error);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [setStoreAutoAudit]);

  const slots: AuditorSlotView[] = useMemo(() => {
    if (!config) return [];
    if (Array.isArray(config.auditors)) return config.auditors;
    if (config.auditorModel) {
      return [
        {
          id: 'aud-1',
          provider: config.auditorProvider || 'llamacpp',
          model: config.auditorModel,
          enabled: true,
        },
      ];
    }
    return [];
  }, [config]);

  const handleAddSlot = () => {
    const usedKeys = new Set(slots.map((s) => `${s.provider}::${s.model}`));
    const nextCandidate =
      modelOptions.find((o) => !usedKeys.has(o.key)) ?? modelOptions[0];
    if (!nextCandidate) return;
    const nextSlots: AuditorSlotView[] = [
      ...slots,
      {
        id: `aud-${Date.now().toString(36)}`,
        provider: nextCandidate.provider,
        model: nextCandidate.model,
        label: nextCandidate.label,
        enabled: true,
      },
    ];
    void savePatch({ auditors: nextSlots });
  };

  const handleUpdateSlotModel = (index: number, optionKey: string) => {
    const chosen = modelOptions.find((o) => o.key === optionKey);
    if (!chosen) return;
    const nextSlots = slots.map((s, i) =>
      i === index
        ? { ...s, provider: chosen.provider, model: chosen.model, label: chosen.label }
        : s,
    );
    void savePatch({ auditors: nextSlots });
  };

  const handleToggleSlot = (index: number, enabled: boolean) => {
    const nextSlots = slots.map((s, i) => (i === index ? { ...s, enabled } : s));
    void savePatch({ auditors: nextSlots });
  };

  const handleRemoveSlot = (index: number) => {
    const nextSlots = slots.filter((_, i) => i !== index);
    void savePatch({ auditors: nextSlots });
  };

  const handleRunNow = async () => {
    if (typeof window.electronAPI?.auditorRunNow !== 'function') return;
    setRunningNow(true);
    setError(null);
    setLastRunSummary(null);
    try {
      const res = await window.electronAPI.auditorRunNow(activeCwd || undefined) as {
        success: boolean;
        error?: string;
        report?: {
          status: string;
          reason?: string;
          totalDurationMs: number;
          totals?: { findings: number };
          rounds?: Array<{ auditorRuns?: AuditorRunResult[] }>;
        };
      };
      if (!res?.success || !res.report) {
        setError(res?.error || 'Audit run failed');
        return;
      }
      setLastRunSummary({
        status: res.report.status,
        totalDurationMs: res.report.totalDurationMs,
        findings: res.report.totals?.findings ?? 0,
        auditorRuns: res.report.rounds?.[0]?.auditorRuns ?? [],
        reason: res.report.reason,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningNow(false);
    }
  };

  if (!config) return null;

  const activeSlotsCount = slots.filter((s) => s.enabled).length;

  return (
    <div className="panel p-3 space-y-2.5" data-testid="parallel-auditor-section">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h3 className="text-xs font-semibold text-mauve uppercase tracking-widest flex items-center gap-1.5">
            <span>🔍</span>
            <span>Parallel Code Auditors (Multi-Endpoint)</span>
            <span
              className={`text-[10px] font-normal normal-case tracking-normal px-1.5 py-0.5 rounded ${
                config.enabled ? 'bg-green/15 text-green' : 'bg-surface1 text-subtext0'
              }`}
            >
              {config.enabled ? 'Auto-Audit ON' : 'Manual'}
            </span>
          </h3>
          <p className="text-[10px] text-subtext0 mt-0.5">
            Assign one or more models across separate local endpoints to audit diffs{' '}
            <span className="text-text font-medium">simultaneously</span> and merge consensus findings
            without VRAM swapping.
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={runningNow || busy}
            onClick={() => void handleRunNow()}
            className="btn-secondary text-[11px] px-2 py-0.5 disabled:opacity-40"
            title="Run configured auditors in parallel against current working-tree changes"
          >
            {runningNow ? '⏳ Auditing…' : '▶ Run Audit Now'}
          </button>
          <button
            type="button"
            disabled={busy || modelOptions.length === 0}
            onClick={handleAddSlot}
            className="btn-secondary text-[11px] px-2 py-0.5 disabled:opacity-40"
            title={modelOptions.length === 0 ? 'Configure a local endpoint or provider first' : 'Add another concurrent auditor model'}
          >
            + Add Auditor
          </button>
        </div>
      </div>

      {error && (
        <div className="text-[11px] text-red bg-red/10 border border-red/30 rounded px-2 py-1" role="alert">
          {error}
        </div>
      )}

      <label className="flex items-center gap-2 text-xs text-subtext1 cursor-pointer">
        <input
          type="checkbox"
          checked={config.enabled}
          disabled={busy}
          onChange={(e) => void savePatch({ enabled: e.target.checked })}
        />
        Automatically run parallel audit &amp; remediation after agent edits finish
      </label>

      {/* Auditor Slots List */}
      {slots.length === 0 ? (
        <div className="rounded border border-dashed border-surface1 bg-surface0/30 p-2.5 text-[11px] text-subtext0">
          No explicit auditor models pinned — Vibe will auto-pick a single distinct model. Click{' '}
          <span className="text-text font-medium">+ Add Auditor</span> to run 2+ endpoint models concurrently.
        </div>
      ) : (
        <div className="space-y-1.5">
          {slots.map((slot, idx) => {
            const currentKey = `${slot.provider}::${slot.model}`;
            const hasOption = modelOptions.some((o) => o.key === currentKey);
            return (
              <div
                key={slot.id + '-' + idx}
                className="flex items-center gap-2 bg-surface0/70 border border-surface1 rounded px-2 py-1.5"
              >
                <input
                  type="checkbox"
                  checked={slot.enabled}
                  disabled={busy}
                  onChange={(e) => handleToggleSlot(idx, e.target.checked)}
                  title="Enable or pause this parallel auditor"
                />
                <span className="text-[10px] font-mono text-overlay1 shrink-0">#{idx + 1}</span>
                <select
                  value={currentKey}
                  disabled={busy}
                  onChange={(e) => handleUpdateSlotModel(idx, e.target.value)}
                  className="input text-xs py-0.5 flex-1 min-w-0"
                >
                  {!hasOption && (
                    <option value={currentKey}>
                      {slot.label || `${slot.provider}/${slot.model}`} (saved)
                    </option>
                  )}
                  {modelOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleRemoveSlot(idx)}
                  className="text-xs text-subtext0 hover:text-red px-1 shrink-0"
                  title="Remove auditor slot"
                  aria-label="Remove auditor slot"
                >
                  ✕
                </button>
              </div>
            );
          })}
          {activeSlotsCount >= 2 && (
            <p className="text-[10px] text-green">
              ✓ {activeSlotsCount} auditors will execute concurrently across their endpoints and merge consensus findings.
            </p>
          )}
        </div>
      )}

      {/* Compact Severity + Rounds row */}
      <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
        <label className="space-y-0.5">
          <span className="text-[10px] text-subtext0 block">Minimum Severity to Remediate</span>
          <select
            className="input text-xs py-1 w-full"
            value={config.minSeverity}
            disabled={busy}
            onChange={(e) => void savePatch({ minSeverity: e.target.value })}
          >
            <option value="critical">Critical only</option>
            <option value="high">High &amp; Critical (recommended)</option>
            <option value="medium">Medium &amp; above</option>
            <option value="low">All (Low &amp; above)</option>
          </select>
        </label>
        <label className="space-y-0.5">
          <span className="text-[10px] text-subtext0 block">Max Audit Rounds (1–5)</span>
          <input
            type="number"
            min={1}
            max={5}
            className="input text-xs py-1 w-full font-mono"
            value={config.maxRounds}
            disabled={busy}
            onChange={(e) => void savePatch({ maxRounds: Number(e.target.value) || 2 })}
          />
        </label>
      </div>

      {lastRunSummary && (
        <div className="rounded border border-surface1 bg-surface0/40 p-2 text-[11px] space-y-1">
          <div className="flex items-center justify-between">
            <span className="font-medium text-text">
              Result: <span className="font-mono text-mauve">{lastRunSummary.status}</span> ·{' '}
              {lastRunSummary.findings} finding(s)
            </span>
            <span className="font-mono text-[10px] text-subtext0">
              {(lastRunSummary.totalDurationMs / 1000).toFixed(1)}s wall-clock
            </span>
          </div>
          {lastRunSummary.reason && (
            <p className="text-[10px] text-subtext0">{lastRunSummary.reason}</p>
          )}
          {lastRunSummary.auditorRuns.length > 0 && (
            <div className="space-y-0.5 pt-0.5">
              {lastRunSummary.auditorRuns.map((r, i) => (
                <div key={`${r.provider}:${r.model}:${i}`} className="flex items-center justify-between text-[10px] font-mono">
                  <span className="truncate text-subtext1">{r.label || `${r.provider}/${r.model}`}</span>
                  {r.error ? (
                    <span className="text-red shrink-0 ml-2">err: {r.error}</span>
                  ) : (
                    <span className="text-green shrink-0 ml-2">
                      {r.findingsCount} findings · {(r.durationMs / 1000).toFixed(1)}s
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ParallelAuditorSettingsSection;
