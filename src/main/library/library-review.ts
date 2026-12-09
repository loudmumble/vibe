/**
 * Review: what has changed in a project since the person last said "I have read this".
 *
 * It watches the folder, not the agents. A record is kept of every file as the person
 * last accepted it (its hash, and a copy of its contents). Whatever differs from the
 * record is unread, whoever changed it: an agent's edit tool, a shell command, another
 * program, or the person. Three things can be done to an unread file, and only the person
 * can do them, from the Library panel:
 *
 *   understood   the record takes the file as it is now
 *   put back     the file is given the contents the record holds (what was there is set aside)
 *   questioned   a note is kept on the file, which stays unread
 *
 * There is no "accept everything". Looking never changes anything, in the project or in
 * the record. This runs in the Library's own process, and only when the person asks.
 *
 * Nothing here has the Library's key. Each change to the record gives back the record's
 * new digest, which the main process seals; each change is refused unless the record is
 * still the one the main process last sealed (`expect`).
 */

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** A file larger than this is watched by its hash only: it can be accepted, not put back. */
export const MAX_KEPT_BYTES = 5_000_000;
/** The most a record keeps copies of, in all. Past it, files are watched by hash only. */
export const MAX_KEPT_TOTAL = 1_000_000_000;
/** The most files a record watches. */
export const MAX_FILES = 40_000;
/** The most text shown side by side for one file. */
export const MAX_SHOWN_CHARS = 400_000;

/** Folders never watched, in a project that git does not describe. */
const SKIPPED = new Set(['.git', '.vibe', 'node_modules', 'target', 'dist', 'build', 'out', '.venv', 'venv', '__pycache__', '.next', '.cache', '.gradle', '.idea']);

export interface ReviewFile {
  hash: string;
  size: number;
  mtimeMs: number;
  /** A copy of the contents is kept, so the file can be put back. */
  kept: boolean;
}

export interface ReviewQuestion {
  note: string;
  at: string;
  /** The file's hash when the question was written ('' when the file was gone). */
  hash: string;
}

export interface ReviewRecord {
  version: 1;
  root: string;
  startedAt: string;
  /** How the files were listed: by git (so what .gitignore leaves out is not watched), or by walking the folder. */
  via: 'git' | 'walk';
  files: Record<string, ReviewFile>;
  questions: Record<string, ReviewQuestion>;
}

export interface ReviewChange {
  path: string;
  state: 'changed' | 'added' | 'removed';
  /** The hash in the record, and of the file as it is now ('' where there is none). */
  before: string;
  now: string;
  size: number;
  /** The record holds the earlier contents, so the file can be put back. */
  restorable: boolean;
  question?: ReviewQuestion & { stale: boolean };
}

export interface ReviewLook {
  started: boolean;
  id: string;
  root: string;
  startedAt?: string;
  via?: 'git' | 'walk';
  /** The digest of the record as read: what the main process checks its seal against. */
  digest?: string;
  watched: number;
  changes: ReviewChange[];
  /** True when there were more files than a record watches; the rest were left out. */
  tooMany: boolean;
  /** Every file was read. When false, a file whose size and time are as recorded was taken to be unchanged. */
  thorough: boolean;
}

export interface DiffRow {
  kind: 'same' | 'del' | 'add' | 'gap';
  text: string;
  /** Line numbers before and now (0 where the line is not on that side). For a gap, how many lines it stands for. */
  a: number;
  b: number;
}

export interface ReviewDiff {
  path: string;
  state: ReviewChange['state'] | 'same';
  before: string;
  now: string;
  /** Why no lines are shown, when none are. */
  unshown?: string;
  rows: DiffRow[];
  added: number;
  removed: number;
}

const sha = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');

/** One folder of records per project, named by the project's path. */
export function reviewId(root: string): string {
  return sha(path.resolve(root)).slice(0, 20);
}

const recordDir = (dir: string, root: string): string => path.join(dir, 'review', reviewId(root));
const recordFile = (dir: string, root: string): string => path.join(recordDir(dir, root), 'record.json');
const blobFile = (dir: string, root: string, hash: string): string => path.join(recordDir(dir, root), 'blobs', hash);

function theRoot(root: unknown): string {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Open a project folder first.');
  let real: string;
  try { real = fs.realpathSync(root); } catch { throw new Error('That project folder is not there any more.'); }
  if (!fs.statSync(real).isDirectory()) throw new Error('That is not a folder.');
  return real;
}

