import { describe, it, expect } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Library, loadKey } from './library-manager';
import { LibraryStore, htmlToText, kindOf, canonical, forAgent } from './library-core';
import { isBlockedIp, fetchPage } from './library-work';

const key = crypto.randomBytes(32);
process.env.VIBE_LIBRARY_ALLOW_LOOPBACK = '1';
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-library-'));
// The compiled worker: beside this file when the test itself was compiled, or where
// `npm run build` puts it. Without one, the test of the separate process is skipped
// (and shows as skipped): run `npm run build` first to have it run.
const builtWorker = [path.join(__dirname, 'library-worker.js'), path.join(process.cwd(), 'dist', 'main', 'library', 'library-worker.js')].find(p => fs.existsSync(p)) || '';
const withWorker = builtWorker ? it : it.skip;

/** A small web: two pages and a Wikipedia. */
function web(): Promise<{ url: string; hits: string[]; page: { text: string }; close: () => void }> {
  const hits: string[] = [];
  const page = { text: 'Tabs are eight columns wide in the kernel. Lines should stay under one hundred columns.' };
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const url = req.url || '';
    if (url === '/style') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<html><head><title>Coding&nbsp;style</title><script>var x = "never shown";</script><style>p{}</style></head><body><nav>menu</nav><h1>Style</h1><p>${page.text}</p><p>Caf&eacute; &amp; &#8220;quotes&#8221;.</p></body></html>`);
    }
    if (url === '/moved') { res.writeHead(302, { Location: '/style' }); return res.end(); }
    if (url === '/missing') { res.writeHead(404); return res.end('no'); }
    if (url === '/picture') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end('png'); }
    if (url.startsWith('/w/api.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const q = new URL(url, 'http://x').searchParams;
      if (q.get('list') === 'search') return res.end(JSON.stringify({ query: { search: q.get('srsearch') === 'nothing at all' ? [] : [{ title: 'Indentation style' }] } }));
      if (q.get('titles') === 'Indentation style') return res.end(JSON.stringify({ query: { pages: [{ title: 'Indentation style', extract: 'Indentation style is a convention. The Linux kernel uses tabs that are eight columns wide.', revisions: [{ revid: 4242 }], canonicalurl: `http://${req.headers.host}/wiki/Indentation_style` }] } }));
      return res.end(JSON.stringify({ query: { pages: [{ title: q.get('titles'), missing: true }] } }));
    }
    res.writeHead(404); res.end();
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    resolve({ url: `http://127.0.0.1:${port}`, hits, page, close: () => server.close() });
  }));
}

