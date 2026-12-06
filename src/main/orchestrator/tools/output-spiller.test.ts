import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupSessionSpills, maybeSpillToolOutput } from './output-spiller';

describe('output-spiller (large tool output disk spilling)', () => {
  const tmpRoots: string[] = [];

  function makeBaseDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-spill-test-'));
    tmpRoots.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tmpRoots.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('leaves outputs at or below threshold untouched', () => {
    const baseDir = makeBaseDir();
    const small = 'hello world\n'.repeat(10);
    const res = maybeSpillToolOutput(small, { sessionId: 'sess-1', callId: 'c1', baseDir });
    expect(res.spilled).toBe(false);
    expect(res.output).toBe(small);
    expect(res.spillPath).toBeUndefined();
  });

  it('spills oversized outputs (>30KB) to disk with head/tail preview and cleans up', () => {
    const baseDir = makeBaseDir();
    const huge = 'HEADER_LINE\n' + 'x'.repeat(35_000) + '\nFOOTER_LINE';
    const res = maybeSpillToolOutput(huge, {
      sessionId: 'sess/unsafe..id',
      callId: 'call-99',
      toolName: 'bash',
      baseDir,
    });

    expect(res.spilled).toBe(true);
    expect(res.spillPath).toBeDefined();
    expect(fs.existsSync(res.spillPath!)).toBe(true);
    expect(fs.readFileSync(res.spillPath!, 'utf-8')).toBe(huge);
    expect(res.output).toContain('HEADER_LINE');
    expect(res.output).toContain('FOOTER_LINE');
    expect(res.output).toContain(res.spillPath!);
    expect(res.output.length).toBeLessThan(huge.length);

    cleanupSessionSpills('sess/unsafe..id', baseDir);
    expect(fs.existsSync(res.spillPath!)).toBe(false);
  });
});
