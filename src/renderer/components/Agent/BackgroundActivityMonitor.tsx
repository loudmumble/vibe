import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface BackgroundActivityView {
  id: string;
  kind: string;
  label: string;
  detail?: string;
  startedAt: number;
  status?: 'running' | 'stopping' | 'stop_failed';
  stopError?: string;
}

function formatElapsed(startedAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

const KIND_BADGE: Record<string, string> = {
  'meta-harness': 'bg-mauve/20 text-mauve border-mauve/30',
  'passive-optimizer': 'bg-mauve/20 text-mauve border-mauve/30',
  'memory-extraction': 'bg-blue/20 text-blue border-blue/30',
  autoresearch: 'bg-teal/20 text-teal border-teal/30',
  benchmark: 'bg-peach/20 text-peach border-peach/30',
  'parallel-session': 'bg-yellow/20 text-yellow border-yellow/30',
};

const BackgroundActivityMonitor: React.FC = () => {
  const [activities, setActivities] = useState<BackgroundActivityView[]>([]);
  const [passiveOptEnabled, setPassiveOptEnabled] = useState(false);
  const [llmMemExtractEnabled, setLlmMemExtractEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [savingPref, setSavingPref] = useState(false);
  const [prefError, setPrefError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const containerRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await window.electronAPI.orchestratorBackgroundActivities();
      if (res?.success) {
        setActivities(res.activities ?? []);
        if (typeof res.passiveOptimizationEnabled === 'boolean') {
          setPassiveOptEnabled(res.passiveOptimizationEnabled);
        }
        if (typeof res.llmMemoryExtractionEnabled === 'boolean') {
          setLlmMemExtractEnabled(res.llmMemoryExtractionEnabled);
        }
      }
    } catch {
      // Ignore before orchestrator initializes
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unsub = window.electronAPI.onOrchestratorBackgroundActivities?.((next) => {
      setActivities(Array.isArray(next) ? next : []);
    });
    return () => {
      unsub?.();
    };
  }, [refresh]);

  // Live elapsed counter only while open and tasks are active
  useEffect(() => {
    if (!open || activities.length === 0) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open, activities.length]);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [open]);

  const handleStopOne = async (id: string) => {
    try {
      const res = await window.electronAPI.orchestratorStopBackgroundActivity(id);
      if (res?.success && Array.isArray(res.activities)) {
        setActivities(res.activities);
      }
    } catch {
      // ignore
    }
  };

  const handleStopAll = async () => {
    try {
      const res = await window.electronAPI.orchestratorStopAllBackgroundActivities();
      if (res?.success && Array.isArray(res.activities)) {
        setActivities(res.activities);
      }
    } catch {
      // ignore
    }
  };

  const handleTogglePref = async (patch: { passiveOptimizationEnabled?: boolean; llmMemoryExtractionEnabled?: boolean }) => {
    setSavingPref(true);
    setPrefError(null);
    try {
      const res = await window.electronAPI.orchestratorSetBackgroundPreferences(patch);
      if (typeof res?.passiveOptimizationEnabled === 'boolean') {
        setPassiveOptEnabled(res.passiveOptimizationEnabled);
      }
      if (typeof res?.llmMemoryExtractionEnabled === 'boolean') {
        setLlmMemExtractEnabled(res.llmMemoryExtractionEnabled);
      }
      if (!res?.success) {
        setPrefError(res?.error || 'Failed to save background preference. Previous setting remains active.');
      }
    } catch (err: unknown) {
      setPrefError(err instanceof Error ? err.message : 'Failed to save background preference.');
      void refresh();
    } finally {
      setSavingPref(false);
    }
  };

  const count = activities.length;
  const hasStopFailed = activities.some((a) => a.status === 'stop_failed');
  const allStopping = count > 0 && activities.every((a) => a.status === 'stopping');

  return (
    <div ref={containerRef} className="relative flex-shrink-0">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void refresh();
        }}
        className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-mono transition-colors ${
          hasStopFailed
            ? 'bg-red/15 text-red border-red/40 hover:bg-red/25'
            : count > 0
              ? 'bg-yellow/15 text-yellow border-yellow/40 hover:bg-yellow/25 animate-pulse'
              : 'bg-surface0 text-subtext0 border-surface1 hover:text-text hover:border-surface2'
        }`}
        title={
          hasStopFailed
            ? 'One or more background tasks failed to stop — click to retry'
            : count > 0
              ? `${count} background agent/LLM task(s) ${allStopping ? 'stopping' : 'running'} — click to inspect or stop`
              : 'No background LLM tasks running — click to view background controls'
        }
      >
        <span>{hasStopFailed ? '⚠' : count > 0 ? '⚡' : '●'}</span>
        <span>
          {count > 0
            ? `${count} bg${allStopping ? ' (stopping)' : ''}: ${activities[0]?.label ?? 'running'}${count > 1 ? ` +${count - 1}` : ''}`
            : 'BG: idle'}
        </span>
      </button>

      {open && (
        <div className="fixed sm:absolute bottom-8 left-2 sm:left-0 sm:bottom-full sm:mb-2 w-80 bg-surface0 border border-surface2 rounded-lg shadow-2xl z-50 overflow-hidden text-left">
          <div className="flex items-center justify-between px-3 py-2 bg-mantle border-b border-surface1">
            <span className="text-[11px] font-semibold text-text">Background Agents &amp; LLM Tasks</span>
            {count > 0 && (
              <button
                type="button"
                onClick={() => void handleStopAll()}
                className="px-2 py-0.5 rounded text-[10px] font-medium bg-red/20 text-red border border-red/30 hover:bg-red/35 transition-colors"
              >
                ■ Stop All ({count})
              </button>
            )}
          </div>

          {/* Active background list */}
          <div className="max-h-48 overflow-y-auto divide-y divide-surface1/60">
            {count === 0 ? (
              <div className="px-3 py-2.5 text-[11px] text-subtext0">
                No background LLM or agent tasks are currently running on the backend.
              </div>
            ) : (
              activities.map((item) => {
                const isStopping = item.status === 'stopping';
                const isStopFailed = item.status === 'stop_failed';
                return (
                  <div key={item.id} className="px-3 py-2 flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11px] font-semibold text-text truncate">{item.label}</span>
                        <span
                          className={`px-1 py-0.2 rounded border text-[9px] font-mono ${
                            KIND_BADGE[item.kind] ?? 'bg-surface1 text-subtext0 border-surface2'
                          }`}
                        >
                          {item.kind}
                        </span>
                        {isStopping && (
                          <span className="px-1 py-0.2 rounded border text-[9px] font-mono bg-peach/20 text-peach border-peach/30">
                            stopping…
                          </span>
                        )}
                        {isStopFailed && (
                          <span className="px-1 py-0.2 rounded border text-[9px] font-mono bg-red/20 text-red border-red/30">
                            stop failed
                          </span>
                        )}
                      </div>
                      {item.detail && (
                        <div className="text-[10px] text-subtext0 truncate mt-0.5" title={item.detail}>
                          {item.detail}
                        </div>
                      )}
                      {isStopFailed && item.stopError && (
                        <div className="text-[10px] text-red truncate mt-0.5" title={item.stopError}>
                          {item.stopError}
                        </div>
                      )}
                      <div className="text-[9px] text-overlay1 font-mono mt-0.5">
                        {isStopping ? 'awaiting shutdown' : isStopFailed ? 'stop failed' : 'running'} · {formatElapsed(item.startedAt, now)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleStopOne(item.id)}
                      className="px-2 py-1 rounded text-[10px] bg-red/15 text-red border border-red/30 hover:bg-red/30 transition-colors flex-shrink-0"
                      title={isStopFailed ? `Retry stopping ${item.label}` : `Stop ${item.label}`}
                    >
                      {isStopFailed ? '↻ Retry' : isStopping ? '■ Stopping' : '■ Stop'}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Opt-in background LLM toggles */}
          <div className="px-3 py-2 bg-mantle/80 border-t border-surface1 space-y-2">
            <div className="text-[9px] uppercase tracking-wider font-semibold text-subtext0">
              Background LLM Permissions (Opt-In)
            </div>
            {prefError && (
              <div className="text-[10px] text-red bg-red/10 border border-red/30 rounded px-2 py-1">
                {prefError}
              </div>
            )}
            <label className="flex items-start gap-2 text-[10px] text-text cursor-pointer">
              <input
                type="checkbox"
                checked={passiveOptEnabled}
                disabled={savingPref}
                onChange={(e) => void handleTogglePref({ passiveOptimizationEnabled: e.target.checked })}
                className="accent-mauve mt-0.5"
              />
              <span>
                <span className="font-medium">Auto Meta-Harness Optimization</span>
                <span className="block text-[9px] text-subtext0">
                  Off by default. When on, runs background Meta-Harness evals after 10 traces.
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-[10px] text-text cursor-pointer">
              <input
                type="checkbox"
                checked={llmMemExtractEnabled}
                disabled={savingPref}
                onChange={(e) => void handleTogglePref({ llmMemoryExtractionEnabled: e.target.checked })}
                className="accent-mauve mt-0.5"
              />
              <span>
                <span className="font-medium">LLM Memory Extraction</span>
                <span className="block text-[9px] text-subtext0">
                  Off by default (no generative LLM calls; local heuristics still run and may call your configured local embedding endpoint when saving a memory). When enabled, sends your unquoted message (excluding assistant output) to your tier-routed provider, which may differ from the foreground chat model (including cloud providers if configured), and saves only verbatim facts verified against your message.
                </span>
              </span>
            </label>
          </div>
        </div>
      )}
    </div>
  );
};

export default BackgroundActivityMonitor;
