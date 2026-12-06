/**
 * Tests for SessionManager.clearTaskState()
 *
 * The fix for task-clear respawn: clearTaskState() renames 'task_state' custom
 * entries to 'task_state_cleared' in-place, so the branch chain stays intact
 * but backward searches for 'task_state' return nothing — cleared tasks don't
 * respawn when the session restarts.
 */
import { describe, it, expect } from 'vitest';
import { SessionManager } from './session-manager';

// Helper that reads task_state entries from a branch directly
// (mirrors the private _getLatestTasks() backward search in agent-loop.ts)
function getLatestTasksFromBranch(sm: SessionManager): unknown[] | null {
  const branch = sm.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === 'custom' && (entry as { customType?: string }).customType === 'task_state') {
      return (entry as { data: unknown[] }).data;
    }
  }
  return null;
}

describe('SessionManager.clearTaskState', () => {
  it('renames task_state entries to task_state_cleared', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('task_state', [{ id: '1', description: 'test task', status: 'pending' }]);

    expect(getLatestTasksFromBranch(sm)).not.toBeNull();

    sm.clearTaskState();

    expect(getLatestTasksFromBranch(sm)).toBeNull();
  });

  it('cleared entries are still in the branch under task_state_cleared', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('task_state', [{ id: '1' }]);

    sm.clearTaskState();

    const branch = sm.getBranch();
    const clearedEntry = branch.find(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'task_state_cleared',
    );
    expect(clearedEntry).toBeDefined();
  });

  it('clears all task_state entries when multiple exist', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('task_state', [{ id: '1' }]);
    sm.appendCustom('task_state', [{ id: '2' }]);
    sm.appendCustom('task_state', [{ id: '3' }]);

    sm.clearTaskState();

    const branch = sm.getBranch();
    const remaining = branch.filter(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'task_state',
    );
    const cleared = branch.filter(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'task_state_cleared',
    );

    expect(remaining).toHaveLength(0);
    expect(cleared).toHaveLength(3);
  });

  it('does not affect other custom entry types', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('session_name', { name: 'my session' });
    sm.appendCustom('task_state', [{ id: '1' }]);
    sm.appendCustom('other_data', { value: 42 });

    sm.clearTaskState();

    const branch = sm.getBranch();
    const sessionNames = branch.filter(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'session_name',
    );
    const otherData = branch.filter(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'other_data',
    );

    expect(sessionNames).toHaveLength(1);
    expect(otherData).toHaveLength(1);
  });

  it('is a no-op when no task_state entries exist', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('session_name', { name: 'empty' });
    const branchLengthBefore = sm.getBranch().length;

    expect(() => sm.clearTaskState()).not.toThrow();

    const branchLengthAfter = sm.getBranch().length;
    expect(branchLengthAfter).toBe(branchLengthBefore);
  });

  it('new task_state entries appended after clear are visible (not affected)', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('task_state', [{ id: '1' }]);

    sm.clearTaskState();
    expect(getLatestTasksFromBranch(sm)).toBeNull();

    // Simulate agent appending fresh tasks after a new run
    sm.appendCustom('task_state', [{ id: '2', description: 'fresh task' }]);
    const latest = getLatestTasksFromBranch(sm);

    expect(latest).not.toBeNull();
    expect((latest as Array<{ id: string }>)[0].id).toBe('2');
  });

  it('backward search finds the latest task_state, not a cleared one', () => {
    const sm = SessionManager.inMemory();
    sm.appendCustom('task_state', [{ id: 'old' }]);
    sm.clearTaskState();
    sm.appendCustom('task_state', [{ id: 'new' }]);

    // Clearing again should clear only the new one (the old cleared one stays as-is)
    sm.clearTaskState();

    const branch = sm.getBranch();
    const clearedEntries = branch.filter(
      e => e.type === 'custom' && (e as { customType?: string }).customType === 'task_state_cleared',
    );
    // Both old and new should be in cleared state
    expect(clearedEntries.length).toBe(2);
    expect(getLatestTasksFromBranch(sm)).toBeNull();
  });
});
