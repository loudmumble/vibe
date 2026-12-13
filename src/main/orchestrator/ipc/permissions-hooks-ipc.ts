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
}
