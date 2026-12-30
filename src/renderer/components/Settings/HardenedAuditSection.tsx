import React, { useCallback, useEffect, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type { AuditStateResult } from '../../types/electron';
import type {
  AuditCategory,
  AuditLedgerConfig,
  AuditLedgerEntry,
  AuditVerificationResult,
} from '../../../main/security/audit-ledger';

const RETENTION_PRESETS: Array<{ label: string; days: number }> = [
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
  { label: '90d', days: 90 },
  { label: '365d', days: 365 },
  { label: 'Unlimited', days: 0 },
];

const CATEGORY_FILTERS: Array<{ id: AuditCategory | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'bash_exec', label: 'Bash' },
  { id: 'file_mutation', label: 'File Edits' },
  { id: 'tool_call', label: 'Tools' },
  { id: 'approval', label: 'Approvals' },
  { id: 'mcp_call', label: 'MCP' },
  { id: 'acl_grant', label: 'ACL Grants' },
  { id: 'hardened_mode', label: 'Hardened' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface HardenedAuditSectionProps {
  activeWorkspace?: string;
  onRunnerChanged?: () => void;
}

export const HardenedAuditSection: React.FC<HardenedAuditSectionProps> = ({
  activeWorkspace,
  onRunnerChanged,
}) => {
  const storeCwd = useOrchestratorStore((s) => s.cwd);
  const observedWorkspace = (activeWorkspace ?? storeCwd) || undefined;

  const [state, setState] = useState<AuditStateResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Retention drafts
  const [retentionDraft, setRetentionDraft] = useState('30');
  const [maxMbDraft, setMaxMbDraft] = useState('100');

  // Pre-defined pinned directory form
  const [newDirPath, setNewDirPath] = useState('');
  const [newDirReadOnly, setNewDirReadOnly] = useState(false);

  // Integrity check & recent audit viewer
  const [verification, setVerification] = useState<AuditVerificationResult | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [eventsExpanded, setEventsExpanded] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<AuditCategory | 'all'>('all');
  const [entries, setEntries] = useState<AuditLedgerEntry[]>([]);

  const syncFromState = useCallback((res: AuditStateResult) => {
    if (!res?.config) return;
    setState(res);
    setRetentionDraft(String(res.config.retentionDays));
    setMaxMbDraft(String(res.config.maxStorageMB));
  }, []);

  const loadState = useCallback(async () => {
    if (typeof window.electronAPI?.auditGetState !== 'function') {
      setError('Audit IPC API is unavailable in this environment.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await window.electronAPI.auditGetState();
      if (res?.success && res.config) {
        syncFromState(res);
      } else {
        setError(res?.error || 'Could not load audit configuration');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [syncFromState]);

  const loadEntries = useCallback(async (cat: AuditCategory | 'all') => {
    if (typeof window.electronAPI?.auditQuery !== 'function') return;
    try {
      const res = await window.electronAPI.auditQuery({ limit: 80, category: cat });
      if (res?.success && Array.isArray(res.entries)) {
        setEntries(res.entries);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState, observedWorkspace]);

  useEffect(() => {
    if (eventsExpanded) {
      void loadEntries(categoryFilter);
    }
  }, [eventsExpanded, categoryFilter, loadEntries]);

  const updateConfig = async (partial: Partial<AuditLedgerConfig>) => {
    if (typeof window.electronAPI?.auditSetConfig !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditSetConfig(partial);
      if (res?.success) {
        syncFromState(res);
      } else {
        setError(res?.error || 'Could not save audit configuration');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleHardenedMode = async (enabled: boolean) => {
    if (typeof window.electronAPI?.auditSetHardenedMode !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditSetHardenedMode(enabled);
      syncFromState(res);
      if (res.success) {
        setNotice(
          enabled
            ? `Hardened Separate-UID Mode enabled${res.warning ? ` (${res.warning})` : ''}.`
            : 'Switched back to standard mode. Tamper-evident audit logging remains active.',
        );
        onRunnerChanged?.();
      } else {
        setError(res.error || 'Could not toggle Hardened Mode');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBrowseDir = async () => {
    try {
      const res = await window.electronAPI.openFileDialog({ properties: ['openDirectory'] });
      if (res && !res.canceled && Array.isArray(res.filePaths) && res.filePaths[0]) {
        setNewDirPath(res.filePaths[0]);
      }
    } catch {
      // Ignore canceled dialog
    }
  };

  const handleGrantDir = async (dirPath: string, opts?: { readOnly?: boolean; pinned?: boolean }) => {
    if (!dirPath.trim() || typeof window.electronAPI?.auditGrantWorkspaceAcl !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditGrantWorkspaceAcl(dirPath.trim(), opts);
      if (res.state) syncFromState(res.state);
      if (res.success) {
        setNewDirPath('');
        setNotice(
          `Granted ${opts?.readOnly ? 'read-only' : 'read+write'} recursive ACL${opts?.pinned ? ' (pinned)' : ''} for ${res.grant?.path ?? dirPath}${res.warning ? ` — ${res.warning}` : ''}`,
        );
      } else {
        setError(res.error || 'Failed to grant folder ACL');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePin = async (dirPath: string, pinned: boolean) => {
    if (typeof window.electronAPI?.auditSetWorkspaceAclPinned !== 'function') return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.electronAPI.auditSetWorkspaceAclPinned(dirPath, pinned);
      if (res.state) syncFromState(res.state);
      if (!res.success) setError(res.error || 'Could not update pin state');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeDir = async (dirPath: string) => {
    if (typeof window.electronAPI?.auditRevokeWorkspaceAcl !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditRevokeWorkspaceAcl(dirPath);
      if (res.state) syncFromState(res.state);
      if (res.success) {
        setNotice(`Revoked vibe-agent ACL on ${dirPath}`);
      } else {
        setError(res.error || 'Could not revoke ACL');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerify = async () => {
    if (typeof window.electronAPI?.auditVerifyIntegrity !== 'function') return;
    setVerifying(true);
    setError(null);
    try {
      const res = await window.electronAPI.auditVerifyIntegrity();
      if (res.success && res.result) {
        setVerification(res.result);
      } else {
        setError(res.error || 'Integrity verification failed');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  };

  const handlePruneNow = async () => {
    if (typeof window.electronAPI?.auditPruneNow !== 'function') return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await window.electronAPI.auditPruneNow();
      if (res.success) {
        syncFromState(res);
        const count = res.pruned?.prunedSegments ?? 0;
        setNotice(
          count > 0
            ? `Pruned ${count} segment(s) (${formatBytes(res.pruned?.freedBytes ?? 0)}) with signed chain anchor.`
            : 'All audit segments are within your configured retention & storage limits.',
        );
      } else {
        setError(res.error || 'Pruning failed');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="panel p-3 text-xs text-subtext0">
        Loading Hardened Isolation &amp; Audit Ledger…
      </div>
    );
  }
  if (!state?.config) {
    return (
      <div className="panel p-3.5 space-y-2" data-testid="hardened-audit-section">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-mauve">
            Hardened Separate-UID Mode &amp; Tamper-Evident Audit
          </h3>
          <button
            type="button"
            onClick={() => void loadState()}
            disabled={busy || loading}
            className="text-[11px] text-blue hover:underline shrink-0"
          >
            Refresh
          </button>
        </div>
        <div className="rounded border border-red/40 bg-red/10 px-2.5 py-1.5 text-[11px] text-red" role="alert">
          {error || 'Audit configuration is currently unavailable.'}
        </div>
      </div>
    );
  }

  const cfg = state.config;
  const stats = state.stats;
  const runner = state.toolRunner;
  const isHardenedActive = Boolean(cfg.hardenedMode && runner?.available);
  const grants = state.aclGrants ?? [];
  const activeWs = observedWorkspace || state.activeWorkspace;
  const activeGrant =
    state.activeWorkspace === activeWs
      ? state.activeWorkspaceGrant
      : (grants.find((g) => g.path === activeWs) ?? null);

  return (
    <div className="panel p-3.5 space-y-3" data-testid="hardened-audit-section">
      {/* Header + Live Posture Pill */}
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-mauve">
              Hardened Separate-UID Mode &amp; Tamper-Evident Audit
            </h3>
            <span
              className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                isHardenedActive
                  ? 'bg-green/15 text-green border-green/35'
                  : 'bg-blue/15 text-blue border-blue/35'
              }`}
            >
              {isHardenedActive
                ? `HARDENED · ${runner?.user ?? 'vibe-agent'} (uid ${runner?.uid ?? '?'}) + Signed Ledger`
                : 'STANDARD · Signed Ledger (same UID)'}
            </span>
          </div>
          <p className="text-[11px] text-subtext0 mt-0.5">
            Every tool call, bash command, MCP call, approval, and ACL change is SHA-256 hash-chained &amp; HMAC-signed under{' '}
            <span className="font-mono text-text">{stats?.auditDir ?? '~/.vibe/audit'}</span> (0700).
            Enabling Hardened Mode forces tools through the separate <span className="font-mono text-text">vibe-agent</span> UID so the Linux kernel prevents agents from reading or altering logs.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadState()}
          disabled={busy || loading}
          className="text-[11px] text-blue hover:underline shrink-0"
        >
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded border border-red/40 bg-red/10 px-2.5 py-1.5 text-[11px] text-red" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded border border-green/40 bg-green/10 px-2.5 py-1.5 text-[11px] text-green">
          {notice}
        </div>
      )}

      {/* 1. Ad-Hoc Hardened Separate-UID Toggle */}
      <div
        className={`rounded border p-2.5 space-y-2 ${
          isHardenedActive
            ? 'border-green/40 bg-green/5'
            : 'border-surface1 bg-surface0/40'
        }`}
      >
        <label className="flex items-start justify-between gap-3 cursor-pointer">
          <div>
            <div className="text-xs font-semibold text-text">
              Ad-Hoc Hardened Separate-UID Mode (<span className="font-mono">vibe-agent</span>)
            </div>
            <div className="text-[11px] text-subtext0 mt-0.5">
              Toggle on/off anytime without restarting. When ON: enforces separate-UID execution, fail-closed audit writes, and automatic recursive folder ACLs.
            </div>
          </div>
          <input
            type="checkbox"
            checked={Boolean(cfg.hardenedMode)}
            disabled={busy}
            onChange={(e) => void toggleHardenedMode(e.target.checked)}
            className="accent-green h-4 w-4 mt-0.5 shrink-0"
          />
        </label>

        {!runner?.available && state.platform === 'linux' && (
          <div className="text-[10px] text-yellow bg-yellow/10 border border-yellow/30 rounded px-2 py-1.5 space-y-0.5">
            <div>
              <span className="font-semibold">vibe-agent service not reachable:</span>{' '}
              {runner?.error ?? 'Not installed yet.'}
            </div>
            <div className="font-mono text-subtext1 break-all">
              One-time setup: sudo scripts/setup-tool-runner.sh --runner dist/vibe-tool-runner.js --user &quot;$USER&quot;
            </div>
          </div>
        )}

        <p className="text-[10px] text-overlay1">
          Note: Separate-UID isolation governs Vibe&apos;s Pi / Mythos / Legacy tools via <span className="font-mono">vibe-tool-runner</span>. External CLI engines (Claude Code, Qwen Code, Hermes) run as separate subprocesses outside the runner.
        </p>
      </div>

      {/* 2. Workspace Folder ACLs (Pinned Persistent + Auto-Revoke) */}
      <div className="rounded border border-surface1 bg-surface0/40 p-2.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-text">
            Workspace Folder ACL Grants (Zero-sudo <span className="font-mono">setfacl</span>)
          </span>
          {state.platform === 'linux' && (
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                state.setfaclAvailable ? 'bg-green/15 text-green' : 'bg-yellow/15 text-yellow'
              }`}
            >
              {state.setfaclAvailable ? 'setfacl ready' : 'acl pkg missing'}
            </span>
          )}
        </div>

        <div className="space-y-1.5 text-[11px]">
          <label className="flex items-center gap-2 cursor-pointer text-subtext1">
            <input
              type="checkbox"
              checked={cfg.autoGrantWorkspaceAcl}
              disabled={busy}
              onChange={(e) => void updateConfig({ autoGrantWorkspaceAcl: e.target.checked })}
              className="accent-mauve"
            />
            <span>Auto-grant recursive ACL when assigning a workspace folder (in Hardened Mode)</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer text-subtext1">
            <input
              type="checkbox"
              checked={cfg.autoRevokeOnWorkspaceSwitch}
              disabled={busy}
              onChange={(e) => void updateConfig({ autoRevokeOnWorkspaceSwitch: e.target.checked })}
              className="accent-mauve"
            />
            <span>
              Auto-revoke <span className="text-text font-medium">unpinned</span> folders when switching workspaces (all <span className="text-mauve font-medium">Pinned</span> directories stay persistent)
            </span>
          </label>
        </div>

        {/* Active workspace quick-status */}
        {activeWs && (
          <div className="flex items-center justify-between gap-2 rounded bg-mantle/70 border border-surface1 px-2.5 py-1.5 text-[11px]">
            <div className="min-w-0">
              <div className="text-[10px] text-subtext0">Active Workspace</div>
              <div className="font-mono text-text truncate">{activeWs}</div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {activeGrant ? (
                <>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded border ${
                      activeGrant.pinned
                        ? 'bg-mauve/15 text-mauve border-mauve/35'
                        : 'bg-green/15 text-green border-green/35'
                    }`}
                  >
                    {activeGrant.pinned ? 'Pinned' : 'Temporary'} · {activeGrant.access === 'r' ? 'rX' : 'rwX'}
                  </span>
                  {!activeGrant.pinned && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleTogglePin(activeGrant.path, true)}
                      className="btn-secondary text-[10px] px-2 py-0.5"
                    >
                      Pin
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleGrantDir(activeWs, { pinned: false })}
                  className="btn-secondary text-[10px] px-2 py-0.5"
                >
                  Grant Active Folder
                </button>
              )}
            </div>
          </div>
        )}

        {/* Pre-define multiple persistent Pinned directories */}
        <div className="space-y-1">
          <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide">
            Pre-define Persistent (Pinned) Directories
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <input
              type="text"
              value={newDirPath}
              onChange={(e) => setNewDirPath(e.target.value)}
              placeholder="/home/you/projects/my-repo"
              className="input text-xs font-mono py-1 flex-1 min-w-[180px]"
            />
            <button
              type="button"
              onClick={() => void handleBrowseDir()}
              disabled={busy}
              className="btn-secondary text-xs px-2 py-1 shrink-0"
            >
              Browse…
            </button>
            <select
              value={newDirReadOnly ? 'r' : 'rw'}
              onChange={(e) => setNewDirReadOnly(e.target.value === 'r')}
              className="input text-xs py-1 shrink-0"
            >
              <option value="rw">Read + Write</option>
              <option value="r">Read-Only</option>
            </select>
            <button
              type="button"
              disabled={busy || !newDirPath.trim()}
              onClick={() => void handleGrantDir(newDirPath, { readOnly: newDirReadOnly, pinned: true })}
              className="btn-primary text-xs px-2.5 py-1 shrink-0 disabled:opacity-40"
            >
              Pin &amp; Grant
            </button>
          </div>
        </div>

        {/* Granted directories list */}
        {grants.length > 0 && (
          <div className="space-y-1 pt-1 border-t border-surface1/60">
            <div className="text-[10px] text-subtext0">
              Granted Folders ({grants.length} · {grants.filter((g) => g.pinned).length} pinned)
            </div>
            <div className="space-y-1 max-h-40 overflow-y-auto">
              {grants.map((g) => (
                <div
                  key={g.path}
                  className="flex items-center justify-between gap-2 rounded bg-surface0 border border-surface1 px-2 py-1 text-[11px]"
                >
                  <div className="min-w-0 flex items-center gap-1.5">
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                        g.pinned
                          ? 'bg-mauve/20 text-mauve'
                          : 'bg-surface1 text-subtext0'
                      }`}
                    >
                      {g.pinned ? '📌 Pinned' : 'Temp'}
                    </span>
                    <span className="text-[10px] font-mono text-overlay1 shrink-0">
                      {g.access === 'r' ? 'rX' : 'rwX'}
                    </span>
                    <span className="font-mono text-text truncate" title={g.path}>
                      {g.path}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleTogglePin(g.path, !g.pinned)}
                      className="text-[10px] px-1.5 py-0.5 rounded border border-surface1 text-subtext1 hover:text-text"
                    >
                      {g.pinned ? 'Unpin' : 'Pin'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRevokeDir(g.path)}
                      className="text-[10px] px-1.5 py-0.5 rounded border border-red/40 text-red hover:bg-red/10"
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 3. Audit Log Retention, Storage & Cryptographic Verification */}
      <div className="rounded border border-surface1 bg-surface0/40 p-2.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-semibold text-text">
            Audit Log Retention &amp; Integrity
          </span>
          {stats && (
            <span className="text-[10px] font-mono text-subtext0">
              {formatBytes(stats.totalBytes)} / {cfg.maxStorageMB} MB · {stats.entryCount.toLocaleString()} entries · {stats.segmentsCount} segment{stats.segmentsCount === 1 ? '' : 's'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          <div className="space-y-1">
            <span className="text-[10px] text-subtext0 block">Retention Period (days · 0 = unlimited)</span>
            <div className="flex items-center gap-1 flex-wrap">
              {RETENTION_PRESETS.map((p) => (
                <button
                  key={p.days}
                  type="button"
                  disabled={busy}
                  onClick={() => void updateConfig({ retentionDays: p.days })}
                  className={`text-[10px] px-2 py-0.5 rounded border ${
                    cfg.retentionDays === p.days
                      ? 'bg-mauve/20 border-mauve/40 text-mauve'
                      : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min={0}
                max={3650}
                value={retentionDraft}
                disabled={busy}
                onChange={(e) => setRetentionDraft(e.target.value)}
                onBlur={() => {
                  const n = Number.parseInt(retentionDraft, 10);
                  if (Number.isFinite(n) && n >= 0 && n !== cfg.retentionDays) {
                    void updateConfig({ retentionDays: n });
                  }
                }}
                className="input text-[11px] font-mono py-0.5 px-1.5 w-16"
                aria-label="Custom retention days"
              />
            </div>
          </div>

          <div className="space-y-1">
            <span className="text-[10px] text-subtext0 block">Max Storage Budget (MB · 10–4096)</span>
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={10}
                max={4096}
                step={10}
                value={maxMbDraft}
                disabled={busy}
                onChange={(e) => setMaxMbDraft(e.target.value)}
                onBlur={() => {
                  const n = Number.parseInt(maxMbDraft, 10);
                  if (Number.isFinite(n) && n >= 10 && n !== cfg.maxStorageMB) {
                    void updateConfig({ maxStorageMB: n });
                  }
                }}
                className="input text-xs font-mono py-0.5 w-24"
                aria-label="Max audit storage MB"
              />
              <span className="text-[10px] text-subtext0">MB (oldest segments pruned with signed anchor)</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap text-[11px]">
          <label className="flex items-center gap-1.5 cursor-pointer text-subtext1">
            <input
              type="checkbox"
              checked={cfg.failClosed}
              disabled={busy}
              onChange={(e) => void updateConfig({ failClosed: e.target.checked })}
              className="accent-mauve"
            />
            <span>Fail-closed in Hardened Mode (refuse tool calls if audit write fails)</span>
          </label>
          {state.platform === 'linux' && (
            <label className="flex items-center gap-1.5 cursor-pointer text-subtext1">
              <input
                type="checkbox"
                checked={cfg.journaldMirror}
                disabled={busy}
                onChange={(e) => void updateConfig({ journaldMirror: e.target.checked })}
                className="accent-mauve"
              />
              <span>Mirror to <span className="font-mono">systemd-journald</span></span>
            </label>
          )}
        </div>

        {/* Integrity verification + prune + viewer controls */}
        <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-surface1/60">
          <button
            type="button"
            disabled={verifying}
            onClick={() => void handleVerify()}
            className="btn-primary text-[11px] px-2.5 py-1"
          >
            {verifying ? 'Verifying…' : 'Verify Ledger Integrity'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePruneNow()}
            className="btn-secondary text-[11px] px-2.5 py-1"
          >
            Prune Now
          </button>
          <button
            type="button"
            onClick={() => setEventsExpanded((v) => !v)}
            className="text-[11px] text-blue hover:underline ml-auto"
          >
            {eventsExpanded ? 'Hide Audit Ledger Events' : 'Browse Signed Audit Events'}
          </button>
        </div>

        {verification && (
          <div
            className={`rounded border px-2.5 py-1.5 text-[11px] space-y-1 ${
              verification.intact
                ? 'border-green/40 bg-green/10 text-green'
                : 'border-red/40 bg-red/10 text-red'
            }`}
          >
            <div className="font-semibold">
              {verification.intact
                ? `✓ Ledger Intact — ${verification.verifiedEntries.toLocaleString()} entries verified across ${verification.segmentsChecked} segment(s)`
                : `✗ Tampering or Corruption Detected (${verification.violations.length} violation(s))`}
            </div>
            {verification.prunedBeforeSeq > 0 && (
              <div className="text-[10px] text-subtext1">
                Signed retention anchor present for entries #1–#{verification.prunedBeforeSeq}.
              </div>
            )}
            {verification.violations.slice(0, 5).map((v, idx) => (
              <div key={idx} className="font-mono text-[10px]">
                {v.segment}:{v.line} — {v.reason}
              </div>
            ))}
          </div>
        )}

        {eventsExpanded && (
          <div className="space-y-2 pt-1">
            <div className="flex items-center gap-1 flex-wrap">
              {CATEGORY_FILTERS.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`text-[10px] px-2 py-0.5 rounded border ${
                    categoryFilter === cat.id
                      ? 'bg-mauve/20 border-mauve/40 text-mauve'
                      : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <div className="max-h-60 overflow-y-auto rounded bg-surface0 border border-surface1 divide-y divide-surface1">
              {entries.length === 0 ? (
                <p className="p-2 text-[11px] text-overlay0">No audit entries recorded for this filter yet.</p>
              ) : (
                entries.map((e) => (
                  <div key={e.seq} className="p-2 text-[10px] font-mono space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-overlay1">#{e.seq}</span>
                      <span className="text-mauve">{e.category}</span>
                      <span className="text-blue font-semibold">{e.action}</span>
                      <span
                        className={
                          e.outcome === 'ok'
                            ? 'text-green'
                            : e.outcome === 'denied'
                              ? 'text-yellow'
                              : 'text-red'
                        }
                      >
                        {e.outcome}
                      </span>
                      <span className="text-overlay0">uid={e.actor.uid}</span>
                      <span className="ml-auto text-overlay0">{new Date(e.ts).toLocaleString()}</span>
                    </div>
                    <div className="text-subtext1 break-all">{e.summary}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default HardenedAuditSection;
