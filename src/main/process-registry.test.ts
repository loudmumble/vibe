import { describe, it, expect, beforeEach } from 'vitest';
import { processRegistry, type ManagedChild } from './process-registry';

/** A fake child that records kill() calls without spawning anything real. */
function fakeChild(pid: number): ManagedChild & { killed: NodeJS.Signals[]; pid: number } {
  const killed: NodeJS.Signals[] = [];
  return {
    pid,
    killed,
    kill(signal?: NodeJS.Signals) {
      killed.push(signal ?? 'SIGTERM');
      return true;
    },
  };
}

describe('ProcessRegistry', () => {
  beforeEach(() => {
    // Drain any leftover state between tests.
    processRegistry.killAll();
  });

  it('tracks registered children and reports size', () => {
    expect(processRegistry.size).toBe(0);
    const a = fakeChild(1);
    const b = fakeChild(2);
    processRegistry.register(a);
    processRegistry.register(b);
    expect(processRegistry.size).toBe(2);
  });

  it('register returns the same child (chainable)', () => {
    const a = fakeChild(10);
    expect(processRegistry.register(a)).toBe(a);
  });

  it('unregister stops tracking a child', () => {
    const a = fakeChild(3);
    processRegistry.register(a);
    processRegistry.unregister(a);
    expect(processRegistry.size).toBe(0);
    // killAll must NOT kill an unregistered child.
    processRegistry.killAll();
    expect(a.killed).toHaveLength(0);
  });

  it('killAll kills every tracked child with the given signal and clears the set', () => {
    const a = fakeChild(4);
    const b = fakeChild(5);
    processRegistry.register(a);
    processRegistry.register(b);
    const count = processRegistry.killAll('SIGKILL');
    expect(count).toBe(2);
    expect(a.killed).toEqual(['SIGKILL']);
    expect(b.killed).toEqual(['SIGKILL']);
    expect(processRegistry.size).toBe(0);
  });

  it('killAll defaults to SIGTERM and survives a child whose kill throws', () => {
    const ok = fakeChild(6);
    const bad: ManagedChild = {
      pid: 7,
      kill() {
        throw new Error('already exited');
      },
    };
    processRegistry.register(bad);
    processRegistry.register(ok);
    const count = processRegistry.killAll();
    // Only the successful kill is counted; the throwing one is swallowed.
    expect(count).toBe(1);
    expect(ok.killed).toEqual(['SIGTERM']);
    expect(processRegistry.size).toBe(0);
  });

  it('invokes registered onTeardown hooks on killAll and clears them on unregister', () => {
    const a = fakeChild(8);
    const b = fakeChild(9);
    const calls: string[] = [];
    processRegistry.register(a, () => calls.push('a'));
    processRegistry.register(b, () => calls.push('b'));
    processRegistry.unregister(b);
    processRegistry.killAll();
    expect(calls).toEqual(['a']);
    expect(a.killed).toEqual(['SIGTERM']);
    expect(b.killed).toHaveLength(0);
  });
});
