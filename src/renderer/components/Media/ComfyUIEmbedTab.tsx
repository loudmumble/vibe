import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { formatLocalComfyExitReason, useMediaStore } from '../../stores/mediaStore';
import { WorkflowGraphCanvas } from './WorkflowGraphCanvas';

export interface ComfyUIEmbedTabProps {
  workspaceRoot: string;
  /** Hide the native Electron WebContentsView whenever a top-level modal/overlay or collapsed view is active. */
  suspendEmbed?: boolean;
  onOpenAssetInEditor?: (filePath: string) => void;
}

const BUILTIN_PRESETS: Array<{ id: string; label: string }> = [
  { id: 'image-txt2img', label: 'Text → Image (SDXL/Flux)' },
  { id: 'image-img2img', label: 'Image → Image' },
  { id: 'image-inpaint', label: 'Inpaint (Mask)' },
  { id: 'image-upscale', label: 'Upscale' },
  { id: 'image-rembg', label: 'Remove Background' },
  { id: 'video-txt2vid', label: 'Text → Video (LTX)' },
  { id: 'video-img2vid', label: 'Image → Video (LTX)' },
];

/**
 * ComfyUIEmbedTab — Full-screen center editor virtual tab combining BOTH:
 * 1) Live embedded ComfyUI native web node-graph UI (isolated Electron WebContentsView
 *    with origin-locked auth header injection for local, Tailscale, and Colab servers), and
 * 2) Vibe-native offline interactive WorkflowGraphCanvas for inspecting, dragging, editing,
 *    and running ComfyUI workflow_api.json graphs directly into the workspace Gallery.
 */
