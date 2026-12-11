import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BrowserWindow } from 'electron';

interface FakePty {
  pid: number;
  dataCb?: (d: string) => void;
  exitCb?: (e: { exitCode: number }) => void;
  killed: boolean;
  written: string[];
  onData: (cb: (d: string) => void) => void;
  onExit: (cb: (e: { exitCode: number }) => void) => void;
  write: (data: string) => void;
  kill: () => void;
}

const spawnedPtys: FakePty[] = [];

vi.mock('node-pty', () => ({
  spawn: vi.fn(() => {
    const p: FakePty = {
      pid: 1000 + spawnedPtys.length,
      killed: false,
      written: [],
      onData(cb) { this.dataCb = cb; },
      onExit(cb) { this.exitCb = cb; },
      write(data) { this.written.push(data); },
      kill() { this.killed = true; },
    };
    spawnedPtys.push(p);
    return p;
  }),
}));

vi.mock('./sandbox/sandbox-config', () => ({
  getSandboxConfig: () => ({ backend: 'host', allowNetwork: false }),
}));

vi.mock('./sandbox/execution-backend', () => ({
  resolveSandboxBackend: () => 'host',
  buildSandboxCommand: vi.fn(),
}));

import { startGdbSession, sendGdbCommand, stopGdbSession, isGdbRunning } from './gdb-session';

describe('gdb-session restart race (D-38)', () => {
  const sentEvents: Array<{ ch: string; payload: unknown }> = [];
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (ch: string, payload: unknown) => { sentEvents.push({ ch, payload }); },
    },
  } as unknown as BrowserWindow;

  beforeEach(() => {
    stopGdbSession();
    spawnedPtys.length = 0;
    sentEvents.length = 0;
  });

  it('ignores stale onExit and onData from a previous PTY after restart', () => {
    expect(startGdbSession(fakeWindow, '/bin/ls', '').success).toBe(true);
    const firstProc = spawnedPtys[0];
    expect(isGdbRunning()).toBe(true);

    // Restart GDB before the first PTY emits its asynchronous onExit
    expect(startGdbSession(fakeWindow, '/bin/cat', '').success).toBe(true);
    const secondProc = spawnedPtys[1];
    expect(firstProc.killed).toBe(true);
    expect(isGdbRunning()).toBe(true);

    // Late events from firstProc must NOT corrupt secondProc or emit gdb:exit
    firstProc.dataCb?.('stale output');
    firstProc.exitCb?.({ exitCode: 143 });

    expect(isGdbRunning()).toBe(true);
    expect(sentEvents).toEqual([]);
    expect(sendGdbCommand('info regs').success).toBe(true);
    expect(secondProc.written).toEqual(['info regs\r']);

    // Active proc events still flow normally
    secondProc.dataCb?.('live output');
    secondProc.exitCb?.({ exitCode: 0 });
    expect(isGdbRunning()).toBe(false);
    expect(sentEvents).toEqual([
      { ch: 'gdb:data', payload: 'live output' },
      { ch: 'gdb:exit', payload: 0 },
    ]);
  });
});
