/**
 * Pure-TypeScript unified diff generation.
 * No external dependencies — implements LCS-based diff with standard unified format.
 */

/**
 * Generate a unified diff between two strings.
 *
 * @param oldContent - Original file content
 * @param newContent - New file content
 * @param oldPath   - Path label for the original file (shown as `--- a/path`)
 * @param newPath   - Path label for the new file (shown as `+++ b/path`)
 * @param contextLines - Number of context lines around each change (default 3)
 * @returns Standard unified diff string, or empty string if contents are identical
 */
export function unifiedDiff(
  oldContent: string,
  newContent: string,
  oldPath: string,
  newPath: string,
  contextLines: number = 3,
): string {
  if (oldContent === newContent) {
    return '';
  }

  const oldLines = splitLines(oldContent);
  const newLines = splitLines(newContent);

  // Guard against OOM: skip full diff for very large files
  const MAX_DIFF_LINES = 5000;
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    const oldCount = oldLines.length;
    const newCount = newLines.length;
    return [
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      `@@ -1,${oldCount} +1,${newCount} @@`,
      `[Diff skipped: file too large (${Math.max(oldCount, newCount)} lines > ${MAX_DIFF_LINES} limit). ` +
        `Old: ${oldCount} lines, New: ${newCount} lines]`,
    ].join('\n');
  }

  // New file (oldContent empty)
  if (oldLines.length === 0 && newLines.length > 0) {
    const hunkHeader = `@@ -0,0 +1,${newLines.length} @@`;
    return [
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      hunkHeader,
      ...newLines.map((l) => `+${l}`),
    ].join('\n');
  }

  // Delete file (newContent empty)
  if (newLines.length === 0 && oldLines.length > 0) {
    const hunkHeader = `@@ -1,${oldLines.length} +0,0 @@`;
    return [
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      hunkHeader,
      ...oldLines.map((l) => `-${l}`),
    ].join('\n');
  }

  const editScript = computeEditScript(oldLines, newLines);
  const hunks = buildHunks(editScript, oldLines, newLines, contextLines);

  if (hunks.length === 0) {
    return '';
  }

  const header = [`--- ${oldPath}`, `+++ ${newPath}`];
  const body: string[] = [];

  for (const hunk of hunks) {
    body.push(formatHunkHeader(hunk));
    for (const line of hunk.lines) {
      body.push(line);
    }
  }

  return [...header, ...body].join('\n');
}

// ─── Internal types ──────────────────────────────────────────────────────────

const enum EditOp {
  Equal = 0,
  Insert = 1,
  Delete = 2,
}

