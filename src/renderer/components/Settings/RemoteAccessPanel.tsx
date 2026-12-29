import React, { useState, useEffect, useCallback } from 'react';
import type {
  RemoteStateResult,
  RemoteProbeResult,
} from '../../types/electron';
import type {
  CreatedPairingResult,
  RemoteSessionScope,
} from '../../../main/remote/remote-auth';

type RemoteTab = 'host' | 'client';

const SCOPE_OPTIONS: Array<{ value: RemoteSessionScope; label: string; hint: string }> = [
  {
    value: 'standard',
    label: 'Standard',
    hint: 'Run agents, read/edit workspace files & terminals; cannot alter host permissions or remote access.',
  },
  {
    value: 'full',
    label: 'Full',
    hint: 'Full workspace and tool control (identical to trusted desktop actions).',
  },
  {
    value: 'read_only',
    label: 'Read-Only',
    hint: 'Observe sessions, status, and files only — all edits, bash runs, and terminal writes are blocked.',
  },
];

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function scopeBadgeClass(scope: RemoteSessionScope): string {
  if (scope === 'full') return 'bg-peach/15 text-peach border-peach/30';
  if (scope === 'read_only') return 'bg-blue/15 text-blue border-blue/30';
  return 'bg-green/15 text-green border-green/30';
}

