import { describe, it, expect } from 'vitest';
import { findHunkAtLine, parseHunks, buildSingleHunkPatch } from './git-ops';

const SAMPLE_DIFF = [
  'diff --git a/foo.ts b/foo.ts',
  'index 1111111..2222222 100644',
  '--- a/foo.ts',
  '+++ b/foo.ts',
  '@@ -5,3 +5,4 @@ function a() {',
  '   const x = 1;',
  '+  const y = 2;',
  '   return x;',
  ' }',
  '@@ -20,2 +21,3 @@ function b() {',
  '   const z = 3;',
  '+  return z;',
  ' }',
].join('\n');

describe('git-ops findHunkAtLine (D-43)', () => {
  it('returns the matching hunk index when cursor is inside a hunk', () => {
    expect(findHunkAtLine(SAMPLE_DIFF, 5)).toBe(0);
    expect(findHunkAtLine(SAMPLE_DIFF, 8)).toBe(0);
    expect(findHunkAtLine(SAMPLE_DIFF, 21)).toBe(1);
    expect(findHunkAtLine(SAMPLE_DIFF, 23)).toBe(1);
  });

  it('returns -1 when cursor is outside all hunks (never falls back to hunk 0)', () => {
    expect(findHunkAtLine(SAMPLE_DIFF, 1)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 4)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 9)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 15)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 20)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 24)).toBe(-1);
    expect(findHunkAtLine(SAMPLE_DIFF, 100)).toBe(-1);
  });

  it('returns -1 on empty diff', () => {
    expect(findHunkAtLine('', 1)).toBe(-1);
  });

  it('parses hunks and builds single-hunk patches accurately', () => {
    const parsed = parseHunks(SAMPLE_DIFF);
    expect(parsed.hunks).toHaveLength(2);
    expect(buildSingleHunkPatch(SAMPLE_DIFF, -1)).toBeNull();
    expect(buildSingleHunkPatch(SAMPLE_DIFF, 1)).toContain('@@ -20,2 +21,3 @@');
  });
});
