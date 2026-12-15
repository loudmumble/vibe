import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { MediaComfyConfig, MediaComfyHealth, MediaLocalProcessStatus } from '../../types/electron';
import { formatLocalComfyExitReason, getLatestComfyLogLine } from '../../stores/mediaStore';

export interface ComfyUISettingsHandle {
  savePending: () => Promise<{ success: boolean; error?: string }>;
}

/**
 * Compact ComfyUI & Media Studio backend settings card rendered inside Settings -> Providers.
 * Supports local ComfyUI, LAN/Tailscale remote servers, optional local Start/Stop process,
 * VRAM auto-release, and 1-paste Google Colab GPU connection.
 */
export const ComfyUISettingsSection = forwardRef<ComfyUISettingsHandle>((_, ref) => {
  const [config, setConfig] = useState<MediaComfyConfig | null>(null);
  const [health, setHealth] = useState<MediaComfyHealth | null>(null);
  const [ffmpegOk, setFfmpegOk] = useState<boolean>(false);
  const [localProc, setLocalProc] = useState<MediaLocalProcessStatus | null>(null);
  const [colabUrl, setColabUrl] = useState('https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb');

  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:8188');
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [outputDir, setOutputDir] = useState('.vibe/media');
  const [localComfyDir, setLocalComfyDir] = useState('');
  const [autoFreeVram, setAutoFreeVram] = useState(true);
  const [autoStartLocal, setAutoStartLocal] = useState(true);
  const [colabConnect, setColabConnect] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [startingLocal, setStartingLocal] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const initializedRef = useRef(false);
  const startRequestInFlightRef = useRef(false);

  const applyConfigToDraft = useCallback((cfg: MediaComfyConfig) => {
    setConfig(cfg);
    setBaseUrl(cfg.baseUrl);
    setOutputDir(cfg.outputDir);
    setLocalComfyDir(cfg.localComfyDir || '');
    setAutoFreeVram(cfg.autoFreeVram);
    setAutoStartLocal(cfg.autoStartLocal !== false);
    initializedRef.current = true;
  }, []);

  const refreshStatus = useCallback(async (syncDraft = false) => {
    const [cfgRes, healthRes] = await Promise.all([
      window.electronAPI.mediaGetConfig(),
      window.electronAPI.mediaHealth(),
    ]);
    if (cfgRes.success && cfgRes.config) {
      setConfig(cfgRes.config);
      if (syncDraft || !initializedRef.current) {
        applyConfigToDraft(cfgRes.config);
      }
      if (cfgRes.colabNotebookUrl) setColabUrl(cfgRes.colabNotebookUrl);
      if (cfgRes.localProcess) setLocalProc(cfgRes.localProcess);
    }
    if (healthRes.success) {
      if (healthRes.health) setHealth(healthRes.health);
      if (healthRes.ffmpeg) setFfmpegOk(healthRes.ffmpeg.ffmpeg);
      if (healthRes.localProcess) setLocalProc(healthRes.localProcess);
    }
    return {
      online: Boolean(healthRes.health?.online),
      health: healthRes.health ?? null,
      localProcess: healthRes.localProcess ?? cfgRes.localProcess ?? null,
    };
  }, [applyConfigToDraft]);

  useEffect(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  const isLocalBooting = !health?.online && (startingLocal || Boolean(localProc?.running) || Boolean(localProc?.starting));

  // Continuously poll health while local ComfyUI is booting until it comes online or exits
  useEffect(() => {
    if (!isLocalBooting) return;
    let cancelled = false;
    let inFlight = false;

    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await refreshStatus(false);
        if (cancelled) return;
        if (res.online) {
          setStartingLocal(false);
          setStatus({
            ok: true,
            text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''}.`,
          });
        } else if (!startRequestInFlightRef.current && !res.localProcess?.running && !res.localProcess?.starting) {
          setStartingLocal(false);
          setStatus({ ok: false, text: formatLocalComfyExitReason(res.localProcess) });
          setShowLogs(true);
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
  }, [isLocalBooting, refreshStatus]);

  const hasPendingChanges = useCallback((): boolean => {
    if (!initializedRef.current || !config) return false;
    return (
      baseUrl.trim() !== config.baseUrl ||
      (outputDir.trim() || '.vibe/media') !== config.outputDir ||
      localComfyDir.trim() !== (config.localComfyDir || '') ||
      autoFreeVram !== config.autoFreeVram ||
      autoStartLocal !== (config.autoStartLocal !== false) ||
      apiKey.trim().length > 0 ||
      clearApiKey
    );
  }, [config, baseUrl, outputDir, localComfyDir, autoFreeVram, autoStartLocal, apiKey, clearApiKey]);

  const handleSave = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    setSaving(true);
    setStatus(null);
    try {
      const res = await window.electronAPI.mediaSaveConfig({
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim(), authScheme: 'bearer' as const } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
        outputDir: outputDir.trim() || '.vibe/media',
        localComfyDir: localComfyDir.trim(),
        autoFreeVram,
        autoStartLocal,
      });
      if (!res.success) {
        const errMsg = res.error || 'Failed to save ComfyUI settings';
        setStatus({ ok: false, text: errMsg });
        return { success: false, error: errMsg };
      }
      setApiKey('');
      setClearApiKey(false);
      if (res.config) {
        applyConfigToDraft(res.config);
      }
      setStatus({ ok: true, text: 'ComfyUI & Media settings saved.' });
      await refreshStatus(false);
      return { success: true };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to save ComfyUI settings';
      setStatus({ ok: false, text: errMsg });
      return { success: false, error: errMsg };
    } finally {
      setSaving(false);
    }
  }, [baseUrl, apiKey, clearApiKey, outputDir, localComfyDir, autoFreeVram, autoStartLocal, applyConfigToDraft, refreshStatus]);

  useImperativeHandle(ref, () => ({
    savePending: async () => {
      if (!hasPendingChanges()) return { success: true };
      return handleSave();
    },
  }), [hasPendingChanges, handleSave]);

  const handleApplyColab = async () => {
    setSaving(true);
    setStatus(null);
    const res = await window.electronAPI.mediaApplyColabConnect(colabConnect);
    setSaving(false);
    if (!res.success) {
      setStatus({ ok: false, text: res.error || 'Invalid Colab connect string' });
      return;
    }
    setColabConnect('');
    setStatus({
      ok: true,
      text: `Colab ComfyUI configured${res.preset ? ` (${res.preset})` : ''} — ${res.health?.online ? 'Online' : 'Saved'}`,
    });
    await refreshStatus(true);
  };

  const isStandby = !health?.online && !isLocalBooting && Boolean(config?.localComfyDir?.trim()) && (health?.isLocal ?? true) && config?.autoStartLocal !== false;

  return (
    <div className="bg-surface0/40 border border-surface1 rounded-lg p-3 space-y-2.5 mt-3">
      <div className="flex items-center justify-between">
        <div>
          <h4 className="text-xs font-semibold text-text flex items-center gap-1.5">
            🎬 ComfyUI &amp; Media Studio
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded ${
                health?.online
                  ? 'bg-green/20 text-green'
                  : isLocalBooting
                    ? 'bg-blue/20 text-blue'
                    : isStandby
                      ? 'bg-teal/20 text-teal'
                      : 'bg-surface1 text-subtext0'
              }`}
            >
              {health?.online
                ? '● Online'
                : isLocalBooting
                  ? '◌ Starting…'
                  : isStandby
                    ? '○ Standby (auto-start)'
                    : '○ Offline'}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${ffmpegOk ? 'bg-blue/15 text-blue' : 'bg-yellow/15 text-yellow'}`}>
              {ffmpegOk ? 'FFmpeg ✓' : 'FFmpeg missing'}
            </span>
          </h4>
          <p className="text-[10px] text-subtext0 mt-0.5">
            Image &amp; video generation via local, LAN/Tailscale, or Google Colab ComfyUI + FFmpeg editing.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshStatus(false)}
          className="text-[11px] px-2 py-0.5 rounded bg-surface1 text-subtext1 hover:text-text"
        >
          ↻ Check
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="block col-span-2">
          <span className="text-xs text-subtext0">ComfyUI Server URL</span>
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://127.0.0.1:8188"
            className="input text-xs w-full mt-0.5"
          />
        </label>

        <label className="block">
          <div className="flex items-center justify-between">
            <span className="text-xs text-subtext0">API Key (Optional)</span>
            {config?.hasApiKey && !clearApiKey && (
              <button type="button" onClick={() => setClearApiKey(true)} className="text-[10px] text-red hover:underline">
                Clear
              </button>
            )}
          </div>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => { setApiKey(e.target.value); setClearApiKey(false); }}
            placeholder={config?.hasApiKey && !clearApiKey ? 'Configured — enter new key' : 'Bearer token for remote/Colab'}
            autoComplete="off"
            className="input text-xs w-full mt-0.5"
          />
        </label>

        <label className="block">
          <span className="text-xs text-subtext0">Default Output Folder</span>
          <input
            value={outputDir}
            onChange={(e) => setOutputDir(e.target.value)}
            placeholder=".vibe/media"
            className="input text-xs w-full mt-0.5"
          />
        </label>

        <label className="block col-span-2">
          <span className="text-xs text-subtext0">Local ComfyUI Directory (Optional — Start/Stop)</span>
          <div className="flex gap-1.5 mt-0.5">
            <input
              value={localComfyDir}
              onChange={(e) => setLocalComfyDir(e.target.value)}
              placeholder="/home/user/.local/share/vibe/ComfyUI (contains main.py)"
              className="input text-xs flex-1"
            />
            {localProc?.running || isLocalBooting ? (
              <button
                type="button"
                onClick={async () => {
                  startRequestInFlightRef.current = false;
                  setStartingLocal(false);
                  const r = await window.electronAPI.mediaStopLocal();
                  if (r.status) setLocalProc(r.status);
                  setStatus({ ok: true, text: 'Stopped local ComfyUI.' });
                  await refreshStatus(false);
                }}
                className="px-2.5 py-1 text-xs rounded bg-red/20 text-red hover:bg-red/30"
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                disabled={startingLocal}
                onClick={async () => {
                  setStartingLocal(true);
                  startRequestInFlightRef.current = true;
                  setStatus({ ok: true, text: 'Starting local ComfyUI… (loading PyTorch & custom nodes)' });
                  try {
                    const r = await window.electronAPI.mediaStartLocal(localComfyDir || undefined);
                    startRequestInFlightRef.current = false;
                    if (!r.success) {
                      setStartingLocal(false);
                      setStatus({ ok: false, text: r.error || 'Failed to start' });
                      void refreshStatus(false);
                      return;
                    }
                    if (r.status) setLocalProc(r.status);
                    const res = await refreshStatus(false);
                    if (res.online) {
                      setStartingLocal(false);
                      setStatus({
                        ok: true,
                        text: `Local ComfyUI is online${res.health?.gpuName ? ` (${res.health.gpuName})` : ''}.`,
                      });
                    } else if (!res.localProcess?.running && !res.localProcess?.starting) {
                      setStartingLocal(false);
                      setStatus({ ok: false, text: formatLocalComfyExitReason(res.localProcess) });
                      setShowLogs(true);
                    }
                  } catch (err) {
                    startRequestInFlightRef.current = false;
                    setStartingLocal(false);
                    setStatus({ ok: false, text: err instanceof Error ? err.message : 'Failed to start' });
                  }
                }}
                className="px-2.5 py-1 text-xs rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-45"
              >
                Start
              </button>
            )}
          </div>
          {isLocalBooting && getLatestComfyLogLine(localProc) && (
            <div className="mt-1 text-[10px] font-mono text-blue truncate" title={getLatestComfyLogLine(localProc) ?? ''}>
              {getLatestComfyLogLine(localProc)}
            </div>
          )}
        </label>
      </div>

      <div className="flex items-end justify-between gap-2">
        <div className="space-y-1">
          <label className="flex items-center gap-1.5 text-[11px] text-subtext1">
            <input
              type="checkbox"
              checked={autoStartLocal}
              onChange={(e) => setAutoStartLocal(e.target.checked)}
              className="accent-mauve"
            />
            Auto-start local ComfyUI on demand (keeps VRAM free when idle)
          </label>
          <label className="flex items-center gap-1.5 text-[11px] text-subtext1">
            <input
              type="checkbox"
              checked={autoFreeVram}
              onChange={(e) => setAutoFreeVram(e.target.checked)}
              className="accent-mauve"
            />
            Auto-free ComfyUI VRAM after local jobs (avoids LLM OOM)
          </label>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="px-3 py-1 text-xs rounded bg-mauve/25 text-mauve hover:bg-mauve/35 font-medium shrink-0"
        >
          {saving ? 'Saving…' : 'Save Media Config'}
        </button>
      </div>

      <div className="p-2 rounded border border-surface1 bg-mantle/60 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-text">☁ Google Colab ComfyUI GPU Backend</span>
          <button
            type="button"
            onClick={() => void window.electronAPI.openExternal(colabUrl)}
            className="px-2 py-0.5 text-[11px] rounded bg-blue/20 text-blue hover:bg-blue/30 font-medium"
          >
            Open Colab Notebook ↗
          </button>
        </div>
        <div className="flex gap-1.5">
          <input
            type="password"
            value={colabConnect}
            onChange={(e) => setColabConnect(e.target.value)}
            placeholder="vibe-colab://connect?url=https://...&key=..."
            autoComplete="off"
            className="input text-xs flex-1"
          />
          <button
            type="button"
            disabled={saving || !colabConnect.trim()}
            onClick={() => void handleApplyColab()}
            className="px-2.5 py-1 text-xs rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 font-medium"
          >
            Connect
          </button>
        </div>
      </div>

      {status && (
        <div className="flex items-center justify-between gap-2">
          <p className={`text-[11px] ${status.ok ? 'text-green' : 'text-red'}`}>{status.text}</p>
          {localProc && localProc.logs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowLogs((v) => !v)}
              className="text-[10px] px-1.5 py-0.5 rounded bg-surface1 text-subtext1 hover:text-text shrink-0"
            >
              {showLogs ? 'Hide Logs' : 'View Logs'}
            </button>
          )}
        </div>
      )}

      {showLogs && localProc && localProc.logs.length > 0 && (
        <pre className="max-h-32 overflow-y-auto text-[10px] font-mono text-subtext1 bg-crust border border-surface1 rounded p-2 whitespace-pre-wrap break-all">
          {localProc.logs.slice(-50).join('\n')}
        </pre>
      )}
    </div>
  );
});
ComfyUISettingsSection.displayName = 'ComfyUISettingsSection';
