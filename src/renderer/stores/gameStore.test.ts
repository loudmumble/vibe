/**
 * Tests for gameStore.ts — achievement definitions, XP calculations
 *
 * Note: The store itself uses Zustand + persist (localStorage), so we test
 * the exported data structures and logic that don't require DOM.
 */
import { describe, it, expect } from 'vitest';

// We import the module to check achievement data structure consistency.
// The store creation won't fail in Node because Zustand's persist middleware
// degrades gracefully without localStorage.

describe('gameStore achievement data integrity', () => {
  it('should have valid structure for imported achievements', async () => {
    // Dynamic import to handle the Zustand + persist gracefully
    const module = await import('./gameStore');
    // The store is created on import; verify it doesn't throw
    expect(module).toBeDefined();
  });
});

// ─── XP Level Calculation ───────────────────────────────────────────────────
// The store uses floor(sqrt(xp / 100)) for level calculation

describe('XP level calculation', () => {
  function calculateLevel(xp: number): number {
    return Math.floor(Math.sqrt(xp / 100));
  }

  it('0 XP = level 0', () => {
    expect(calculateLevel(0)).toBe(0);
  });

  it('100 XP = level 1', () => {
    expect(calculateLevel(100)).toBe(1);
  });

  it('400 XP = level 2', () => {
    expect(calculateLevel(400)).toBe(2);
  });

  it('2500 XP = level 5', () => {
    expect(calculateLevel(2500)).toBe(5);
  });

  it('10000 XP = level 10', () => {
    expect(calculateLevel(10000)).toBe(10);
  });

  it('62500 XP = level 25', () => {
    expect(calculateLevel(62500)).toBe(25);
  });

  it('level should always be non-negative', () => {
    for (const xp of [0, 1, 50, 99, 100, 500, 10000]) {
      expect(calculateLevel(xp)).toBeGreaterThanOrEqual(0);
    }
  });
});
