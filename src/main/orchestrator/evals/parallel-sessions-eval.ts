/**
 * parallel-sessions-eval.ts — End-to-End Concurrency, Worktree Isolation &
 * Local-GPU VRAM Safety Eval Suite for Vibe's Parallel Multi-Session system.
 *
 * Zero Electron imports — runs in Vitest CI and via `npm run eval:parallel`.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { LocalInferenceScheduler } from '../local-inference-scheduler';
import { SessionSlotManager } from '../session-slot-manager';

const execFileAsync = promisify(execFile);

export interface ParallelEvalCheckResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  metrics: Record<string, number | string | boolean>;
  notes: string;
}

export interface ParallelEvalScorecard {
  timestamp: string;
  totalChecks: number;
  passedChecks: number;
  totalDurationMs: number;
  checks: ParallelEvalCheckResult[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function initTempGitRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-parallel-eval-repo-'));
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'eval@vibe.local'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Vibe Eval'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'shared.ts'), 'export const VERSION = "base";\n', 'utf-8');
  await execFileAsync('git', ['add', '-A'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

export async function runParallelSessionsEval(): Promise<ParallelEvalScorecard> {
  const suiteStart = Date.now();
  const checks: ParallelEvalCheckResult[] = [];

  // ── 1. Wall-Clock Concurrency Speedup ─────────────────────────────────────
  {
    const start = Date.now();
    const mgr = new SessionSlotManager({ maxSlots: 4 });
    const stepMs = 60;
    const slots = await Promise.all([
      mgr.createSlot({ label: 'Slot A', cwd: os.tmpdir(), isolatedWorktree: false }),
      mgr.createSlot({ label: 'Slot B', cwd: os.tmpdir(), isolatedWorktree: false }),
      mgr.createSlot({ label: 'Slot C', cwd: os.tmpdir(), isolatedWorktree: false }),
    ]);

    const runs = await Promise.all(
      slots.map((s, idx) =>
        mgr.runSlot(s.slotId, `task-${idx}`, async ({ emit }) => {
          await sleep(stepMs);
          emit({ type: 'text', delta: `done-${idx}` });
        }),
      ),
    );
    await Promise.all(runs.map((r) => r.done));
    const wallMs = Date.now() - start;
    const sequentialSumMs = stepMs * slots.length;
    const allCompleted = slots.every((s) => mgr.getSlot(s.slotId)?.status === 'completed');
    const speedup = Number((sequentialSumMs / Math.max(1, wallMs)).toFixed(2));
    const passed = allCompleted && wallMs < sequentialSumMs * 0.85;

    for (const s of slots) await mgr.closeSlot(s.slotId);

    checks.push({
      id: 'wall-clock-concurrency-speedup',
      title: '3 concurrent session slots achieve real wall-clock speedup',
      passed,
      durationMs: wallMs,
      metrics: { wallMs, sequentialSumMs, speedupX: speedup, allCompleted },
      notes: passed
        ? `3×${stepMs}ms slots finished in ${wallMs}ms (${speedup}x speedup)`
        : `Expected wallMs < ${Math.round(sequentialSumMs * 0.85)}ms, got ${wallMs}ms (allCompleted=${allCompleted})`,
    });
  }

  // ── 2. Zero File-Clobber Git Worktree Isolation ───────────────────────────
  {
    const start = Date.now();
    const repoDir = await initTempGitRepo();
    const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-parallel-eval-wt-'));
    try {
      const mgr = new SessionSlotManager({ maxSlots: 4, worktreeBaseDir: wtBase });
      const slot1 = await mgr.createSlot({ label: 'WT-1', cwd: repoDir, isolatedWorktree: true });
      const slot2 = await mgr.createSlot({ label: 'WT-2', cwd: repoDir, isolatedWorktree: true });

      const r1 = await mgr.runSlot(slot1.slotId, 'edit-1', async ({ slot }) => {
        fs.writeFileSync(path.join(slot.cwd, 'shared.ts'), 'export const VERSION = "slot-1";\n', 'utf-8');
        await sleep(25);
      });
      const r2 = await mgr.runSlot(slot2.slotId, 'edit-2', async ({ slot }) => {
        fs.writeFileSync(path.join(slot.cwd, 'shared.ts'), 'export const VERSION = "slot-2";\n', 'utf-8');
        await sleep(25);
      });
      await Promise.all([r1.done, r2.done]);

      const d1 = await mgr.getSlotDiff(slot1.slotId);
      const d2 = await mgr.getSlotDiff(slot2.slotId);
      const baseContent = fs.readFileSync(path.join(repoDir, 'shared.ts'), 'utf-8');

      const wt1Path = slot1.worktreePath;
      const wt2Path = slot2.worktreePath;
      await mgr.closeSlot(slot1.slotId);
      await mgr.closeSlot(slot2.slotId);
      const cleanedUp = Boolean(wt1Path && wt2Path && !fs.existsSync(wt1Path) && !fs.existsSync(wt2Path));

      const passed =
        slot1.isolatedWorktree &&
        slot2.isolatedWorktree &&
        d1.success &&
        d2.success &&
        d1.diff.includes('slot-1') &&
        !d1.diff.includes('slot-2') &&
        d2.diff.includes('slot-2') &&
        !d2.diff.includes('slot-1') &&
        baseContent.includes('"base"') &&
        cleanedUp;

      checks.push({
        id: 'zero-clobber-worktree-isolation',
        title: '2 isolated git worktree slots edit the same file with zero clobbering',
        passed,
        durationMs: Date.now() - start,
        metrics: {
          worktree1Isolated: slot1.isolatedWorktree,
          worktree2Isolated: slot2.isolatedWorktree,
          baseUntouched: baseContent.includes('"base"'),
          cleanedUp,
        },
        notes: passed
          ? 'Both worktrees produced independent diffs, base repo untouched, worktrees cleaned up'
          : 'Worktree isolation or cleanup invariant failed',
      });
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(wtBase, { recursive: true, force: true });
    }
  }

  // ── 3. Local-GPU VRAM-Safety Scheduling & Tool Overlap ────────────────────
  {
    const start = Date.now();
    const scheduler = new LocalInferenceScheduler();

    // Part A: singleGpuParallelEnabled = false -> maxConcurrentInference === 1, tools overlap >= 2
    let activeInfA = 0;
    let maxInfA = 0;
    let activeToolsA = 0;
    let maxToolsA = 0;

    await Promise.all(
      ['s1', 's2', 's3'].map(async (slotId) => {
        const permit = await scheduler.acquire({
          slotId,
          provider: 'ollama',
          model: 'qwen2.5-coder:32b',
          singleGpuParallelEnabled: false,
          maxLoadedModels: 1,
        });
        activeInfA++;
        maxInfA = Math.max(maxInfA, activeInfA);
        await sleep(20);
        activeInfA--;
        permit.release();

        // Tool execution runs OUTSIDE the GPU permit and overlaps across slots
        activeToolsA++;
        maxToolsA = Math.max(maxToolsA, activeToolsA);
        await sleep(50);
        activeToolsA--;
      }),
    );

    // Part B: singleGpuParallelEnabled = true (same model) -> continuous batching concurrency >= 2
    let activeInfB = 0;
    let maxInfB = 0;
    await Promise.all(
      ['b1', 'b2', 'b3'].map(async (slotId) => {
        const permit = await scheduler.acquire({
          slotId,
          provider: 'ollama',
          model: 'qwen2.5-coder:32b',
          singleGpuParallelEnabled: true,
          maxLocalParallelSlots: 3,
          maxLoadedModels: 1,
        });
        activeInfB++;
        maxInfB = Math.max(maxInfB, activeInfB);
        await sleep(30);
        activeInfB--;
        permit.release();
      }),
    );

    const passed = maxInfA === 1 && maxToolsA >= 2 && maxInfB >= 2 && scheduler.getStatus().activeCount === 0;
    checks.push({
      id: 'local-gpu-vram-safety',
      title: 'Local-GPU scheduler prevents VRAM thrashing while overlapping tools & supporting continuous batching',
      passed,
      durationMs: Date.now() - start,
      metrics: {
        singleGpuMaxInference: maxInfA,
        singleGpuMaxToolOverlap: maxToolsA,
        continuousBatchMaxInference: maxInfB,
      },
      notes: passed
        ? `Single-GPU serialized inference (max=${maxInfA}) with parallel tools (max=${maxToolsA}); continuous batching reached ${maxInfB} concurrent`
        : `Unexpected concurrency: maxInfA=${maxInfA}, maxToolsA=${maxToolsA}, maxInfB=${maxInfB}`,
    });
  }

  // ── 4. Per-Slot Fault & Abort Isolation ───────────────────────────────────
  {
    const start = Date.now();
    const mgr = new SessionSlotManager({ maxSlots: 4 });
    const [s1, s2, s3] = await Promise.all([
      mgr.createSlot({ label: 'Iso-1', cwd: os.tmpdir(), isolatedWorktree: false }),
      mgr.createSlot({ label: 'Iso-2', cwd: os.tmpdir(), isolatedWorktree: false }),
      mgr.createSlot({ label: 'Iso-3', cwd: os.tmpdir(), isolatedWorktree: false }),
    ]);

    const r1 = await mgr.runSlot(s1.slotId, 'ok-1', async ({ emit }) => {
      await sleep(50);
      emit({ type: 'text', delta: 'slot-1-ok' });
    });
    const r2 = await mgr.runSlot(s2.slotId, 'abort-2', async ({ signal }) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('Aborted'));
        });
      });
    });
    const r3 = await mgr.runSlot(s3.slotId, 'ok-3', async ({ emit }) => {
      await sleep(50);
      emit({ type: 'text', delta: 'slot-3-ok' });
    });

    await sleep(10);
    const aborted2 = mgr.abortSlot(s2.slotId);
    await Promise.all([r1.done, r2.done, r3.done]);

    const v1 = mgr.getSlot(s1.slotId);
    const v2 = mgr.getSlot(s2.slotId);
    const v3 = mgr.getSlot(s3.slotId);

    const passed =
      aborted2 &&
      v1?.status === 'completed' &&
      v1.outputPreview.includes('slot-1-ok') &&
      v2?.status === 'aborted' &&
      v3?.status === 'completed' &&
      v3.outputPreview.includes('slot-3-ok');

    await mgr.closeSlot(s1.slotId);
    await mgr.closeSlot(s2.slotId);
    await mgr.closeSlot(s3.slotId);

    checks.push({
      id: 'per-slot-fault-and-abort-isolation',
      title: 'Aborting 1 slot leaves sibling parallel slots completely unaffected',
      passed,
      durationMs: Date.now() - start,
      metrics: {
        slot1Status: v1?.status ?? 'missing',
        slot2Status: v2?.status ?? 'missing',
        slot3Status: v3?.status ?? 'missing',
      },
      notes: passed
        ? 'Slot 2 cleanly aborted while Slots 1 and 3 completed with intact outputs'
        : `Unexpected statuses: s1=${v1?.status}, s2=${v2?.status}, s3=${v3?.status}`,
    });
  }

  return {
    timestamp: new Date().toISOString(),
    totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.passed).length,
    totalDurationMs: Date.now() - suiteStart,
    checks,
  };
}

export function formatParallelEvalMarkdown(scorecard: ParallelEvalScorecard): string {
  const lines = [
    '# Vibe Parallel Multi-Session Eval Scorecard',
    '',
    `- **Passed:** ${scorecard.passedChecks}/${scorecard.totalChecks}`,
    `- **Total Duration:** ${scorecard.totalDurationMs}ms`,
    '',
    '| Check | Result | Duration | Notes |',
    '| :--- | :--- | :--- | :--- |',
    ...scorecard.checks.map(
      (c) => `| \`${c.id}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${c.durationMs}ms | ${c.notes} |`,
    ),
  ];
  return lines.join('\n');
}
