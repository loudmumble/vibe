import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { subagentStore } from './subagent-store';

describe('subagent-store', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-subagents-'));
    subagentStore.setBaseDirForTests(tmpDir);
  });

  afterEach(() => {
    subagentStore.setBaseDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists, appends, completes, lists, and deletes sub-agent runs', () => {
    const rec = subagentStore.createRun({
      parentSessionId: 'parent-1',
      agentId: 'metis',
      task: 'Implement helper',
      cwd: '/repo',
    });
    expect(rec.status).toBe('running');
    expect(rec.messages).toHaveLength(1);

    subagentStore.appendMessage(rec.id, {
      role: 'assistant',
      content: 'Working on it...',
      timestamp: Date.now(),
    });
    subagentStore.completeRun(rec.id, 'Finished helper');

    const loaded = subagentStore.getRun(rec.id);
    expect(loaded?.status).toBe('completed');
    expect(loaded?.summary).toBe('Finished helper');
    expect(loaded?.messages).toHaveLength(2);

    const listed = subagentStore.listRuns('parent-1');
    expect(listed.map((r) => r.id)).toContain(rec.id);
    expect(subagentStore.listRuns('other-parent')).toHaveLength(0);

    expect(subagentStore.deleteRun(rec.id)).toBe(true);
    expect(subagentStore.getRun(rec.id)).toBeNull();
  });

  it('sweeps stale running sub-agent runs to interrupted on startup', () => {
    const stale = subagentStore.createRun({
      parentSessionId: 'parent-crash',
      agentId: 'explore',
      task: 'Scan codebase',
      cwd: '/repo',
    });
    const done = subagentStore.createRun({
      parentSessionId: 'parent-crash',
      agentId: 'oracle',
      task: 'Advise',
      cwd: '/repo',
    });
    subagentStore.completeRun(done.id, 'Done');

    const swept = subagentStore.sweepStaleRunning();
    expect(swept).toBe(1);
    expect(subagentStore.getRun(stale.id)?.status).toBe('interrupted');
    expect(subagentStore.getRun(done.id)?.status).toBe('completed');
  });
});
