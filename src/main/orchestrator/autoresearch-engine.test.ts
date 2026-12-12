import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractMetric, stripAnsi, runEval, normalizeRunnerEvalResult, AutoResearchEngine } from './autoresearch-engine';
import { AgentLoop } from './agent-loop';

describe('AutoResearchEngine helpers (D-55)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibe-ar-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('strips ANSI escape codes and honors explicit metricName in extractMetric', () => {
    const ansiOut = '\x1b[32mEpoch 10/10\x1b[0m\n\x1b[1;34mval_bpb:\x1b[0m \x1b[33m1.1425\x1b[0m\n\x1b[32mDone in 42s\x1b[0m\n';
    expect(stripAnsi(ansiOut)).toContain('val_bpb: 1.1425');
    // Without metricName it would see 42 from "Done in 42s"; with metricName it picks 1.1425!
    expect(extractMetric(ansiOut, 'val_bpb')).toBeCloseTo(1.1425, 5);
    expect(extractMetric('\x1b[31m0.875\x1b[0m')).toBeCloseTo(0.875, 5);
  });

  it('normalizeRunnerEvalResult excludes synthetic errors/refusals from metric parsing while preserving failing-command metrics', () => {
    // Runner refusal (no exitCode): surfaces runnerError instead of feeding refusal text into extractMetric
    const refused = normalizeRunnerEvalResult(
      { success: false, output: 'Not run: the "vibe-agent" service account has no access to /tmp/x (code 403).' },
      false,
    );
    expect(refused.runnerError).toContain('vibe-agent');
    expect(refused.output).toBe('');

    // Failing command with NO stdout/stderr: synthetic "Command failed with exit code 1" must NOT parse as metric 1
    const silentFail = normalizeRunnerEvalResult(
      { success: false, output: 'Command failed with exit code 1', metadata: { exitCode: 1 } },
      false,
    );
    expect(silentFail.runnerError).toBeUndefined();
    expect(silentFail.output).toBe('');
    expect(extractMetric(silentFail.output, 'loss')).toBeNull();

    // Failing command that printed a metric on stdout: metric IS preserved (matches direct child-process path)
    const metricFail = normalizeRunnerEvalResult(
      { success: false, output: 'STDOUT:\nloss: 0.42\nSTDERR:\nwarning: non-zero exit', metadata: { exitCode: 2 } },
      false,
    );
    expect(metricFail.runnerError).toBeUndefined();
    expect(extractMetric(metricFail.output, 'loss')).toBeCloseTo(0.42, 5);

    // Timeout metadata is preserved cleanly
    const timedOut = normalizeRunnerEvalResult(
      { success: false, output: 'Command timed out after 5000ms.\n\nPartial stdout:\nloss: 0.9\n\nPartial stderr:\n', metadata: { exitCode: -1, timedOut: true } },
      false,
    );
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.runnerError).toBeUndefined();
  });

  it('AutoResearchEngine stops before proposal loop with error state when baseline metric cannot be parsed', async () => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    writeFileSync(join(tmpDir, 'train.py'), 'print("no metric")\n');
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    const proposalSpy = vi.spyOn(AgentLoop.prototype, 'run');
    const engine = new AutoResearchEngine();
    const phases: string[] = [];
    let startedId = '';

    await engine.start(
      {
        workspacePath: tmpDir,
        targetFiles: ['train.py'],
        evalCommand: 'echo "no numeric output here"',
        metricName: 'val_loss',
        metricDirection: 'lower',
        programMd: '# Goal',
        maxIterations: 2,
        timeLimitPerEvalMs: 10_000,
        agentId: 'build',
      },
      {} as never,
      (p) => phases.push(p.phase),
      (id) => { startedId = id; },
    );

    expect(startedId).toMatch(/^ar_/);
    expect(proposalSpy).not.toHaveBeenCalled();
    expect(engine.getState().status).toBe('error');
    expect(engine.getState().lastError).toContain('Baseline evaluation failed');
    expect(phases).toContain('error');
    // Worktree is cleaned up after error
    expect(existsSync(join(tmpDir, '.git', 'vibe-autoresearch', startedId))).toBe(false);
  });

  it('spawns eval in its own process group and kills grandchild processes cleanly on abort', async () => {
    const pidFile = join(tmpDir, 'child.pid');
    const ac = new AbortController();
    const cmd = `node -e "const fs=require('fs'); fs.writeFileSync('${pidFile}', String(process.pid)); setInterval(()=>{},1000)"`;

    const evalPromise = runEval(cmd, tmpDir, 15_000, ac.signal);

    // Wait for grandchild node process to write its PID
    let childPid = 0;
    for (let i = 0; i < 60; i++) {
      if (existsSync(pidFile)) {
        childPid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
        if (childPid > 0) break;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    expect(childPid).toBeGreaterThan(0);

    ac.abort();
    const result = await evalPromise;
    expect(result.aborted).toBe(true);

    // Verify grandchild process is no longer alive (killed via process group)
    let alive = true;
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise(r => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });
});