export const RemoteAccessPanel: React.FC = () => {
  const [tab, setTab] = useState<RemoteTab>('host');
  const [state, setState] = useState<RemoteStateResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Pairing creation state
  const [pairScope, setPairScope] = useState<RemoteSessionScope>('standard');
  const [activePairing, setActivePairing] = useState<CreatedPairingResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showAdvancedPorts, setShowAdvancedPorts] = useState(false);
  const [apiPortDraft, setApiPortDraft] = useState('3101');
  const [wsPortDraft, setWsPortDraft] = useState('3100');

  // Client-side environment pairing state
  const [pairInput, setPairInput] = useState('');
  const [pairingEnv, setPairingEnv] = useState(false);
  const [probeMap, setProbeMap] = useState<Record<string, RemoteProbeResult & { checking?: boolean }>>({});

  const flashCopied = (key: string) => {
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(key);
    } catch {
      setError('Could not copy to clipboard');
    }
  };

  const loadState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.electronAPI.remoteGetState();
      if (res.success) {
        setState(res);
        if (typeof res.apiPort === 'number') setApiPortDraft(String(res.apiPort));
        if (typeof res.wsPort === 'number') setWsPortDraft(String(res.wsPort));
      } else {
        setError(res.error || 'Failed to load Remote Access state');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const applyHostUpdate = async (opts: {
    enabled: boolean;
    exposeLan?: boolean;
    apiPort?: number;
    wsPort?: number;
  }) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.remoteSetEnabled(opts);
      if (res.success) {
        setState(res);
        if (typeof res.apiPort === 'number') setApiPortDraft(String(res.apiPort));
        if (typeof res.wsPort === 'number') setWsPortDraft(String(res.wsPort));
        if (res.enabled && res.tailscale?.serveActive && res.tailscale.httpsUrl) {
          setNotice(`Remote Access active — Tailscale HTTPS ready at ${res.tailscale.httpsUrl}`);
        }
      } else {
        setError(res.error || 'Failed to update Remote Access');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePairing = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.remoteCreatePairing({ scope: pairScope });
      if (res.success && res.pairing) {
        setActivePairing(res.pairing);
        if (res.state) setState(res.state);
      } else {
        setError(res.error || 'Could not create pairing link');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.remoteRevokeSession(sessionId);
      if (res.success) {
        setState((prev) => (prev ? { ...prev, sessions: res.sessions ?? [] } : prev));
        setNotice('Device session revoked and disconnected.');
      } else {
        setError(res.error || 'Failed to revoke session');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAll = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.remoteRevokeAllOthers();
      if (res.success) {
        setActivePairing(null);
        setState((prev) => (prev ? { ...prev, sessions: res.sessions ?? [], pendingPairings: [] } : prev));
        setNotice(`Signed out ${res.revokedCount ?? 0} connected client(s).`);
      } else {
        setError(res.error || 'Failed to sign out clients');
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePairRemoteEnv = async () => {
    if (!pairInput.trim()) return;
    setPairingEnv(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.remotePairEnvironment(pairInput.trim());
      if (res.success) {
        setPairInput('');
        setState((prev) =>
          prev ? { ...prev, savedEnvironments: res.savedEnvironments ?? prev.savedEnvironments } : prev,
        );
        setNotice(`Paired remote environment "${res.environment?.name ?? 'host'}".`);
      } else {
        setError(res.error || 'Pairing failed');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPairingEnv(false);
    }
  };

  const handleProbeEnv = async (id: string) => {
    setProbeMap((prev) => ({
      ...prev,
      [id]: { success: false, online: false, checking: true },
    }));
    try {
      const res = await window.electronAPI.remoteProbeEnvironment(id);
      setProbeMap((prev) => ({ ...prev, [id]: { ...res, checking: false } }));
    } catch (err: unknown) {
      setProbeMap((prev) => ({
        ...prev,
        [id]: {
          success: false,
          online: false,
          checking: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const handleRemoveEnv = async (id: string) => {
    setError(null);
    const res = await window.electronAPI.remoteRemoveEnvironment(id);
    if (res.success) {
      setState((prev) =>
        prev ? { ...prev, savedEnvironments: res.savedEnvironments ?? [] } : prev,
      );
    } else {
      setError(res.error || 'Could not remove saved environment');
    }
  };

  const isRunning = Boolean(state?.running && state?.enabled);
  const ts = state?.tailscale;
  const sessions = state?.sessions ?? [];
  const savedEnvs = state?.savedEnvironments ?? [];

  const statusPill = (() => {
    if (!isRunning) {
      return { text: 'Off', cls: 'bg-surface0 text-subtext0 border-surface1' };
    }
    if (ts?.serveActive && ts.httpsUrl) {
      return { text: 'Active · Tailscale HTTPS', cls: 'bg-green/15 text-green border-green/30' };
    }
    if (state?.exposeLan) {
      return { text: 'Active · LAN', cls: 'bg-blue/15 text-blue border-blue/30' };
    }
    return { text: 'Active · Localhost', cls: 'bg-yellow/15 text-yellow border-yellow/30' };
  })();

  return (
    <div className="space-y-3 text-sm">
      {/* Header & Tabs */}
      <div className="panel p-3.5 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-mauve">Remote Access</h2>
              <span className={`text-[11px] px-2 py-0.5 rounded-full border font-medium ${statusPill.cls}`}>
                {statusPill.text}
              </span>
            </div>
            <p className="text-xs text-subtext0 mt-0.5">
              Connect Vibe desktop or mobile devices over authenticated HTTPS &amp; WebSocket RPC — no SSH tunnels or manual keys.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadState()}
            disabled={loading || busy}
            className="btn-secondary text-xs px-2.5 py-1 shrink-0"
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        <div className="flex gap-1.5 border-b border-surface0 pb-2">
          <button
            type="button"
            onClick={() => setTab('host')}
            className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
              tab === 'host'
                ? 'bg-mauve/20 text-mauve border border-mauve/40'
                : 'text-subtext0 hover:bg-surface0 border border-transparent'
            }`}
          >
            Share This Machine {sessions.length > 0 ? `(${sessions.length})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setTab('client')}
            className={`px-3 py-1 rounded text-xs font-medium transition-colors ${
              tab === 'client'
                ? 'bg-mauve/20 text-mauve border border-mauve/40'
                : 'text-subtext0 hover:bg-surface0 border border-transparent'
            }`}
          >
            Remote Environments {savedEnvs.length > 0 ? `(${savedEnvs.length})` : ''}
          </button>
        </div>

        {error && (
          <div className="rounded border border-red/40 bg-red/10 px-3 py-2 text-xs text-red">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded border border-green/40 bg-green/10 px-3 py-2 text-xs text-green">
            {notice}
          </div>
        )}
      </div>

      {loading && !state ? (
        <div className="panel p-4 text-xs text-subtext0">Loading Remote Access status…</div>
      ) : tab === 'host' ? (
        <>
          {/* Host Enable & Transport Discovery */}
          <div className="panel p-3.5 space-y-3">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <div>
                <div className="font-medium text-text">Enable Remote Access</div>
                <div className="text-xs text-subtext0">
                  Starts Vibe&apos;s authenticated HTTP + WebSocket RPC server and automatically configures Tailscale HTTPS when Tailscale is running.
                </div>
              </div>
              <input
                type="checkbox"
                checked={Boolean(state?.enabled)}
                disabled={busy}
                onChange={(e) => void applyHostUpdate({ enabled: e.target.checked })}
                className="accent-mauve h-4 w-4 shrink-0"
              />
            </label>

            <label className="flex items-center justify-between gap-3 cursor-pointer pt-2 border-t border-surface0">
              <div>
                <div className="font-medium text-text">Allow Direct Local Network (LAN) Connections</div>
                <div className="text-xs text-subtext0">
                  Binds on local Wi-Fi / Ethernet so devices on the same private network can pair without Tailscale.
                </div>
              </div>
              <input
                type="checkbox"
                checked={Boolean(state?.exposeLan)}
                disabled={busy || !state?.enabled}
                onChange={(e) =>
                  void applyHostUpdate({ enabled: Boolean(state?.enabled), exposeLan: e.target.checked })
                }
                className="accent-mauve h-4 w-4 shrink-0"
              />
            </label>

            {/* Auto-Detected Endpoints */}
            <div className="rounded border border-surface1 bg-surface0/40 p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-subtext1 uppercase tracking-wide text-[10px]">
                  Detected Endpoints
                </span>
                {state?.identity && (
                  <span className="text-[11px] text-overlay0 font-mono">
                    {state.identity.machineName}
                  </span>
                )}
              </div>

              {/* Tailscale Row */}
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        ts?.serveActive ? 'bg-green' : ts?.running ? 'bg-yellow' : 'bg-overlay0'
                      }`}
                    />
                    <span className="font-medium text-text">Tailscale HTTPS</span>
                    {ts?.serveActive && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-green/15 text-green border border-green/30">
                        Auto-configured
                      </span>
                    )}
                  </div>
                  {ts?.serveActive && ts.httpsUrl ? (
                    <div className="font-mono text-mauve truncate mt-0.5">{ts.httpsUrl}</div>
                  ) : ts?.running ? (
                    <div className="text-subtext0 mt-0.5">
                      {ts.setupHint || (state?.enabled ? `Tailscale running (${ts.tailscaleIp || ts.dnsName})` : 'Tailscale detected — enable Remote Access to auto-configure HTTPS.')}
                    </div>
                  ) : (
                    <div className="text-overlay0 mt-0.5">
                      Not detected (optional — install Tailscale for automatic zero-config HTTPS from anywhere).
                    </div>
                  )}
                </div>
                {ts?.serveActive && ts.httpsUrl && (
                  <button
                    type="button"
                    onClick={() => void copyText('ts-url', ts.httpsUrl!)}
                    className="btn-secondary text-[11px] px-2 py-0.5 shrink-0"
                  >
                    {copiedKey === 'ts-url' ? 'Copied' : 'Copy'}
                  </button>
                )}
              </div>

              {/* LAN URLs */}
              {state?.exposeLan && (state.lanUrls?.length ?? 0) > 0 && (
                <div className="pt-2 border-t border-surface1/60 space-y-1">
                  <div className="text-subtext0 font-medium">Private LAN</div>
                  {state.lanUrls!.map((url) => (
                    <div key={url} className="flex items-center justify-between gap-2">
                      <span className="font-mono text-blue truncate">{url}</span>
                      <button
                        type="button"
                        onClick={() => void copyText(url, url)}
                        className="btn-secondary text-[11px] px-2 py-0.5 shrink-0"
                      >
                        {copiedKey === url ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Collapsible Advanced Ports */}
            <div>
              <button
                type="button"
                onClick={() => setShowAdvancedPorts((v) => !v)}
                className="text-xs text-subtext0 hover:text-text"
              >
                {showAdvancedPorts ? '▾ Hide advanced port settings' : '▸ Advanced port settings'}
              </button>
              {showAdvancedPorts && (
                <div className="grid grid-cols-2 gap-3 mt-2 pt-2 border-t border-surface0">
                  <label className="text-xs">
                    <span className="text-subtext0">API &amp; WebSocket RPC Port</span>
                    <input
                      type="number"
                      value={apiPortDraft}
                      disabled={busy}
                      onChange={(e) => setApiPortDraft(e.target.value)}
                      onBlur={() => {
                        const port = parseInt(apiPortDraft, 10) || 3101;
                        if (port !== state?.apiPort) {
                          void applyHostUpdate({ enabled: Boolean(state?.enabled), apiPort: port });
                        }
                      }}
                      className="input text-xs w-full mt-1"
                    />
                  </label>
                  <label className="text-xs">
                    <span className="text-subtext0">Terminal Relay Port</span>
                    <input
                      type="number"
                      value={wsPortDraft}
                      disabled={busy}
                      onChange={(e) => setWsPortDraft(e.target.value)}
                      onBlur={() => {
                        const port = parseInt(wsPortDraft, 10) || 3100;
                        if (port !== state?.wsPort) {
                          void applyHostUpdate({ enabled: Boolean(state?.enabled), wsPort: port });
                        }
                      }}
                      className="input text-xs w-full mt-1"
                    />
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* One-Time Pairing Link Generator */}
          <div className="panel p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-text">Pair a New Device</h3>
                <p className="text-xs text-subtext0">
                  Generates a single-use pairing link that expires in 5 minutes and issues a revocable device session.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCreatePairing()}
                disabled={busy}
                className="btn-primary text-xs px-3 py-1.5 shrink-0"
              >
                + Create Pairing Link
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {SCOPE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPairScope(opt.value)}
                  className={`text-left p-2 rounded border text-xs transition-colors ${
                    pairScope === opt.value
                      ? 'border-mauve bg-mauve/10 text-text'
                      : 'border-surface1 bg-surface0/40 text-subtext0 hover:text-text'
                  }`}
                >
                  <div className="font-medium">{opt.label}</div>
                  <div className="text-[11px] text-subtext0 leading-snug mt-0.5">{opt.hint}</div>
                </button>
              ))}
            </div>

            {activePairing && (
              <div className="rounded border border-mauve/40 bg-mauve/5 p-3 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-mauve">
                    One-Time Pairing Link ({activePairing.scope})
                  </span>
                  <span className="text-[11px] text-subtext0">
                    Expires {new Date(activePairing.expiresAt).toLocaleTimeString()}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={activePairing.pairingUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    className="input text-xs font-mono flex-1"
                  />
                  <button
                    type="button"
                    onClick={() => void copyText('pair-link', activePairing.pairingUrl)}
                    className="btn-primary text-xs px-2.5 py-1.5 shrink-0"
                  >
                    {copiedKey === 'pair-link' ? 'Copied!' : 'Copy Link'}
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-subtext0">
                  <span>Paste this link in another Vibe Desktop (&ldquo;Remote Environments&rdquo;) or Vibe Mobile.</span>
                  <button
                    type="button"
                    onClick={() => void copyText('direct-url', activePairing.directUrl)}
                    className="text-blue hover:underline shrink-0"
                  >
                    {copiedKey === 'direct-url' ? 'Copied URL' : 'Copy direct URL'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Connected Devices */}
          <div className="panel p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-text">
                  Connected Devices ({sessions.length})
                </h3>
                <p className="text-xs text-subtext0">
                  Sessions stay active for 30 days of inactivity and can be revoked immediately.
                </p>
              </div>
              {sessions.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRevokeAll()}
                  disabled={busy}
                  className="text-xs px-2.5 py-1 rounded border border-red/40 text-red hover:bg-red/10 shrink-0"
                >
                  Sign out all clients
                </button>
              )}
            </div>

            {sessions.length === 0 ? (
              <div className="text-xs text-overlay0 py-2">
                No paired devices yet. Create a pairing link above to connect another device.
              </div>
            ) : (
              <div className="space-y-1.5">
                {sessions.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2 rounded border border-surface1 bg-surface0/40 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-medium text-text truncate">{s.deviceName}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface1 text-subtext1 uppercase">
                          {s.clientType}
                        </span>
                        <span className={`text-[10px] px-1.5 py-0.5 rounded border ${scopeBadgeClass(s.scope)}`}>
                          {s.scope}
                        </span>
                        {s.pairedViaHttps && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-green/10 text-green border border-green/30">
                            HTTPS-locked
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-subtext0 mt-0.5">
                        Last active {formatRelativeTime(s.lastSeenAt)} · Paired {new Date(s.createdAt).toLocaleDateString()}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRevokeSession(s.id)}
                      disabled={busy}
                      className="text-xs px-2 py-1 rounded border border-red/40 text-red hover:bg-red/10 shrink-0"
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          {/* Client Tab: Pair a Remote Vibe Host */}
          <div className="panel p-3.5 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-text">Connect to a Remote Vibe Machine</h3>
              <p className="text-xs text-subtext0 mt-0.5">
                Paste a <span className="font-mono text-text">vibe://pair?...</span> or <span className="font-mono text-text">https://.../#pair=...</span> link generated on another machine.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={pairInput}
                onChange={(e) => setPairInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handlePairRemoteEnv();
                }}
                placeholder="vibe://pair?url=https://workstation.tailnet.ts.net&code=..."
                className="input text-xs font-mono flex-1"
              />
              <button
                type="button"
                onClick={() => void handlePairRemoteEnv()}
                disabled={pairingEnv || !pairInput.trim()}
                className="btn-primary text-xs px-3 py-1.5 shrink-0"
              >
                {pairingEnv ? 'Pairing…' : 'Pair & Connect'}
              </button>
            </div>
          </div>

          {/* Saved Remote Environments */}
          <div className="panel p-3.5 space-y-2.5">
            <h3 className="text-sm font-semibold text-text">
              Saved Remote Environments ({savedEnvs.length})
            </h3>
            {savedEnvs.length === 0 ? (
              <div className="text-xs text-overlay0 py-2">
                No remote Vibe environments paired yet.
              </div>
            ) : (
              <div className="space-y-2">
                {savedEnvs.map((env) => {
                  const probe = probeMap[env.id];
                  return (
                    <div
                      key={env.id}
                      className="flex items-center justify-between gap-2 rounded border border-surface1 bg-surface0/40 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium text-text truncate">{env.name}</span>
                          <span className={`text-[10px] px-1.5 py-0.5 rounded border ${scopeBadgeClass(env.scope)}`}>
                            {env.scope}
                          </span>
                          {env.pairedViaHttps && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-green/10 text-green border border-green/30">
                              HTTPS
                            </span>
                          )}
                          {probe && !probe.checking && (
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded ${
                                probe.online ? 'bg-green/15 text-green' : 'bg-red/15 text-red'
                              }`}
                            >
                              {probe.online ? `Online (${probe.latencyMs ?? 0}ms)` : probe.error || 'Offline'}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-subtext0 truncate mt-0.5">
                          {env.url}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleProbeEnv(env.id)}
                          disabled={probe?.checking}
                          className="btn-secondary text-xs px-2 py-1"
                        >
                          {probe?.checking ? 'Testing…' : 'Test'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRemoveEnv(env.id)}
                          className="text-xs px-2 py-1 rounded border border-red/40 text-red hover:bg-red/10"
                        >
                          Forget
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

export default RemoteAccessPanel;
