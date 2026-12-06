/**
 * Line-level diff for the editor git gutter (G1). Compares the file's HEAD content
 * with the live buffer (so it reflects uncommitted *and* unsaved changes), returning
 * which 1-based lines in the buffer are added / modified, and where deletions occurred.
 */
export interface LineChanges {
  added: Set<number>;
  modified: Set<number>;
  deleted: Set<number>;
}

const MAX_LINES = 2500; // bound the O(m*n) LCS memory

export function computeLineChanges(original: string, modified: string): LineChanges {
  const a = original.replace(/\r\n/g, '\n').split('\n');
  const b = modified.replace(/\r\n/g, '\n').split('\n');
  const added = new Set<number>();
  const mod = new Set<number>();
  const deleted = new Set<number>();

  // Cheap fallback for very large files (avoid the LCS DP allocation).
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    for (let i = 0; i < b.length; i++) if (b[i] !== a[i]) mod.add(i + 1);
    return { added, modified: mod, deleted };
  }

  const m = a.length, n = b.length;
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  let i = 0, j = 0;
  let pendingDelete: number | null = null; // b-line position where deletion(s) started
  const flushDelete = () => { if (pendingDelete !== null) { deleted.add(pendingDelete); pendingDelete = null; } };

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      flushDelete();
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      if (pendingDelete === null) pendingDelete = Math.max(1, j);
      i++;
    } else {
      if (pendingDelete !== null) { mod.add(j + 1); pendingDelete = null; }
      else added.add(j + 1);
      j++;
    }
  }
  while (j < n) {
    if (pendingDelete !== null) { mod.add(j + 1); pendingDelete = null; }
    else added.add(j + 1);
    j++;
  }
  if (i < m && pendingDelete === null) pendingDelete = n;
  flushDelete();

  return { added, modified: mod, deleted };
}
