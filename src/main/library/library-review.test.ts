import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Library } from './library-manager';
import { LibraryStore, canonical } from './library-core';
import { fullDiff, lineDiff, reviewId, MAX_KEPT_BYTES } from './library-review';

const key = crypto.randomBytes(32);
const fresh = (name: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `vibe-${name}-`)));
const builtWorker = [path.join(__dirname, 'library-worker.js'), path.join(process.cwd(), 'dist', 'main', 'library', 'library-worker.js')].find(p => fs.existsSync(p)) || '';
const withWorker = builtWorker ? it : it.skip;
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const withGit = hasGit ? it : it.skip;

/** A small project, and a Library beside it. */
function project(files: Record<string, string | Buffer>): { root: string; dir: string; lib: Library; put: (rel: string, text: string | Buffer) => void; get: (rel: string) => string } {
  const root = fresh('project');
  const put = (rel: string, text: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  const dir = fresh('library');
  return { root, dir, lib: new Library({ dir, key }), put, get: rel => fs.readFileSync(path.join(root, rel), 'utf8') };
}

const refused = async (doing: () => Promise<unknown>): Promise<string> => {
  try { await doing(); } catch (e) { return (e as Error).message; }
  return '';
};

describe('review', () => {
  it('says nothing has been started until the person starts it, and then that nothing is unread', async () => {
    const { root, lib } = project({ 'a.txt': 'one\n' });
    const before = await lib.reviewLook(root);
    expect(before.started).toBe(false);
    expect(before.changes).toEqual([]);
    expect(await refused(() => lib.reviewDiff(root, 'a.txt'))).toContain('No review has been started');
    const made = await lib.reviewStart(root);
    expect(made.watched).toBe(1);
    const after = await lib.reviewLook(root);
    expect(after).toMatchObject({ started: true, intact: true, watched: 1, changes: [] });
    expect(lib.history().lines.map(l => l.action)).toEqual(['review started by you']);
  });

  it('shows every file changed, added or removed, whoever changed it, and nothing else', async () => {
    const { root, lib, put } = project({ 'src/main.c': 'int main() {\n  return 0;\n}\n', 'notes.md': 'keep\n', 'old.txt': 'going\n', 'node_modules/dep/index.js': 'x\n', 'same.txt': 'same\n' });
    await lib.reviewStart(root);
    put('src/main.c', 'int main() {\n  puts("hi");\n  return 0;\n}\n');
    put('src/new.c', 'int helper;\n');
    fs.rmSync(path.join(root, 'old.txt'));
    put('node_modules/dep/index.js', 'changed, and never watched\n');
    // Written again with the same words: not a change.
    put('same.txt', 'same\n');
    const seen = await lib.reviewLook(root);
    expect(seen.changes.map(c => `${c.state} ${c.path}`)).toEqual(['removed old.txt', 'changed src/main.c', 'added src/new.c']);
    expect(seen.changes.every(c => c.restorable)).toBe(true);
    // Looking changed nothing, in the project or in the record.
    const again = await lib.reviewLook(root, true);
    expect(again.digest).toBe(seen.digest);
    expect(again.changes.length).toBe(3);

    const d = await lib.reviewDiff(root, 'src/main.c');
    expect(d).toMatchObject({ state: 'changed', added: 1, removed: 0 });
    expect(d.rows.map(r => `${r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}${r.text}`)).toEqual([' int main() {', '+  puts("hi");', '   return 0;', ' }']);
    expect((await lib.reviewDiff(root, 'src/new.c')).rows.map(r => r.kind)).toEqual(['add']);
    expect((await lib.reviewDiff(root, 'old.txt')).rows.map(r => r.kind)).toEqual(['del']);
    for (const outside of ['../other', '/etc/passwd', 'src/../../x', '']) expect(await refused(() => lib.reviewDiff(root, outside))).toMatch(/not a file in this project|not in this project/);
  });

  it('takes a file as read only when the person says so, and only as they saw it', async () => {
    const { root, lib, put } = project({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    await lib.reviewStart(root);
    put('a.txt', 'one\nand more\n');
    put('b.txt', 'two!\n');
    const seen = await lib.reviewLook(root);
    const a = seen.changes.find(c => c.path === 'a.txt')!;
    // The file moves on after it was shown: what was shown is not what would be accepted.
    put('a.txt', 'one\nand something else entirely\n');
    expect(await refused(() => lib.reviewUnderstood(root, 'a.txt', a.now))).toContain('changed since you looked');
    expect((await lib.reviewLook(root)).changes.length).toBe(2);
    const now = (await lib.reviewLook(root)).changes.find(c => c.path === 'a.txt')!;
    await lib.reviewUnderstood(root, 'a.txt', now.now);
    const left = await lib.reviewLook(root);
    expect(left.changes.map(c => c.path)).toEqual(['b.txt']);
    expect(left.intact).toBe(true);
    // The record now holds the accepted contents: a later change is measured from them.
    put('a.txt', 'one\n');
    const d = await lib.reviewDiff(root, 'a.txt');
    expect(d.rows.filter(r => r.kind === 'del').map(r => r.text)).toEqual(['and something else entirely']);
    const h = lib.history();
    expect(h.brokenAt).toBeNull();
    expect(h.lines.map(l => `${l.action}: ${l.title}`).slice(1)).toEqual(['file read and accepted by you: a.txt']);
    expect(h.lines[1].digest).toBe(now.now);
  });

  it('puts a file back exactly as it was, and sets aside what it replaced', async () => {
    const picture = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    const { root, lib, put, get, dir } = project({ 'keep/a.txt': 'first\nsecond\n', 'gone/deep/b.txt': 'was here\n', 'pic.bin': picture });
    await lib.reviewStart(root);
    put('keep/a.txt', 'first\nSECOND, rewritten\n');
    put('added.txt', 'made by something\n');
    put('pic.bin', Buffer.from([9, 9, 9, 0]));
    fs.rmSync(path.join(root, 'gone'), { recursive: true });
    const seen = await lib.reviewLook(root);
    const of = (rel: string) => seen.changes.find(c => c.path === rel)!;

    const back = await lib.reviewPutBack(root, 'keep/a.txt', of('keep/a.txt').now);
    expect(get('keep/a.txt')).toBe('first\nsecond\n');
    expect(fs.readFileSync(back.setAside, 'utf8')).toBe('first\nSECOND, rewritten\n');
    expect(back.setAside.startsWith(dir)).toBe(true);

    await lib.reviewPutBack(root, 'gone/deep/b.txt', of('gone/deep/b.txt').now);
    expect(get('gone/deep/b.txt')).toBe('was here\n');

    const removed = await lib.reviewPutBack(root, 'added.txt', of('added.txt').now);
    expect(fs.existsSync(path.join(root, 'added.txt'))).toBe(false);
    expect(fs.readFileSync(removed.setAside, 'utf8')).toBe('made by something\n');

    expect((await lib.reviewDiff(root, 'pic.bin')).unshown).toContain('not a text file');
    await lib.reviewPutBack(root, 'pic.bin', of('pic.bin').now);
    expect(Buffer.compare(fs.readFileSync(path.join(root, 'pic.bin')), picture)).toBe(0);

    const after = await lib.reviewLook(root, true);
    expect(after.changes).toEqual([]);
    expect(after.intact).toBe(true);
    expect(lib.history().lines.filter(l => l.action.startsWith('file put back')).map(l => l.title)).toEqual(['keep/a.txt', 'gone/deep/b.txt', 'added.txt', 'pic.bin']);
    expect(lib.history().brokenAt).toBeNull();

    // Not what was shown: not touched.
    put('keep/a.txt', 'changed again\n');
    const shown = (await lib.reviewLook(root)).changes[0].now;
    put('keep/a.txt', 'and again\n');
    expect(await refused(() => lib.reviewPutBack(root, 'keep/a.txt', shown))).toContain('changed since you looked');
    expect(get('keep/a.txt')).toBe('and again\n');
  });

  it('will not put a file back through a link that leaves the project, or from a copy that was altered', async () => {
    const { root, lib, put, get, dir } = project({ 'inside/a.txt': 'mine\n', 'b.txt': 'b\n' });
    await lib.reviewStart(root);
    const elsewhere = fresh('elsewhere');
    fs.writeFileSync(path.join(elsewhere, 'a.txt'), 'someone else\'s file\n');
    fs.rmSync(path.join(root, 'inside'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(root, 'inside'));
    const seen = await lib.reviewLook(root);
    const a = seen.changes.find(c => c.path === 'inside/a.txt')!;
    const said = await refused(() => lib.reviewPutBack(root, 'inside/a.txt', a.now));
    expect(said).toContain('leaves the project');
    expect(fs.readFileSync(path.join(elsewhere, 'a.txt'), 'utf8')).toBe('someone else\'s file\n');

    // The kept copy of b.txt is altered where it is stored.
    put('b.txt', 'b, changed\n');
    const blobs = path.join(dir, 'review', reviewId(root), 'blobs');
    const b = (await lib.reviewLook(root)).changes.find(c => c.path === 'b.txt')!;
    fs.writeFileSync(path.join(blobs, b.before), 'not what b.txt held\n');
    expect(await refused(() => lib.reviewPutBack(root, 'b.txt', b.now))).toContain('missing or was altered');
    expect((await lib.reviewDiff(root, 'b.txt')).unshown).toContain('missing or was altered');
    expect(get('b.txt')).toBe('b, changed\n');
  });

  it('keeps a question on a file, which stays unread until it is read or put back', async () => {
    const { root, lib, put } = project({ 'a.txt': 'one\n' });
    await lib.reviewStart(root);
    put('a.txt', 'two\n');
    const first = (await lib.reviewLook(root)).changes[0];
    await lib.reviewQuestion(root, 'a.txt', first.now, '  Why was this changed at all?  ');
    let seen = (await lib.reviewLook(root)).changes;
    expect(seen.length).toBe(1);
    expect(seen[0].question).toMatchObject({ note: 'Why was this changed at all?', stale: false });
    put('a.txt', 'three\n');
    seen = (await lib.reviewLook(root)).changes;
    expect(seen[0].question!.stale).toBe(true);
    await lib.reviewUnderstood(root, 'a.txt', seen[0].now);
    put('a.txt', 'four\n');
    expect((await lib.reviewLook(root)).changes[0].question).toBeUndefined();
    expect(lib.history().lines.map(l => l.action)).toEqual(['review started by you', 'file questioned by you', 'file read and accepted by you']);
  });

  it('notices a record changed outside Vibe, and then changes nothing until the review is started again', async () => {
    const { root, lib, put, get, dir } = project({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
    await lib.reviewStart(root);
    put('a.txt', 'one, with something slipped in\n');
    const honest = await lib.reviewLook(root);
    expect(honest.changes.length).toBe(1);
    // Something rewrites the record so that the change looks already read.
    const file = path.join(dir, 'review', reviewId(root), 'record.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const stat = fs.statSync(path.join(root, 'a.txt'));
    record.files['a.txt'] = { hash: honest.changes[0].now, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs), kept: true };
    fs.writeFileSync(file, JSON.stringify(record));
    const fooled = await lib.reviewLook(root);
    expect(fooled.changes).toEqual([]);
    expect(fooled.intact).toBe(false); // and the panel says so
    put('b.txt', 'b2\n');
    const b = (await lib.reviewLook(root)).changes[0];
    for (const doing of [() => lib.reviewUnderstood(root, 'b.txt', b.now), () => lib.reviewPutBack(root, 'b.txt', b.now), () => lib.reviewQuestion(root, 'b.txt', b.now, 'why')]) {
      expect(await refused(doing)).toContain('changed outside Vibe');
    }
    expect(get('b.txt')).toBe('b2\n');
    // A seal copied from another project's record is no better.
    fs.writeFileSync(path.join(dir, 'review', reviewId(root), 'seal.json'), JSON.stringify({ digest: fooled.digest, mark: 'f'.repeat(64) }));
    expect((await lib.reviewLook(root)).intact).toBe(false);
    await lib.reviewStart(root);
    expect(await lib.reviewLook(root)).toMatchObject({ intact: true, changes: [] });
    expect(lib.history().lines[lib.history().lines.length - 1].action).toBe('review started again by you (everything taken as read)');
  });

  it('reads every file when asked to, and says when it has not', async () => {
    const { root, lib } = project({ 'a.txt': 'aaaa\n' });
    await lib.reviewStart(root);
    // Same length, and the time set back to what it was: only reading the file shows it.
    const file = path.join(root, 'a.txt');
    const stat = fs.statSync(file);
    fs.writeFileSync(file, 'bbbb\n');
    fs.utimesSync(file, stat.atime, stat.mtime);
    const quick = await lib.reviewLook(root);
    expect(quick.thorough).toBe(false);
    const whole = await lib.reviewLook(root, true);
    expect(whole.thorough).toBe(true);
    expect(whole.changes.map(c => c.path)).toEqual(['a.txt']);
    // (Whether the quick look catches it depends on how finely this disk keeps times.)
    expect(quick.changes.length <= 1).toBe(true);
  });

  it('watches a large file by its hash: it can be read and accepted, not shown or put back', async () => {
    const big = Buffer.alloc(MAX_KEPT_BYTES + 10, 'a');
    const { root, lib, put } = project({ 'big.log': big, 'small.txt': 's\n' });
    const made = await lib.reviewStart(root);
    expect(made.unkept).toBe(1);
    put('big.log', Buffer.concat([big, Buffer.from('more')]));
    const c = (await lib.reviewLook(root)).changes[0];
    expect(c).toMatchObject({ path: 'big.log', state: 'changed', restorable: false });
    expect((await lib.reviewDiff(root, 'big.log')).unshown).toContain('too large to keep a copy');
    expect(await refused(() => lib.reviewPutBack(root, 'big.log', c.now))).toContain('too large to keep a copy');
    await lib.reviewUnderstood(root, 'big.log', c.now);
    expect((await lib.reviewLook(root, true)).changes).toEqual([]);
  });

  withGit('in a git project, watches what git would: untracked files too, ignored files not', async () => {
    const { root, lib, put } = project({ 'a.txt': 'a\n', '.gitignore': 'build/\n*.secret\n', 'build/out.o': 'o\n' });
    execFileSync('git', ['-C', root, 'init', '-q']);
    const made = await lib.reviewStart(root);
    expect(made.via).toBe('git');
    expect(made.watched).toBe(2); // a.txt and .gitignore
    put('build/out.o', 'rebuilt\n');
    put('token.secret', 'x\n');
    put('untracked.txt', 'new\n');
    put('.vibe/wiki/page.md', 'the agent\'s own notes\n');
    put('packages/app/.vibe/state.json', 'nested vibe metadata\n');
    put('.git/hooks/pre-commit', '#!/bin/sh\n');
    expect((await lib.reviewLook(root, true)).changes.map(c => `${c.state} ${c.path}`)).toEqual(['added untracked.txt']);
    // Direct .git and .vibe paths must be rejected by inside().
    for (const bad of ['.git/config', '.vibe/notes.md', 'packages/app/.vibe/state.json', 'sub/.git/HEAD']) {
      expect(await refused(() => lib.reviewDiff(root, bad))).toContain('not a file in this project');
    }
  });

  withGit('detects parent git repo when reviewing a subdirectory and respects parent .gitignore (D-60)', async () => {
    const { root, put } = project({ '.gitignore': '*.ignored\n', 'sub/keep.txt': 'ok\n', 'sub/skip.ignored': 'no\n' });
    execFileSync('git', ['-C', root, 'init', '-q']);
    const subRoot = path.join(root, 'sub');
    const lib = new Library({ dir: fresh('library'), key });
    const made = await lib.reviewStart(subRoot);
    expect(made.via).toBe('git');
    expect(made.watched).toBe(1); // only keep.txt
    put('sub/new.ignored', 'still ignored\n');
    put('sub/deep/.vibe/cache.json', 'ignored vibe dir\n');
    put('sub/new.txt', 'watched\n');
    expect((await lib.reviewLook(subRoot, true)).changes.map(c => `${c.state} ${c.path}`)).toEqual(['added new.txt']);
  });

  it('ends a review without touching the project', async () => {
    const { root, lib, put, get, dir } = project({ 'a.txt': 'one\n' });
    await lib.reviewStart(root);
    put('a.txt', 'two\n');
    await lib.reviewStop(root);
    expect(get('a.txt')).toBe('two\n');
    expect(fs.existsSync(path.join(dir, 'review', reviewId(root)))).toBe(false);
    expect((await lib.reviewLook(root)).started).toBe(false);
    expect(await refused(() => lib.reviewUnderstood(root, 'a.txt', ''))).toContain('Start the review again');
  });

  it('seals the files an entry is about with the entry, and leaves older seals good', () => {
    const dir = fresh('library');
    const store = new LibraryStore(dir, key);
    const plain = store.approve({ title: 'No file', body: 'About nothing in particular.', quotes: [] });
    const about = store.approve({ title: 'Why main.c prints', body: 'It greets the user.', quotes: [], files: ['/p/src/main.c', '/p/src/main.c', '  ', '/p/a.c'] });
    expect(about.files).toEqual(['/p/a.c', '/p/src/main.c']);
    expect('files' in plain).toBe(false);
    // An entry with no files is sealed exactly as entries were before there were any.
    const old = crypto.createHmac('sha256', key).update(canonical({ id: plain.id, title: plain.title, body: plain.body, quotes: plain.quotes, approvedAt: plain.approvedAt, draftedBy: plain.draftedBy, sourceDigests: plain.sourceDigests }), 'utf8').digest('hex');
    expect(plain.seal).toBe(old);
    expect(store.sealed(about)).toBe(true);
    expect(store.sealed({ ...about, files: ['/p/other.c'] })).toBe(false);
    expect(store.sealed({ ...about, files: undefined })).toBe(false);
    // Changing an entry keeps or changes its files as the person left them.
    const moved = store.approve({ title: about.title, body: about.body, quotes: [], files: [] }, { replaces: about.id });
    expect('files' in moved).toBe(false);
  });

  withWorker('reads the project in the Library\'s own process', async () => {
    const { root, dir, put } = project({ 'a.txt': 'one\n' });
    const lib = new Library({ dir, key, workerPath: builtWorker, execPath: process.execPath, idleMs: 200 });
    await lib.reviewStart(root);
    put('a.txt', 'two\n');
    const seen = await lib.reviewLook(root);
    expect(seen.changes.length).toBe(1);
    expect(seen.intact).toBe(true);
    await lib.reviewPutBack(root, 'a.txt', seen.changes[0].now);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\n');
    expect(lib.started).toBe(1);
    lib.stop();
  });
});

describe('comparing two texts', () => {
  const pick = (seed: { n: number }, k: number) => { seed.n = (seed.n * 1103515245 + 12345) & 0x7fffffff; return seed.n % k; };
  /** The longest run of lines two texts share, in order: the plain slow way. */
  const shared = (a: string[], b: string[]): number => {
    const t = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) t[i][j] = a[i - 1] === b[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], t[i][j - 1]);
    return t[a.length][b.length];
  };

  it('accounts for every line of both, in order, and keeps as many lines as can be kept', () => {
    const seed = { n: 7 };
    for (let round = 0; round < 3000; round++) {
      const words = ['a', 'b', 'c', 'd', '', 'e e'].slice(0, 2 + pick(seed, 5));
      const a = Array.from({ length: pick(seed, 14) }, () => words[pick(seed, words.length)]);
      const b = pick(seed, 4) === 0 ? a.slice() : Array.from({ length: pick(seed, 14) }, () => words[pick(seed, words.length)]);
      const rows = fullDiff(a, b);
      expect(rows.filter(r => r.kind !== 'add').map(r => r.text)).toEqual(a);
      expect(rows.filter(r => r.kind !== 'del').map(r => r.text)).toEqual(b);
      expect(rows.filter(r => r.kind !== 'add').map(r => r.a)).toEqual(a.map((_, i) => i + 1));
      expect(rows.filter(r => r.kind !== 'del').map(r => r.b)).toEqual(b.map((_, i) => i + 1));
      expect(rows.filter(r => r.kind === 'same').length).toBe(shared(a, b));
    }
  });

  it('folds long unchanged stretches, and still shows every change', () => {
    const before = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
    const after = before.slice();
    after[99] = 'line one hundred';
    after.push('a new last line');
    const rows = lineDiff(before.join('\n') + '\n', after.join('\n') + '\n');
    expect(rows.map(r => (r.kind === 'gap' ? `...${r.a}` : `${r.kind} ${r.text}`))).toEqual([
      '...96', 'same line 97', 'same line 98', 'same line 99', 'del line 100', 'add line one hundred', 'same line 101', 'same line 102', 'same line 103',
      '...94', 'same line 198', 'same line 199', 'same line 200', 'add a new last line',
    ]);
    expect(lineDiff('', '')).toEqual([]);
    expect(lineDiff('same\n', 'same\n')).toEqual([{ kind: 'gap', text: '', a: 1, b: 1 }]);
    expect(lineDiff('a\r\nb\r\n', 'a\nb\n').every(r => r.kind === 'gap')).toBe(true);
    // Two texts with nothing in common, far past what is worked out exactly: still every line.
    const left = Array.from({ length: 5000 }, (_, i) => `l${i}`);
    const right = Array.from({ length: 5000 }, (_, i) => `r${i}`);
    const far = fullDiff(left, right);
    expect(far.filter(r => r.kind === 'del').length).toBe(5000);
    expect(far.filter(r => r.kind === 'add').length).toBe(5000);
  });
});
