/**
 * MemoryMcpManager lifecycle proof (FIX_PLAN E2 / X1). Runs under node/vitest.
 * Proves Vibe owns the server lifecycle and the shared ProcessRegistry tears it
 * down on app quit — the deterministic "PID is gone on quit" check the plan
 * required. Uses a trivial long-lived child so the test is fast and hermetic
 * (the real MCP round-trip is proven in scripts/prove-memory-mcp.ts).
 */
import { describe, it, expect } from 'vitest';
import { memoryMcpManager, resolveMemoryMcpLaunch } from './memory-mcp-manager';
import { processRegistry } from './process-registry';

const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitGone = async (pid: number, ms = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};

describe('MemoryMcpManager lifecycle + ProcessRegistry teardown', () => {
  it('resolveMemoryMcpLaunch() points to compiled memory-mcp-server.js with ELECTRON_RUN_AS_NODE (D-53)', () => {
    const spec = resolveMemoryMcpLaunch();
    expect(spec.command).toBe(process.execPath);
    expect(spec.args.length).toBe(1);
    expect(spec.args[0].endsWith('memory-mcp-server.js')).toBe(true);
    expect(spec.args[0].endsWith('.ts')).toBe(false);
    expect(spec.env?.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('start() registers a live child; killAll() removes it (PID gone)', async () => {
    // A trivial long-lived node child stands in for the MCP server entry.
    const before = processRegistry.size;
    const pid = memoryMcpManager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });

    expect(pid).toBeDefined();
    expect(pidAlive(pid!)).toBe(true);
    expect(memoryMcpManager.isRunning()).toBe(true);
    expect(processRegistry.size).toBe(before + 1);

    // App-quit teardown path.
    const killed = processRegistry.killAll();
    expect(killed).toBeGreaterThanOrEqual(1);

    expect(await waitGone(pid!)).toBe(true); // child PID is gone (ESRCH)
  });

  it('start() is idempotent (no second child)', async () => {
    const pid1 = memoryMcpManager.start({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
    const pid2 = memoryMcpManager.start({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
    expect(pid2).toBe(pid1);
    memoryMcpManager.stop();
    expect(await waitGone(pid1!)).toBe(true);
  });
});
