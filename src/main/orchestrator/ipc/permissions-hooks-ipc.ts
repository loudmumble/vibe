/**
 * Permissions & Workspace Hooks IPC Handlers.
 *
 * Extracted from `src/main/orchestrator/ipc.ts` (Track V1-C).
 * Registers `permissions:*` and `hooks:*` channels on Electron's `ipcMain`.
 */

import type { IpcMain } from 'electron';
import log from 'electron-log';
import type { ToolRegistry } from '../tool-registry';
import type { ProviderRegistry } from '../providers/registry';
import { saveProviderSettings } from '../settings-persistence';
import { permissionStore, describeRule, type AskMode } from '../permission-store';
import { hooksEngine } from '../hooks-engine';
import { toolRunnerClient } from '../tool-runner-client';
import { DESTRUCTIVE_TOOLS } from '../providers/types';
import {
  getAuditLogPath,
  getRecentUnifiedAuditEntries,
  getUnifiedRunnerStatus,
} from '../../sandbox/unified-bash-runner';
import {
  auditLedger,
  type AuditCategory,
  type AuditLedgerConfig,
} from '../../security/audit-ledger';
import { workspaceAclManager } from '../../security/workspace-acl';
import { workspaceManager } from '../../workspace-manager';

let workspaceAclListenerRegistered = false;

export interface PermissionsAndHooksIpcDeps {
  ipcMain: IpcMain;
  getAutoApprove: () => boolean;
  setAutoApprove: (v: boolean) => void;
  approveAllPending: () => void;
  getToolRegistry: () => ToolRegistry | null;
  getProviderRegistry: () => ProviderRegistry | null;
  getSessionCwd: () => string;
}