/** A path inside the project, as the record names it: forward slashes, no way out of the folder. */
function inside(rel: unknown): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new Error('That is not a file in this project.');
  const clean = rel.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
  if (!clean.length || clean.some(part => part === '..' || part === '.git' || part === '.vibe')) throw new Error('That is not a file in this project.');
  return clean.join('/');
}

function read(dir: string, root: string): { record: ReviewRecord; digest: string } | null {
  let text: string;
  try { text = fs.readFileSync(recordFile(dir, root), 'utf8'); } catch { return null; }
  let record: ReviewRecord;
  try { record = JSON.parse(text); } catch { throw new Error('The review record for this project cannot be read. Start the review again to make a new one.'); }
  if (!record || record.version !== 1 || typeof record.files !== 'object' || !record.files) throw new Error('The review record for this project cannot be read. Start the review again to make a new one.');
  if (!record.questions || typeof record.questions !== 'object') record.questions = {};
  return { record, digest: sha(text) };
}

function write(dir: string, root: string, record: ReviewRecord): string {
  const file = recordFile(dir, root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Keys in a fixed order, so the same record is always the same text.
  const ordered: ReviewRecord = { ...record, files: sorted(record.files), questions: sorted(record.questions) };
  const text = JSON.stringify(ordered);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return sha(text);
}

function sorted<T>(map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(map).sort()) out[key] = map[key];
  return out;
}

/** The record, which must be the one the main process last sealed. */
function sealedRecord(dir: string, root: string, expect: string): ReviewRecord {
  const have = read(dir, root);
  if (!have) throw new Error('No review has been started for this project.');
  if (have.digest !== expect) throw new Error('The review record was changed outside Vibe, so it cannot be trusted to say what you have read. Nothing was done. Start the review again to make a new record.');
  return have.record;
}

// ---- listing a project's files ----

function isInsideGitRepo(root: string): boolean {
  try {
    const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim();
    if (!top) return false;
    const realTop = fs.realpathSync(top);
    return root === realTop || root.startsWith(realTop + path.sep);
  } catch {
    return false;
  }
}

function listed(root: string): { paths: string[]; via: 'git' | 'walk'; tooMany: boolean } {
  let paths: string[] | null = null;
  if (isInsideGitRepo(root)) {
    try {
      const out = execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { maxBuffer: 256 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
      paths = out.toString('utf8').split('\0').filter(p => {
        if (!p) return false;
        const segments = p.split('/');
        return !segments.includes('.vibe') && !segments.includes('.git');
      });
    } catch { paths = null; }
  }
  const via: 'git' | 'walk' = paths ? 'git' : 'walk';
  if (!paths) {
    paths = [];
    const stack = [''];
    while (stack.length && paths.length <= MAX_FILES) {
      const rel = stack.pop() as string;
      let names: fs.Dirent[];
      try { names = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
      for (const entry of names) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { if (!SKIPPED.has(entry.name)) stack.push(child); } else if (entry.isFile()) paths.push(child);
      }
    }
  }
  paths.sort();
  const tooMany = paths.length > MAX_FILES;
  return { paths: tooMany ? paths.slice(0, MAX_FILES) : paths, via, tooMany };
}

/** A file as it is now, or null when there is no ordinary file there. (A link is not followed.) */
function now(root: string, rel: string): { size: number; mtimeMs: number } | null {
  try {
    const stat = fs.lstatSync(path.join(root, rel));
    return stat.isFile() ? { size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) } : null;
  } catch { return null; }
}

function hashOf(root: string, rel: string): string {
  try { return sha(fs.readFileSync(path.join(root, rel))); } catch { return ''; }
}

// ---- the record ----

/**
 * Starts a review: the record takes every file as it is now. From here on, anything that
 * differs is unread. (Starting again replaces the record: everything is taken as read.)
 */