interface EditEntry {
  op: EditOp;
  /** Index in oldLines (for Equal / Delete) */
  oldIdx: number;
  /** Index in newLines (for Equal / Insert) */
  newIdx: number;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

// ─── Line splitting ──────────────────────────────────────────────────────────

function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  // Split on newline, preserving each line's content without the delimiter.
  // A trailing newline produces an empty final element which we keep —
  // it represents the "no newline at end of file" boundary accurately.
  const lines = text.split('\n');
  // If the text ends with a newline, the split produces an empty trailing
  // element. We keep it to faithfully represent line counts, but strip it
  // when the text truly ends with '\n' to match standard diff behavior.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

// ─── LCS-based edit script ──────────────────────────────────────────────────

/**
 * Compute the Longest Common Subsequence table and derive an edit script.
 * Uses O(n*m) DP — acceptable for file-sized inputs.
 */
function computeEditScript(oldLines: string[], newLines: string[]): EditEntry[] {
  const n = oldLines.length;
  const m = newLines.length;

  // Trim unchanged leading prefix and trailing suffix lines before allocating the DP table.
  // For typical localized edits in large files (e.g. 1-line edit in 4,500 lines),
  // this shrinks the Uint32Array from ~80 MB to a few bytes with byte-identical output.
  let prefix = 0;
  const minLen = n < m ? n : m;
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const script: EditEntry[] = [];
  for (let k = 0; k < prefix; k++) {
    script.push({ op: EditOp.Equal, oldIdx: k, newIdx: k });
  }

  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;

  if (midN === 0) {
    for (let j = 0; j < midM; j++) {
      script.push({ op: EditOp.Insert, oldIdx: prefix, newIdx: prefix + j });
    }
  } else if (midM === 0) {
    for (let i = 0; i < midN; i++) {
      script.push({ op: EditOp.Delete, oldIdx: prefix + i, newIdx: prefix });
    }
  } else {
    // Build LCS length table (bottom-up DP) on the changed middle slice only
    const dp = new Uint32Array((midN + 1) * (midM + 1));
    const cols = midM + 1;

    for (let i = midN - 1; i >= 0; i--) {
      const oldLine = oldLines[prefix + i];
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = midM - 1; j >= 0; j--) {
        if (oldLine === newLines[prefix + j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down > right ? down : right;
        }
      }
    }

    // Backtrack middle slice to produce edit script
    let i = 0;
    let j = 0;

    while (i < midN && j < midM) {
      if (oldLines[prefix + i] === newLines[prefix + j]) {
        script.push({ op: EditOp.Equal, oldIdx: prefix + i, newIdx: prefix + j });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        script.push({ op: EditOp.Delete, oldIdx: prefix + i, newIdx: prefix + j });
        i++;
      } else {
        script.push({ op: EditOp.Insert, oldIdx: prefix + i, newIdx: prefix + j });
        j++;
      }
    }

    // Remaining old lines in middle slice are deletions
    while (i < midN) {
      script.push({ op: EditOp.Delete, oldIdx: prefix + i, newIdx: prefix + j });
      i++;
    }

    // Remaining new lines in middle slice are insertions
    while (j < midM) {
      script.push({ op: EditOp.Insert, oldIdx: prefix + i, newIdx: prefix + j });
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    script.push({
      op: EditOp.Equal,
      oldIdx: n - suffix + k,
      newIdx: m - suffix + k,
    });
  }

  return script;
}

// ─── Hunk construction ──────────────────────────────────────────────────────

/**
 * Group the edit script into hunks with the specified number of context lines.
 * Adjacent hunks that overlap or are within `contextLines` of each other are merged.
 */
function buildHunks(
  script: EditEntry[],
  oldLines: string[],
  newLines: string[],
  contextLines: number,
): Hunk[] {
  if (script.length === 0) {
    return [];
  }

  // Find ranges of changes (non-Equal runs)
  interface ChangeRange {
    start: number; // index in script
    end: number;   // exclusive index in script
  }

  const changeRanges: ChangeRange[] = [];
  let rangeStart = -1;

  for (let s = 0; s < script.length; s++) {
    if (script[s].op !== EditOp.Equal) {
      if (rangeStart === -1) {
        rangeStart = s;
      }
    } else {
      if (rangeStart !== -1) {
        changeRanges.push({ start: rangeStart, end: s });
        rangeStart = -1;
      }
    }
  }
  if (rangeStart !== -1) {
    changeRanges.push({ start: rangeStart, end: script.length });
  }

  if (changeRanges.length === 0) {
    return [];
  }

  // Merge adjacent change ranges that are within 2*contextLines of each other
  const mergedRanges: ChangeRange[] = [changeRanges[0]];
  for (let r = 1; r < changeRanges.length; r++) {
    const prev = mergedRanges[mergedRanges.length - 1];
    const curr = changeRanges[r];
    // Gap between previous change end and current change start (in script indices)
    const gap = curr.start - prev.end;
    if (gap <= contextLines * 2) {
      // Merge
      prev.end = curr.end;
    } else {
      mergedRanges.push({ start: curr.start, end: curr.end });
    }
  }

  // Build hunks from merged ranges
  const hunks: Hunk[] = [];

  for (const range of mergedRanges) {
    // Expand range to include context lines
    const contextStart = Math.max(0, range.start - contextLines);
    const contextEnd = Math.min(script.length, range.end + contextLines);

    const hunkLines: string[] = [];
    let oldStart = -1;
    let newStart = -1;
    let oldCount = 0;
    let newCount = 0;

    for (let s = contextStart; s < contextEnd; s++) {
      const entry = script[s];

      // Track the starting line numbers (1-indexed)
      if (oldStart === -1 && (entry.op === EditOp.Equal || entry.op === EditOp.Delete)) {
        oldStart = entry.oldIdx + 1;
      }
      if (newStart === -1 && (entry.op === EditOp.Equal || entry.op === EditOp.Insert)) {
        newStart = entry.newIdx + 1;
      }

      switch (entry.op) {
        case EditOp.Equal:
          hunkLines.push(` ${oldLines[entry.oldIdx]}`);
          oldCount++;
          newCount++;
          break;
        case EditOp.Delete:
          hunkLines.push(`-${oldLines[entry.oldIdx]}`);
          oldCount++;
          break;
        case EditOp.Insert:
          hunkLines.push(`+${newLines[entry.newIdx]}`);
          newCount++;
          break;
      }
    }

    // Handle edge case where oldStart or newStart were never set
    if (oldStart === -1) {
      // All inserts — position after last old line in context
      oldStart = contextStart < script.length ? script[contextStart].oldIdx + 1 : 1;
    }
    if (newStart === -1) {
      // All deletes — position after last new line in context
      newStart = contextStart < script.length ? script[contextStart].newIdx + 1 : 1;
    }

    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: hunkLines,
    });
  }

  return hunks;
}

// ─── Hunk header formatting ─────────────────────────────────────────────────

function formatHunkHeader(hunk: Hunk): string {
  const oldRange = hunk.oldCount === 1
    ? `${hunk.oldStart}`
    : `${hunk.oldStart},${hunk.oldCount}`;
  const newRange = hunk.newCount === 1
    ? `${hunk.newStart}`
    : `${hunk.newStart},${hunk.newCount}`;
  return `@@ -${oldRange} +${newRange} @@`;
}
