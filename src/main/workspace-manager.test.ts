import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkspaceManager } from './workspace-manager';

const createdDirs: string[] = [];

function mkDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ws-'));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length) {
    const d = createdDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('WorkspaceManager', () => {
  it('switches cwd, notifies subscribers, and tracks recent workspaces', async () => {
    const dirA = mkDir();
    const dirB = mkDir();
    const wm = new WorkspaceManager(dirA);

    const seen: Array<{ cwd: string; prev: string | null }> = [];
    const unsub = wm.onDidChangeCwd((e) => {
      seen.push({ cwd: e.cwd, prev: e.previousCwd });
    });

    const res = await wm.setCwd(dirB);
    expect(res).toEqual({ success: true, cwd: path.resolve(dirB), changed: true });
    expect(wm.getCwd()).toBe(path.resolve(dirB));
    expect(seen).toEqual([{ cwd: path.resolve(dirB), prev: path.resolve(dirA) }]);
    expect(wm.getRecentWorkspaces().slice(0, 2)).toEqual([path.resolve(dirB), path.resolve(dirA)]);

    // No-op when switching to same directory
    const noop = await wm.setCwd(dirB);
    expect(noop.changed).toBe(false);
    expect(seen).toHaveLength(1);

    unsub();
    await wm.setCwd(dirA);
    expect(seen).toHaveLength(1);
  });

  it('rejects non-existent paths and files', async () => {
    const dirA = mkDir();
    const filePath = path.join(dirA, 'file.txt');
    fs.writeFileSync(filePath, 'hello');
    const wm = new WorkspaceManager(dirA);

    const missing = await wm.setCwd(path.join(dirA, 'does-not-exist'));
    expect(missing.success).toBe(false);
    expect(wm.getCwd()).toBe(path.resolve(dirA));

    const notDir = await wm.setCwd(filePath);
    expect(notDir.success).toBe(false);
    expect(wm.getCwd()).toBe(path.resolve(dirA));
  });

  it('isolates listener errors so subsequent listeners still run', async () => {
    const dirA = mkDir();
    const dirB = mkDir();
    const wm = new WorkspaceManager(dirA);

    const second = vi.fn();
    wm.onDidChangeCwd(() => { throw new Error('boom'); });
    wm.onDidChangeCwd(second);

    const res = await wm.setCwd(dirB);
    expect(res.success).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
