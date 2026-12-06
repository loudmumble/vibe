import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileStateTracker } from './file-state-tracker';

describe('FileStateTracker (mtime staleness guard)', () => {
  const tmpDirs: string[] = [];

  function makeTmpFile(content: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-fst-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'sample.ts');
    fs.writeFileSync(file, content, 'utf-8');
    return file;
  }

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('allows writes to untracked files and unmodified tracked files', () => {
    const tracker = new FileStateTracker();
    const file = makeTmpFile('const x = 1;\n');

    expect(tracker.checkFileStaleness('s1', file)).toEqual({ stale: false });

    tracker.recordFileState('s1', file);
    expect(tracker.checkFileStaleness('s1', file)).toEqual({ stale: false });
  });

  it('flags external modifications after read_file', () => {
    const tracker = new FileStateTracker();
    const file = makeTmpFile('const x = 1;\n');

    tracker.recordFileState('s1', file);

    // Simulate an external edit changing size + mtime
    fs.writeFileSync(file, 'const x = 2; // externally edited\n', 'utf-8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);

    const check = tracker.checkFileStaleness('s1', file);
    expect(check.stale).toBe(true);
    expect(check.reason).toContain('modified externally');
  });

  it('clears staleness once the file is re-read or session is cleared', () => {
    const tracker = new FileStateTracker();
    const file = makeTmpFile('v1');
    tracker.recordFileState('s1', file);
    fs.writeFileSync(file, 'v2-longer', 'utf-8');

    expect(tracker.checkFileStaleness('s1', file).stale).toBe(true);

    // Re-reading updates tracked state
    tracker.recordFileState('s1', file);
    expect(tracker.checkFileStaleness('s1', file).stale).toBe(false);

    // Clearing session removes tracking
    tracker.clearSession('s1');
    fs.writeFileSync(file, 'v3-even-longer', 'utf-8');
    expect(tracker.checkFileStaleness('s1', file).stale).toBe(false);
  });
});