export const ComfyUIEmbedTab: React.FC<ComfyUIEmbedTabProps> = ({
  workspaceRoot,
  suspendEmbed = false,
  onOpenAssetInEditor,
}) => {
  const {
    config,
    health,
    inventory,
    localProcess,
    activeJob,
    visualGraphMode,
    customWorkflowJson,
    customWorkflowOverrides,
    setVisualGraphMode,
    setCustomWorkflowDraft,
    setCustomWorkflowOverride,
    setLocalProcess,
    refreshAll,
    pollHealth,
    refreshGallery,
  } = useMediaStore(
    useShallow((s) => ({
      config: s.config,
      health: s.health,
      inventory: s.inventory,
      localProcess: s.localProcess,
      activeJob: s.activeJob,
      visualGraphMode: s.visualGraphMode,
      customWorkflowJson: s.customWorkflowJson,
      customWorkflowOverrides: s.customWorkflowOverrides,
      setVisualGraphMode: s.setVisualGraphMode,
      setCustomWorkflowDraft: s.setCustomWorkflowDraft,
      setCustomWorkflowOverride: s.setCustomWorkflowOverride,
      setLocalProcess: s.setLocalProcess,
      refreshAll: s.refreshAll,
      pollHealth: s.pollHealth,
      refreshGallery: s.refreshGallery,
    })),
  );

  const hostRef = useRef<HTMLDivElement | null>(null);
  const activeWorkspaceRef = useRef(workspaceRoot);
  activeWorkspaceRef.current = workspaceRoot;
  const startRequestInFlightRef = useRef(false);
  const [embedError, setEmbedError] = useState<string | null>(null);
  const [pendingApprovalOrigin, setPendingApprovalOrigin] = useState<string | null>(null);
  const [embedLoading, setEmbedLoading] = useState(false);
  const [startingLocal, setStartingLocal] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState('image-txt2img');
  const [running, setRunning] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{ ok: boolean; text: string } | null>(null);

  const hasLocalComfy = Boolean(config?.localComfyDir?.trim()) && (health?.isLocal ?? true);
  const isLocalBooting =
    !health?.online &&
    (startingLocal || Boolean(localProcess?.running) || Boolean(localProcess?.starting));
  const isStandby = !health?.online && !isLocalBooting && hasLocalComfy && config?.autoStartLocal !== false;
  const shouldShowLiveEmbed = visualGraphMode === 'live' && !suspendEmbed && !isLocalBooting;

  const readHostBounds = useCallback(() => {
    const el = hostRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }, []);

  // Ensure config & health are loaded when opened directly
  useEffect(() => {
    if (!config) {
      void refreshAll(workspaceRoot);
    }
  }, [config, workspaceRoot, refreshAll]);

  // Continuously poll health while local ComfyUI is booting so the Live Graph auto-connects
  useEffect(() => {
    if (!isLocalBooting) {
      if (health?.online && startingLocal) {
        setStartingLocal(false);
      }
      return;
    }

    let cancelled = false;
    let inFlight = false;
    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await pollHealth();
        if (cancelled) return;
        if (res.online) {
          setStartingLocal(false);
          setEmbedError(null);
          setStatusBanner({
            ok: true,
            text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''}.`,
          });
        } else if (!startRequestInFlightRef.current && !res.localProcess?.running && !res.localProcess?.starting) {
          setStartingLocal(false);
          const reason = formatLocalComfyExitReason(res.localProcess);
          setEmbedError(reason);
          setStatusBanner({ ok: false, text: reason });
        }
      } finally {
        inFlight = false;
      }
    };

    const timer = window.setInterval(() => {
      void tick();
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isLocalBooting, health?.online, startingLocal, pollHealth]);

  // Manage native Electron WebContentsView lifecycle & bounds sync
  useEffect(() => {
    if (!shouldShowLiveEmbed) {
      void window.electronAPI.mediaEmbedHide();
      return;
    }

    let cancelled = false;
    let shownOnce = false;

    const syncShowOrBounds = async () => {
      const bounds = readHostBounds();
      if (!bounds || bounds.width < 10 || bounds.height < 10) {
        shownOnce = false;
        await window.electronAPI.mediaEmbedHide();
        return;
      }
      if (!shownOnce) {
        shownOnce = true;
        setEmbedLoading(true);
        setEmbedError(null);
        setPendingApprovalOrigin(null);
        const res = await window.electronAPI.mediaEmbedShow(bounds);
        if (cancelled) return;
        setEmbedLoading(false);
        if (!res.success) {
          shownOnce = false;
          setEmbedError(res.error || 'Could not load embedded ComfyUI graph');
          if (res.needsOriginApproval && res.pendingOrigin) {
            setPendingApprovalOrigin(res.pendingOrigin);
          }
        }
      } else {
        await window.electronAPI.mediaEmbedBounds(bounds);
      }
    };

    void syncShowOrBounds();

    const ro = new ResizeObserver(() => {
      void syncShowOrBounds();
    });
    if (hostRef.current) ro.observe(hostRef.current);

    const onWindowResize = () => {
      void syncShowOrBounds();
    };
    window.addEventListener('resize', onWindowResize);

    return () => {
      cancelled = true;
      ro.disconnect();
      window.removeEventListener('resize', onWindowResize);
      void window.electronAPI.mediaEmbedHide();
    };
  }, [shouldShowLiveEmbed, config?.baseUrl, readHostBounds]);

  // Hide embed on final unmount as belt-and-suspenders
  useEffect(() => {
    return () => {
      void window.electronAPI.mediaEmbedHide();
    };
  }, []);

  const handleReloadEmbed = useCallback(async () => {
    setEmbedError(null);
    setPendingApprovalOrigin(null);
    setEmbedLoading(true);
    const bounds = readHostBounds();
    const res =
      bounds && bounds.width >= 10 && bounds.height >= 10
        ? await window.electronAPI.mediaEmbedShow(bounds)
        : await window.electronAPI.mediaEmbedReload();
    setEmbedLoading(false);
    if (!res.success) {
      setEmbedError(res.error || 'Failed to reload ComfyUI');
      if (res.needsOriginApproval && res.pendingOrigin) {
        setPendingApprovalOrigin(res.pendingOrigin);
      }
    }
  }, [readHostBounds]);

  // If ComfyUI transitions from offline -> online externally while an error overlay is shown, auto-connect
  const prevOnlineRef = useRef(Boolean(health?.online));
  useEffect(() => {
    const nowOnline = Boolean(health?.online);
    if (nowOnline && !prevOnlineRef.current && shouldShowLiveEmbed && embedError && !pendingApprovalOrigin) {
      void handleReloadEmbed();
    }
    prevOnlineRef.current = nowOnline;
  }, [health?.online, shouldShowLiveEmbed, embedError, pendingApprovalOrigin, handleReloadEmbed]);

  const handleStartLocal = async () => {
    if (startingLocal) return;
    setStartingLocal(true);
    startRequestInFlightRef.current = true;
    setEmbedError(null);
    setStatusBanner({ ok: true, text: 'Starting local ComfyUI… (loading PyTorch & custom nodes)' });
    try {
      const r = await window.electronAPI.mediaStartLocal();
      startRequestInFlightRef.current = false;
      if (!r.success) {
        setStartingLocal(false);
        const msg = r.error || 'Failed to start local ComfyUI';
        setEmbedError(msg);
        setStatusBanner({ ok: false, text: msg });
        void pollHealth();
        return;
      }
      if (r.status) setLocalProcess(r.status);
      const res = await pollHealth();
      if (res.online) {
        setStartingLocal(false);
        setEmbedError(null);
        setStatusBanner({
          ok: true,
          text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''}.`,
        });
      } else if (!res.localProcess?.running && !res.localProcess?.starting) {
        setStartingLocal(false);
        const reason = formatLocalComfyExitReason(res.localProcess);
        setEmbedError(reason);
        setStatusBanner({ ok: false, text: reason });
      }
    } catch (err) {
      startRequestInFlightRef.current = false;
      setStartingLocal(false);
      const msg = err instanceof Error ? err.message : 'Failed to start local ComfyUI';
      setEmbedError(msg);
      setStatusBanner({ ok: false, text: msg });
    }
  };

  const handleStopLocal = async () => {
    startRequestInFlightRef.current = false;
    setStartingLocal(false);
    const r = await window.electronAPI.mediaStopLocal();
    if (r.status) setLocalProcess(r.status);
    setStatusBanner({ ok: true, text: 'Stopped local ComfyUI.' });
    await pollHealth();
  };

  const handleApprovePendingOrigin = async () => {
    if (!pendingApprovalOrigin) return;
    setEmbedLoading(true);
    setEmbedError(null);
    const approveRes = await window.electronAPI.mediaEmbedApproveOrigin(pendingApprovalOrigin);
    if (!approveRes.success) {
      setEmbedLoading(false);
      setEmbedError(approveRes.error || 'Failed to approve ComfyUI origin');
      return;
    }
    setPendingApprovalOrigin(null);
    const bounds = readHostBounds();
    if (bounds && bounds.width >= 10 && bounds.height >= 10) {
      const showRes = await window.electronAPI.mediaEmbedShow(bounds);
      setEmbedLoading(false);
      if (!showRes.success) {
        setEmbedError(showRes.error || 'Could not load approved ComfyUI origin');
      }
    } else {
      setEmbedLoading(false);
    }
  };

  const handleLoadBuiltinPreset = async (kind: string) => {
    setStatusBanner(null);
    const defaultCkpt = inventory?.checkpoints?.[0];
    const defaultUpscaler = inventory?.upscalers?.[0];
    const res = await window.electronAPI.mediaBuildBuiltinGraph({
      kind,
      imageParams: {
        checkpoint: defaultCkpt,
        upscaleModel: defaultUpscaler,
        rembgNodeClass: inventory?.rembgNodeClass || undefined,
      },
      videoParams: {
        checkpoint: defaultCkpt,
        engine: inventory?.hasLtxVideo ? 'ltx' : inventory?.hasWanVideo ? 'wan' : 'ltx',
        hasVhsVideoCombine: inventory?.hasVhsVideoCombine ?? false,
      },
    });
    if (!res.success || !res.json) {
      setStatusBanner({ ok: false, text: res.error || 'Failed to build preset graph' });
      return;
    }
    setCustomWorkflowDraft(res.json, {});
    setVisualGraphMode('canvas');
    setStatusBanner({
      ok: true,
      text: `Loaded built-in "${kind}" graph (${res.nodeCount ?? 0} nodes). Click any node to edit inputs.`,
    });
  };

  const handleLoadJsonFile = async () => {
    const dlg = await window.electronAPI.openFileDialog({
      properties: ['openFile'],
      filters: [{ name: 'ComfyUI Workflow API JSON', extensions: ['json'] }],
    });
    if (dlg.canceled || !dlg.filePaths[0]) return;
    const r = await window.electronAPI.readFile(dlg.filePaths[0]);
    if (r.success && r.content) {
      setCustomWorkflowDraft(r.content, {});
      setVisualGraphMode('canvas');
      setStatusBanner({ ok: true, text: `Loaded ${dlg.filePaths[0].split(/[\\/]/).pop()}` });
    }
  };

  const handleRunCanvasWorkflow = async () => {
    const submittedWorkspace = workspaceRoot;
    if (!submittedWorkspace) {
      setStatusBanner({ ok: false, text: 'Open a workspace folder first so outputs can be saved.' });
      return;
    }
    const { customWorkflowJson: currentJson, customWorkflowOverrides: currentOverrides } = useMediaStore.getState();
    if (!currentJson.trim()) {
      setStatusBanner({ ok: false, text: 'Load a preset or workflow_api.json first.' });
      return;
    }
    setRunning(true);
    setStatusBanner(null);
    try {
      const res = await window.electronAPI.mediaRunCustomWorkflow({
        rawJson: currentJson,
        overrides: currentOverrides,
        workspaceRoot: submittedWorkspace,
      });
      if (!res.success) {
        setStatusBanner({ ok: false, text: res.error || 'Workflow run failed' });
      } else {
        const first = res.outputs?.[0];
        setStatusBanner({
          ok: true,
          text: `Saved ${res.outputs?.length ?? 0} output(s)${first ? ` → ${first.relativePath}` : ''}`,
        });
        if (activeWorkspaceRef.current === submittedWorkspace) {
          await refreshGallery(submittedWorkspace);
          if (first && onOpenAssetInEditor && activeWorkspaceRef.current === submittedWorkspace) {
            onOpenAssetInEditor(first.filePath);
          }
        }
      }
    } catch (err) {
      setStatusBanner({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex flex-col h-full bg-base text-text overflow-hidden">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-mantle border-b border-surface0 text-xs shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-semibold text-mauve">🕸️ ComfyUI Visual Graph</span>
          <div className="flex items-center rounded bg-surface0 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setVisualGraphMode('live')}
              className={`px-2 py-0.5 rounded transition-colors ${
                visualGraphMode === 'live'
                  ? 'bg-mauve/25 text-mauve font-medium'
                  : 'text-subtext0 hover:text-text'
              }`}
              title="Embed the live official ComfyUI node-graph UI in an isolated Electron view"
            >
              🌐 Live ComfyUI
            </button>
            <button
              type="button"
              onClick={() => setVisualGraphMode('canvas')}
              className={`px-2 py-0.5 rounded transition-colors ${
                visualGraphMode === 'canvas'
                  ? 'bg-mauve/25 text-mauve font-medium'
                  : 'text-subtext0 hover:text-text'
              }`}
              title="Vibe-native offline interactive node-and-wire graph editor"
            >
              🕸️ Vibe Node Canvas
            </button>
          </div>
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
              health?.online
                ? 'bg-green/20 text-green'
                : isLocalBooting
                  ? 'bg-blue/20 text-blue'
                  : isStandby
                    ? 'bg-teal/20 text-teal'
                    : 'bg-surface0 text-subtext0'
            }`}
          >
            {health?.online
              ? '● Online'
              : isLocalBooting
                ? '◌ Starting…'
                : isStandby
                  ? '○ Standby'
                  : '○ Offline'}
          </span>
          {config?.baseUrl && (
            <span className="text-[10px] text-overlay1 font-mono truncate max-w-[220px]" title={config.baseUrl}>
              {config.baseUrl}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {visualGraphMode === 'live' ? (
            <>
              {!health?.online && !isLocalBooting && hasLocalComfy && (
                <button
                  type="button"
                  disabled={startingLocal}
                  onClick={() => void handleStartLocal()}
                  className="px-2 py-0.5 rounded bg-green/20 text-green hover:bg-green/30 font-medium disabled:opacity-45"
                >
                  ▶ Start Local
                </button>
              )}
              {isLocalBooting && (
                <button
                  type="button"
                  onClick={() => void handleStopLocal()}
                  className="px-2 py-0.5 rounded bg-red/20 text-red hover:bg-red/30 font-medium"
                >
                  ■ Stop
                </button>
              )}
              <button
                type="button"
                disabled={isLocalBooting}
                onClick={() => void handleReloadEmbed()}
                className="px-2 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text disabled:opacity-45"
              >
                ↻ Reload
              </button>
              {config?.baseUrl && (
                <button
                  type="button"
                  onClick={() => void window.electronAPI.openExternal(config.baseUrl)}
                  className="px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30"
                >
                  Open in Browser ↗
                </button>
              )}
            </>
          ) : (
            <>
              <select
                value={selectedPreset}
                onChange={(e) => setSelectedPreset(e.target.value)}
                className="input text-[11px] py-0.5"
              >
                {BUILTIN_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void handleLoadBuiltinPreset(selectedPreset)}
                className="px-2 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text"
              >
                Load Preset
              </button>
              <button
                type="button"
                onClick={() => void handleLoadJsonFile()}
                className="px-2 py-0.5 rounded bg-surface0 text-subtext1 hover:text-text"
              >
                📂 Load JSON
              </button>
              <button
                type="button"
                disabled={running || !customWorkflowJson.trim()}
                onClick={() => void handleRunCanvasWorkflow()}
                className="px-2.5 py-0.5 rounded bg-mauve text-crust font-semibold hover:opacity-90 disabled:opacity-45"
              >
                {running ? 'Running…' : '▶ Run Graph'}
              </button>
            </>
          )}
          {health?.online && (
            <button
              type="button"
              onClick={async () => {
                const r = await window.electronAPI.mediaFreeVram();
                setStatusBanner({
                  ok: r.success,
                  text: r.success ? 'Freed ComfyUI VRAM.' : (r.error || 'Failed to free VRAM'),
                });
              }}
              className="px-2 py-0.5 rounded bg-surface0 text-yellow hover:bg-surface1"
            >
              🧹 Free VRAM
            </button>
          )}
        </div>
      </div>

      {statusBanner && (
        <div
          className={`px-3 py-1 text-[11px] border-b border-surface0 flex items-center justify-between ${
            statusBanner.ok ? 'bg-green/10 text-green' : 'bg-red/10 text-red'
          }`}
        >
          <span>{statusBanner.text}</span>
          <button type="button" onClick={() => setStatusBanner(null)} className="px-1 text-subtext0 hover:text-text">
            ×
          </button>
        </div>
      )}

      {/* Main Content */}
      {visualGraphMode === 'live' ? (
        <div ref={hostRef} className="relative flex-1 min-h-0 bg-crust flex items-center justify-center">
          {suspendEmbed ? (
            <div className="text-xs text-subtext0">Embedded ComfyUI paused while modal overlay is open…</div>
          ) : isLocalBooting ? (
            <div className="max-w-lg w-full text-center space-y-2.5 p-5">
              <div className="text-sm font-medium text-blue">◌ Starting local ComfyUI…</div>
              <p className="text-[11px] text-subtext0">
                Loading PyTorch and custom nodes at <code className="text-text">{config?.baseUrl || 'http://127.0.0.1:8188'}</code>.
                The live graph will appear automatically as soon as ComfyUI is ready.
              </p>
              {localProcess && localProcess.logs.length > 0 && (
                <pre className="text-left max-h-36 overflow-y-auto text-[10px] font-mono text-subtext1 bg-base border border-surface1 rounded p-2 whitespace-pre-wrap break-all">
                  {localProcess.logs.slice(-12).join('\n')}
                </pre>
              )}
              <div className="flex justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleStopLocal()}
                  className="px-3 py-1 rounded bg-red/20 text-red text-xs hover:bg-red/30"
                >
                  ■ Cancel Startup
                </button>
                <button
                  type="button"
                  onClick={() => setVisualGraphMode('canvas')}
                  className="px-3 py-1 rounded bg-mauve/25 text-mauve text-xs hover:bg-mauve/35"
                >
                  🕸️ Switch to Vibe Node Canvas
                </button>
              </div>
            </div>
          ) : embedError ? (
            <div className="max-w-lg text-center space-y-2 p-4">
              <div className="text-xs text-red">{embedError}</div>
              {pendingApprovalOrigin ? (
                <p className="text-[11px] text-subtext0">
                  Confirm that you trust <code className="text-text">{pendingApprovalOrigin}</code> before Vibe loads it
                  inside the embedded ComfyUI view.
                </p>
              ) : (
                <p className="text-[11px] text-subtext0">
                  Make sure ComfyUI is running (or connected via Google Colab in Media Studio Setup), or switch to{' '}
                  <strong className="text-mauve">Vibe Node Canvas</strong> to inspect and edit workflows offline.
                </p>
              )}
              {!pendingApprovalOrigin && localProcess && localProcess.logs.length > 0 && (
                <pre className="text-left max-h-32 overflow-y-auto text-[10px] font-mono text-subtext1 bg-base border border-surface1 rounded p-2 whitespace-pre-wrap break-all">
                  {localProcess.logs.slice(-12).join('\n')}
                </pre>
              )}
              <div className="flex justify-center flex-wrap gap-2 pt-1">
                {pendingApprovalOrigin ? (
                  <button
                    type="button"
                    onClick={() => void handleApprovePendingOrigin()}
                    className="px-3 py-1 rounded bg-green/25 text-green text-xs font-medium hover:bg-green/35"
                  >
                    ✓ Approve &amp; Load {pendingApprovalOrigin}
                  </button>
                ) : (
                  <>
                    {hasLocalComfy && (
                      <button
                        type="button"
                        disabled={startingLocal}
                        onClick={() => void handleStartLocal()}
                        className="px-3 py-1 rounded bg-green/25 text-green text-xs font-medium hover:bg-green/35 disabled:opacity-45"
                      >
                        ▶ Start Local ComfyUI
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleReloadEmbed()}
                      className="px-3 py-1 rounded bg-surface0 text-text text-xs hover:bg-surface1"
                    >
                      ↻ Retry Live ComfyUI
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setVisualGraphMode('canvas')}
                  className="px-3 py-1 rounded bg-mauve/25 text-mauve text-xs hover:bg-mauve/35"
                >
                  🕸️ Switch to Vibe Node Canvas
                </button>
              </div>
            </div>
          ) : embedLoading ? (
            <div className="text-xs text-subtext0">Connecting to ComfyUI ({config?.baseUrl || 'http://127.0.0.1:8188'})…</div>
          ) : (
            <div className="text-xs text-subtext0">
              Hosting live ComfyUI graph inside isolated sandbox view…
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 min-h-0 p-2">
          {customWorkflowJson.trim() ? (
            <WorkflowGraphCanvas
              rawJson={customWorkflowJson}
              overrides={customWorkflowOverrides}
              onOverrideChange={setCustomWorkflowOverride}
              activeNodeId={activeJob?.status === 'running' ? activeJob.node : null}
            />
          ) : (
            <div className="h-full rounded-lg border border-dashed border-surface1 bg-mantle/40 flex flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="text-2xl">🕸️</div>
              <div className="text-sm font-semibold text-text">Vibe Native ComfyUI Node Canvas</div>
              <p className="text-xs text-subtext0 max-w-md">
                Load any built-in Image/Video preset or import a ComfyUI <code>workflow_api.json</code> to visualize nodes
                and wires, rearrange cards, edit parameters inline, and run directly into your project Gallery.
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleLoadBuiltinPreset('image-txt2img')}
                  className="px-3 py-1.5 rounded bg-mauve/25 text-mauve hover:bg-mauve/35 text-xs font-medium"
                >
                  ✨ Load Txt2Img Graph
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadBuiltinPreset('video-txt2vid')}
                  className="px-3 py-1.5 rounded bg-blue/20 text-blue hover:bg-blue/30 text-xs font-medium"
                >
                  🎬 Load LTX Video Graph
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadJsonFile()}
                  className="px-3 py-1.5 rounded bg-surface0 text-text hover:bg-surface1 text-xs"
                >
                  📂 Load workflow_api.json
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
