import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractMetric, stripAnsi, runEval, normalizeRunnerEvalResult, AutoResearchEngine } from './autoresearch-engine';
import { permissionStore } from './permission-store';
import { toolRunnerClient } from './tool-runner-client';
import * as executionBackend from '../sandbox/execution-backend';
import { AgentLoop } from './agent-loop';

describe('AutoResearchEngine helpers (D-55)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibe-ar-'));
    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('off');
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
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

  it('runEval enforces bashTool command safeguards on local route when Tool Runner is off', async () => {
    await expect(runEval('gh release list', tmpDir, 5_000)).rejects.toThrow(/blocked/i);
  });

  it('AutoResearchEngine isolates logs under HOME, stops on baseline failure, and prevents concurrent startup overlap', async () => {
    const repoDir = join(tmpDir, 'repo');
    const fakeHome = join(tmpDir, 'home');
    execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'train.py'), 'print("no metric")\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const origHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      // 1. Concurrent start() calls while first start awaits Tool Runner route must reject the second synchronously
      let releaseRoute!: (v: false) => void;
      vi.spyOn(toolRunnerClient, 'route').mockImplementationOnce(
        () => new Promise<false>((resolve) => { releaseRoute = resolve; }),
      );
      const engine = new AutoResearchEngine();
      const baseConfig = {
        workspacePath: repoDir,
        targetFiles: ['train.py'],
        evalCommand: 'echo "no numeric output here"',
        metricName: 'val_loss',
        metricDirection: 'lower' as const,
        programMd: '# Goal',
        maxIterations: 2,
        timeLimitPerEvalMs: 10_000,
        agentId: 'build',
      };
      const proposalSpy = vi.spyOn(AgentLoop.prototype, 'run');
      const phases: string[] = [];
      let startedId = '';

      const firstRun = engine.start(
        baseConfig,
        {} as never,
        (p) => phases.push(p.phase),
        (id) => { startedId = id; },
      );

      // Second call overlaps while first is awaiting route(): must reject immediately
      await expect(engine.start(baseConfig, {} as never, () => {})).rejects.toThrow('already running');

      releaseRoute(false);
      await firstRun;

      expect(startedId).toMatch(/^ar_/);
      expect(proposalSpy).not.toHaveBeenCalled();
      expect(engine.getState().status).toBe('error');
      expect(engine.getState().lastError).toContain('Baseline evaluation failed');
      expect(phases).toContain('error');
      // Logs were written inside fakeHome (not real HOME) and worktree was cleaned up
      expect(existsSync(join(fakeHome, '.vibe', 'autoresearch'))).toBe(true);
      expect(existsSync(join(repoDir, '.git', 'vibe-autoresearch', startedId))).toBe(false);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    }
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
