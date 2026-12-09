import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import type { BrowserWindow } from 'electron';

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { write: (s: string) => void };
  killed: boolean;
  exitCode: number | null;
  kill: () => void;
  respondInit?: (fail?: boolean) => void;
}

const spawnedChildren: FakeChild[] = [];
let autoInitMode: 'succeed' | 'fail' | 'manual' = 'succeed';

function frameJson(obj: unknown): Buffer {
  const body = JSON.stringify(obj);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, 'utf-8');
}

vi.mock('child_process', () => ({
  execFileSync: vi.fn((cmd: string) => {
    if (cmd === 'sh') return '';
    if (cmd === 'git') return '/tmp/lsp-repo';
    return '';
  }),
  spawn: vi.fn(() => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.exitCode = null;
    child.kill = () => { child.killed = true; };
    child.stdin = {
      write: (raw: string) => {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const msg = JSON.parse(raw.slice(idx + 4)) as { id?: number; method?: string };
        if (msg.method === 'initialize' && msg.id !== undefined) {
          const id = msg.id;
          child.respondInit = (fail = false) => {
            if (fail) {
              child.stdout.emit('data', frameJson({ jsonrpc: '2.0', id, error: { code: -32603, message: 'init boom' } }));
            } else {
              child.stdout.emit('data', frameJson({ jsonrpc: '2.0', id, result: { capabilities: {} } }));
            }
          };
          if (autoInitMode === 'succeed') {
            setTimeout(() => child.respondInit?.(false), 5);
          } else if (autoInitMode === 'fail') {
            setTimeout(() => child.respondInit?.(true), 5);
          }
        }
      },
    };
    spawnedChildren.push(child);
    return child;
  }),
}));

import { LspManager } from './lsp-manager';

describe('LspManager lifecycle hardening (D-38)', () => {
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: vi.fn() },
  } as unknown as BrowserWindow;

  beforeEach(() => {
    spawnedChildren.length = 0;
    autoInitMode = 'succeed';
  });

  it('evicts exited servers from the map and respawns on next ensure()', async () => {
    const mgr = new LspManager();
    mgr.setWindow(fakeWindow);

    expect(await mgr.ensure('typescript', '/tmp/lsp-repo/a.ts')).toBe(true);
    expect(spawnedChildren).toHaveLength(1);
    expect(mgr.get('typescript', '/tmp/lsp-repo/a.ts')).toBeDefined();

    // Simulate server crash/exit
    spawnedChildren[0].exitCode = 1;
    spawnedChildren[0].emit('exit', 1);

    expect(mgr.get('typescript', '/tmp/lsp-repo/a.ts')).toBeUndefined();

    // Next ensure() must spawn a fresh server
    expect(await mgr.ensure('typescript', '/tmp/lsp-repo/a.ts')).toBe(true);
    expect(spawnedChildren).toHaveLength(2);
    mgr.disposeAll();
  });

  it('disposes the child process when initialize() fails', async () => {
    autoInitMode = 'fail';
    const mgr = new LspManager();
    mgr.setWindow(fakeWindow);

    expect(await mgr.ensure('typescript', '/tmp/lsp-repo/b.ts')).toBe(false);
    expect(spawnedChildren).toHaveLength(1);
    expect(spawnedChildren[0].killed).toBe(true);
    expect(mgr.get('typescript', '/tmp/lsp-repo/b.ts')).toBeUndefined();
  });

  it('deduplicates concurrent in-flight ensure() calls for the same (language, root)', async () => {
    autoInitMode = 'manual';
    const mgr = new LspManager();
    mgr.setWindow(fakeWindow);

    const p1 = mgr.ensure('typescript', '/tmp/lsp-repo/file1.ts');
    const p2 = mgr.ensure('typescript', '/tmp/lsp-repo/file2.ts');

    // Only one child should have been spawned
    expect(spawnedChildren).toHaveLength(1);
    spawnedChildren[0].respondInit?.(false);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(spawnedChildren).toHaveLength(1);
    mgr.disposeAll();
  });
});
