import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

type ArenaEngine = 'pi' | 'mythos' | 'legacy';

const ARENA_ENGINE_LABELS: Record<ArenaEngine, string> = {
  pi: 'Pi Engine',
  mythos: 'Mythos Engine',
  legacy: 'Legacy Engine',
};

interface CheckpointView {
  id: string;
  cwd: string;
  treeHash: string;
  turnIndex: number;
  label: string;
  createdAt: number;
}

interface ArenaDiffView {
  id: string;
  label: string;
  engine: string;
  model?: string;
  worktreePath: string;
  changedFiles: string[];
  diff: string;
}

interface ArenaSessionView {
  id: string;
  repoCwd: string;
  baseCommit: string;
  createdAt: number;
  contenders: Array<{ id: string; label: string; engine: string; worktreePath: string }>;
}

interface ArenaContenderRunState {
  slotId: string;
  status: 'idle' | 'running' | 'completed' | 'error' | 'aborted';
  outputPreview?: string;
  error?: string;
}

export const ArenaCheckpointBar: React.FC<{ cwd: string; leadingActions?: React.ReactNode }> = ({ cwd, leadingActions }) => {
  const sessionCostUsd = useOrchestratorStore((s) => s.sessionCostUsd);
  const sessionCacheSavingsUsd = useOrchestratorStore((s) => s.sessionCacheSavingsUsd);
  const sessionCacheReadTokens = useOrchestratorStore((s) => s.sessionCacheReadTokens);
  const webSearchEnabled = useOrchestratorStore((s) => s.webSearchEnabled);
  const setWebSearchEnabled = useOrchestratorStore((s) => s.setWebSearchEnabled);
  const planMode = useOrchestratorStore((s) => s.planMode);
  const setPlanMode = useOrchestratorStore((s) => s.setPlanMode);
  const autoAuditEnabled = useOrchestratorStore((s) => s.autoAuditEnabled);
  const setAutoAuditEnabled = useOrchestratorStore((s) => s.setAutoAuditEnabled);
  const latestAuditReport = useOrchestratorStore((s) => s.latestAuditReport);
  const setLatestAuditReport = useOrchestratorStore((s) => s.setLatestAuditReport);
  const sessionCitations = useOrchestratorStore((s) => s.sessionCitations);
  const [savedUrls, setSavedUrls] = useState<Record<string, boolean>>({});
  const [openMode, setOpenMode] = useState<'none' | 'checkpoints' | 'arena' | 'audit'>('none');
  const [auditTargetMode, setAuditTargetMode] = useState<'working_tree' | 'branch' | 'pr'>('working_tree');
  const [auditBaseRef, setAuditBaseRef] = useState('main');
  const [auditPrNumber, setAuditPrNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [checkpoints, setCheckpoints] = useState<CheckpointView[]>([]);
  const [diffPreview, setDiffPreview] = useState<string | null>(null);

  const [activeArena, setActiveArena] = useState<ArenaSessionView | null>(null);
  const [arenaDiffs, setArenaDiffs] = useState<ArenaDiffView[]>([]);
  const [arenaPrompt, setArenaPrompt] = useState('');
  const [arenaEngineA, setArenaEngineA] = useState<ArenaEngine>('pi');
  const [arenaEngineB, setArenaEngineB] = useState<ArenaEngine>('mythos');
  const [arenaRuns, setArenaRuns] = useState<Record<string, ArenaContenderRunState>>({});
  const [arenaRunning, setArenaRunning] = useState(false);
  const arenaRunsRef = useRef<Record<string, ArenaContenderRunState>>({});
  arenaRunsRef.current = arenaRuns;

  const loadCheckpoints = useCallback(async () => {
    if (!cwd || typeof window.electronAPI?.checkpointList !== 'function') return;
    try {
      const list = await window.electronAPI.checkpointList(cwd) as CheckpointView[];
      setCheckpoints(Array.isArray(list) ? list : []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [cwd]);

  const handleCreateCheckpoint = async () => {
    if (!cwd || typeof window.electronAPI?.checkpointCreate !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cp = await window.electronAPI.checkpointCreate(cwd, {
        turnIndex: checkpoints.length + 1,
        label: `Turn ${checkpoints.length + 1}`,
      }) as CheckpointView;
      setNotice(`Saved checkpoint ${cp.label} (${cp.treeHash.slice(0, 8)})`);
      await loadCheckpoints();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleViewDiff = async (cpId: string) => {
    if (!cwd || typeof window.electronAPI?.checkpointDiff !== 'function') return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.checkpointDiff(cwd, cpId) as { success: boolean; diff: string; error?: string };
      setDiffPreview(res.success ? (res.diff || '(no changes since checkpoint)') : (res.error || 'Failed to diff'));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (cpId: string) => {
    if (!cwd || typeof window.electronAPI?.checkpointRestore !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.checkpointRestore(cwd, cpId) as { success: boolean; error?: string };
      if (res.success) {
        setNotice(`Rewound workspace to checkpoint ${cpId}.`);
        setDiffPreview(null);
      } else {
        setError(res.error || 'Failed to restore checkpoint');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const refreshArenaDiffsById = useCallback(async (arenaId: string) => {
    if (typeof window.electronAPI?.arenaDiffs !== 'function') return;
    try {
      const diffs = await window.electronAPI.arenaDiffs(arenaId) as ArenaDiffView[];
      setArenaDiffs(Array.isArray(diffs) ? diffs : []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const activeArenaIdRef = useRef<string | null>(null);
  activeArenaIdRef.current = activeArena?.id ?? null;

  useEffect(() => {
    if (!activeArena && !arenaRunning) return;
    if (typeof window.electronAPI?.onOrchestratorSlotStream !== 'function') return;
    let arenaRafId: number | null = null;
    const pendingArenaPreviews = new Map<string, { accumulated?: string; delta: string }>();

    const applyArenaPreviews = () => {
      if (pendingArenaPreviews.size === 0) return;
      const batch = new Map(pendingArenaPreviews);
      pendingArenaPreviews.clear();

      const liveRuns = arenaRunsRef.current;
      let changed = false;
      const updatedEntries: Record<string, ArenaContenderRunState> = {};
      const nextRefRuns: Record<string, ArenaContenderRunState> = { ...liveRuns };

      for (const [cid, patch] of batch) {
        const existing = nextRefRuns[cid];
        if (!existing) continue;
        const nextPreview =
          patch.accumulated !== undefined
            ? patch.accumulated + patch.delta
            : (existing.outputPreview ?? '') + patch.delta;
        const nextEntry: ArenaContenderRunState = {
          ...existing,
          outputPreview: nextPreview.slice(-1200),
        };
        nextRefRuns[cid] = nextEntry;
        updatedEntries[cid] = nextEntry;
        changed = true;
      }

      if (!changed) return;
      arenaRunsRef.current = nextRefRuns;
      setArenaRuns((prev) => ({ ...prev, ...updatedEntries }));
    };

    const onArenaFrame = () => {
      arenaRafId = null;
      applyArenaPreviews();
    };

    const unsub = window.electronAPI.onOrchestratorSlotStream((ev) => {
      const currentRuns = arenaRunsRef.current;
      const entry = Object.entries(currentRuns).find(([, r]) => r.slotId === ev.slotId);
      if (!entry) return;
      const [contenderId] = entry;

      if (ev.type === 'slot_status' && ev.slot) {
        if (arenaRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(arenaRafId);
          arenaRafId = null;
        }
        applyArenaPreviews();
        const liveEntry = arenaRunsRef.current[contenderId];
        if (!liveEntry || liveEntry.slotId !== ev.slotId) return;

        const slot = ev.slot as { status?: ArenaContenderRunState['status']; error?: string; outputPreview?: string };
        const nextStatus = slot.status ?? 'running';
        const updatedEntry: ArenaContenderRunState = {
          ...liveEntry,
          status: nextStatus,
          error: slot.error,
          outputPreview: slot.outputPreview ?? liveEntry.outputPreview,
        };
        const nextRefRuns: Record<string, ArenaContenderRunState> = {
          ...arenaRunsRef.current,
          [contenderId]: updatedEntry,
        };
        arenaRunsRef.current = nextRefRuns;
        setArenaRuns((prev) => ({
          ...prev,
          [contenderId]: updatedEntry,
        }));

        if (nextStatus === 'completed' || nextStatus === 'error' || nextStatus === 'aborted') {
          const aid = activeArenaIdRef.current;
          if (aid) void refreshArenaDiffsById(aid);
          const allDone = Object.values(nextRefRuns).every(
            (r) => r.status === 'completed' || r.status === 'error' || r.status === 'aborted',
          );
          if (allDone) {
            setArenaRunning(false);
            setNotice('Both arena contenders finished — diffs refreshed.');
          }
        }
      } else if (ev.type === 'text') {
        const hasAccumulated = typeof ev.accumulated === 'string';
        const chunk = typeof ev.delta === 'string' ? ev.delta : hasAccumulated ? (ev.accumulated as string) : '';
        if (!chunk) return;
        const prev = pendingArenaPreviews.get(contenderId);
        if (hasAccumulated) {
          pendingArenaPreviews.set(contenderId, { accumulated: ev.accumulated as string, delta: '' });
        } else {
          pendingArenaPreviews.set(contenderId, {
            accumulated: prev?.accumulated,
            delta: (prev?.delta ?? '') + chunk,
          });
        }
        if (arenaRafId === null) {
          applyArenaPreviews();
          if (typeof requestAnimationFrame === 'function') {
            arenaRafId = requestAnimationFrame(onArenaFrame);
          }
        }
      }
    });
    return () => {
      unsub();
      if (arenaRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(arenaRafId);
      }
      pendingArenaPreviews.clear();
    };
  }, [activeArena, arenaRunning, refreshArenaDiffsById]);

  const buildArenaContenders = () => [
    { id: `a-${arenaEngineA}`, label: `A · ${ARENA_ENGINE_LABELS[arenaEngineA]}`, engine: arenaEngineA },
    { id: `b-${arenaEngineB}`, label: `B · ${ARENA_ENGINE_LABELS[arenaEngineB]}`, engine: arenaEngineB },
  ];

  const handleCreateArena = async () => {
    if (!cwd || typeof window.electronAPI?.arenaCreate !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const session = await window.electronAPI.arenaCreate(cwd, buildArenaContenders()) as ArenaSessionView;
      setActiveArena(session);
      setArenaDiffs([]);
      setArenaRuns({});
      setArenaRunning(false);
      setNotice(`Created isolated A/B git worktrees from ${session.baseCommit.slice(0, 8)}.`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunArenaParallel = async () => {
    const promptText = arenaPrompt.trim();
    if (!cwd || !promptText) return;
    if (
      typeof window.electronAPI?.arenaCreate !== 'function' ||
      typeof window.electronAPI?.sessionsCreateSlot !== 'function' ||
      typeof window.electronAPI?.sessionsPromptSlot !== 'function'
    ) {
      setError('Parallel arena IPC is not available');
      return;
    }
    setBusy(true);
    setError(null);
    // Attach slot stream listener BEFORE creating/prompting slots to avoid missing fast completions
    setArenaRunning(true);
    setNotice('Creating arena worktrees and launching both contenders in parallel…');
    try {
      const session = activeArena ?? (await window.electronAPI.arenaCreate(cwd, buildArenaContenders()) as ArenaSessionView);
      activeArenaIdRef.current = session.id;
      setActiveArena(session);
      setArenaDiffs([]);
      arenaRunsRef.current = {};
      setArenaRuns({});

      const launched = await Promise.all(
        session.contenders.map(async (contender) => {
          const createRes = await window.electronAPI.sessionsCreateSlot({
            cwd: contender.worktreePath,
            isolatedWorktree: false,
            engine: contender.engine,
            label: `Arena ${contender.label}`,
          });
          if (!createRes.success || !createRes.slot) {
            return {
              contenderId: contender.id,
              slotId: '',
              status: 'error' as const,
              error: createRes.error || `Failed to create slot for ${contender.label}`,
            };
          }
          const slotId = String((createRes.slot as { slotId?: string }).slotId ?? '');
          if (!slotId) {
            return {
              contenderId: contender.id,
              slotId: '',
              status: 'error' as const,
              error: `Missing slotId for ${contender.label}`,
            };
          }
          // Register slotId synchronously BEFORE dispatching prompt so stream events match immediately
          const initialEntry: ArenaContenderRunState = { slotId, status: 'running' };
          arenaRunsRef.current = {
            ...arenaRunsRef.current,
            [contender.id]: initialEntry,
          };
          setArenaRuns((prev) => ({
            ...prev,
            [contender.id]: prev[contender.id]?.slotId === slotId ? prev[contender.id] : initialEntry,
          }));
          const promptRes = await window.electronAPI.sessionsPromptSlot(slotId, promptText);
          if (!promptRes.success) {
            return {
              contenderId: contender.id,
              slotId,
              status: 'error' as const,
              error: promptRes.error || `Failed to prompt ${contender.label}`,
            };
          }
          const live = arenaRunsRef.current[contender.id];
          if (live && live.status !== 'running' && live.status !== 'idle') {
            return {
              contenderId: contender.id,
              slotId,
              status: live.status,
              error: live.error,
              outputPreview: live.outputPreview,
            };
          }
          return {
            contenderId: contender.id,
            slotId,
            status: 'running' as const,
          };
        }),
      );

      const nextRuns: Record<string, ArenaContenderRunState> = {};
      for (const item of launched) {
        const live = arenaRunsRef.current[item.contenderId];
        const terminalLive = live && (live.status === 'completed' || live.status === 'error' || live.status === 'aborted');
        nextRuns[item.contenderId] = terminalLive
          ? live
          : {
              slotId: item.slotId,
              status: item.status,
              error: item.error,
              outputPreview: 'outputPreview' in item ? item.outputPreview : live?.outputPreview,
            };
      }
      arenaRunsRef.current = nextRuns;
      setArenaRuns(nextRuns);

      const runningCount = Object.values(nextRuns).filter((item) => item.status === 'running').length;
      const anyRunning = runningCount > 0;
      const allCompletedOrDone = Object.values(nextRuns).every(
        (item) => item.status === 'completed' || item.status === 'error' || item.status === 'aborted',
      );
      setArenaRunning(anyRunning);
      if (anyRunning) {
        setNotice(`Dispatched prompt concurrently to ${runningCount}/${launched.length} arena worktrees.`);
      } else if (allCompletedOrDone && Object.values(nextRuns).some((item) => item.status === 'completed')) {
        setNotice('Both arena contenders finished — diffs refreshed.');
        await refreshArenaDiffsById(session.id);
      } else {
        setError(launched.map((i) => i.error).filter(Boolean).join('; ') || 'Could not start arena contenders');
        setNotice(null);
        await refreshArenaDiffsById(session.id);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setNotice(null);
      setArenaRunning(false);
    } finally {
      setBusy(false);
    }
  };

  const handleCollectArenaDiffs = async () => {
    if (!activeArena || typeof window.electronAPI?.arenaDiffs !== 'function') return;
    setBusy(true);
    setError(null);
    try {
      const diffs = await window.electronAPI.arenaDiffs(activeArena.id) as ArenaDiffView[];
      setArenaDiffs(Array.isArray(diffs) ? diffs : []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const closeArenaSlotsBestEffort = async () => {
    if (typeof window.electronAPI?.sessionsCloseSlot !== 'function') return;
    const slotIds = Object.values(arenaRunsRef.current)
      .map((r) => r.slotId)
      .filter(Boolean);
    await Promise.allSettled(slotIds.map((id) => window.electronAPI.sessionsCloseSlot(id)));
  };

  const handleApplyWinner = async (contenderId: string) => {
    if (!activeArena || typeof window.electronAPI?.arenaApplyWinner !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await closeArenaSlotsBestEffort();
      const res = await window.electronAPI.arenaApplyWinner(activeArena.id, contenderId) as { success: boolean; error?: string };
      if (res.success) {
        setNotice(`Applied winner "${contenderId}" to workspace and cleaned up arena worktrees.`);
        setActiveArena(null);
        setArenaDiffs([]);
        setArenaRuns({});
        setArenaRunning(false);
      } else {
        setError(res.error || 'Failed to apply winner');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCleanupArena = async () => {
    if (!activeArena || typeof window.electronAPI?.arenaCleanup !== 'function') return;
    setBusy(true);
    setError(null);
    try {
      await closeArenaSlotsBestEffort();
      await window.electronAPI.arenaCleanup(activeArena.id);
      setActiveArena(null);
      setArenaDiffs([]);
      setArenaRuns({});
      setArenaRunning(false);
      setNotice('Cleaned up arena worktrees.');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleExportSarif = async () => {
    if (!latestAuditReport) return;
    if (typeof window.electronAPI?.auditorExportSarif !== 'function') {
      setError('SARIF export is not available in this build');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditorExportSarif(latestAuditReport);
      if (!res.success || !res.sarif) {
        setError(res.error || 'Failed to export SARIF 2.1.0 report');
        return;
      }
      const sarifText = res.sarif;
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(sarifText);
      }
      const blob = new Blob([sarifText], { type: 'application/sarif+json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vibe-audit-${Date.now()}.sarif.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice('Exported SARIF 2.1.0 (copied & downloaded).');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mb-1.5 mt-1 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        {leadingActions}
        <button
          onClick={() => {
            const next = openMode === 'checkpoints' ? 'none' : 'checkpoints';
            setOpenMode(next);
            if (next === 'checkpoints') void loadCheckpoints();
          }}
          className={`px-2 py-0.5 rounded border text-[10px] ${
            openMode === 'checkpoints'
              ? 'border-blue bg-blue/15 text-blue'
              : 'border-surface1 text-subtext0 hover:text-text'
          }`}
        >
          ⏱ Checkpoints ({checkpoints.length})
        </button>
        <button
          onClick={() => setOpenMode(openMode === 'arena' ? 'none' : 'arena')}
          className={`px-2 py-0.5 rounded border text-[10px] ${
            openMode === 'arena'
              ? 'border-mauve bg-mauve/15 text-mauve'
              : 'border-surface1 text-subtext0 hover:text-text'
          }`}
        >
          ⚔ Worktree A/B Arena {activeArena ? '(Active)' : ''}
        </button>
        <button
          onClick={() => setWebSearchEnabled(!webSearchEnabled)}
          title="Enable provider-native grounded web search (Gemini googleSearch, Claude web_search, OpenAI web_search_preview)"
          className={`px-2 py-0.5 rounded border text-[10px] ${
            webSearchEnabled
              ? 'border-teal bg-teal/15 text-teal font-medium'
              : 'border-surface1 text-subtext0 hover:text-text'
          }`}
        >
          🌐 Web Search {webSearchEnabled ? 'ON' : ''}
        </button>
        <button
          onClick={() => setPlanMode(!planMode)}
          title="Harness-enforced Read-Only Plan Mode: blocks all mutating tools until you turn Plan Mode off"
          className={`px-2 py-0.5 rounded border text-[10px] ${
            planMode
              ? 'border-yellow bg-yellow/15 text-yellow font-medium'
              : 'border-surface1 text-subtext0 hover:text-text'
          }`}
        >
          📋 Plan Mode {planMode ? 'ON' : ''}
        </button>
        <button
          disabled={busy}
          onClick={async () => {
            if (typeof window.electronAPI?.orchestratorForkSession !== 'function') return;
            setBusy(true);
            setError(null);
            setNotice(null);
            try {
              const res = await window.electronAPI.orchestratorForkSession();
              const forkedId = res.newSessionId ?? res.sessionId;
              if (res.success && forkedId) {
                const orchStore = useOrchestratorStore.getState();
                await orchStore.loadSessions();
                await orchStore.loadSession(forkedId);
                setNotice(`Forked session → ${forkedId.slice(0, 12)}${res.copiedEntries !== undefined ? ` (${res.copiedEntries} entries)` : ''}`);
              } else {
                setError(res.error || 'Failed to fork session');
              }
            } catch (err: unknown) {
              setError(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          }}
          title="Fork the current conversation branch into a new child session"
          className="px-2 py-0.5 rounded border border-surface1 text-[10px] text-subtext0 hover:text-text disabled:opacity-50"
        >
          ⑂ Fork
        </button>
        <button
          onClick={() => setAutoAuditEnabled(!autoAuditEnabled)}
          title="Cross-model Autonomous Code Auditor: automatically audits git diff with a distinct model and lets the Author FIX or justify OVERRIDE"
          className={`px-2 py-0.5 rounded border text-[10px] ${
            autoAuditEnabled
              ? 'border-green bg-green/15 text-green font-medium'
              : 'border-surface1 text-subtext0 hover:text-text'
          }`}
        >
          🛡 Auto-Audit {autoAuditEnabled ? 'ON' : ''}
        </button>
        <button
          disabled={busy}
          onClick={async () => {
            if (typeof window.electronAPI?.auditorRunNow !== 'function') return;
            setBusy(true);
            setError(null);
            setNotice('Running cross-model diff audit…');
            try {
              const res = await window.electronAPI.auditorRunNow(cwd || undefined);
              if (res.success && res.report) {
                setLatestAuditReport(res.report as unknown as import('../../stores/orchestratorStore').AuditSummaryView);
                setOpenMode('audit');
                const totals = (res.report as { totals?: { findings?: number } }).totals;
                setNotice(`Audit complete (${totals?.findings ?? 0} finding(s))`);
              } else {
                setError(res.error || 'Audit failed');
                setNotice(null);
              }
            } catch (err: unknown) {
              setError(err instanceof Error ? err.message : String(err));
              setNotice(null);
            } finally {
              setBusy(false);
            }
          }}
          title="Run an on-demand cross-model security & bug audit on the current working-tree diff"
          className="px-2 py-0.5 rounded border border-surface1 text-[10px] text-subtext0 hover:text-text disabled:opacity-50"
        >
          🛡 Audit Diff
        </button>
        {latestAuditReport && (
          <button
            onClick={() => setOpenMode(openMode === 'audit' ? 'none' : 'audit')}
            className={`px-2 py-0.5 rounded border text-[10px] ${
              openMode === 'audit'
                ? 'border-green bg-green/15 text-green'
                : 'border-surface1 text-subtext0 hover:text-text'
            }`}
          >
            Audit ({latestAuditReport.status} · {latestAuditReport.totals.findings})
          </button>
        )}
        {notice && <span className="text-[10px] text-green truncate">{notice}</span>}
        {error && <span className="text-[10px] text-red truncate">{error}</span>}
        {(sessionCostUsd > 0 || sessionCacheReadTokens > 0) && (
          <span
            className="ml-auto text-[10px] font-mono text-subtext0 bg-surface0 border border-surface1 rounded px-1.5 py-0.5 shrink-0"
            title={`Estimated session spend: $${sessionCostUsd.toFixed(4)} · Prompt cache reads: ${sessionCacheReadTokens.toLocaleString()} tokens (saved ~$${sessionCacheSavingsUsd.toFixed(4)})`}
          >
            ${sessionCostUsd.toFixed(3)}
            {sessionCacheReadTokens > 0 && (
              <span className="text-green ml-1">
                · {(sessionCacheReadTokens / 1000).toFixed(1)}k cached
                {sessionCacheSavingsUsd > 0.001 ? ` (−$${sessionCacheSavingsUsd.toFixed(2)})` : ''}
              </span>
            )}
          </span>
        )}
      </div>

      {sessionCitations.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-surface1 pt-1.5">
          <span className="text-[10px] text-subtext0 font-medium">Sources:</span>
          {sessionCitations.map((c) => {
            const safeUrl = (() => {
              try {
                const parsed = new URL(c.url);
                return parsed.protocol === 'http:' || parsed.protocol === 'https:';
              } catch {
                return false;
              }
            })();
            return (
              <span
                key={c.url}
                className="inline-flex items-center gap-1 bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] max-w-[260px]"
              >
                {safeUrl ? (
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue hover:underline truncate"
                    title={c.url}
                  >
                    {c.title || c.url}
                  </a>
                ) : (
                  <span className="text-subtext0 truncate" title={c.url}>
                    {c.title || c.url}
                  </span>
                )}
                {safeUrl && (
                  <button
                    disabled={busy || savedUrls[c.url]}
                    onClick={async () => {
                      try {
                        if (typeof window.electronAPI?.libraryAddPage === 'function') {
                          const res = await window.electronAPI.libraryAddPage(c.url);
                          if (res && res.ok === false) {
                            setError(res.error || `Failed to save "${c.title || c.url}" to Library.`);
                          } else {
                            setSavedUrls((prev) => ({ ...prev, [c.url]: true }));
                            setNotice(`Saved "${c.title || c.url}" to Library.`);
                          }
                        }
                      } catch (err: unknown) {
                        setError(err instanceof Error ? err.message : String(err));
                      }
                    }}
                    className="text-[9px] text-teal hover:underline shrink-0 disabled:opacity-50"
                    title="Save cited source to your Library"
                  >
                    {savedUrls[c.url] ? '✓ Library' : '+ Library'}
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      {openMode === 'checkpoints' && (
        <div className="mt-2 space-y-1.5 border-t border-surface1 pt-2">
          <div className="flex items-center gap-2">
            <button
              disabled={busy || !cwd}
              onClick={() => void handleCreateCheckpoint()}
              className="px-2 py-0.5 rounded bg-blue text-crust text-[10px] font-medium disabled:opacity-50"
            >
              + Save Checkpoint
            </button>
            <span className="text-[10px] text-overlay0">Zero-commit git tree snapshots for instant turn rewind.</span>
          </div>
          {checkpoints.length > 0 && (
            <div className="max-h-32 overflow-y-auto space-y-1">
              {checkpoints.map((cp) => (
                <div key={cp.id} className="flex items-center gap-2 bg-surface0 rounded px-2 py-1 text-[10px]">
                  <span className="font-semibold text-text">{cp.label}</span>
                  <span className="font-mono text-overlay0">{cp.treeHash.slice(0, 8)}</span>
                  <span className="text-overlay0">{new Date(cp.createdAt).toLocaleTimeString()}</span>
                  <div className="ml-auto flex items-center gap-2">
                    <button disabled={busy} onClick={() => void handleViewDiff(cp.id)} className="text-blue hover:underline">
                      Diff
                    </button>
                    <button disabled={busy} onClick={() => void handleRestore(cp.id)} className="text-yellow hover:underline">
                      Rewind
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {diffPreview !== null && (
            <pre className="max-h-36 overflow-auto bg-crust text-[10px] font-mono text-subtext1 p-2 rounded border border-surface1 whitespace-pre-wrap">
              {diffPreview}
            </pre>
          )}
        </div>
      )}

      {openMode === 'arena' && (
        <div className="mt-2 space-y-2 border-t border-surface1 pt-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <label className="flex items-center gap-1 text-[10px] text-subtext0">
              <span>A:</span>
              <select
                value={arenaEngineA}
                onChange={(e) => setArenaEngineA(e.target.value as ArenaEngine)}
                disabled={busy || arenaRunning || Boolean(activeArena)}
                title="Contender A engine"
                className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text disabled:opacity-50"
              >
                <option value="pi">pi</option>
                <option value="mythos">mythos</option>
                <option value="legacy">legacy</option>
              </select>
            </label>
            <span className="text-[10px] text-overlay0">vs</span>
            <label className="flex items-center gap-1 text-[10px] text-subtext0">
              <span>B:</span>
              <select
                value={arenaEngineB}
                onChange={(e) => setArenaEngineB(e.target.value as ArenaEngine)}
                disabled={busy || arenaRunning || Boolean(activeArena)}
                title="Contender B engine"
                className="bg-surface0 border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text disabled:opacity-50"
              >
                <option value="pi">pi</option>
                <option value="mythos">mythos</option>
                <option value="legacy">legacy</option>
              </select>
            </label>
            <input
              type="text"
              value={arenaPrompt}
              onChange={(e) => setArenaPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy && !arenaRunning && cwd && arenaPrompt.trim()) {
                  void handleRunArenaParallel();
                }
              }}
              disabled={busy || arenaRunning}
              placeholder="Prompt to run concurrently in both worktrees…"
              className="flex-1 min-w-[200px] bg-surface0 border border-surface1 rounded px-2 py-0.5 text-[10px] text-text placeholder:text-overlay0"
            />
            <button
              disabled={busy || arenaRunning || !cwd || !arenaPrompt.trim()}
              onClick={() => void handleRunArenaParallel()}
              className="px-2 py-0.5 rounded bg-mauve text-crust text-[10px] font-medium hover:opacity-90 disabled:opacity-50"
            >
              {arenaRunning ? 'Running Both…' : 'Run Both in Parallel'}
            </button>
            {!activeArena && (
              <button
                disabled={busy || !cwd}
                onClick={() => void handleCreateArena()}
                title="Create empty isolated A/B git worktrees without dispatching a prompt yet"
                className="px-2 py-0.5 rounded border border-surface1 text-subtext0 text-[10px] hover:text-text disabled:opacity-50"
              >
                Worktrees Only
              </button>
            )}
          </div>

          {!activeArena ? (
            <div className="text-[10px] text-overlay0">
              Creates isolated git worktrees from HEAD and runs both engines concurrently so you can compare diffs side-by-side and apply the winner.
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-[10px]">
                <span className="text-text font-semibold">Arena {activeArena.id}</span>
                <span className="font-mono text-overlay0">base {activeArena.baseCommit.slice(0, 8)}</span>
                {arenaRunning && (
                  <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-mauve/15 text-mauve animate-pulse">
                    RUNNING
                  </span>
                )}
                <button disabled={busy} onClick={() => void handleCollectArenaDiffs()} className="text-blue hover:underline ml-auto">
                  Refresh Diffs
                </button>
                <button disabled={busy} onClick={() => void handleCleanupArena()} className="text-red hover:underline">
                  Cleanup
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {activeArena.contenders.map((c) => {
                  const d = arenaDiffs.find((x) => x.id === c.id);
                  const run = arenaRuns[c.id];
                  const statusCls =
                    run?.status === 'running'
                      ? 'bg-mauve/20 text-mauve animate-pulse'
                      : run?.status === 'completed'
                        ? 'bg-green/20 text-green'
                        : run?.status === 'error'
                          ? 'bg-red/20 text-red'
                          : 'bg-surface1 text-subtext0';
                  return (
                    <div key={c.id} className="bg-surface0 border border-surface1 rounded p-2 space-y-1">
                      <div className="flex items-center justify-between gap-1 text-[10px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-text truncate">{c.label}</span>
                          {run && (
                            <span className={`text-[9px] font-mono px-1 rounded uppercase shrink-0 ${statusCls}`}>
                              {run.status}
                            </span>
                          )}
                        </div>
                        <button
                          disabled={busy || run?.status === 'running'}
                          onClick={() => void handleApplyWinner(c.id)}
                          className="px-1.5 py-0.5 rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-50 shrink-0"
                        >
                          Apply Winner
                        </button>
                      </div>
                      <div className="text-[9px] font-mono text-overlay0 truncate" title={c.worktreePath}>{c.worktreePath}</div>
                      {run?.error && (
                        <div className="text-[9px] font-mono text-red">{run.error}</div>
                      )}
                      {run?.outputPreview && !d && (
                        <pre className="max-h-24 overflow-auto bg-crust text-[9px] font-mono text-subtext0 p-1.5 rounded whitespace-pre-wrap break-words">
                          {run.outputPreview}
                        </pre>
                      )}
                      {d && (
                        <pre className="max-h-28 overflow-auto bg-crust text-[9px] font-mono text-subtext1 p-1.5 rounded">
                          {d.diff || `(${d.changedFiles.length} changed files)`}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
      {openMode === 'audit' && (
        <div className="mt-2 p-2 rounded border border-surface1 bg-surface0/70 space-y-2 max-h-80 overflow-y-auto">
          <div className="flex items-center gap-1.5 flex-wrap pb-1 border-b border-surface1/70">
            <span className="text-[10px] text-subtext0">Target:</span>
            <select
              value={auditTargetMode}
              onChange={(e) => setAuditTargetMode(e.target.value as 'working_tree' | 'branch' | 'pr')}
              className="bg-mantle border border-surface1 rounded px-1.5 py-0.5 text-[10px] text-text"
            >
              <option value="working_tree">Working Tree</option>
              <option value="branch">Branch vs Ref</option>
              <option value="pr">GitHub PR #</option>
            </select>
            {auditTargetMode === 'branch' && (
              <input
                type="text"
                value={auditBaseRef}
                onChange={(e) => setAuditBaseRef(e.target.value)}
                placeholder="main"
                className="w-24 bg-mantle border border-surface1 rounded px-1.5 py-0.5 text-[10px] font-mono text-text"
              />
            )}
            {auditTargetMode === 'pr' && (
              <input
                type="number"
                min={1}
                value={auditPrNumber}
                onChange={(e) => setAuditPrNumber(e.target.value)}
                placeholder="PR #"
                className="w-20 bg-mantle border border-surface1 rounded px-1.5 py-0.5 text-[10px] font-mono text-text"
              />
            )}
            <button
              disabled={busy}
              onClick={async () => {
                if (typeof window.electronAPI?.auditorRunNow !== 'function') return;
                setBusy(true);
                setError(null);
                setNotice('Running cross-model audit…');
                try {
                  const opts: { cwd?: string; baseRef?: string; prNumber?: number } = {
                    cwd: cwd || undefined,
                    ...(auditTargetMode === 'branch' ? { baseRef: auditBaseRef.trim() || 'main' } : {}),
                    ...(auditTargetMode === 'pr' && Number(auditPrNumber) > 0 ? { prNumber: Number(auditPrNumber) } : {}),
                  };
                  const res = await window.electronAPI.auditorRunNow(opts);
                  if (res.success && res.report) {
                    setLatestAuditReport(res.report as unknown as import('../../stores/orchestratorStore').AuditSummaryView);
                    const totals = (res.report as { totals?: { findings?: number } }).totals;
                    setNotice(`Audit complete (${totals?.findings ?? 0} finding(s))`);
                  } else {
                    setError(res.error || 'Audit failed');
                    setNotice(null);
                  }
                } catch (err: unknown) {
                  setError(err instanceof Error ? err.message : String(err));
                  setNotice(null);
                } finally {
                  setBusy(false);
                }
              }}
              className="px-2 py-0.5 rounded bg-green/15 border border-green/40 text-green text-[10px] hover:bg-green/25 disabled:opacity-50"
            >
              Run Audit
            </button>
            {latestAuditReport && (
              <div className="ml-auto flex items-center gap-1.5 flex-wrap">
                <button
                  onClick={() => {
                    const lines = [
                      `## Vibe Cross-Model Audit (${latestAuditReport.status.toUpperCase()})`,
                      `- Author: \`${latestAuditReport.authorModel}\` → Auditor: \`${latestAuditReport.auditorModel}\``,
                      `- Totals: Fixed ${latestAuditReport.totals.fixed}, Overridden ${latestAuditReport.totals.overridden}, Deferred ${latestAuditReport.totals.deferred}, Unresolved ${latestAuditReport.totals.unresolved}`,
                      ...(latestAuditReport.verification
                        ? [`- Verify Gate (\`${latestAuditReport.verification.command || 'auto'}\`): ${latestAuditReport.verification.passed ? 'PASS' : 'FAIL'}`]
                        : []),
                      '',
                      ...latestAuditReport.rounds.flatMap((r) =>
                        r.findings.map((f) => {
                          const d = r.dispositions.find((x) => x.findingId === f.id);
                          return `- **[${f.severity.toUpperCase()}]** \`${f.file}${f.lineStart ? ':' + f.lineStart : ''}\` — ${f.title}${d ? ` (*${d.disposition}*: ${d.rationale})` : ''}`;
                        }),
                      ),
                    ];
                    void navigator.clipboard?.writeText(lines.join('\n'));
                    setNotice('Copied Markdown review to clipboard.');
                  }}
                  className="px-2 py-0.5 rounded border border-surface1 text-[10px] text-subtext0 hover:text-text"
                >
                  📋 Copy Markdown
                </button>
                <button
                  disabled={busy}
                  onClick={() => void handleExportSarif()}
                  title="Export audit findings as SARIF 2.1.0 JSON (copies to clipboard and downloads .sarif.json)"
                  className="px-2 py-0.5 rounded border border-mauve/40 bg-mauve/10 text-[10px] text-mauve hover:bg-mauve/20 disabled:opacity-50"
                >
                  Export SARIF
                </button>
                <button
                  onClick={() => {
                    try { sessionStorage.setItem('vibe_library_initial_tab', 'review'); } catch { /* ignore */ }
                    window.dispatchEvent(new CustomEvent('vibe:library-open-tab', { detail: { tab: 'review' } }));
                    window.dispatchEvent(new CustomEvent('vibe:switch-panel', { detail: { panel: 'library' } }));
                  }}
                  title="Jump to Library for human-signed file review"
                  className="px-2 py-0.5 rounded border border-teal/40 bg-teal/10 text-[10px] text-teal hover:bg-teal/20"
                >
                  Open in Library Review
                </button>
              </div>
            )}
          </div>

          {latestAuditReport && (
            <>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-semibold text-green">🛡 Cross-Model Audit Trail</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface1 text-text">
                  {latestAuditReport.status.toUpperCase()}
                </span>
                {latestAuditReport.verification && !latestAuditReport.verification.skipped && (
                  <span
                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                      latestAuditReport.verification.passed
                        ? 'bg-green/20 text-green'
                        : 'bg-red/20 text-red'
                    }`}
                    title={latestAuditReport.verification.summary}
                  >
                    {latestAuditReport.verification.passed ? '✓ Verify PASS' : '✗ Verify FAIL'}
                  </span>
                )}
                <span className="text-[10px] text-subtext0">
                  Author: <span className="font-mono text-text">{latestAuditReport.authorModel}</span>
                  {' → '}
                  Auditor: <span className="font-mono text-blue">{latestAuditReport.auditorModel}</span>
                  {latestAuditReport.isDistinctModel ? ' (distinct)' : ' (same-model fallback)'}
                </span>
                <span className="ml-auto text-[10px] text-subtext0 font-mono">
                  Fixed: {latestAuditReport.totals.fixed} · Overridden: {latestAuditReport.totals.overridden} · Deferred: {latestAuditReport.totals.deferred} · Unresolved: {latestAuditReport.totals.unresolved}
                </span>
              </div>
              {latestAuditReport.reason && (
                <p className="text-[10px] text-subtext0">{latestAuditReport.reason}</p>
              )}
              {latestAuditReport.rounds.map((r) => (
                <div key={r.round} className="border-t border-surface1 pt-1.5 space-y-1">
                  <div className="text-[10px] text-subtext0 font-mono">
                    Round {r.round} — {r.findings.length} finding(s), {r.dispositions.length} disposition(s) ({r.durationMs}ms)
                  </div>
                  {r.findings.length === 0 ? (
                    <div className="text-[10px] text-green">No findings detected in this round.</div>
                  ) : (
                    r.findings.map((f) => {
                      const disp = r.dispositions.find((d) => d.findingId === f.id);
                      const sevCls =
                        f.severity === 'critical'
                          ? 'bg-red/20 text-red'
                          : f.severity === 'high'
                            ? 'bg-peach/20 text-peach'
                            : f.severity === 'medium'
                              ? 'bg-yellow/20 text-yellow'
                              : 'bg-surface1 text-subtext0';
                      return (
                        <div key={f.id} className="rounded bg-mantle/80 p-1.5 border border-surface1/60 space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className={`text-[9px] uppercase font-mono px-1 rounded ${sevCls}`}>{f.severity}</span>
                            <span className="text-[9px] font-mono text-overlay1">{f.category}</span>
                            <span className="text-[10px] font-medium text-text">{f.id}: {f.title}</span>
                            <span className="text-[9px] font-mono text-subtext0 ml-auto">
                              {f.file}{f.lineStart ? `:${f.lineStart}` : ''}
                            </span>
                          </div>
                          <p className="text-[10px] text-subtext0">{f.description}</p>
                          {disp && (
                            <div className="text-[10px] pt-0.5">
                              <span
                                className={`font-mono px-1 rounded mr-1 ${
                                  disp.disposition === 'FIX'
                                    ? 'bg-green/20 text-green'
                                    : disp.disposition === 'OVERRIDE'
                                      ? 'bg-blue/20 text-blue'
                                      : 'bg-yellow/20 text-yellow'
                                }`}
                              >
                                {disp.disposition}
                              </span>
                              <span className="text-subtext1">{disp.rationale}</span>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default ArenaCheckpointBar;
