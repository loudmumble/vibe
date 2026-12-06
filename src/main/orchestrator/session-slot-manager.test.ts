import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SessionSlotManager,
  SessionSlotEvent,
} from './session-slot-manager';

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function initTempGitRepo(repoDir: string): void {
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Vibe Test'], {
    cwd: repoDir,
    stdio: 'pipe',
  });
  execFileSync('git', ['config', 'user.email', 'test@vibe.local'], {
    cwd: repoDir,
    stdio: 'pipe',
  });
  fs.writeFileSync(
    path.join(repoDir, 'shared.txt'),
    'line 1\nbase content\n',
    'utf-8',
  );
  execFileSync('git', ['add', 'shared.txt'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], {
    cwd: repoDir,
    stdio: 'pipe',
  });
}

describe('SessionSlotManager', () => {
  let tmpRoot: string;
  let worktreeBaseDir: string;
  let manager: SessionSlotManager;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-slot-mgr-test-'));
    worktreeBaseDir = path.join(tmpRoot, 'worktrees');
    manager = new SessionSlotManager({ maxSlots: 4, worktreeBaseDir });
  });

  afterEach(async () => {
    for (const slot of manager.listSlots()) {
      await manager.closeSlot(slot.slotId);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('runs 3 concurrent slots simultaneously with isolated output previews and status events', async () => {
    const workspaceDir = path.join(tmpRoot, 'plain-workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });

    const s1 = await manager.createSlot({ label: 'Alpha', cwd: workspaceDir });
    const s2 = await manager.createSlot({ label: 'Beta', cwd: workspaceDir });
    const s3 = await manager.createSlot({ label: 'Gamma', cwd: workspaceDir });

    const gates = [createDeferred(), createDeferred(), createDeferred()];
    const events: SessionSlotEvent[] = [];

    let activeCount = 0;
    let peakConcurrency = 0;

    const makeExecutor =
      (idx: number, chunkText: string) =>
      async ({
        emit,
      }: {
        emit: (event: SessionSlotEvent) => void;
      }) => {
        activeCount += 1;
        peakConcurrency = Math.max(peakConcurrency, activeCount);
        emit({ type: 'text', delta: chunkText });
        await gates[idx].promise;
        activeCount -= 1;
      };

    const h1 = manager.runSlot(
      s1.slotId,
      'task 1',
      makeExecutor(0, 'alpha-output'),
      (e) => events.push(e),
    );
    const h2 = manager.runSlot(
      s2.slotId,
      'task 2',
      makeExecutor(1, 'beta-output'),
      (e) => events.push(e),
    );
    const h3 = manager.runSlot(
      s3.slotId,
      'task 3',
      makeExecutor(2, 'x'.repeat(4500)),
      (e) => events.push(e),
    );

    expect(h1.requestId).toBeTruthy();
    expect(h2.requestId).toBeTruthy();
    expect(h3.requestId).toBeTruthy();

    // Refuse re-running an already running slot
    expect(() =>
      manager.runSlot(s1.slotId, 'duplicate', async () => {}),
    ).toThrow(/already running/);

    expect(manager.getSlot(s1.slotId)?.status).toBe('running');
    expect(manager.getSlot(s2.slotId)?.status).toBe('running');
    expect(manager.getSlot(s3.slotId)?.status).toBe('running');

    for (const g of gates) {
      g.resolve();
    }
    await Promise.all([h1.done, h2.done, h3.done]);

    expect(peakConcurrency).toBe(3);
    expect(manager.getSlot(s1.slotId)?.status).toBe('completed');
    expect(manager.getSlot(s1.slotId)?.outputPreview).toBe('alpha-output');
    expect(manager.getSlot(s2.slotId)?.status).toBe('completed');
    expect(manager.getSlot(s2.slotId)?.outputPreview).toBe('beta-output');
    expect(manager.getSlot(s3.slotId)?.status).toBe('completed');
    expect(manager.getSlot(s3.slotId)?.outputPreview.length).toBe(4000);

    const statusEvents = events.filter((e) => e.type === 'slot_status');
    expect(statusEvents.length).toBe(6); // 3 running + 3 completed
  });

  it('aborts a single slot independently without affecting sibling running slots', async () => {
    const workspaceDir = path.join(tmpRoot, 'abort-workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });

    const s1 = await manager.createSlot({ label: 'Keeper', cwd: workspaceDir });
    const s2 = await manager.createSlot({ label: 'CancelMe', cwd: workspaceDir });

    const s1Gate = createDeferred();

    const h1 = manager.runSlot(s1.slotId, 'keep running', async ({ emit }) => {
      emit({ type: 'text', text: 'still going' });
      await s1Gate.promise;
    });

    const h2 = manager.runSlot(
      s2.slotId,
      'abort me',
      async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      },
    );

    expect(manager.abortSlot(s2.slotId)).toBe(true);
    // Second abort returns false
    expect(manager.abortSlot(s2.slotId)).toBe(false);

    await h2.done;
    expect(manager.getSlot(s2.slotId)?.status).toBe('aborted');
    expect(manager.getSlot(s1.slotId)?.status).toBe('running');

    s1Gate.resolve();
    await h1.done;
    expect(manager.getSlot(s1.slotId)?.status).toBe('completed');
  });

  it('enforces maxSlots cap and frees capacity on closeSlot', async () => {
    const smallMgr = new SessionSlotManager({ maxSlots: 2, worktreeBaseDir });
    const dir = path.join(tmpRoot, 'cap-dir');
    fs.mkdirSync(dir, { recursive: true });

    const s1 = await smallMgr.createSlot({ cwd: dir });
    const s2 = await smallMgr.createSlot({ cwd: dir });

    await expect(smallMgr.createSlot({ cwd: dir })).rejects.toThrow(
      /Maximum parallel session slots reached/,
    );

    expect(await smallMgr.closeSlot(s1.slotId)).toBe(true);
    expect(smallMgr.listSlots().map((s) => s.slotId)).toEqual([s2.slotId]);

    const s3 = await smallMgr.createSlot({ cwd: dir });
    expect(smallMgr.listSlots().length).toBe(2);

    await smallMgr.closeSlot(s2.slotId);
    await smallMgr.closeSlot(s3.slotId);
  });

  it('falls back gracefully when isolatedWorktree is requested on a non-git directory', async () => {
    const nonGitDir = path.join(tmpRoot, 'not-a-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });

    const slot = await manager.createSlot({
      cwd: nonGitDir,
      isolatedWorktree: true,
    });

    expect(slot.isolatedWorktree).toBe(false);
    expect(slot.worktreePath).toBeUndefined();
    expect(slot.cwd).toBe(path.resolve(nonGitDir));
  });

  it('isolates 2 git worktree slots editing the same filename with zero clobbering, extracts diffs, and cleans up', async () => {
    const repoDir = path.join(tmpRoot, 'git-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    const slotA = await manager.createSlot({
      label: 'Worker A',
      cwd: repoDir,
      isolatedWorktree: true,
    });
    const slotB = await manager.createSlot({
      label: 'Worker B',
      cwd: repoDir,
      isolatedWorktree: true,
    });

    expect(slotA.isolatedWorktree).toBe(true);
    expect(slotB.isolatedWorktree).toBe(true);
    expect(slotA.worktreePath).toBeTruthy();
    expect(slotB.worktreePath).toBeTruthy();
    expect(slotA.cwd).toBe(slotA.worktreePath);
    expect(slotB.cwd).toBe(slotB.worktreePath);
    expect(slotA.cwd).not.toBe(slotB.cwd);

    // Run both slots concurrently editing the SAME filename: shared.txt
    const runA = manager.runSlot(
      slotA.slotId,
      'edit shared.txt for A',
      async ({ slot }) => {
        fs.writeFileSync(
          path.join(slot.cwd, 'shared.txt'),
          'line 1\nmodified by worker A\n',
          'utf-8',
        );
        fs.writeFileSync(
          path.join(slot.cwd, 'untracked-a.txt'),
          'hello from A\n',
          'utf-8',
        );
      },
    );

    const runB = manager.runSlot(
      slotB.slotId,
      'edit shared.txt for B',
      async ({ slot }) => {
        fs.writeFileSync(
          path.join(slot.cwd, 'shared.txt'),
          'line 1\nmodified by worker B\n',
          'utf-8',
        );
      },
    );

    await Promise.all([runA.done, runB.done]);

    // Zero clobbering across slot A, slot B, and base repo
    expect(
      fs.readFileSync(path.join(slotA.cwd, 'shared.txt'), 'utf-8'),
    ).toContain('modified by worker A');
    expect(
      fs.readFileSync(path.join(slotB.cwd, 'shared.txt'), 'utf-8'),
    ).toContain('modified by worker B');
    expect(
      fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf-8'),
    ).toContain('base content');

    // Diff extraction isolates each slot's changes + untracked summary
    const diffA = await manager.getSlotDiff(slotA.slotId);
    expect(diffA.success).toBe(true);
    expect(diffA.diff).toContain('+modified by worker A');
    expect(diffA.diff).not.toContain('modified by worker B');
    expect(diffA.diff).toContain('?? untracked-a.txt');

    const diffB = await manager.getSlotDiff(slotB.slotId);
    expect(diffB.success).toBe(true);
    expect(diffB.diff).toContain('+modified by worker B');
    expect(diffB.diff).not.toContain('modified by worker A');
    expect(diffB.diff).not.toContain('untracked-a.txt');

    // Cleanup removes worktree directories cleanly
    const pathA = slotA.worktreePath!;
    const pathB = slotB.worktreePath!;
    expect(fs.existsSync(pathA)).toBe(true);
    expect(fs.existsSync(pathB)).toBe(true);

    expect(await manager.closeSlot(slotA.slotId)).toBe(true);
    expect(await manager.closeSlot(slotB.slotId)).toBe(true);

    expect(fs.existsSync(pathA)).toBe(false);
    expect(fs.existsSync(pathB)).toBe(false);
    expect(manager.listSlots()).toEqual([]);
  });

  it('prevents TOCTOU maxSlots overflow under concurrent createSlot() calls', async () => {
    const repoDir = path.join(tmpRoot, 'toctou-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    const smallMgr = new SessionSlotManager({ maxSlots: 2, worktreeBaseDir });
    const results = await Promise.allSettled([
      smallMgr.createSlot({ cwd: repoDir, isolatedWorktree: true }),
      smallMgr.createSlot({ cwd: repoDir, isolatedWorktree: true }),
      smallMgr.createSlot({ cwd: repoDir, isolatedWorktree: true }),
      smallMgr.createSlot({ cwd: repoDir, isolatedWorktree: true }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled.length).toBe(2);
    expect(rejected.length).toBe(2);
    expect(smallMgr.listSlots().length).toBe(2);

    await smallMgr.cleanupAllOrphans();
    expect(smallMgr.listSlots()).toEqual([]);
  });

  it('waits for in-flight execution to settle in closeSlot() before removing the worktree', async () => {
    const repoDir = path.join(tmpRoot, 'close-wait-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    const slot = await manager.createSlot({
      label: 'InFlight',
      cwd: repoDir,
      isolatedWorktree: true,
    });
    const wtPath = slot.worktreePath!;
    expect(fs.existsSync(wtPath)).toBe(true);

    const abortReceived = createDeferred();
    const allowExit = createDeferred();
    let worktreeExistedAtCleanupEnd = false;

    manager.runSlot(slot.slotId, 'long work', async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            abortReceived.resolve();
            void allowExit.promise.then(() => {
              worktreeExistedAtCleanupEnd = fs.existsSync(wtPath);
              resolve();
            });
          },
          { once: true },
        );
      });
    });

    const closePromise = manager.closeSlot(slot.slotId);
    await abortReceived.promise;

    // While the executor is still finishing its abort cleanup, the worktree must still exist
    expect(fs.existsSync(wtPath)).toBe(true);

    allowExit.resolve();
    expect(await closePromise).toBe(true);
    expect(worktreeExistedAtCleanupEnd).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });

  it('applies an isolated worktree diff cleanly back to the base repository via applySlotDiff()', async () => {
    const repoDir = path.join(tmpRoot, 'apply-diff-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    const slot = await manager.createSlot({
      label: 'PatchWorker',
      cwd: repoDir,
      isolatedWorktree: true,
    });
    expect(slot.isolatedWorktree).toBe(true);
    expect(slot.worktreePath).toBeTruthy();

    // Clean worktree has no diff to apply
    const emptyRes = await manager.applySlotDiff(slot.slotId);
    expect(emptyRes.success).toBe(false);
    expect(emptyRes.error).toMatch(/No diff to apply/i);

    // Edit file inside the isolated worktree
    const run = manager.runSlot(slot.slotId, 'update shared.txt', async ({ slot: s }) => {
      fs.writeFileSync(
        path.join(s.cwd, 'shared.txt'),
        'line 1\napplied from isolated slot\n',
        'utf-8',
      );
    });
    await run.done;

    // Base repo still untouched before applySlotDiff
    expect(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf-8')).toBe(
      'line 1\nbase content\n',
    );

    const applyRes = await manager.applySlotDiff(slot.slotId);
    expect(applyRes.success).toBe(true);
    expect(applyRes.appliedBytes).toBeGreaterThan(0);

    // Base repo now contains the worktree edit
    expect(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf-8')).toBe(
      'line 1\napplied from isolated slot\n',
    );

    await manager.closeSlot(slot.slotId);
  });

  it('rejects applySlotDiff() for missing, non-isolated, or currently running slots', async () => {
    const missing = await manager.applySlotDiff('slot-does-not-exist');
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/not found/i);

    const plainDir = path.join(tmpRoot, 'plain-no-wt');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainSlot = await manager.createSlot({ cwd: plainDir, isolatedWorktree: false });
    const nonIsolated = await manager.applySlotDiff(plainSlot.slotId);
    expect(nonIsolated.success).toBe(false);
    expect(nonIsolated.error).toMatch(/not an isolated worktree/i);

    const repoDir = path.join(tmpRoot, 'running-apply-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);
    const wtSlot = await manager.createSlot({ cwd: repoDir, isolatedWorktree: true });

    const gate = createDeferred();
    const run = manager.runSlot(wtSlot.slotId, 'busy', async () => {
      await gate.promise;
    });

    const whileRunning = await manager.applySlotDiff(wtSlot.slotId);
    expect(whileRunning.success).toBe(false);
    expect(whileRunning.error).toMatch(/running/i);

    gate.resolve();
    await run.done;
    await manager.closeSlot(wtSlot.slotId);
  });

  it('persists ownedWorktrees across restarts and cleans up only recorded worktrees', async () => {
    const repoDir = path.join(tmpRoot, 'crash-recovery-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initTempGitRepo(repoDir);

    const crashedMgr = new SessionSlotManager({ maxSlots: 2, worktreeBaseDir });
    const slot = await crashedMgr.createSlot({ cwd: repoDir, isolatedWorktree: true });
    const ownedPath = slot.worktreePath!;
    expect(fs.existsSync(ownedPath)).toBe(true);

    // Create an unowned directory with a matching `slot-*` prefix to prove we do NOT do an unrestricted scan
    const unownedDir = path.join(worktreeBaseDir, 'slot-foreign-unowned');
    fs.mkdirSync(unownedDir, { recursive: true });

    // Simulate app restart without calling cleanupAllOrphans() on crashedMgr
    const restartedMgr = new SessionSlotManager({ maxSlots: 2, worktreeBaseDir });
    await restartedMgr.cleanupAllOrphans({ timeoutMs: 5000 });

    expect(fs.existsSync(ownedPath)).toBe(false);
    expect(fs.existsSync(unownedDir)).toBe(true);
    fs.rmSync(unownedDir, { recursive: true, force: true });
  });

  it('recycles closed slot numbers to the lowest available slot number (1..maxSlots)', async () => {
    const s1 = await manager.createSlot({ cwd: tmpRoot });
    expect(s1.label).toBe('Slot 1');

    // Closing Slot 1 and creating another slot should reuse Slot 1 (not Slot 2)
    await manager.closeSlot(s1.slotId);
    const s1Again = await manager.createSlot({ cwd: tmpRoot });
    expect(s1Again.label).toBe('Slot 1');

    // Open Slot 2 and Slot 3, close Slot 2, next slot should reuse Slot 2
    const s2 = await manager.createSlot({ cwd: tmpRoot });
    const s3 = await manager.createSlot({ cwd: tmpRoot });
    expect(s2.label).toBe('Slot 2');
    expect(s3.label).toBe('Slot 3');

    await manager.closeSlot(s2.slotId);
    const s2Again = await manager.createSlot({ cwd: tmpRoot });
    expect(s2Again.label).toBe('Slot 2');
  });
});

