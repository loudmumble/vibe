import { ipcMain } from 'electron';
import { checkpointManager } from '../orchestrator/checkpoint-manager';
import { arenaManager, type ArenaContenderSpec } from '../orchestrator/arena-manager';
import { sshWorkspaceManager, type SshWorkspaceProfile } from '../remote/ssh-workspace';
import { errMsg } from './shared';

/** Register IPC handlers for Checkpoints, Arena worktrees, and Remote SSH workspaces. */
export function registerWorkspaceExtHandlers(): void {
  // ─── Checkpoints ──────────────────────────────────────────────────────────
  ipcMain.handle(
    'checkpoint:create',
    async (
      _event,
      cwd: string,
      meta?: { sessionId?: string; turnIndex?: number; label?: string },
    ) => {
      if (typeof cwd !== 'string' || !cwd.trim()) {
        throw new Error('Invalid cwd');
      }
      return checkpointManager.createCheckpoint(cwd, meta);
    },
  );

  ipcMain.handle('checkpoint:list', async (_event, cwd?: string) => {
    return checkpointManager.listCheckpoints(typeof cwd === 'string' && cwd ? cwd : undefined);
  });

  ipcMain.handle(
    'checkpoint:diff',
    async (_event, cwd: string, checkpointId: string) => {
      if (typeof cwd !== 'string' || !cwd || typeof checkpointId !== 'string' || !checkpointId) {
        return { success: false, diff: '', error: 'Invalid cwd or checkpointId' };
      }
      return checkpointManager.diffCheckpoint(cwd, checkpointId);
    },
  );

  ipcMain.handle(
    'checkpoint:restore',
    async (_event, cwd: string, checkpointId: string) => {
      if (typeof cwd !== 'string' || !cwd || typeof checkpointId !== 'string' || !checkpointId) {
        return { success: false, error: 'Invalid cwd or checkpointId' };
      }
      return checkpointManager.restoreCheckpoint(cwd, checkpointId);
    },
  );

  // ─── Multi-Agent Arena ────────────────────────────────────────────────────
  ipcMain.handle(
    'arena:create',
    async (_event, repoCwd: string, contenders: ArenaContenderSpec[]) => {
      if (typeof repoCwd !== 'string' || !repoCwd.trim() || !Array.isArray(contenders)) {
        throw new Error('Invalid repoCwd or contenders');
      }
      return arenaManager.createArena(repoCwd, contenders);
    },
  );

  ipcMain.handle('arena:list', async () => {
    return arenaManager.listArenas();
  });

  ipcMain.handle('arena:diffs', async (_event, arenaId: string) => {
    if (typeof arenaId !== 'string' || !arenaId) {
      throw new Error('Invalid arenaId');
    }
    return arenaManager.collectArenaDiffs(arenaId);
  });

  ipcMain.handle(
    'arena:apply-winner',
    async (_event, arenaId: string, contenderId: string) => {
      if (
        typeof arenaId !== 'string' ||
        !arenaId ||
        typeof contenderId !== 'string' ||
        !contenderId
      ) {
        return { success: false, error: 'Invalid arenaId or contenderId' };
      }
      return arenaManager.applyWinner(arenaId, contenderId);
    },
  );

  ipcMain.handle('arena:cleanup', async (_event, arenaId: string) => {
    if (typeof arenaId !== 'string' || !arenaId) {
      return { success: false, error: 'Invalid arenaId' };
    }
    try {
      await arenaManager.cleanupArena(arenaId);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Remote SSH Workspaces ────────────────────────────────────────────────
  ipcMain.handle('ssh:list-profiles', async () => {
    return sshWorkspaceManager.listProfiles();
  });

  ipcMain.handle('ssh:upsert-profile', async (_event, profile: SshWorkspaceProfile) => {
    try {
      const saved = sshWorkspaceManager.upsertProfile(profile);
      return {
        success: true,
        profile: saved,
        profiles: sshWorkspaceManager.listProfiles(),
      };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('ssh:remove-profile', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return { success: false, error: 'Invalid profile id' };
    }
    try {
      await sshWorkspaceManager.disconnect(id);
      const removed = sshWorkspaceManager.removeProfile(id);
      return {
        success: true,
        removed,
        profiles: sshWorkspaceManager.listProfiles(),
      };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('ssh:test', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return {
        success: false,
        ok: false,
        output: '',
        stdout: '',
        stderr: '',
        exitCode: 1,
        error: 'Invalid profile id',
      };
    }
    return sshWorkspaceManager.testConnection(id);
  });

  ipcMain.handle(
    'ssh:exec',
    async (_event, id: string, command: string, timeoutMs?: number) => {
      if (typeof id !== 'string' || !id || typeof command !== 'string' || !command) {
        return {
          success: false,
          ok: false,
          output: '',
          stdout: '',
          stderr: '',
          exitCode: 1,
          error: 'Invalid profile id or command',
        };
      }
      return sshWorkspaceManager.execRemote(id, command, timeoutMs);
    },
  );

  ipcMain.handle('ssh:disconnect', async (_event, id: string) => {
    if (typeof id !== 'string' || !id) {
      return { success: false, ok: false, error: 'Invalid profile id' };
    }
    return sshWorkspaceManager.disconnect(id);
  });
}
