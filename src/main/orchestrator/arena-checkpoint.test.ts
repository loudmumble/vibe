import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { CheckpointManager } from './checkpoint-manager';
import { ArenaManager } from './arena-manager';

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

describe('CheckpointManager & ArenaManager (live git repo)', () => {
  let repoDir: string;
  let checkpoints: CheckpointManager;
  let arenas: ArenaManager;

  beforeEach(() => {
    repoDir = mkdtempSync(path.join(os.tmpdir(), 'vibe-m6a-repo-'));
    gitSync(repoDir, ['init']);
    gitSync(repoDir, ['config', 'user.email', 'test@vibe.local']);
    gitSync(repoDir, ['config', 'user.name', 'Vibe Test']);

    writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = "original";\n', 'utf8');
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '-m', 'initial commit']);

    checkpoints = new CheckpointManager();
    arenas = new ArenaManager();
  });

  afterEach(async () => {
    await arenas.cleanupAll();
    checkpoints.clearCheckpoints();
    rmSync(repoDir, { recursive: true, force: true });
  });

  describe('CheckpointManager', () => {
    it('creates a snapshot without commits or stashes, diffs modifications, and restores exact content', async () => {
      const initialCommitCount = gitSync(repoDir, ['rev-list', '--count', 'HEAD']).trim();
      const initialStash = gitSync(repoDir, ['stash', 'list']).trim();

      const cp = await checkpoints.createCheckpoint(repoDir, {
        sessionId: 'sess-1',
        turnIndex: 1,
        label: 'Before edit',
      });

      expect(cp.treeHash).toMatch(/^[0-9a-f]{40}$/);
      expect(cp.turnIndex).toBe(1);
      expect(cp.label).toBe('Before edit');
      expect(cp.sessionId).toBe('sess-1');
      expect(checkpoints.listCheckpoints(repoDir)).toHaveLength(1);

      // Zero commits and zero stashes created
      expect(gitSync(repoDir, ['rev-list', '--count', 'HEAD']).trim()).toBe(initialCommitCount);
      expect(gitSync(repoDir, ['stash', 'list']).trim()).toBe(initialStash);

      // Modify tracked file
      const appPath = path.join(repoDir, 'app.ts');
      writeFileSync(appPath, 'export const value = "mutated";\n', 'utf8');

      // Diff should show the change
      const diffRes = await checkpoints.diffCheckpoint(repoDir, cp.id);
      expect(diffRes.success).toBe(true);
      expect(diffRes.diff).toContain('-export const value = "original";');
      expect(diffRes.diff).toContain('+export const value = "mutated";');

      // Restore should bring back exact original content
      const restoreRes = await checkpoints.restoreCheckpoint(repoDir, cp.id);
      expect(restoreRes.success).toBe(true);
      expect(readFileSync(appPath, 'utf8')).toBe('export const value = "original";\n');

      // Clear checkpoints for repo
      checkpoints.clearCheckpoints(repoDir);
      expect(checkpoints.listCheckpoints(repoDir)).toHaveLength(0);
    });
  });

  describe('ArenaManager', () => {
    it('validates contender count and contender IDs', async () => {
      await expect(
        arenas.createArena(repoDir, [{ id: 'a', label: 'A', engine: 'claude' }]),
      ).rejects.toThrow(/between 2 and 3/);

      await expect(
        arenas.createArena(repoDir, [
          { id: 'a', label: 'A', engine: 'claude' },
          { id: '../evil', label: 'Evil', engine: 'codex' },
        ]),
      ).rejects.toThrow(/Invalid contender id/);
    });

    it('creates isolated worktrees, collects distinct diffs, applies winner, and leaves zero leftover worktrees', async () => {
      const session = await arenas.createArena(repoDir, [
        { id: 'a', label: 'Contender A', engine: 'claude', model: 'sonnet' },
        { id: 'b', label: 'Contender B', engine: 'codex', model: 'gpt-5' },
      ]);

      expect(session.contenders).toHaveLength(2);
      expect(arenas.listArenas()).toHaveLength(1);
      expect(arenas.getArena(session.id)?.id).toBe(session.id);

      const contenderA = session.contenders.find((c) => c.id === 'a')!;
      const contenderB = session.contenders.find((c) => c.id === 'b')!;

      // Modify app.ts differently in each contender, plus add a new untracked file in B
      writeFileSync(
        path.join(contenderA.worktreePath, 'app.ts'),
        'export const value = "from-contender-A";\n',
        'utf8',
      );
      writeFileSync(
        path.join(contenderB.worktreePath, 'app.ts'),
        'export const value = "from-contender-B";\n',
        'utf8',
      );
      writeFileSync(
        path.join(contenderB.worktreePath, 'winner-note.txt'),
        'created by contender B\n',
        'utf8',
      );

      // Collect diffs from both contenders
      const diffs = await arenas.collectArenaDiffs(session.id);
      expect(diffs).toHaveLength(2);

      const diffA = diffs.find((d) => d.id === 'a')!;
      const diffB = diffs.find((d) => d.id === 'b')!;

      expect(diffA.changedFiles).toContain('app.ts');
      expect(diffA.diff).toContain('+export const value = "from-contender-A";');
      expect(diffA.diff).not.toContain('from-contender-B');

      expect(diffB.changedFiles).toContain('app.ts');
      expect(diffB.changedFiles).toContain('winner-note.txt');
      expect(diffB.diff).toContain('+export const value = "from-contender-B";');
      expect(diffB.diff).toContain('+created by contender B');

      // Apply contender B as the winner
      const applyRes = await arenas.applyWinner(session.id, 'b');
      expect(applyRes.success).toBe(true);

      // Main repo should have contender B's exact content
      expect(readFileSync(path.join(repoDir, 'app.ts'), 'utf8')).toBe(
        'export const value = "from-contender-B";\n',
      );
      expect(readFileSync(path.join(repoDir, 'winner-note.txt'), 'utf8')).toBe(
        'created by contender B\n',
      );

      // Zero leftover worktrees after cleanup (only main repo entry remains)
      const worktreeList = gitSync(repoDir, ['worktree', 'list', '--porcelain']);
      const worktreeEntries = worktreeList
        .split(/\r?\n/)
        .filter((line) => line.startsWith('worktree '));
      expect(worktreeEntries).toHaveLength(1);
      expect(arenas.getArena(session.id)).toBeUndefined();
      expect(arenas.listArenas()).toHaveLength(0);
    });
  });
});