export function start(dir: string, rootGiven: string): { id: string; digest: string; watched: number; unkept: number; tooMany: boolean; via: 'git' | 'walk' } {
  const root = theRoot(rootGiven);
  const { paths, via, tooMany } = listed(root);
  fs.rmSync(recordDir(dir, root), { recursive: true, force: true });
  fs.mkdirSync(path.join(recordDir(dir, root), 'blobs'), { recursive: true, mode: 0o700 });
  const record: ReviewRecord = { version: 1, root, startedAt: new Date().toISOString(), via, files: {}, questions: {} };
  let total = 0;
  let unkept = 0;
  for (const rel of paths) {
    const stat = now(root, rel);
    if (!stat) continue;
    let data: Buffer;
    try { data = fs.readFileSync(path.join(root, rel)); } catch { continue; }
    const hash = sha(data);
    const kept = data.length <= MAX_KEPT_BYTES && total + data.length <= MAX_KEPT_TOTAL;
    if (kept) { total += data.length; keep(dir, root, hash, data); } else unkept += 1;
    record.files[rel] = { hash, size: data.length, mtimeMs: stat.mtimeMs, kept };
  }
  return { id: reviewId(root), digest: write(dir, root, record), watched: Object.keys(record.files).length, unkept, tooMany, via };
}

function keep(dir: string, root: string, hash: string, data: Buffer): void {
  const file = blobFile(dir, root, hash);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, data, { mode: 0o600 });
}

/** The kept contents for a hash, checked against the hash: a copy that was altered is not handed back. */
function kept(dir: string, root: string, hash: string): Buffer | null {
  let data: Buffer;
  try { data = fs.readFileSync(blobFile(dir, root, hash)); } catch { return null; }
  return sha(data) === hash ? data : null;
}

/** Ends the review for a project and removes its record. The project's files are not touched. */
export function stop(dir: string, rootGiven: string): void {
  let root = path.resolve(String(rootGiven));
  try { root = fs.realpathSync(root); } catch { /* the folder is gone: its record can still be removed */ }
  fs.rmSync(recordDir(dir, root), { recursive: true, force: true });
}

/**
 * What differs from the record. Changes nothing. Unless `thorough`, a file whose size and
 * time are as recorded is taken to be unchanged without being read.
 */
export function look(dir: string, rootGiven: string, thorough = false): ReviewLook {
  const root = theRoot(rootGiven);
  const id = reviewId(root);
  const have = read(dir, root);
  if (!have) return { started: false, id, root, watched: 0, changes: [], tooMany: false, thorough };
  const { record, digest } = have;
  const { paths, tooMany } = listed(root);
  const all = new Set<string>([...paths, ...Object.keys(record.files)]);
  const changes: ReviewChange[] = [];
  for (const rel of [...all].sort()) {
    const was = record.files[rel];
    const stat = now(root, rel);
    let state: ReviewChange['state'] | null = null;
    let hash = '';
    const racy = !!stat && Math.abs(Date.now() - stat.mtimeMs) < 1500;
    if (!stat) {
      if (was) state = 'removed';
    } else if (!was) {
      state = 'added';
      hash = hashOf(root, rel);
    } else if (thorough || racy || stat.size !== was.size || stat.mtimeMs !== was.mtimeMs) {
      hash = hashOf(root, rel);
      if (hash !== was.hash) state = 'changed';
    }
    const asked = record.questions[rel];
    if (!state) continue;
    changes.push({
      path: rel, state, before: was ? was.hash : '', now: hash, size: stat ? stat.size : 0,
      restorable: state === 'added' || (!!was && was.kept && fs.existsSync(blobFile(dir, root, was.hash))),
      ...(asked ? { question: { ...asked, stale: asked.hash !== hash } } : {}),
    });
  }
  return { started: true, id, root, startedAt: record.startedAt, via: record.via, digest, watched: Object.keys(record.files).length, changes, tooMany, thorough };
}

/** One file as the record has it and as it is now, line against line. Changes nothing. */
export function diff(dir: string, rootGiven: string, relGiven: string): ReviewDiff {
  const root = theRoot(rootGiven);
  const rel = inside(relGiven);
  const have = read(dir, root);
  if (!have) throw new Error('No review has been started for this project.');
  const was = have.record.files[rel];
  const stat = now(root, rel);
  let current: Buffer | null = null;
  if (stat) { try { current = fs.readFileSync(path.join(root, rel)); } catch { current = null; } }
  const nowHash = current ? sha(current) : '';
  const state: ReviewDiff['state'] = !was && current ? 'added' : was && !current ? 'removed' : was && current && was.hash !== nowHash ? 'changed' : 'same';
  const out: ReviewDiff = { path: rel, state, before: was ? was.hash : '', now: nowHash, rows: [], added: 0, removed: 0 };
  if (!was && !current) throw new Error('That file is not in this project, and was not when the review started.');
  const earlier = was ? (was.kept ? kept(dir, root, was.hash) : null) : Buffer.alloc(0);
  if (was && !earlier) {
    out.unshown = was.kept ? 'The copy the record kept of this file is missing or was altered, so the earlier contents cannot be shown or put back.' : 'This file was too large to keep a copy of, so the earlier contents cannot be shown or put back. You can still open it and mark it understood.';
    return out;
  }
  const a = earlier as Buffer;
  const b = current ?? Buffer.alloc(0);
  if (binary(a) || binary(b)) { out.unshown = 'This is not a text file, so its lines cannot be shown. It can still be put back or marked understood.'; return out; }
  if (a.length > MAX_SHOWN_CHARS || b.length > MAX_SHOWN_CHARS) { out.unshown = 'This file is too long to show here line by line. Open it in the editor to read it; it can still be put back or marked understood.'; return out; }
  out.rows = lineDiff(a.toString('utf8'), b.toString('utf8'));
  for (const row of out.rows) { if (row.kind === 'add') out.added += 1; else if (row.kind === 'del') out.removed += 1; }
  return out;
}

