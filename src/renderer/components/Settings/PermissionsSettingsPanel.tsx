import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type {
  PermissionsMode,
  PermissionsState,
  PermissionRuleView,
  ToolRunnerMode,
  ToolRunnerState,
  UnifiedAuditEntryView,
} from '../../types/electron';
import {
  buildGroupedPermissionTools,
  setToolsInRiskySet,
} from './permissionToolGroups';
import { HardenedAuditSection } from './HardenedAuditSection';

/**
 * Settings ▸ Permissions & Sandbox — granular tool approval & execution isolation controls.
 *
 *   - Approval mode: Standard (approve mutating tools), Auto-approve (autonomous), or Strict (every tool).
 *   - Approval-gated tools: logically grouped granular toggles (checked = asks approval in Standard mode;
 *     unchecked = runs automatically).
 *   - Execution isolation: Unified Bash Sandbox (bwrap/Podman/Docker), saved rules, hooks & browser computer-use.
 */

const MODES: Array<{ id: PermissionsMode; label: string; detail: string }> = [
  { id: 'risky', label: 'Standard (Approve edits & bash)', detail: 'Read-only tools run automatically; shell commands (bash), file edits, git commits, and any tools checked below pause for approval.' },
  { id: 'auto',  label: 'Auto-approve (Autonomous)',       detail: 'Tools run without approval cards (synced with "Auto-approve tools" in the composer). Hard-blocked paths and data-leak checks still apply.' },
  { id: 'all',   label: 'Strict (Approve every tool)',     detail: 'Shows an approval card for every tool call, including reads and searches.' },
];

const RUNNER_MODES: Array<{ id: ToolRunnerMode; label: string; detail: string }> = [
  { id: 'auto', label: 'Automatic', detail: 'Use the service account whenever it is installed; refuse to run these tools if it is installed but unreachable.' },
  { id: 'required', label: 'Always', detail: 'Only ever run these tools as the service account; refuse them if it is not installed.' },
  { id: 'off', label: 'Off', detail: 'Run these tools inside Vibe under your own UID (isolated by Bubblewrap + systemd user scope when available).' },
];

/** One line saying where file, shell and git tools run right now. */
function runnerSummary(r: ToolRunnerState, effectiveBackend?: string): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  const isBwrap = effectiveBackend === 'bwrap';
  const isContainer = effectiveBackend === 'podman' || effectiveBackend === 'docker';
  if (r.mode === 'off') {
    if (isBwrap) return { text: 'Using zero-root Bubblewrap sandbox under your own UID (legacy service account off).', tone: 'ok' };
    if (isContainer) return { text: `Using ${effectiveBackend} container sandbox (legacy service account off).`, tone: 'ok' };
    return { text: 'Tools run unsandboxed as your own user (no OS-level isolation active).', tone: 'warn' };
  }
  if (r.available) return { text: `Tools run as "${r.user ?? 'vibe-agent'}" (service ${r.version ?? ''}).`, tone: 'ok' };
  if (r.installed || r.mode === 'required') return { text: `Tools are refused: ${r.error ?? 'the service cannot be reached'}.`, tone: 'bad' };
  if (isBwrap) {
    return { text: 'Legacy service account not installed — running under your UID with zero-root Bubblewrap isolation.', tone: 'ok' };
  }
  if (isContainer) {
    return { text: `Legacy service account not installed — running inside ${effectiveBackend} container isolation.`, tone: 'ok' };
  }
  return { text: 'Legacy service account not installed and sandbox backend is host — tools run unsandboxed as your own user.', tone: 'warn' };
}

function ruleKindLabel(rule: PermissionRuleView): string {
  if (rule.kind === 'command') return 'Command';
  if (rule.kind === 'path') return rule.access === 'write' ? 'Folder (read/write)' : 'Folder (read)';
  return 'Tool';
}

interface SandboxStatusView {
  available: string[];
  preferred: string;
  resolved: string;
  config: {
    backend: string;
    allowNetworkInAgent: boolean;
    containerImage: string;
  };
  details?: Record<string, { available: boolean; reason?: string }>;
}

