/**
 * Phase 5 helpers: parse `git blame --porcelain` and split a `git diff` into hunks so a
 * single hunk can be staged/reverted via `git apply`. Hunks come from git's OWN diff
 * output, so the patch format is always valid — we only select one hunk.
 */

export interface BlameLine { author: string; date: string }

export function parseBlame(porcelain: string): Map<number, BlameLine> {
  const map = new Map<number, BlameLine>();
  const byCommit = new Map<string, BlameLine>();
  let curSha = '';
  let curFinal = 0;
  for (const l of porcelain.split('\n')) {
    const h = l.match(/^([0-9a-f]{40}) \d+ (\d+)/);
    if (h) {
      curSha = h[1];
      curFinal = parseInt(h[2], 10);
      if (!byCommit.has(curSha)) byCommit.set(curSha, { author: '?', date: '' });
    } else if (l.startsWith('author ')) {
      const c = byCommit.get(curSha); if (c) c.author = l.slice(7);
    } else if (l.startsWith('author-time ')) {
      const c = byCommit.get(curSha); if (c) c.date = new Date(parseInt(l.slice(12), 10) * 1000).toISOString().slice(0, 10);
    } else if (l.startsWith('\t')) {
      map.set(curFinal, byCommit.get(curSha) ?? { author: '?', date: '' });
    }
  }
  return map;
}

export interface DiffHunk { text: string; newStart: number; newCount: number }

/** Split a single-file `git diff` into its header + hunks. */
export function parseHunks(diff: string): { header: string; hunks: DiffHunk[] } {
  const lines = diff.split('\n');
  const headerLines: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) { if (lines[i].startsWith('@@')) break; headerLines.push(lines[i]); }
  const hunks: DiffHunk[] = [];
  let cur: { lines: string[]; newStart: number; newCount: number } | null = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      if (cur) hunks.push({ text: cur.lines.join('\n'), newStart: cur.newStart, newCount: cur.newCount });
      const m = l.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      cur = { lines: [l], newStart: m ? parseInt(m[1], 10) : 0, newCount: m && m[2] ? parseInt(m[2], 10) : 1 };
    } else if (cur) {
      cur.lines.push(l);
    }
  }
  if (cur) hunks.push({ text: cur.lines.join('\n'), newStart: cur.newStart, newCount: cur.newCount });
  return { header: headerLines.join('\n'), hunks };
}

/** Find the hunk index whose new-file range contains `line` (1-based); -1 if none. */
export function findHunkAtLine(diff: string, line: number): number {
  const { hunks } = parseHunks(diff);
  for (let k = 0; k < hunks.length; k++) {
    const h = hunks[k];
    if (line >= h.newStart && line < h.newStart + Math.max(1, h.newCount)) return k;
  }
  return hunks.length > 0 ? 0 : -1;
}

/** Build a valid one-hunk patch (file header + a single hunk) for `git apply`. */
export function buildSingleHunkPatch(diff: string, hunkIndex: number): string | null {
  const { header, hunks } = parseHunks(diff);
  if (!hunks[hunkIndex]) return null;
  return `${header}\n${hunks[hunkIndex].text}\n`;
}
