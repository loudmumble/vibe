import { describe, expect, it } from 'vitest';
import { formatParallelEvalMarkdown, runParallelSessionsEval } from './parallel-sessions-eval';

describe('Vibe Parallel Multi-Session End-to-End Eval Suite', () => {
  it('passes all 4 real-world concurrency, worktree isolation, local-GPU VRAM safety, and abort isolation checks', async () => {
    const scorecard = await runParallelSessionsEval();

    expect(scorecard.totalChecks).toBe(4);
    expect(scorecard.passedChecks).toBe(4);
    for (const check of scorecard.checks) {
      expect(check.passed, `${check.id}: ${check.notes}`).toBe(true);
    }

    const md = formatParallelEvalMarkdown(scorecard);
    expect(md).toContain('# Vibe Parallel Multi-Session Eval Scorecard');
    expect(md).toContain('wall-clock-concurrency-speedup');
    expect(md).toContain('zero-clobber-worktree-isolation');
    expect(md).toContain('local-gpu-vram-safety');
    expect(md).toContain('per-slot-fault-and-abort-isolation');
  });
});