const SANDBOX_BACKENDS: Array<{ id: string; label: string; detail: string }> = [
  { id: 'auto', label: 'Automatic (recommended)', detail: 'Prefers Bubblewrap (bwrap) → Podman → Docker → vibe-agent → host.' },
  { id: 'bwrap', label: 'Bubblewrap (bwrap)', detail: 'Zero-root Linux namespace sandbox (~5ms startup, ephemeral /tmp, optional --unshare-net).' },
  { id: 'podman', label: 'Podman (rootless container)', detail: 'Read-only rootfs, --cap-drop=ALL, --pids-limit=128, --memory=512m.' },
  { id: 'docker', label: 'Docker (container)', detail: 'Read-only rootfs, --cap-drop=ALL, --pids-limit=128, --memory=512m.' },
  { id: 'vibe-agent', label: 'vibe-agent service account', detail: 'Linux system account with explicit ACL folder grants.' },
  { id: 'host', label: 'Host (unsandboxed)', detail: 'Run commands directly as your user (no ephemeral container/namespace isolation).' },
];

export const PermissionsSettingsPanel: React.FC = () => {
  const [state, setState] = useState<PermissionsState | null>(null);
  const [sandbox, setSandbox] = useState<SandboxStatusView | null>(null);
  const [auditEntries, setAuditEntries] = useState<UnifiedAuditEntryView[]>([]);
  const [auditExpanded, setAuditExpanded] = useState(false);
  const [toolFilter, setToolFilter] = useState('');
  const [showReadOnlyTools, setShowReadOnlyTools] = useState(false);
  const [showLegacyRunner, setShowLegacyRunner] = useState(false);
  const [hooksStatus, setHooksStatus] = useState<{
    userHooksPath: string;
    userHooksTrusted: boolean;
    userHooksReason?: string;
    userHooksCount: number;
    workspaceHooksPath: string;
    workspaceHooksPresent: boolean;
    workspaceHooksSha256?: string;
    workspaceHooksApproved: boolean;
    workspaceHooksCount: number;
  } | null>(null);
  const [auditorConfig, setAuditorConfig] = useState<{
    enabled: boolean;
    auditorProvider?: string;
    auditorModel?: string;
    minSeverity: 'critical' | 'high' | 'medium' | 'low';
    maxRounds: number;
    autoRemediate: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setStoreAutoApprove = useOrchestratorStore(s => s.setAutoApprove);
  const setStoreAutoAudit = useOrchestratorStore(s => s.setAutoAuditEnabled);
  const activeCwd = useOrchestratorStore(s => s.cwd);

  const apply = useCallback((next: PermissionsState & { success?: boolean; error?: string }) => {
    setState(next);
    setError(next.success === false ? (next.error ?? 'The change was not saved') : null);
    // Keep the chat's Auto-approve box in step with the mode chosen here.
    setStoreAutoApprove(next.autoApprove);
  }, [setStoreAutoApprove]);

  const refreshSandbox = useCallback(async (forceRefresh = false) => {
    try {
      if (typeof window.electronAPI?.sandboxStatus === 'function') {
        const res = await window.electronAPI.sandboxStatus(forceRefresh) as SandboxStatusView;
        if (res && res.config) setSandbox(res);
      }
    } catch {
      // Non-fatal if sandbox IPC unavailable
    }
  }, []);

  const refreshAudit = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.permissionsRunnerAudit === 'function') {
        const res = await window.electronAPI.permissionsRunnerAudit(40);
        if (res && Array.isArray(res.entries)) {
          setAuditEntries(res.entries);
        }
        if (res && res.status) {
          setState(prev => (prev ? { ...prev, unifiedRunner: res.status } : prev));
        }
      }
    } catch {
      // Non-fatal if audit IPC unavailable
    }
  }, []);

  const refreshHooks = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.hooksList === 'function') {
        const res = await window.electronAPI.hooksList(activeCwd || undefined);
        if (res && res.success) setHooksStatus(res);
      }
    } catch {
      // Non-fatal if hooks IPC unavailable
    }
  }, [activeCwd]);

  const refreshAuditor = useCallback(async () => {
    try {
      if (typeof window.electronAPI?.auditorGetConfig === 'function') {
        const res = await window.electronAPI.auditorGetConfig();
        if (res && res.success && res.config) {
          setAuditorConfig(res.config);
          setStoreAutoAudit(res.config.enabled);
        }
      }
    } catch {
      // Non-fatal if auditor IPC unavailable
    }
  }, [setStoreAutoAudit]);

  const handleApproveWorkspaceHooks = useCallback(async () => {
    if (typeof window.electronAPI?.hooksApproveWorkspace !== 'function') return;
    setBusy(true);
    try {
      const res = await window.electronAPI.hooksApproveWorkspace(activeCwd || undefined);
      if (res && res.success) setHooksStatus(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [activeCwd]);

  const handleRevokeWorkspaceHooks = useCallback(async () => {
    if (typeof window.electronAPI?.hooksRevokeWorkspace !== 'function') return;
    setBusy(true);
    try {
      const res = await window.electronAPI.hooksRevokeWorkspace(activeCwd || undefined);
      if (res && res.success) setHooksStatus(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [activeCwd]);

  const refresh = useCallback(async () => {
    try {
      apply(await window.electronAPI.permissionsGet());
      await refreshSandbox(false);
      await refreshAudit();
      await refreshHooks();
      await refreshAuditor();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [apply, refreshSandbox, refreshAudit, refreshHooks, refreshAuditor]);

  useEffect(() => { void refresh(); }, [refresh]);

  const updateSandbox = useCallback(async (patch: Partial<SandboxStatusView['config']>) => {
    if (typeof window.electronAPI?.sandboxSetConfig !== 'function') return;
    setBusy(true);
    try {
      await window.electronAPI.sandboxSetConfig(patch);
      await refreshSandbox(true);
      await refreshAudit();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [refreshSandbox, refreshAudit]);

  const run = useCallback(async (action: () => Promise<PermissionsState & { success: boolean; error?: string }>) => {
    setBusy(true);
    try {
      apply(await action());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [apply]);

  const risky = useMemo(() => new Set(state?.riskyTools ?? []), [state?.riskyTools]);
  const defaultRiskySet = useMemo(
    () => new Set(state?.defaultRiskyTools ?? []),
    [state?.defaultRiskyTools],
  );
  const groupedTools = useMemo(
    () =>
      buildGroupedPermissionTools({
        allTools: state?.allTools ?? [],
        riskyTools: risky,
        defaultRiskyTools: defaultRiskySet,
        showReadOnly: showReadOnlyTools,
        query: toolFilter,
      }),
    [state?.allTools, risky, defaultRiskySet, showReadOnlyTools, toolFilter],
  );

  if (!state) {
    return (
      <div className="panel p-3 text-xs text-subtext0">
        {error ? <span className="text-red" role="alert">{error}</span> : 'Loading permissions…'}
      </div>
    );
  }

  const toggleRisky = (tool: string) => {
    const next = new Set(risky);
    if (next.has(tool)) next.delete(tool); else next.add(tool);
    void run(() => window.electronAPI.permissionsSetRiskyTools([...next]));
  };

  const toggleGroup = (tools: readonly string[], gated: boolean) => {
    const next = setToolsInRiskySet(risky, tools, gated);
    void run(() => window.electronAPI.permissionsSetRiskyTools(next));
  };

  const totalHiddenReadOnly = groupedTools.reduce((acc, g) => acc + g.hiddenReadOnlyCount, 0);

  return (
    <>
      {error && <div className="text-red text-xs" role="alert">{error}</div>}

      {/* ── 1. Approval Policy & Logically Grouped Granular Tool Controls ─── */}
      <div className="panel p-3 space-y-2">
        <h3 className="text-sm font-semibold text-blue">Approval Mode</h3>
        {MODES.map(m => (
          <label key={m.id} className="flex items-start gap-2 cursor-pointer">
            <input
              type="radio"
              name="permissions-mode"
              className="mt-0.5"
              checked={state.mode === m.id}
              disabled={busy}
              onChange={() => void run(() => window.electronAPI.permissionsSetMode(m.id))}
            />
            <span>
              <span className={'text-xs font-medium ' + (m.id === 'auto' ? 'text-red' : 'text-text')}>{m.label}</span>
              <span className="block text-[11px] text-subtext0">{m.detail}</span>
            </span>
          </label>
        ))}
        <p className="text-[11px] text-overlay0">
          Hard-blocked locations (~/.ssh, ~/.gnupg, ~/.aws, /etc/shadow, …) cannot be unlocked by any setting.
        </p>
      </div>

      <div className="panel p-3 space-y-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-blue">Approval-Gated Tools</h3>
            <p className="text-[11px] text-subtext0">
              Checked tools pause for your approval in <span className="text-text font-medium">Standard</span> mode. Unchecked tools run automatically.
            </p>
          </div>
          {state.customRiskyTools && (
            <button
              type="button"
              className="ml-auto text-[11px] text-blue hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={() => void run(() => window.electronAPI.permissionsSetRiskyTools(null))}
            >
              Restore defaults
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <input
            type="text"
            value={toolFilter}
            onChange={(e) => setToolFilter(e.target.value)}
            placeholder="Filter tools…"
            aria-label="Filter tools"
            className="input text-xs py-1 px-2 flex-1 min-w-[160px]"
          />
          <label className="flex items-center gap-1.5 text-[11px] text-subtext0 cursor-pointer whitespace-nowrap">
            <input
              type="checkbox"
              checked={showReadOnlyTools}
              onChange={(e) => setShowReadOnlyTools(e.target.checked)}
            />
            Show read-only tools{totalHiddenReadOnly > 0 && !showReadOnlyTools ? ` (+${totalHiddenReadOnly})` : ''}
          </label>
        </div>

        {groupedTools.length === 0 ? (
          <p className="text-[11px] text-overlay0 py-2">No tools match &ldquo;{toolFilter}&rdquo;.</p>
        ) : (
          <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
            {groupedTools.map((group) => {
              const allVisibleGated = group.tools.length > 0 && group.tools.every((t) => risky.has(t));
              return (
                <div key={group.id} className="rounded border border-surface1 bg-surface0/40 p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-text">{group.label}</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-surface1 text-subtext0">
                          {group.gatedCount} gated
                        </span>
                      </div>
                      <p className="text-[10px] text-subtext0">{group.description}</p>
                    </div>
                    {group.tools.length > 1 && (
                      <div className="flex items-center gap-1.5 shrink-0 text-[10px]">
                        <button
                          type="button"
                          disabled={busy || allVisibleGated}
                          onClick={() => toggleGroup(group.tools, true)}
                          className="text-blue hover:underline disabled:opacity-40"
                        >
                          Gate all
                        </button>
                        <span className="text-surface2">·</span>
                        <button
                          type="button"
                          disabled={busy || group.gatedCount === 0}
                          onClick={() => toggleGroup(group.tools, false)}
                          className="text-subtext0 hover:text-text hover:underline disabled:opacity-40"
                        >
                          Allow all
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-x-3 gap-y-1 pt-0.5">
                    {group.tools.map((tool) => (
                      <label key={tool} className="flex items-center gap-1.5 text-[11px] font-mono text-subtext1 cursor-pointer hover:text-text">
                        <input
                          type="checkbox"
                          checked={risky.has(tool)}
                          disabled={busy}
                          onChange={() => toggleRisky(tool)}
                        />
                        <span className="truncate">{tool}</span>
                        {defaultRiskySet.has(tool) && (
                          <span className="text-[9px] text-overlay0 font-sans shrink-0">(default)</span>
                        )}
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── 2. Hardened Separate-UID Mode, Workspace ACLs & Tamper-Evident Audit ── */}
      <HardenedAuditSection activeWorkspace={activeCwd} onRunnerChanged={() => void refresh()} />

      {/* ── 3. Unified Bash Sandbox & Audit ───────────────────────────────── */}
      {state.unifiedRunner && (
        <div className="panel p-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-blue">Unified Bash Sandbox &amp; Audit</h3>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                state.unifiedRunner.resolvedBackend === 'host'
                  ? 'bg-yellow/20 text-yellow'
                  : 'bg-green/20 text-green'
              }`}
            >
              {state.unifiedRunner.resolvedBackend}
            </span>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                state.unifiedRunner.systemdUserScope
                  ? 'bg-blue/20 text-blue'
                  : 'bg-surface1 text-subtext0'
              }`}
            >
              {state.unifiedRunner.systemdUserScope ? state.unifiedRunner.slice : 'no systemd user scope'}
            </span>
            <button
              className="ml-auto text-[11px] text-blue hover:underline"
              onClick={() => void refreshAudit()}
            >
              Refresh log
            </button>
          </div>
          {state.unifiedRunner.resolvedBackend === 'bwrap' ? (
            <p className="text-[11px] text-subtext0">
              All agent OS, Git, reverse-engineering, FFmpeg, and CLI commands run under your own UID (
              <span className="font-mono text-text">{state.unifiedRunner.user} / uid={state.unifiedRunner.uid}</span>
              ) inside <span className="font-mono text-text">bwrap</span> with sensitive host paths unmounted,
              and force-redacted audit logging to{' '}
              <span className="font-mono text-text break-all">{state.unifiedRunner.auditLogPath}</span>.
            </p>
          ) : state.unifiedRunner.resolvedBackend === 'podman' || state.unifiedRunner.resolvedBackend === 'docker' ? (
            <p className="text-[11px] text-subtext0">
              Agent shell commands run inside <span className="font-mono text-text">{state.unifiedRunner.resolvedBackend}</span>{' '}
              container isolation (read-only rootfs, dropped capabilities) with force-redacted audit logging to{' '}
              <span className="font-mono text-text break-all">{state.unifiedRunner.auditLogPath}</span>.
              {state.unifiedRunner.hostToolchainBackend &&
                state.unifiedRunner.hostToolchainBackend !== state.unifiedRunner.resolvedBackend && (
                  <>
                    {' '}Structured workspace CLIs (Git, Python/ICM, FFmpeg, RE) use{' '}
                    <span className="font-mono text-yellow">{state.unifiedRunner.hostToolchainBackend}</span>{' '}
                    in <span className="font-mono">auto</span> mode because host toolchains are absent from bare containers.
                    Install <span className="font-mono">bubblewrap</span> to isolate both shell and structured tools together.
                  </>
                )}
            </p>
          ) : state.unifiedRunner.resolvedBackend === 'vibe-agent' ? (
            <p className="text-[11px] text-subtext0">
              Configured for the <span className="font-mono text-text">vibe-agent</span> service account; direct local
              unified-runner spawns are refused unless delegated through the service socket.
            </p>
          ) : (
            <p className="text-[11px] text-yellow">
              Unsandboxed host mode active (<span className="font-mono">{state.unifiedRunner.user} / uid={state.unifiedRunner.uid}</span>):
              no filesystem namespace or container isolation is currently active.
              {state.unifiedRunner.allowNetworkInAgent === false && (
                <> Outbound network is disabled — offline execution uses <span className="font-mono">unshare --user --net</span> when available or refuses execution.</>
              )}{' '}
              Install <span className="font-mono">bubblewrap</span> or select an isolated backend below. Force-redacted audit log:{' '}
              <span className="font-mono text-text break-all">{state.unifiedRunner.auditLogPath}</span>.
            </p>
          )}
          {state.unifiedRunner.systemdUserScope && (
            <p className="text-[10px] text-overlay1">
              Inspect live process attribution via{' '}
              <span className="font-mono text-subtext1">journalctl --user -u &apos;vibe-exec-*&apos;</span>
            </p>
          )}
          <div className="pt-1">
            <button
              type="button"
              className="text-[11px] text-blue hover:underline"
              onClick={() => {
                setAuditExpanded(prev => !prev);
                void refreshAudit();
              }}
            >
              {auditExpanded ? 'Hide' : 'Show'} recent command executions ({auditEntries.length})
            </button>
            {auditExpanded && (
              <div className="mt-2 max-h-56 overflow-y-auto rounded bg-surface0 border border-surface1 divide-y divide-surface1">
                {auditEntries.length === 0 ? (
                  <p className="p-2 text-[11px] text-overlay0">No unified runner commands recorded yet in this session.</p>
                ) : (
                  auditEntries.map((entry, idx) => (
                    <div key={`${entry.ts}-${idx}`} className="p-2 text-[10px] font-mono space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-blue font-semibold">{entry.toolId}</span>
                        <span
                          className={
                            entry.exitCode === 0
                              ? 'text-green'
                              : entry.aborted || entry.timedOut
                                ? 'text-yellow'
                                : 'text-red'
                          }
                        >
                          {entry.started === false ? 'not-started ' : ''}
                          exit={entry.exitCode ?? 'null'}
                          {entry.timedOut ? ' (timeout)' : entry.aborted ? ' (aborted)' : ''}
                        </span>
                        <span className="text-overlay0">{entry.durationMs}ms</span>
                        <span className="text-overlay1">{entry.backend}{entry.isolated ? '·iso' : ''}</span>
                        {entry.unit && <span className="text-overlay0 truncate max-w-[200px]">{entry.unit}</span>}
                        <span className="ml-auto text-overlay0">{new Date(entry.ts).toLocaleTimeString()}</span>
                      </div>
                      <div className="text-subtext1 break-all">{entry.command}</div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Collapsible legacy vibe-agent service account disclosure */}
          <div className="pt-2 border-t border-surface1/60">
            <button
              type="button"
              onClick={() => setShowLegacyRunner((v) => !v)}
              className="flex items-center justify-between w-full text-left text-[11px] text-subtext0 hover:text-text"
            >
              <span>Advanced: Legacy <span className="font-mono">vibe-agent</span> service account ({state.toolRunner.mode})</span>
              <span>{showLegacyRunner ? '▲ Hide' : '▼ Show'}</span>
            </button>
            {showLegacyRunner && (
              <div className="mt-2 space-y-2 pl-2 border-l border-surface1">
                <div className="flex items-center gap-2">
                  {(() => {
                    const s = runnerSummary(state.toolRunner, state.unifiedRunner?.resolvedBackend);
                    const cls = s.tone === 'ok' ? 'text-green' : s.tone === 'bad' ? 'text-red' : 'text-yellow';
                    return <p className={'text-[11px] flex-1 ' + cls} role={s.tone === 'bad' ? 'alert' : undefined}>{s.text}</p>;
                  })()}
                  <button type="button" className="text-[11px] text-blue hover:underline shrink-0" onClick={() => void refresh()}>
                    Check again
                  </button>
                </div>
                {RUNNER_MODES.map(m => (
                  <label key={m.id} className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="tool-runner-mode"
                      className="mt-0.5"
                      checked={state.toolRunner.mode === m.id}
                      disabled={busy}
                      onChange={() => void run(() => window.electronAPI.permissionsSetRunnerMode(m.id))}
                    />
                    <span>
                      <span className={'text-xs font-medium ' + (m.id === 'off' ? 'text-red' : 'text-text')}>{m.label}</span>
                      <span className="block text-[11px] text-subtext0">{m.detail}</span>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="panel p-3 space-y-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-blue">Visual Computer-Use (Sandboxed Browser)</h3>
          <span
            className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
              state.computerUseEnabled !== false
                ? 'bg-green/20 text-green'
                : 'bg-surface1 text-subtext0'
            }`}
          >
            {state.computerUseEnabled !== false ? 'Enabled' : 'Disabled'}
          </span>
        </div>
        <label className="flex items-start gap-2 text-[11px] text-subtext1 cursor-pointer">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={state.computerUseEnabled !== false}
            disabled={busy}
            onChange={(e) => void run(() => window.electronAPI.permissionsSetComputerUse(e.target.checked))}
          />
          <span>
            <span className="text-xs font-medium text-text">Allow <span className="font-mono">computer_use</span> visual browser actions</span>
            <span className="block text-[11px] text-subtext0">
              Strictly scoped to Vibe&apos;s isolated 1280×800 headless Puppeteer browser viewport (never host OS desktop).
              Gated by approval cards, SSRF metadata blocks, and workspace <span className="font-mono">file://</span> path-jail checks.
            </span>
          </span>
        </label>
      </div>

      {hooksStatus && (
        <div className="panel p-3 space-y-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-blue">Deterministic Lifecycle Hooks</h3>
            <button className="ml-auto text-[11px] text-blue hover:underline" onClick={() => void refreshHooks()}>
              Refresh
            </button>
          </div>
          <p className="text-[11px] text-subtext0">
            Command hooks execute through the <span className="font-mono">vibe-agent</span> service account / sandbox boundary.
            User hooks (<span className="font-mono">~/.vibe/hooks.json</span>) require user-only ownership (<span className="font-mono">0600</span>).
            Workspace hooks (<span className="font-mono">.vibe/hooks.json</span>) are SHA-256 quarantined by default and can never override user policy.
          </p>
          <div className="text-[11px] space-y-1 bg-surface0 rounded p-2">
            <div className="flex items-center gap-2">
              <span className="text-subtext0">User hooks:</span>
              <span className="font-mono text-text">{hooksStatus.userHooksCount} rule(s)</span>
              <span className={`text-[10px] px-1.5 py-0.5 rounded ${hooksStatus.userHooksTrusted ? 'bg-green/20 text-green' : 'bg-red/20 text-red'}`}>
                {hooksStatus.userHooksTrusted ? 'Trusted (0600)' : `Blocked: ${hooksStatus.userHooksReason ?? 'untrusted'}`}
              </span>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-subtext0">Workspace hooks:</span>
              {!hooksStatus.workspaceHooksPresent ? (
                <span className="text-overlay0">none detected</span>
              ) : (
                <>
                  <span className="font-mono text-text">{hooksStatus.workspaceHooksCount} rule(s)</span>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${hooksStatus.workspaceHooksApproved ? 'bg-green/20 text-green' : 'bg-yellow/20 text-yellow'}`}>
                    {hooksStatus.workspaceHooksApproved ? 'Approved (pinned)' : 'Quarantined'}
                  </span>
                  {hooksStatus.workspaceHooksSha256 && (
                    <span className="text-[10px] font-mono text-overlay0">{hooksStatus.workspaceHooksSha256.slice(0, 12)}</span>
                  )}
                  {!hooksStatus.workspaceHooksApproved ? (
                    <button
                      disabled={busy}
                      onClick={() => void handleApproveWorkspaceHooks()}
                      className="ml-auto text-[11px] text-green hover:underline disabled:opacity-50"
                    >
                      Approve SHA-256
                    </button>
                  ) : (
                    <button
                      disabled={busy}
                      onClick={() => void handleRevokeWorkspaceHooks()}
                      className="ml-auto text-[11px] text-red hover:underline disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {auditorConfig && (
        <div className="panel p-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-blue">Parallel Code Auditors</h3>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                auditorConfig.enabled ? 'bg-green/20 text-green' : 'bg-surface1 text-subtext0'
              }`}
            >
              {auditorConfig.enabled ? 'Auto-Audit ON' : 'Manual Only'}
            </span>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('vibe:open-settings', { detail: { tab: 'models' } }))}
              className="ml-auto text-[11px] text-mauve hover:underline"
            >
              Configure Parallel Auditors →
            </button>
          </div>
          <p className="text-[11px] text-subtext0">
            Configure one or more concurrent auditor models across your local endpoints in{' '}
            <span className="text-text font-medium">AI &amp; Models → Models &amp; Parallel Auditors</span>.
          </p>
        </div>
      )}

      <div className="panel p-3 space-y-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-blue">Saved rules</h3>
          <span className="text-[11px] text-subtext0">from “Always allow” on approval cards</span>
          <button className="ml-auto text-[11px] text-blue hover:underline" onClick={() => void refresh()}>Refresh</button>
          {state.rules.length > 0 && (
            <button
              className="text-[11px] text-red hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={() => void run(() => window.electronAPI.permissionsClearRules())}
            >
              Revoke all
            </button>
          )}
        </div>
        {state.rules.length === 0 ? (
          <p className="text-[11px] text-overlay0">No saved rules. The agent asks according to the mode above.</p>
        ) : (
          <ul className="space-y-1">
            {state.rules.map(rule => (
              <li key={rule.id} className="flex items-center gap-2 bg-surface0 rounded px-2 py-1">
                <span className="text-[10px] uppercase tracking-wide text-overlay1 w-28 shrink-0">{ruleKindLabel(rule)}</span>
                <span className="text-[11px] text-text font-mono break-all flex-1">{rule.description}</span>
                {rule.createdAt && (
                  <span className="text-[10px] text-overlay0 shrink-0">{new Date(rule.createdAt).toLocaleDateString()}</span>
                )}
                <button
                  className="text-[11px] text-red hover:underline shrink-0 disabled:opacity-50"
                  disabled={busy || !rule.id}
                  onClick={() => { if (rule.id) { const id = rule.id; void run(() => window.electronAPI.permissionsRemoveRule(id)); } }}
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
        {state.runRules.length > 0 && (
          <div className="pt-1">
            <p className="text-[11px] text-subtext0">Allowed for the current run (cleared when it ends):</p>
            <ul className="list-disc pl-5">
              {state.runRules.map((rule, i) => (
                <li key={i} className="text-[11px] text-subtext1 font-mono break-all">{rule.description}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {sandbox && (
        <div className="panel p-3 space-y-2.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-blue">Execution Isolation (Ephemeral Sandbox)</h3>
            <span
              className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                sandbox.resolved === 'host'
                  ? 'bg-yellow/20 text-yellow'
                  : 'bg-green/20 text-green'
              }`}
            >
              Active: {sandbox.resolved}
            </span>
            <button
              className="ml-auto text-[11px] text-blue hover:underline"
              onClick={() => void refreshSandbox(true)}
            >
              Re-detect
            </button>
          </div>
          <p className="text-[11px] text-subtext0">
            Isolates agent shell commands, Tutor test runs (offline), and exploit lab binaries. Detected backends:{' '}
            <span className="font-mono text-subtext1">{sandbox.available.join(', ') || 'host'}</span>.
          </p>
          <div className="space-y-1.5">
            {SANDBOX_BACKENDS.map(b => {
              const isAvailable = b.id === 'auto' || b.id === 'host' || sandbox.available.includes(b.id);
              return (
                <label
                  key={b.id}
                  className={`flex items-start gap-2 text-[11px] ${isAvailable ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}
                >
                  <input
                    type="radio"
                    name="sandbox-backend"
                    checked={sandbox.config.backend === b.id}
                    disabled={busy || !isAvailable}
                    onChange={() => void updateSandbox({ backend: b.id })}
                    className="mt-0.5"
                  />
                  <div>
                    <span className="text-text font-medium">{b.label}</span>
                    {!isAvailable && <span className="ml-1.5 text-[10px] text-overlay0">(not installed)</span>}
                    <p className="text-[10px] text-subtext0">{b.detail}</p>
                  </div>
                </label>
              );
            })}
          </div>
          <label className="flex items-center gap-2 text-[11px] text-subtext1 pt-1 cursor-pointer">
            <input
              type="checkbox"
              checked={sandbox.config.allowNetworkInAgent}
              disabled={busy}
              onChange={(e) => void updateSandbox({ allowNetworkInAgent: e.target.checked })}
            />
            Allow outbound network access inside agent workspace sandbox (Tutor &amp; Exploit Lab are always offline)
          </label>
        </div>
      )}
    </>
  );
};

export default PermissionsSettingsPanel;