export function registerPermissionsAndHooksIpc(deps: PermissionsAndHooksIpcDeps): void {
  const {
    ipcMain,
    getAutoApprove,
    setAutoApprove,
    approveAllPending,
    getToolRegistry,
    getProviderRegistry,
    getSessionCwd,
  } = deps;

  // Automatically grant (and optionally auto-revoke unpinned) workspace POSIX ACLs
  // whenever the user assigns a new project folder while Hardened Mode is ON.
  if (!workspaceAclListenerRegistered) {
    workspaceAclListenerRegistered = true;
    workspaceManager.onDidChangeCwd(async (event) => {
      const cfg = auditLedger.getConfig();
      if (!cfg.hardenedMode) return;
      if (!cfg.autoGrantWorkspaceAcl && !cfg.autoRevokeOnWorkspaceSwitch) return;
      try {
        const res = await workspaceAclManager.handleWorkspaceSwitch(event.previousCwd, event.cwd, {
          autoGrant: cfg.autoGrantWorkspaceAcl,
          autoRevokeUnpinned: cfg.autoRevokeOnWorkspaceSwitch,
        });
        if (res.error) {
          log.warn('[WorkspaceACL] Auto-grant warning on folder switch:', res.error);
        }
      } catch (err: unknown) {
        log.warn('[WorkspaceACL] Switch handler error:', err instanceof Error ? err.message : String(err));
      }
    });
  }

  // ── permissions:* — Settings ▸ Permissions ───────────────────────────────
  const permissionsSnapshot = async () => {
    const autoApproveEnabled = getAutoApprove();
    const toolRegistry = getToolRegistry();
    return {
      toolRunner: { mode: permissionStore.getRunnerMode(), ...(await toolRunnerClient.status(true)) },
      unifiedRunner: getUnifiedRunnerStatus(),
      mode: autoApproveEnabled ? 'auto' : permissionStore.getAskMode(),
      askMode: permissionStore.getAskMode(),
      autoApprove: autoApproveEnabled,
      computerUseEnabled: permissionStore.getComputerUseEnabled(),
      riskyTools: [...permissionStore.getRiskyTools()].sort(),
      customRiskyTools: permissionStore.isCustomRiskyList(),
      defaultRiskyTools: [...DESTRUCTIVE_TOOLS].sort(),
      allTools: (toolRegistry?.listIds() ?? []).slice().sort(),
      rules: permissionStore.listRules().map((r) => ({ ...r, description: describeRule(r) })),
      runRules: permissionStore.listRunRules().map((r) => ({ ...r, description: describeRule(r) })),
    };
  };

  ipcMain.handle('permissions:get', async () => permissionsSnapshot());

  ipcMain.handle('permissions:runner-audit', async (_event, limit?: unknown) => {
    const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 50;
    return {
      entries: getRecentUnifiedAuditEntries(n),
      auditLogPath: getAuditLogPath(),
      status: getUnifiedRunnerStatus(),
    };
  });

  // Where file, shell and git tools run: 'auto' | 'required' | 'off' (tool-runner-client.ts).
  ipcMain.handle('permissions:set-runner-mode', async (_event, mode: string) => {
    if (mode !== 'auto' && mode !== 'required' && mode !== 'off') {
      return { success: false, error: 'Unknown tool runner mode: ' + String(mode), ...(await permissionsSnapshot()) };
    }
    permissionStore.setRunnerMode(mode);
    log.info('[permissions:set-runner-mode] ' + mode);
    return { success: true, ...(await permissionsSnapshot()) };
  });

  ipcMain.handle('permissions:set-computer-use', async (_event, enabled: unknown) => {
    const next = Boolean(enabled);
    permissionStore.setComputerUseEnabled(next);
    log.info('[permissions:set-computer-use] ' + String(next));
    return { success: true, ...(await permissionsSnapshot()) };
  });

  ipcMain.handle('hooks:list', async (_event, cwd?: string) => {
    try {
      const targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd : getSessionCwd();
      return { success: true, ...hooksEngine.inspectHooks(targetCwd) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('hooks:approve-workspace', async (_event, cwd?: string) => {
    try {
      const targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd : getSessionCwd();
      return { success: true, ...hooksEngine.approveWorkspaceHooks(targetCwd) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('hooks:revoke-workspace', async (_event, cwd?: string) => {
    try {
      const targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd : getSessionCwd();
      return { success: true, ...hooksEngine.revokeWorkspaceHooks(targetCwd) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // mode: 'auto' (no cards), 'risky' (ask for risky tools), 'all' (ask for every tool).
  // 'auto' is the chat's Auto-approve toggle; the other two also switch it off.
  ipcMain.handle('permissions:set-mode', async (_event, mode: string) => {
    if (mode !== 'auto' && mode !== 'risky' && mode !== 'all') {
      return { success: false, error: 'Unknown mode: ' + String(mode) };
    }
    const nextAutoApprove = mode === 'auto';
    if (nextAutoApprove) {
      setAutoApprove(true);
    } else {
      setAutoApprove(false);
      permissionStore.setAskMode(mode as AskMode);
    }
    const providerRegistry = getProviderRegistry();
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.autoApprove = nextAutoApprove;
      saveProviderSettings(settings);
    }
    if (nextAutoApprove) approveAllPending();
    log.info('[permissions:set-mode] ' + mode);
    return { success: true, ...(await permissionsSnapshot()) };
  });

  ipcMain.handle('permissions:set-risky-tools', async (_event, tools: unknown) => {
    if (tools !== null && !(Array.isArray(tools) && tools.every((t) => typeof t === 'string'))) {
      return { success: false, error: 'Expected a list of tool names, or null for the default list' };
    }
    permissionStore.setRiskyTools(tools as string[] | null);
    return { success: true, ...(await permissionsSnapshot()) };
  });

  ipcMain.handle('permissions:remove-rule', async (_event, id: string) => {
    const removed = permissionStore.removeRule(String(id));
    return { success: removed, ...(removed ? {} : { error: 'No such rule' }), ...(await permissionsSnapshot()) };
  });

  ipcMain.handle('permissions:clear-rules', async () => {
    permissionStore.clearRules();
    return { success: true, ...(await permissionsSnapshot()) };
  });

  // ── audit:* — Hardened Separate-UID Isolation, Workspace ACLs & Tamper-Evident Ledger ─
  const buildAuditState = async () => {
    const config = auditLedger.getConfig();
    const runnerStatus = await toolRunnerClient.status(true);
    const activeCwd = getSessionCwd();
    const setfaclAvailable = await workspaceAclManager.isSetfaclAvailable();
    return {
      success: true,
      platform: process.platform,
      config,
      stats: auditLedger.getStorageStats(),
      toolRunner: { mode: permissionStore.getRunnerMode(), ...runnerStatus },
      setfaclAvailable,
      activeWorkspace: activeCwd,
      activeWorkspaceGrant: activeCwd ? workspaceAclManager.getGrantForPath(activeCwd) : null,
      aclGrants: workspaceAclManager.listGrants(),
    };
  };

  ipcMain.handle('audit:get-state', async () => {
    try {
      return await buildAuditState();
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('audit:set-config', async (_event, partial: Partial<AuditLedgerConfig>) => {
    try {
      const current = auditLedger.getConfig();
      if (
        partial &&
        typeof partial.hardenedMode === 'boolean' &&
        partial.hardenedMode !== current.hardenedMode
      ) {
        return {
          ...(await buildAuditState()),
          success: false,
          error: 'Use audit:set-hardened-mode to toggle Hardened Separate-UID Mode.',
        };
      }
      const { hardenedMode: _ignoredHardenedMode, ...safePartial } = partial ?? {};
      const next = auditLedger.setConfig(safePartial);
      auditLedger.record({
        category: 'hardened_mode',
        action: 'update_audit_config',
        outcome: 'ok',
        summary: `Updated audit config (retention=${next.retentionDays === 0 ? 'unlimited' : `${next.retentionDays}d`}, max=${next.maxStorageMB}MB, autoGrant=${next.autoGrantWorkspaceAcl}, autoRevoke=${next.autoRevokeOnWorkspaceSwitch})`,
        details: next as unknown as Record<string, unknown>,
      });
      return await buildAuditState();
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'audit:set-hardened-mode',
    async (_event, enabled: boolean, opts?: { grantActiveWorkspace?: boolean }) => {
      try {
        const want = Boolean(enabled);
        if (want) {
          if (process.platform !== 'linux') {
            return {
              ...(await buildAuditState()),
              success: false,
              error: 'Hardened Separate-UID Mode requires Linux with vibe-tool-runner.service.',
            };
          }
          const runnerStatus = await toolRunnerClient.status(true);
          if (!runnerStatus.available) {
            return {
              ...(await buildAuditState()),
              success: false,
              error:
                `Cannot enable Hardened Separate-UID Mode: vibe-agent service is not reachable (${runnerStatus.error ?? 'not installed'}). ` +
                'Install/start it once with: sudo scripts/setup-tool-runner.sh --runner dist/vibe-tool-runner.js --user "$USER"',
            };
          }
          auditLedger.setConfig({ hardenedMode: true, failClosed: true });
          permissionStore.setRunnerMode('required');

          // Ensure all Pinned persistent directories + optionally active workspace have ACLs
          const pinnedRes = await workspaceAclManager.ensureAllPinnedAcls();
          let activeGrantWarning: string | undefined;
          const activeCwd = getSessionCwd();
          const shouldGrantActive = opts?.grantActiveWorkspace ?? auditLedger.getConfig().autoGrantWorkspaceAcl;
          if (shouldGrantActive && activeCwd) {
            const existing = workspaceAclManager.getGrantForPath(activeCwd);
            const grantRes = await workspaceAclManager.grantWorkspaceAcl(activeCwd, {
              readOnly: existing?.access === 'r',
              pinned: existing?.pinned ?? false,
            });
            if (!grantRes.success) activeGrantWarning = grantRes.error;
            else if (grantRes.warning) activeGrantWarning = grantRes.warning;
          }

          auditLedger.record({
            category: 'hardened_mode',
            action: 'enable',
            outcome: 'ok',
            summary: `Enabled Hardened Separate-UID Mode (${runnerStatus.user ?? 'vibe-agent'} uid=${runnerStatus.uid ?? '?'}) + fail-closed signed ledger`,
            actor: { backend: 'vibe-agent', isolated: true },
            details: {
              pinnedEnsured: pinnedRes.ensured.length,
              pinnedErrors: pinnedRes.errors.length,
              activeWorkspace: activeCwd,
            },
          });
          log.info('[audit:set-hardened-mode] enabled (vibe-agent required + fail-closed ledger)');
          return {
            ...(await buildAuditState()),
            ...(activeGrantWarning ? { warning: activeGrantWarning } : {}),
          };
        } else {
          // Record the downgrade in the signed ledger BEFORE switching out of hardened mode
          auditLedger.record({
            category: 'hardened_mode',
            action: 'disable',
            outcome: 'ok',
            summary: 'Disabled Hardened Separate-UID Mode (switched back to standard execution; signed audit ledger remains active)',
          });
          auditLedger.setConfig({ hardenedMode: false });
          permissionStore.setRunnerMode('off');
          log.info('[audit:set-hardened-mode] disabled (standard mode restored)');
          return await buildAuditState();
        }
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('audit:verify-integrity', async () => {
    try {
      return { success: true, result: auditLedger.verifyIntegrity() };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('audit:query', async (_event, opts?: { limit?: number; category?: AuditCategory | 'all' }) => {
    try {
      return {
        success: true,
        entries: auditLedger.queryRecent(opts),
        stats: auditLedger.getStorageStats(),
      };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('audit:prune-now', async () => {
    try {
      const pruned = auditLedger.prune();
      return { ...(await buildAuditState()), pruned };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'audit:grant-workspace-acl',
    async (_event, dirPath: string, opts?: { readOnly?: boolean; pinned?: boolean }) => {
      try {
        const res = await workspaceAclManager.grantWorkspaceAcl(String(dirPath || ''), opts);
        return { ...res, state: await buildAuditState() };
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle('audit:set-workspace-acl-pinned', async (_event, dirPath: string, pinned: boolean) => {
    try {
      const res = workspaceAclManager.setWorkspaceAclPinned(String(dirPath || ''), Boolean(pinned));
      return { ...res, state: await buildAuditState() };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('audit:revoke-workspace-acl', async (_event, dirPath: string) => {
    try {
      const res = await workspaceAclManager.revokeWorkspaceAcl(String(dirPath || ''));
      return { ...res, state: await buildAuditState() };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}