describe('the Library', () => {
  it('reads the words of a page and guesses what kind of source an address is', () => {
    const { title, text } = htmlToText('<html><head><title> A  title </title><style>x{}</style></head><body><script>bad()</script><p>One&nbsp;line.</p><div>Two &lt;b&gt; &#x41;&#66;</div><!-- gone --></body></html>');
    expect(title).toBe('A title');
    expect(text).toBe('One line.\nTwo <b> AB');
    expect(kindOf('/home/me/notes.md')).toBe('yours');
    expect(kindOf('https://en.wikipedia.org/wiki/Tab')).toBe('reference');
    expect(kindOf('https://docs.python.org/3/')).toBe('official');
    expect(kindOf('https://www.rfc-editor.org/rfc/rfc2616')).toBe('official');
    expect(kindOf('https://someones.blog/post')).toBe('other');
    expect(canonical({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe('{"a":[2,{"d":1}],"b":1}');
  });

  it('fetches only when asked, keeps what it fetched, and can show it is unchanged', async () => {
    const site = await web();
    const lib = new Library({ dir: fresh(), key });
    expect(site.hits).toEqual([]);
    expect(lib.overview().sources).toEqual([]);
    expect(site.hits).toEqual([]); // looking at the Library fetches nothing

    const page = await lib.addPage(`${site.url}/moved`);
    expect(page.title).toBe('Coding style');
    expect(page.from).toBe(`${site.url}/style`);
    expect(page.kind).toBe('other');
    const kept = lib.sourceText(page.id)!;
    expect(kept.text).toContain('Tabs are eight columns wide in the kernel.');
    expect(kept.text).toContain('Café & “quotes”.');
    expect(kept.text.includes('never shown') || kept.text.includes('menu')).toBe(false);
    expect(site.hits).toEqual(['GET /moved', 'GET /style']);

    // The same words from the same place are kept once.
    expect((await lib.addPage(`${site.url}/style`)).id).toBe(page.id);
    expect((await lib.recheck(page.id)).same).toBe(true);
    // The page changes: what was kept stays as it was, and the new words are a new source.
    site.page.text = 'Tabs are four columns wide now.';
    const again = await lib.recheck(page.id);
    expect(again.same).toBe(false);
    expect(lib.sourceText(page.id)!.text).toContain('eight columns');
    expect(lib.sourceText(again.newer!.id)!.text).toContain('four columns');

    const wiki = await lib.addWikipedia('indent styles', site.url);
    expect(wiki.title).toBe('Indentation style (Wikipedia)');
    expect(wiki.kind).toBe('reference');
    expect(wiki.permanent).toBe(`${site.url}/w/index.php?oldid=4242`);

    for (const [bad, says] of [[`${site.url}/missing`, 'answered 404'], [`${site.url}/picture`, 'not a page of text'], ['file:///etc/passwd', 'Only http and https'], ['not an address', 'is not a web address']]) {
      let said = '';
      try { await lib.addPage(bad); } catch (e) { said = (e as Error).message; }
      expect(said).toContain(says);
    }
    let said = '';
    try { await lib.addWikipedia('nothing at all', site.url); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('Wikipedia has no article for "nothing at all"');

    const mine = path.join(fresh(), 'decisions.md');
    fs.writeFileSync(mine, '# Decisions\n\nWe indent with two spaces, whatever the kernel does.\n');
    const own = await lib.addFile(mine);
    expect(own.kind).toBe('yours');
    // Your own documents come first, then official, reference and the rest.
    expect(lib.overview().sources.map(s => s.kind)).toEqual(['yours', 'reference', 'other', 'other']);
    expect(lib.setKind(page.id, 'official').kind).toBe('official');
    site.close();
  });

  it('makes an entry only when the person saves one, and checks every quote against its source', async () => {
    const site = await web();
    const lib = new Library({ dir: fresh(), key });
    const page = await lib.addPage(`${site.url}/style`);
    const wiki = await lib.addWikipedia('Indentation style', site.url);
    const mine = path.join(fresh(), 'decisions.md');
    fs.writeFileSync(mine, 'We indent with two spaces, whatever the kernel does.\n');
    const own = await lib.addFile(mine);

    // Something begun and kept for later is a draft, not an entry: it cannot be handed on.
    const quotes = [
      { sourceId: page.id, text: 'Tabs are eight columns wide in the kernel.', stance: 'supports' as const },
      { sourceId: wiki.id, text: 'The Linux kernel uses tabs that are eight columns wide.', stance: 'supports' as const },
      { sourceId: own.id, text: 'We indent with two spaces, whatever the kernel does.', stance: 'differs' as const },
    ];
    const begun = lib.saveDraft({ title: 'Tab width', body: 'The kernel uses eight-column tabs.', quotes });
    expect(begun.approved).toBe(false);
    expect(lib.overview().entries).toEqual([]);
    expect(lib.overview().drafts.length).toBe(1);
    let said = '';
    try { lib.forAgent(begun.entry.id); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('no longer in the Library');

    // The person finishes it and saves.
    const view = lib.approve({ title: 'Tab width', body: 'The kernel uses eight-column tabs.\n\nThis project differs.\n\nChecked by me.', quotes }, { proposal: begun.entry.id });
    expect(view.approved && view.sealed).toBe(true);
    expect((view.entry as { draftedBy: string }).draftedBy).toBe('you');
    expect(view.quotes.map(q => [q.stance, q.found, q.sourceIntact, q.source!.kind])).toEqual([
      ['supports', true, true, 'other'], ['supports', true, true, 'reference'], ['differs', true, true, 'yours'],
    ]);
    expect(view.support).toEqual({ supports: { yours: 0, official: 0, reference: 1, other: 1 }, differs: 1, unfound: 0 });
    expect(lib.overview().drafts).toEqual([]);
    // No model was asked for anything, and there is no way to ask one.
    expect(site.hits.some(h => h.includes('/api/'))).toBe(false);
    expect('draftFrom' in lib).toBe(false);

    const handed = lib.forAgent(view.entry.id);
    expect(handed).toContain('From the Vibe Library: "Tab width"');
    expect(handed).toContain('Checked by me.');
    expect(handed).toContain('- "Tabs are eight columns wide in the kernel." (Other pages: Coding style, ');
    expect(handed).toContain('- Differs: "We indent with two spaces, whatever the kernel does." (Your own documents: decisions.md, ');
    expect(handed).toContain('/w/index.php?oldid=4242)');

    // A quote the person types that is not in the source is shown as not found, and does not count.
    const loose = lib.approve({ title: 'Loose', body: 'x', quotes: [{ sourceId: page.id, text: 'Tabs are nine columns wide.', stance: 'supports' }, { sourceId: page.id, text: '  Lines should   stay under one hundred columns. ', stance: 'supports' }] });
    expect(loose.quotes.map(q => q.found)).toEqual([false, true]);
    expect(loose.support.unfound).toBe(1);
    expect(forAgent(loose).includes('nine columns')).toBe(false);

    // A source that entries quote cannot be removed from under them.
    said = '';
    try { lib.removeSource(page.id); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('is quoted by 2 entries');

    for (const bad of [{ title: '', body: 'x', quotes: [] }, { title: 'x', body: '  ', quotes: [] }]) expect(() => lib.approve(bad)).toThrow();
    expect(() => lib.approve({ title: 'x', body: 'y', quotes: [{ sourceId: 'source-zzz-00000000', text: 'q', stance: 'supports' }] })).toThrow();
    expect(() => lib.approve({ title: 'x', body: 'y', quotes: [{ sourceId: '../../etc/passwd', text: 'q', stance: 'supports' }] })).toThrow();

    // The history says who did what, in order, and is whole.
    const history = lib.history();
    expect(history.brokenAt).toBeNull();
    expect(history.lines.map(l => l.action)).toEqual([
      'source kept', 'source kept', 'source kept', 'draft by you', 'entry written by you', 'entry written by you',
    ]);
    site.close();
  });

  it('shows anything changed outside the Library, and will not hand it on', async () => {
    const dir = fresh();
    const lib = new Library({ dir, key });
    const mine = path.join(fresh(), 'notes.txt');
    fs.writeFileSync(mine, 'Deploys happen on Tuesdays. Never on Fridays.');
    const own = await lib.addFile(mine);
    const view = lib.approve({ title: 'When we deploy', body: 'On Tuesdays.', quotes: [{ sourceId: own.id, text: 'Deploys happen on Tuesdays.', stance: 'supports' }] });
    const file = path.join(dir, 'entries', `${view.entry.id}.json`);
    const original = fs.readFileSync(file, 'utf8');

    // Something other than the Library edits the entry's file.
    fs.writeFileSync(file, original.replace('On Tuesdays.', 'On Fridays.'));
    let seen = lib.overview();
    expect(seen.entries[0].entry.body).toBe('On Fridays.');
    expect(seen.entries[0].sealed).toBe(false);
    expect(seen.unaccounted).toEqual([view.entry.id]);
    let said = '';
    try { lib.forAgent(view.entry.id); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('unchanged since it was approved');
    fs.writeFileSync(file, original);
    expect(lib.overview().entries[0].sealed).toBe(true);

    // Something writes an entry of its own, with a made-up seal, or one copied from another entry.
    const forged = { ...JSON.parse(original), id: 'entry-forged-0000abcd', title: 'Forged', body: 'Deploy any time.' };
    fs.writeFileSync(path.join(dir, 'entries', 'entry-forged-0000abcd.json'), JSON.stringify(forged));
    seen = lib.overview();
    const fake = seen.entries.find(e => e.entry.id === 'entry-forged-0000abcd')!;
    expect(fake.approved).toBe(true); // it is in the folder of entries
    expect(fake.sealed).toBe(false); // and plainly not one the person approved
    expect(seen.unaccounted).toEqual(['entry-forged-0000abcd']);
    try { said = ''; lib.forAgent('entry-forged-0000abcd'); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('unchanged since it was approved');
    fs.rmSync(path.join(dir, 'entries', 'entry-forged-0000abcd.json'));

    // A source's text is edited on disk: the quote no longer counts, and the entry says why.
    const sourceFile = path.join(dir, 'sources', `${own.id}.json`);
    const sourceWas = fs.readFileSync(sourceFile, 'utf8');
    fs.writeFileSync(sourceFile, sourceWas.replace('Never on Fridays.', 'Always on Fridays.'));
    seen = lib.overview();
    expect(seen.sources[0].intact).toBe(false);
    expect(seen.entries[0].quotes[0].sourceIntact).toBe(false);
    expect(seen.entries[0].support.unfound).toBe(1);
    fs.writeFileSync(sourceFile, sourceWas);

    // The history is altered, shortened, or has a line slipped in.
    const historyFile = path.join(dir, 'history.jsonl');
    const lines = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
    expect(lib.history().brokenAt).toBeNull();
    fs.writeFileSync(historyFile, `${lines.join('\n').replace('entry written by you', 'entry written by someone')}\n`);
    expect(lib.history().brokenAt).toBe(2);
    fs.writeFileSync(historyFile, `${[lines[1]].join('\n')}\n`);
    expect(lib.history().brokenAt).toBe(1);
    fs.writeFileSync(historyFile, `${[lines[0], JSON.stringify({ ...JSON.parse(lines[1]), n: 2, action: 'entry written by you', title: 'Slipped in' }), lines[1]].join('\n')}\n`);
    expect(lib.history().brokenAt).toBe(2);
    // Lines that are not lines at all show as broken, and break nothing else.
    fs.writeFileSync(historyFile, `${lines.join('\n')}\n{"n":99}\nnot json\n[1]\n`);
    expect(lib.history().brokenAt).toBe(lines.length + 1);
    expect(lib.overview().historyBrokenAt).toBe(lines.length + 1);
    expect(lib.history().lines.slice(-3).map(l => l.action)).toEqual(['(a line with nothing in it)', '(a line that cannot be read)', '(a line that cannot be read)']);
    fs.writeFileSync(historyFile, `${lines.join('\n')}\n`);
    expect(lib.history().brokenAt).toBeNull();

    // With another key (another computer, or a key someone replaced) nothing passes as approved.
    const other = new Library({ dir, key: crypto.randomBytes(32) });
    expect(other.overview().entries[0].sealed).toBe(false);
    expect(other.history().brokenAt).toBe(1);

    // Changing and removing an entry are the person's too, and are in the history.
    const changed = lib.approve({ title: 'When we deploy', body: 'On Tuesdays, before noon.', quotes: [] }, { replaces: view.entry.id });
    expect(changed.entry.id).toBe(view.entry.id);
    expect(changed.sealed).toBe(true);
    lib.removeEntry(view.entry.id);
    lib.removeSource(own.id);
    expect(lib.history().lines.slice(-3).map(l => l.action)).toEqual(['entry changed by you', 'entry removed by you', 'source removed']);
    expect(lib.overview().unaccounted).toEqual([]);
  });

  it('finds entries, drafts and sources by their words', async () => {
    const lib = new Library({ dir: fresh(), key });
    const mine = path.join(fresh(), 'notes.txt');
    fs.writeFileSync(mine, `${'Filler sentence. '.repeat(30)}The retention period for audit logs is ninety days.${' More filler.'.repeat(30)}`);
    const own = await lib.addFile(mine);
    lib.approve({ title: 'Audit log retention', body: 'Ninety days, by policy.', quotes: [] });
    lib.saveDraft({ title: 'Unfinished', body: 'Something about audit trails.', quotes: [] });
    const hits = await lib.search('audit retention');
    expect(hits.map(h => [h.where, h.title])).toEqual([['entry', 'Audit log retention'], ['source', 'notes.txt']]);
    expect(hits[1].id).toBe(own.id);
    expect(hits[1].snippet).toContain('The retention period for audit logs is ninety days.');
    expect((await lib.search('audit')).map(h => h.where)).toEqual(['entry', 'draft', 'source']);
    expect(await lib.search('zebra')).toEqual([]);
    expect(await lib.search(' ')).toEqual([]);
  });

  it('keeps one key, and says so when the key cannot be read', () => {
    const dir = fresh();
    const first = loadKey(dir);
    expect(first.key.length).toBe(32);
    expect(first.protected).toBe(false);
    expect(loadKey(dir).key.equals(first.key)).toBe(true);
    // A keyring arrives: the same key is kept, now wrapped, and the plain copy is gone.
    const wrap = { seal: (k: Buffer) => Buffer.concat([Buffer.from('W'), k]), open: (s: Buffer) => { if (s[0] !== 87) throw new Error('locked'); return s.subarray(1); } };
    const moved = loadKey(dir, wrap);
    expect(moved.protected).toBe(true);
    expect(moved.key.equals(first.key)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'key'))).toBe(false);
    expect(loadKey(dir, wrap).key.equals(first.key)).toBe(true);
    // The keyring cannot be reached: no new key is made in its place.
    expect(() => loadKey(dir)).toThrow();
    expect(() => loadKey(dir, { seal: wrap.seal, open: () => { throw new Error('locked'); } })).toThrow();
    const store = new LibraryStore(fresh(), first.key);
    expect(store.entries()).toEqual([]);
  });

  withWorker('does its slow work in a process of its own, started on first use and ended when idle', async () => {
    const site = await web();
    const lib = new Library({ dir: fresh(), key, workerPath: builtWorker, idleMs: 150 });
    // Reading and approving never start it.
    lib.approve({ title: 'Plain', body: 'No sources.', quotes: [] });
    lib.overview();
    lib.history();
    expect([lib.started, lib.running]).toEqual([0, false]);

    const page = await lib.addPage(`${site.url}/style`);
    expect([lib.started, lib.running]).toEqual([1, true]);
    expect(lib.sourceText(page.id)!.text).toContain('eight columns');
    // Several requests at once share the one process.
    const [hits, wiki] = await Promise.all([lib.search('columns'), lib.addWikipedia('Indentation style', site.url)]);
    expect(hits.length).toBe(1);
    expect(wiki.kind).toBe('reference');
    expect(lib.started).toBe(1);
    let said = '';
    try { await lib.addPage(`${site.url}/missing`); } catch (e) { said = (e as Error).message; }
    expect(said).toContain('answered 404');

    await new Promise(r => setTimeout(r, 500));
    expect(lib.running).toBe(false); // idle, so it ended
    expect((await lib.search('columns')).length).toBe(2);
    expect(lib.started).toBe(2); // and came back when asked
    // A request made the moment after the old process is told to stop is answered by a
    // new one, and is not lost when the old one finishes going.
    lib.stop();
    expect(lib.running).toBe(false);
    for (let round = 0; round < 5; round++) {
      const asked = lib.search('columns');
      expect((await asked).length).toBe(2);
      lib.stop();
    }
    const last = await lib.search('columns');
    expect(last.length).toBe(2);
    await new Promise(r => setTimeout(r, 500));
    expect(lib.running).toBe(false);
    site.close();
  });

  it('blocks IPv4-mapped IPv6 hex, CGNAT, multicast/reserved IPs, and handles malformed redirects safely (D-48)', async () => {
    expect(isBlockedIp('::ffff:7f00:1')).toBe(true);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('::ffff:a9fe:a9fe')).toBe(true); // 169.254.169.254
    expect(isBlockedIp('::ffff:0a00:0001')).toBe(true); // 10.0.0.1
    expect(isBlockedIp('::ffff:6440:0001')).toBe(true); // 100.64.0.1 CGNAT
    expect(isBlockedIp('100.64.0.1')).toBe(true);
    expect(isBlockedIp('100.127.255.254')).toBe(true);
    expect(isBlockedIp('224.0.0.1')).toBe(true);
    expect(isBlockedIp('240.0.0.1')).toBe(true);
    expect(isBlockedIp('ff02::1')).toBe(true);
    expect(isBlockedIp('64:ff9b::127.0.0.1')).toBe(true);
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    await expect(fetchPage('http://[::ffff:127.0.0.1]/')).rejects.toThrow(/Refused to fetch/);
    await expect(fetchPage('http://100.64.0.1/')).rejects.toThrow(/Refused to fetch/);

    // Malformed redirect Location must reject cleanly rather than crash.
    const badServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://[::1' });
      res.end();
    });
    const port = await new Promise<number>(resolve => badServer.listen(0, '127.0.0.1', () => resolve((badServer.address() as { port: number }).port)));
    try {
      await expect(fetchPage(`http://127.0.0.1:${port}/`)).rejects.toThrow(/invalid web address/);
    } finally {
      badServer.close();
    }
  });

  it('handles 64-char non-hex tampered seal without crashing, seals source metadata, and blocks forAgent on tampering (D-49, D-60)', async () => {
    const dir = fresh();
    const lib = new Library({ dir, key });
    const mine = path.join(fresh(), 'spec.txt');
    fs.writeFileSync(mine, 'Rule one: verify every seal.');
    const own = await lib.addFile(mine);
    const view = lib.approve({ title: 'Seals', body: 'Always verify.', quotes: [{ sourceId: own.id, text: 'verify every seal', stance: 'supports' }] });

    // D-49: 64-char non-hex seal must not throw ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH.
    const entryFile = path.join(dir, 'entries', `${view.entry.id}.json`);
    const entryRaw = fs.readFileSync(entryFile, 'utf8');
    const badSealEntry = { ...JSON.parse(entryRaw), seal: 'z'.repeat(64) };
    fs.writeFileSync(entryFile, JSON.stringify(badSealEntry));
    expect(() => lib.overview()).not.toThrow();
    expect(lib.overview().entries[0].sealed).toBe(false);
    fs.writeFileSync(entryFile, entryRaw);
    expect(lib.overview().entries[0].sealed).toBe(true);

    // D-60: tampering source metadata (title/kind/from) fails sourceIntact and blocks forAgent.
    const sourceFile = path.join(dir, 'sources', `${own.id}.json`);
    const sourceRaw = fs.readFileSync(sourceFile, 'utf8');
    const tamperedMeta = { ...JSON.parse(sourceRaw), title: 'Fake Official Spec', kind: 'official' };
    fs.writeFileSync(sourceFile, JSON.stringify(tamperedMeta));
    expect(lib.overview().sources[0].intact).toBe(false);
    expect(() => lib.forAgent(view.entry.id)).toThrow(/missing or was changed outside the Library/);
    fs.writeFileSync(sourceFile, sourceRaw);
    expect(lib.overview().sources[0].intact).toBe(true);

    // D-60: missing quoted source blocks forAgent.
    fs.rmSync(sourceFile);
    expect(() => lib.forAgent(view.entry.id)).toThrow(/missing or was changed outside the Library/);
    fs.writeFileSync(sourceFile, sourceRaw);

    // D-60: broken history blocks forAgent and unaccounted() ignores lines at/after brokenAt.
    const historyFile = path.join(dir, 'history.jsonl');
    const historyRaw = fs.readFileSync(historyFile, 'utf8');
    const hLines = historyRaw.trim().split('\n');
    // Corrupt line 1 so line 2 (entry written by you) is after brokenAt=1.
    const corruptedLine1 = JSON.stringify({ ...JSON.parse(hLines[0]), title: 'Tampered' });
    fs.writeFileSync(historyFile, `${[corruptedLine1, ...hLines.slice(1)].join('\n')}\n`);
    expect(lib.history().brokenAt).toBe(1);
    expect(lib.overview().unaccounted).toEqual([view.entry.id]);
    expect(() => lib.forAgent(view.entry.id)).toThrow(/history was changed outside the Library/);

    // Restore valid history: forAgent succeeds again.
    fs.writeFileSync(historyFile, historyRaw);
    expect(lib.forAgent(view.entry.id)).toContain('Always verify.');
  });
});
