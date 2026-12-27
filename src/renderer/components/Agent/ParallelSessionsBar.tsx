import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

type ParallelEngine = 'pi' | 'mythos' | 'legacy';

interface ParallelSlotView {
  slotId: string;
  label: string;
  cwd: string;
  baseCwd: string;
  isolatedWorktree: boolean;
  worktreePath?: string;
  agentId: string;
  engine: string;
  status: 'idle' | 'running' | 'completed' | 'error' | 'aborted';
  requestId?: string;
  lastPrompt?: string;
  outputPreview: string;
  error?: string;
}

interface GpuSchedulerView {
  activeCount: number;
  queuedCount: number;
  activeSlots: Array<{ slotId: string; provider: string; model: string }>;
  queuedSlots: Array<{ slotId: string; provider: string; model: string }>;
}

export const ParallelSessionsBar: React.FC<{ cwd: string }> = ({ cwd }) => {
  const selectedSlotId = useOrchestratorStore((s) => s.selectedParallelSlotId);
  const setSelectedSlotId = useOrchestratorStore((s) => s.setSelectedParallelSlotId);
  const promptInput = useOrchestratorStore((s) => s.parallelSlotPromptDraft);
  const setPromptInput = useOrchestratorStore((s) => s.setParallelSlotPromptDraft);
  const isolatedWorktree = useOrchestratorStore((s) => s.parallelSlotIsolatedWorktree);
  const setIsolatedWorktree = useOrchestratorStore((s) => s.setParallelSlotIsolatedWorktree);
  const engine = useOrchestratorStore((s) => s.parallelSlotEngine);
  const setEngine = useOrchestratorStore((s) => s.setParallelSlotEngine);
  const recentProjects = useOrchestratorStore((s) => s.recentProjects);
  const setStoreCwd = useOrchestratorStore((s) => s.setCwd);

  const [slots, setSlots] = useState<ParallelSlotView[]>([]);
  const [gpu, setGpu] = useState<GpuSchedulerView | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [customSlotCwd, setCustomSlotCwd] = useState<string>('');
  const [projectFilter, setProjectFilter] = useState<string>('__all__');
  const [diffText, setDiffText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const effectiveSlotCwd = customSlotCwd || cwd;
  const projectBasename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() || p;

  const projectChoices = Array.from(
    new Set(
      [
        effectiveSlotCwd,
        cwd,
        ...recentProjects,
        ...slots.map((s) => s.baseCwd || s.cwd),
      ].filter((p): p is string => Boolean(p && p.trim())),
    ),
  );

  const slotProjects = Array.from(
    new Set(slots.map((s) => s.baseCwd || s.cwd).filter((p): p is string => Boolean(p && p.trim()))),
  );

  const visibleSlots =
    projectFilter === '__all__'
      ? slots
      : slots.filter((s) => (s.baseCwd || s.cwd) === projectFilter);

  const handleBrowseSlotProject = async () => {
    if (typeof window.electronAPI?.openFileDialog !== 'function') return;
    try {
      const r = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
      if (!r.canceled && r.filePaths[0]) {
        setCustomSlotCwd(r.filePaths[0]);
      }
    } catch {
      // Non-fatal
    }
  };

  const replaceSlotsWithFlushRef = useRef<((incoming: ParallelSlotView[]) => void) | null>(null);

  const replaceSlotsSafely = useCallback((incoming: ParallelSlotView[]) => {
    if (replaceSlotsWithFlushRef.current) {
      replaceSlotsWithFlushRef.current(incoming);
    } else {
      setSlots(incoming);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (typeof window.electronAPI?.sessionsListSlots !== 'function') return;
    try {
      const res = await window.electronAPI.sessionsListSlots();
      if (res.success) {
        replaceSlotsSafely((res.slots as unknown as ParallelSlotView[]) ?? []);
        if (res.gpu) setGpu(res.gpu);
      }
    } catch {
      // Non-fatal
    }
  }, [replaceSlotsSafely]);

  useEffect(() => {
    let rafId: number | null = null;
    const pendingPreviews = new Map<string, { accumulated?: string; delta: string }>();

    const applyPendingPreviews = () => {
      if (pendingPreviews.size === 0) return;
      const batch = new Map(pendingPreviews);
      pendingPreviews.clear();
      setSlots((prev) =>
        prev.map((s) => {
          const update = batch.get(s.slotId);
          if (!update) return s;
          const nextPreview =
            update.accumulated !== undefined
              ? update.accumulated + update.delta
              : s.outputPreview + update.delta;
          return { ...s, outputPreview: nextPreview.slice(-4000) };
        }),
      );
    };

    replaceSlotsWithFlushRef.current = (incoming: ParallelSlotView[]) => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (pendingPreviews.size === 0) {
        setSlots(incoming);
        return;
      }
      const batch = new Map(pendingPreviews);
      pendingPreviews.clear();
      setSlots((prev) => {
        const prevById = new Map(prev.map((s) => [s.slotId, s]));
        return incoming.map((s) => {
          const update = batch.get(s.slotId);
          if (!update || s.status !== 'running') return s;
          const base = prevById.get(s.slotId)?.outputPreview ?? s.outputPreview;
          const flushed = (
            update.accumulated !== undefined
              ? update.accumulated + update.delta
              : base + update.delta
          ).slice(-4000);
          // Keep flushed preview if it incorporates deltas newer than the snapshot;
          // otherwise the snapshot already includes them (avoid double-appending).
          if (flushed.length > s.outputPreview.length) {
            return { ...s, outputPreview: flushed };
          }
          return s;
        });
      });
    };

    void refresh();
    if (typeof window.electronAPI?.onOrchestratorSlotStream !== 'function') {
      return () => {
        replaceSlotsWithFlushRef.current = null;
      };
    }

    const onFrame = () => {
      rafId = null;
      applyPendingPreviews();
    };

    const unsub = window.electronAPI.onOrchestratorSlotStream((ev) => {
      if (ev.type === 'slot_status' && ev.slot) {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        applyPendingPreviews();
        const updated = ev.slot as unknown as ParallelSlotView;
        setSlots((prev) => {
          const exists = prev.some((s) => s.slotId === updated.slotId);
          return exists ? prev.map((s) => (s.slotId === updated.slotId ? updated : s)) : [...prev, updated];
        });
        if (updated.status === 'completed' || updated.status === 'error' || updated.status === 'aborted') {
          void refresh();
        }
      } else if (ev.type === 'text' && typeof ev.slotId === 'string') {
        const hasAccumulated = typeof ev.accumulated === 'string';
        const chunk = typeof ev.delta === 'string' ? ev.delta : hasAccumulated ? (ev.accumulated as string) : '';
        if (!chunk) return;
        const prev = pendingPreviews.get(ev.slotId);
        if (hasAccumulated) {
          pendingPreviews.set(ev.slotId, { accumulated: ev.accumulated as string, delta: '' });
        } else {
          pendingPreviews.set(ev.slotId, {
            accumulated: prev?.accumulated,
            delta: (prev?.delta ?? '') + chunk,
          });
        }
        if (rafId === null) {
          // Leading-edge flush for 0ms first-chunk latency, then coalesce bursts to 1/frame.
          applyPendingPreviews();
          if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(onFrame);
          }
        }
      }
    });
    return () => {
      unsub();
      replaceSlotsWithFlushRef.current = null;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      pendingPreviews.clear();
    };
  }, [refresh]);

  const handleCreateSlot = async () => {
    if (typeof window.electronAPI?.sessionsCreateSlot !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const trimmedLabel = labelInput.trim();
      const targetCwd = effectiveSlotCwd || undefined;
      const res = await window.electronAPI.sessionsCreateSlot({
        cwd: targetCwd,
        isolatedWorktree,
        engine,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      });
      if (res.success && res.slot) {
        const created = res.slot as unknown as ParallelSlotView;
        replaceSlotsSafely((res.slots as unknown as ParallelSlotView[]) ?? [created]);
        setSelectedSlotId(created.slotId);
        setLabelInput('');
        setDiffText(null);
      } else {
        setError(res.error || 'Could not create parallel session');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendPrompt = async (slotId: string) => {
    const text = promptInput.trim();
    if (!text || typeof window.electronAPI?.sessionsPromptSlot !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setDiffText(null);
    try {
      const res = await window.electronAPI.sessionsPromptSlot(slotId, text);
      if (res.success) {
        setPromptInput('');
        await refresh();
      } else {
        setError(res.error || 'Could not start slot prompt');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAbort = async (slotId: string) => {
    if (typeof window.electronAPI?.sessionsAbortSlot !== 'function') return;
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.sessionsAbortSlot(slotId);
      if (res.success === false) {
        setError(res.error || 'Could not abort parallel session');
      }
      await refresh();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleViewDiff = async (slotId: string) => {
    if (typeof window.electronAPI?.sessionsSlotDiff !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.sessionsSlotDiff(slotId);
      if (res.success) {
        setDiffText(res.diff || '(no changes in slot worktree)');
      } else {
        const msg = res.error || 'Failed to get diff';
        setError(msg);
        setDiffText(msg);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyDiff = async (slotId: string) => {
    if (typeof window.electronAPI?.sessionsApplySlotDiff !== 'function') {
      setError('Apply diff is not available in this build');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.sessionsApplySlotDiff(slotId);
      if (res.success) {
        const bytesInfo =
          typeof res.appliedBytes === 'number' && res.appliedBytes > 0
            ? ` (${res.appliedBytes.toLocaleString()} bytes)`
            : '';
        setNotice(`Applied slot worktree diff${bytesInfo} to workspace.`);
        await refresh();
      } else {
        setError(res.error || 'Failed to apply slot diff');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClose = async (slotId: string) => {
    if (typeof window.electronAPI?.sessionsCloseSlot !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.sessionsCloseSlot(slotId);
      if (res.success === false) {
        setError(res.error || 'Could not close parallel session');
      } else if (res.success) {
        replaceSlotsSafely((res.slots as unknown as ParallelSlotView[]) ?? []);
        if (selectedSlotId === slotId) {
          setSelectedSlotId(null);
          setDiffText(null);
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const selectedSlot = slots.find((s) => s.slotId === selectedSlotId) ?? null;

  return (
    <div className="border-b border-surface1 bg-mantle/90 px-2.5 py-1 text-[11px]">
      <div className="flex items-center gap-1.5 flex-wrap">
        <button
          disabled={busy}
          onClick={() => void handleCreateSlot()}
          title="Launch a new parallel orchestrator session slot"
          className="px-2 py-0.5 rounded border border-blue/40 bg-blue/10 text-blue text-[10px] hover:bg-blue/20 disabled:opacity-50"
        >
          + Parallel Session
        </button>
        <select
          value={engine}
          onChange={(e) => setEngine(e.target.value as ParallelEngine)}
          disabled={busy}
          title="Engine for new parallel session slot"
          className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text"
        >
          <option value="pi">pi</option>
          <option value="mythos">mythos</option>
          <option value="legacy">legacy</option>
        </select>
        <select
          aria-label="Project directory for new parallel session"
          value={effectiveSlotCwd}
          onChange={(e) => setCustomSlotCwd(e.target.value)}
          disabled={busy}
          title={effectiveSlotCwd ? `Project directory: ${effectiveSlotCwd}` : 'Select project directory for new parallel session'}
          className="max-w-[140px] bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text truncate"
        >
          {projectChoices.length === 0 ? (
            <option value="">No project</option>
          ) : (
            projectChoices.map((p) => (
              <option key={p} value={p}>
                📁 {projectBasename(p)}
              </option>
            ))
          )}
        </select>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleBrowseSlotProject()}
          title="Choose a project directory for the new parallel session"
          className="px-1.5 py-0.5 rounded border border-surface1 bg-surface0 text-subtext0 text-[10px] hover:text-text disabled:opacity-50"
        >
          📁
        </button>
        <input
          type="text"
          value={labelInput}
          onChange={(e) => setLabelInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !busy) {
              void handleCreateSlot();
            }
          }}
          disabled={busy}
          placeholder="Label (opt)"
          maxLength={32}
          className="w-24 bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text placeholder:text-overlay0"
        />
        <label className="flex items-center gap-1 text-[10px] text-subtext0 cursor-pointer" title="Give each parallel session its own detached git worktree so edits never collide">
          <input
            type="checkbox"
            checked={isolatedWorktree}
            onChange={(e) => setIsolatedWorktree(e.target.checked)}
          />
          Worktree
        </label>

        {slotProjects.length > 1 && (
          <div className="flex items-center gap-1 border-l border-surface1 pl-1.5">
            <button
              type="button"
              onClick={() => setProjectFilter('__all__')}
              className={`px-1.5 py-0.5 rounded text-[9px] border ${
                projectFilter === '__all__'
                  ? 'border-mauve/50 bg-mauve/15 text-mauve'
                  : 'border-surface1 text-subtext0 hover:text-text'
              }`}
            >
              All ({slots.length})
            </button>
            {slotProjects.map((proj) => (
              <button
                key={proj}
                type="button"
                onClick={() => setProjectFilter(proj)}
                title={proj}
                className={`px-1.5 py-0.5 rounded text-[9px] border ${
                  projectFilter === proj
                    ? 'border-mauve/50 bg-mauve/15 text-mauve'
                    : 'border-surface1 text-subtext0 hover:text-text'
                }`}
              >
                📁 {projectBasename(proj)}
              </button>
            ))}
          </div>
        )}

        {visibleSlots.map((s) => {
          const active = s.slotId === selectedSlotId;
          const dotCls =
            s.status === 'running'
              ? 'bg-green animate-pulse'
              : s.status === 'error'
                ? 'bg-red'
                : s.status === 'completed'
                  ? 'bg-blue'
                  : 'bg-overlay0';
          const slotProj = s.baseCwd || s.cwd;
          return (
            <button
              key={s.slotId}
              onClick={() => {
                setSelectedSlotId(active ? null : s.slotId);
                setDiffText(null);
                setNotice(null);
                setError(null);
              }}
              title={slotProj ? `${s.label} — ${slotProj}` : s.label}
              className={`flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] ${
                active ? 'border-blue bg-blue/15 text-text' : 'border-surface1 text-subtext0 hover:text-text'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${dotCls}`} />
              <span>{s.label}</span>
              {slotProj && (
                <span className="text-[9px] text-green/90 font-mono">
                  📁{projectBasename(slotProj)}
                </span>
              )}
              <span className="text-[9px] text-mauve font-mono">{s.engine}</span>
              {s.isolatedWorktree && <span className="text-[9px] text-overlay1 font-mono">wt</span>}
            </button>
          );
        })}

        {gpu && (gpu.activeCount > 0 || gpu.queuedCount > 0) && (
          <span
            className="ml-auto text-[10px] font-mono text-subtext0 bg-surface0 border border-surface1 rounded px-1.5 py-0.5"
            title="Local GPU inference scheduler status"
          >
            GPU: {gpu.activeCount} active{gpu.queuedCount > 0 ? ` · ${gpu.queuedCount} queued` : ''}
          </span>
        )}
        {notice && <span className="text-[10px] text-green truncate">{notice}</span>}
        {error && <span className="text-[10px] text-red truncate">{error}</span>}
      </div>

      {selectedSlot && (
        <div className="mt-1.5 p-2 rounded border border-surface1 bg-surface0/70 space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-blue">{selectedSlot.label}</span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-mauve/15 text-mauve">
              {selectedSlot.engine}
            </span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface1 text-text">
              {selectedSlot.status.toUpperCase()}
            </span>
            {selectedSlot.baseCwd && (
              <button
                type="button"
                onClick={() => void setStoreCwd(selectedSlot.baseCwd)}
                title={`Sync Explorer & main chat to ${selectedSlot.baseCwd}`}
                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-green/10 border border-green/30 text-green hover:bg-green/20"
              >
                📁 {projectBasename(selectedSlot.baseCwd)}
              </button>
            )}
            <span className="text-[10px] font-mono text-subtext0 truncate max-w-xs" title={selectedSlot.cwd}>
              {selectedSlot.isolatedWorktree ? `worktree: ${selectedSlot.cwd}` : selectedSlot.cwd}
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              {selectedSlot.status === 'running' && (
                <button
                  onClick={() => void handleAbort(selectedSlot.slotId)}
                  className="px-1.5 py-0.5 rounded bg-red/15 text-red text-[10px] hover:bg-red/25"
                >
                  Abort
                </button>
              )}
              {selectedSlot.isolatedWorktree && (
                <button
                  disabled={busy}
                  onClick={() => void handleViewDiff(selectedSlot.slotId)}
                  className="px-1.5 py-0.5 rounded border border-surface1 text-subtext0 text-[10px] hover:text-text disabled:opacity-50"
                >
                  View Diff
                </button>
              )}
              {selectedSlot.isolatedWorktree && selectedSlot.status !== 'running' && (
                <button
                  disabled={busy}
                  onClick={() => void handleApplyDiff(selectedSlot.slotId)}
                  title="Apply this slot's isolated worktree changes into the main workspace"
                  className="px-1.5 py-0.5 rounded border border-green/40 bg-green/15 text-green text-[10px] hover:bg-green/25 disabled:opacity-50"
                >
                  Apply Diff
                </button>
              )}
              <button
                disabled={busy}
                onClick={() => void handleClose(selectedSlot.slotId)}
                className="px-1.5 py-0.5 rounded border border-surface1 text-red text-[10px] hover:bg-red/10 disabled:opacity-50"
              >
                Close
              </button>
            </div>
          </div>

          {notice && (
            <div className="px-2 py-1 rounded border border-green/40 bg-green/10 text-[10px] text-green">
              {notice}
            </div>
          )}
          {error && (
            <div className="px-2 py-1 rounded border border-red/40 bg-red/10 text-[10px] text-red">
              {error}
            </div>
          )}

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && selectedSlot.status !== 'running') {
                  void handleSendPrompt(selectedSlot.slotId);
                }
              }}
              disabled={busy || selectedSlot.status === 'running'}
              placeholder={`Send prompt to ${selectedSlot.label}…`}
              className="flex-1 bg-mantle border border-surface1 rounded px-2 py-1 text-[11px] text-text"
            />
            <button
              disabled={busy || selectedSlot.status === 'running' || !promptInput.trim()}
              onClick={() => void handleSendPrompt(selectedSlot.slotId)}
              className="px-2.5 py-1 rounded bg-blue/20 border border-blue/40 text-blue text-[10px] hover:bg-blue/30 disabled:opacity-50"
            >
              Run
            </button>
          </div>

          {selectedSlot.error && (
            <div className="text-[10px] text-red font-mono">{selectedSlot.error}</div>
          )}
          {selectedSlot.outputPreview && (
            <pre className="text-[10px] font-mono text-subtext1 bg-mantle/80 rounded p-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words">
              {selectedSlot.outputPreview}
            </pre>
          )}
          {diffText !== null && (
            <pre className="text-[10px] font-mono text-green bg-mantle/90 rounded p-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words">
              {diffText}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

export default ParallelSessionsBar;
