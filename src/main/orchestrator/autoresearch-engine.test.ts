import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractMetric, stripAnsi, runEval } from './autoresearch-engine';

describe('AutoResearchEngine helpers (D-55)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibe-ar-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('strips ANSI escape codes and honors explicit metricName in extractMetric', () => {
    const ansiOut = '\x1b[32mEpoch 10/10\x1b[0m\n\x1b[1;34mval_bpb:\x1b[0m \x1b[33m1.1425\x1b[0m\n\x1b[32mDone in 42s\x1b[0m\n';
    expect(stripAnsi(ansiOut)).toContain('val_bpb: 1.1425');
    // Without metricName it would see 42 from "Done in 42s"; with metricName it picks 1.1425!
    expect(extractMetric(ansiOut, 'val_bpb')).toBeCloseTo(1.1425, 5);
    expect(extractMetric('\x1b[31m0.875\x1b[0m')).toBeCloseTo(0.875, 5);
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