const binary = (data: Buffer): boolean => data.subarray(0, 8000).includes(0);

/** What the person saw must be what is there: a file that changed after it was shown is not acted on. */
function unchangedSinceSeen(root: string, rel: string, seen: string): void {
  if (typeof seen !== 'string') throw new Error('Look at the file first.');
  const stat = now(root, rel);
  const hash = stat ? hashOf(root, rel) : '';
  if (hash !== seen) throw new Error('This file has changed since you looked at it. Look again, and read what is there now.');
}

/** The person has read the file as it is now: the record takes it. */
export function understood(dir: string, rootGiven: string, relGiven: string, seen: string, expect: string): { digest: string; path: string; now: string } {
  const root = theRoot(rootGiven);
  const rel = inside(relGiven);
  const record = sealedRecord(dir, root, expect);
  unchangedSinceSeen(root, rel, seen);
  const stat = now(root, rel);
  if (!stat) {
    delete record.files[rel];
  } else {
    const data = fs.readFileSync(path.join(root, rel));
    const hash = sha(data);
    if (hash !== seen) throw new Error('This file has changed since you looked at it. Look again, and read what is there now.');
    const total = Object.values(record.files).reduce((sum, f) => sum + (f.kept ? f.size : 0), 0);
    const keepIt = data.length <= MAX_KEPT_BYTES && total + data.length <= MAX_KEPT_TOTAL;
    if (keepIt) keep(dir, root, hash, data);
    record.files[rel] = { hash, size: data.length, mtimeMs: stat.mtimeMs, kept: keepIt };
  }
  delete record.questions[rel];
  return { digest: write(dir, root, record), path: rel, now: seen };
}

/**
 * The file is given back the contents the record holds. What was there is set aside
 * first (under the record's `set-aside` folder), so putting back can itself be undone
 * by hand.
 */
export function putBack(dir: string, rootGiven: string, relGiven: string, seen: string, expect: string): { digest: string; path: string; was: string; setAside: string } {
  const root = theRoot(rootGiven);
  const rel = inside(relGiven);
  const record = sealedRecord(dir, root, expect);
  unchangedSinceSeen(root, rel, seen);
  const was = record.files[rel];
  const target = path.join(root, rel);
  // Never through a link, and never outside the project.
  const parent = nearest(path.dirname(target));
  if (parent !== root && !parent.startsWith(root + path.sep)) throw new Error('That file is reached through a link that leaves the project, so it was not touched.');
  try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error('link'); } catch (e) { if (e instanceof Error && e.message === 'link') throw new Error('That path is a link now, so it was not touched.'); }
  let earlier: Buffer | null = null;
  if (was) {
    earlier = was.kept ? kept(dir, root, was.hash) : null;
    if (!earlier) throw new Error(was.kept ? 'The copy the record kept of this file is missing or was altered, so it cannot be put back.' : 'This file was too large to keep a copy of, so it cannot be put back from here.');
  }
  let setAside = '';
  if (seen) {
    const data = fs.readFileSync(target);
    if (sha(data) !== seen) throw new Error('This file has changed since you looked at it. Look again, and read what is there now.');
    setAside = path.join(recordDir(dir, root), 'set-aside', `${seen.slice(0, 12)}-${path.basename(rel)}`);
    fs.mkdirSync(path.dirname(setAside), { recursive: true, mode: 0o700 });
    fs.writeFileSync(setAside, data, { mode: 0o600 });
  }
  if (earlier) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, earlier);
    const stat = now(root, rel);
    record.files[rel] = { ...(was as ReviewFile), mtimeMs: stat ? stat.mtimeMs : 0 };
  } else {
    fs.rmSync(target, { force: true });
  }
  delete record.questions[rel];
  return { digest: write(dir, root, record), path: rel, was: seen, setAside };
}

