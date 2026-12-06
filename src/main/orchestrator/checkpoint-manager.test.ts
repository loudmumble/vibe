import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from './checkpoint-manager';

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

describe('CheckpointManager persistence', () => {
  let tmpRoot: string;
  let repoDir: string;
  let persistenceDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cp-persist-test-'));
    repoDir = path.join(tmpRoot, 'repo');
    persistenceDir = path.join(tmpRoot, 'checkpoints');
    fs.mkdirSync(repoDir, { recursive: true });

    gitSync(repoDir, ['init']);
    gitSync(repoDir, ['config', 'user.email', 'test@vibe.local']);
    gitSync(repoDir, ['config', 'user.name', 'Vibe Test']);

    fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const version = 1;\n', 'utf8');
    gitSync(repoDir, ['add', '-A']);
    gitSync(repoDir, ['commit', '-m', 'initial commit']);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('persists checkpoint metadata with 0600/0700 perms, survives fresh manager reload, and restores modified files cleanly', async () => {
    const manager1 = new CheckpointManager({ persistenceDir });
    const cp = await manager1.createCheckpoint(repoDir, {
      sessionId: 'sess-persist-1',
      label: 'Before refactor',
    });

    expect(cp.treeHash).toMatch(/^[0-9a-f]{40}$/);
    expect(cp.label).toBe('Before refactor');

    // Verify metadata file path and restrictive permissions
    const repoRoot = fs.realpathSync(repoDir);
    const expectedHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
    const metaFile = path.join(persistenceDir, `${expectedHash}.json`);
    expect(fs.existsSync(metaFile)).toBe(true);

    if (process.platform !== 'win32') {
      expect(fs.statSync(persistenceDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(metaFile).mode & 0o777).toBe(0o600);
    }

    // Mutate file after checkpoint
    const filePath = path.join(repoDir, 'index.ts');
    fs.writeFileSync(filePath, 'export const version = 999;\n', 'utf8');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('export const version = 999;\n');

    // Simulate app restart with a brand-new CheckpointManager pointing at the same persistenceDir
    const manager2 = new CheckpointManager({ persistenceDir });
    const loaded = manager2.listCheckpoints(repoDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe(cp.id);
    expect(loaded[0].treeHash).toBe(cp.treeHash);
    expect(loaded[0].label).toBe('Before refactor');
    expect(loaded[0].sessionId).toBe('sess-persist-1');

    // Restore from the reloaded manager and verify original content is back
    const restoreRes = await manager2.restoreCheckpoint(repoDir, cp.id);
    expect(restoreRes.success).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toBe('export const version = 1;\n');

    // Clear checkpoints and verify removal persists across reload
    manager2.clearCheckpoints(repoDir);
    expect(manager2.listCheckpoints(repoDir)).toHaveLength(0);
    const manager3 = new CheckpointManager({ persistenceDir });
    expect(manager3.listCheckpoints(repoDir)).toHaveLength(0);
  });

  it('prunes persisted checkpoints whose treeHash no longer exists in git objects', async () => {
    const manager1 = new CheckpointManager({ persistenceDir });
    const validCp = await manager1.createCheckpoint(repoDir, { label: 'Valid snapshot' });

    const repoRoot = fs.realpathSync(repoDir);
    const expectedHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
    const metaFile = path.join(persistenceDir, `${expectedHash}.json`);

    // Inject a stale record with a nonexistent tree hash into the persisted JSON
    const existing = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as unknown[];
    existing.push({
      id: 'stale-checkpoint-id',
      cwd: repoRoot,
      treeHash: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      turnIndex: 99,
      label: 'GCed snapshot',
      createdAt: Date.now(),
    });
    fs.writeFileSync(metaFile, JSON.stringify(existing, null, 2), { encoding: 'utf8', mode: 0o600 });

    const manager2 = new CheckpointManager({ persistenceDir });
    const loaded = manager2.listCheckpoints(repoDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe(validCp.id);

    // Persisted file should also have been pruned
    const afterPrune = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as Array<{ id: string }>;
    expect(afterPrune.map((r) => r.id)).toEqual([validCp.id]);
  });
});
