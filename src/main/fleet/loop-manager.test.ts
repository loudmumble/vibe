import { describe, it, expect, vi, beforeEach } from 'vitest';
const { FakeBridge, createdBridges } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: EE } = require('events') as typeof import('events');
  class HoistedFakeBridge extends EE {
    public sent: string[] = [];
    public aborted = false;
    send(prompt: string): void {
      this.sent.push(prompt);
    }
    abort(): void {
      this.aborted = true;
    }
  }
  const bridges: HoistedFakeBridge[] = [];
  return { FakeBridge: HoistedFakeBridge, createdBridges: bridges };
});

vi.mock('../claudecode-bridge', () => ({
  ClaudeCodeBridge: class extends FakeBridge {
    constructor() {
      super();
      createdBridges.push(this);
    }
  },
  READ_ONLY_TOOLS: ['Read'],
  WRITE_TOOLS: ['Write'],
  EXEC_TOOLS: ['Bash'],
}));

vi.mock('./darkwarden-client', () => ({
  mintChild: vi.fn(async (_url: string, _svid: unknown, childName: string, requested: string[]) => ({
    name: childName,
    capabilities: requested,
  })),
}));

import { LoopManager } from './loop-manager';
import { CAP_LOOP_EXECUTE, CAP_TOOLS_READ, type FleetConfig } from './types';
import type * as dw from './darkwarden-client';

const fakeCfg: FleetConfig = {
  darkwardenURL: 'https://dw.local',
  marshaldURL: '',
  agentName: 'vibe-test',
  svidDir: '/tmp/vibe-svid-test',
  apiEndpoint: 'https://127.0.0.1:9999',
  denylistPollMs: 60_000,
};

const fakeSvid: dw.SVID = {
  name: 'vibe-test',
  uri: 'spiffe://fleet.local/agent/vibe-test',
  certPEM: '',
  keyPEM: '',
  caPEM: '',
  capabilityToken: 'fake-cap-token',
  capabilities: [CAP_LOOP_EXECUTE, CAP_TOOLS_READ],
};

describe('LoopManager (D-33)', () => {
  beforeEach(() => {
    createdBridges.length = 0;
  });

  it('attaches an error listener to ClaudeCodeBridge so errors never throw uncaughtException', async () => {
    const mgr = new LoopManager(fakeCfg, () => fakeSvid);
    const { loopId } = await mgr.launch({ workspace: '/tmp', prompt: 'hello' });
    const bridge = createdBridges[0];
    expect(bridge).toBeDefined();

    // Emitting 'error' on EventEmitter without a listener would throw synchronously
    expect(() => bridge.emit('error', new Error('spawn ENOENT'))).not.toThrow();

    bridge.emit('status', { running: false, exitCode: 1, error: 'spawn ENOENT' });
    const snap = mgr.status(loopId);
    expect(snap?.status).toBe('failed');
    expect(snap?.error).toContain('spawn ENOENT');
  });

  it('bounds and evicts oldest terminal loop records while preserving running loops', async () => {
    const mgr = new LoopManager(fakeCfg, () => fakeSvid, { maxTerminalLoops: 2 });

    const l1 = await mgr.launch({ workspace: '/tmp', prompt: 't1' });
    const b1 = createdBridges[0];
    const l2 = await mgr.launch({ workspace: '/tmp', prompt: 't2' });
    const b2 = createdBridges[1];
    const l3 = await mgr.launch({ workspace: '/tmp', prompt: 't3' });
    const b3 = createdBridges[2];
    const lRunning = await mgr.launch({ workspace: '/tmp', prompt: 'running' });

    // Complete l1, l2, l3 in order
    b1.emit('status', { running: false, exitCode: 0 });
    await new Promise((r) => setTimeout(r, 5));
    b2.emit('status', { running: false, exitCode: 0 });
    await new Promise((r) => setTimeout(r, 5));
    b3.emit('status', { running: false, exitCode: 0 });

    // Oldest terminal (l1) should be evicted; l2, l3, and the running loop remain
    expect(mgr.status(l1.loopId)).toBeNull();
    expect(mgr.status(l2.loopId)?.status).toBe('completed');
    expect(mgr.status(l3.loopId)?.status).toBe('completed');
    expect(mgr.status(lRunning.loopId)?.status).toBe('running');
  });
});