/** The deepest folder on the way to `dir` that exists, with links resolved. */
function nearest(dir: string): string {
  let at = dir;
  for (;;) {
    try { return fs.realpathSync(at); } catch { /* not there yet */ }
    const up = path.dirname(at);
    if (up === at) return at;
    at = up;
  }
}

/** Keeps the person's question on a file. The file stays unread. An empty note removes the question. */
export function question(dir: string, rootGiven: string, relGiven: string, seen: string, note: string, expect: string): { digest: string; path: string } {
  const root = theRoot(rootGiven);
  const rel = inside(relGiven);
  const record = sealedRecord(dir, root, expect);
  const text = String(note ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 4000);
  if (text) record.questions[rel] = { note: text, at: new Date().toISOString(), hash: typeof seen === 'string' ? seen : '' };
  else delete record.questions[rel];
  return { digest: write(dir, root, record), path: rel };
}

// ---- comparing two texts line by line ----

const lines = (text: string): string[] => {
  if (!text) return [];
  const out = text.replace(/\r\n/g, '\n').split('\n');
  if (out[out.length - 1] === '') out.pop();
  return out;
};

/** The most single-line differences worked out exactly. Past it, the middle is shown as all removed, then all added. */
const MAX_EDITS = 4000;
/** Unchanged lines shown either side of a change. */
const CONTEXT = 3;

/**
 * The lines of `before` and `after`, in order, each marked the same, removed or added,
 * with long unchanged runs folded into a gap. Putting the same and added rows together
 * (with the gaps opened) gives `after`; the same and removed rows give `before`.
 */
export function lineDiff(before: string, after: string, context = CONTEXT): DiffRow[] {
  return fold(fullDiff(lines(before), lines(after)), context);
}

/** Every line, nothing folded. */
export function fullDiff(a: string[], b: string[]): DiffRow[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const rows: DiffRow[] = [];
  for (let i = 0; i < head; i++) rows.push({ kind: 'same', text: a[i], a: i + 1, b: i + 1 });
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  for (const step of middle(midA, midB)) {
    if (step.kind === 'same') rows.push({ kind: 'same', text: midA[step.i], a: head + step.i + 1, b: head + step.j + 1 });
    else if (step.kind === 'del') rows.push({ kind: 'del', text: midA[step.i], a: head + step.i + 1, b: 0 });
    else rows.push({ kind: 'add', text: midB[step.j], a: 0, b: head + step.j + 1 });
  }
  for (let i = 0; i < tail; i++) rows.push({ kind: 'same', text: a[a.length - tail + i], a: a.length - tail + i + 1, b: b.length - tail + i + 1 });
  return rows;
}

type Step = { kind: 'same' | 'del' | 'add'; i: number; j: number };

/** Myers' shortest edit script. */
function middle(a: string[], b: string[]): Step[] {
  const n = a.length;
  const m = b.length;
  const plain = (): Step[] => [...a.map((_, i) => ({ kind: 'del' as const, i, j: 0 })), ...b.map((_, j) => ({ kind: 'add' as const, i: 0, j }))];
  if (!n || !m) return plain();
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return plain();
  const steps: Step[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const was = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && was[offset + k - 1] < was[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = was[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x -= 1; y -= 1; steps.push({ kind: 'same', i: x, j: y }); }
    if (x === prevX) { y -= 1; steps.push({ kind: 'add', i: x, j: y }); } else { x -= 1; steps.push({ kind: 'del', i: x, j: y }); }
  }
  while (x > 0 && y > 0) { x -= 1; y -= 1; steps.push({ kind: 'same', i: x, j: y }); }
  return steps.reverse();
}

function fold(rows: DiffRow[], context: number): DiffRow[] {
  const near = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, i) => {
    if (row.kind === 'same') return;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) near[j] = true;
  });
  const out: DiffRow[] = [];
  let hidden = 0;
  rows.forEach((row, i) => {
    if (near[i]) {
      if (hidden) { out.push({ kind: 'gap', text: '', a: hidden, b: hidden }); hidden = 0; }
      out.push(row);
    } else hidden += 1;
  });
  if (hidden) out.push({ kind: 'gap', text: '', a: hidden, b: hidden });
  return out;
}
