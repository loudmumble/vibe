/**
 * The Library as the rest of Vibe sees it.
 *
 * Reading what is kept, and approving, are done here: they are quick, and approving needs
 * the key. Everything slow (the network, searching) is sent to the Library's own
 * process, which is started on first use and ends itself when idle, so a Vibe that never
 * opens the Library pays nothing for it.
 */

import { fork, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  LibraryStore, forAgent, KIND_ORDER,
  type EntryDraft, type EntryView, type LibraryEntry, type LibraryProposal, type LibrarySource, type SourceKind, type HistoryLine,
} from './library-core';
import { work, type Fetched, type SearchHit, type WorkRequest } from './library-work';
import { reviewId, type ReviewDiff, type ReviewLook } from './library-review';

/** How long the Library's process may sit idle before it ends. */
const IDLE_MS = 60_000;

export interface LibraryOptions {
  dir: string;
  key: Buffer;
  /** The compiled worker to run. Without one (as in tests of the rules) the work is done in this process. */
  workerPath?: string;
  /** The program that runs the worker: Electron itself, run as plain Node. */
  execPath?: string;
  idleMs?: number;
}

export interface SourceSummary {
  id: string;
  kind: SourceKind;
  title: string;
  from: string;
  permanent?: string;
  fetchedAt: string;
  words: number;
  cut: boolean;
  intact: boolean;
  quotedBy: number;
}

export interface LibraryOverview {
  entries: EntryView[];
  drafts: EntryView[];
  sources: SourceSummary[];
  /** Entry files the history does not account for as they stand. */
  unaccounted: string[];
  historyBrokenAt: number | null;
}

export class Library {
  readonly store: LibraryStore;
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { child: ChildProcess; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private idle: NodeJS.Timeout | null = null;
  /** How many times the Library's process has been started: for tests and for the panel. */
  started = 0;

  constructor(private readonly options: LibraryOptions) {
    this.store = new LibraryStore(options.dir, options.key);
  }

  /** True while the Library's own process is running. */
  get running(): boolean {
    return !!this.child && this.child.connected;
  }

  private send<T>(request: WorkRequest): Promise<T> {
    if (!this.options.workerPath) return work(request) as Promise<T>;
    if (!this.child || !this.child.connected) {
      const child = fork(this.options.workerPath, [], {
        execPath: this.options.execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      this.started += 1;
      child.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: string }) => {
        const w = this.waiting.get(m.id);
        if (w) {
          this.waiting.delete(m.id);
          if (m.ok) w.resolve(m.result); else w.reject(new Error(m.error || 'The Library could not do that.'));
        }
        if (!this.waiting.size) this.rest();
      });
      const gone = () => {
        if (this.child === child) this.child = null;
        // Only what this process was asked: one started since has its own requests.
        for (const [id, w] of [...this.waiting]) {
          if (w.child !== child) continue;
          this.waiting.delete(id);
          w.reject(new Error('The Library\'s process stopped before it finished. Nothing was changed; try again.'));
        }
      };
      child.on('exit', gone);
      child.on('error', gone);
      this.child = child;
    }
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const child = this.child!;
      this.waiting.set(id, { child, resolve: resolve as (v: unknown) => void, reject });
      child.send({ id, request });
    });
  }

  private rest(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), this.options.idleMs ?? IDLE_MS);
    this.idle.unref?.();
  }

  /** Ends the Library's process. It starts again when next needed. */
  stop(): void {
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    const child = this.child;
    this.child = null;
    if (child) { try { child.disconnect(); } catch { /* already gone */ } child.kill(); }
  }

  // ---- reading ----

  private summary(source: LibrarySource, entries: LibraryEntry[]): SourceSummary {
    return {
      id: source.id, kind: source.kind, title: source.title, from: source.from, permanent: source.permanent, fetchedAt: source.fetchedAt,
      words: source.text.split(/\s+/).filter(Boolean).length, cut: !!source.cut, intact: this.store.sourceIntact(source),
      quotedBy: entries.filter(e => e.quotes.some(q => q.sourceId === source.id)).length,
    };
  }

  overview(): LibraryOverview {
    const entries = this.store.entries();
    const rank = (k: SourceKind) => KIND_ORDER.indexOf(k);
    return {
      entries: entries.map(e => this.store.view(e)).sort((a, b) => a.entry.title.localeCompare(b.entry.title)),
      drafts: this.store.proposals().map(p => this.store.view(p)).sort((a, b) => (a.entry as LibraryProposal).createdAt.localeCompare((b.entry as LibraryProposal).createdAt)),
      sources: this.store.sources().map(s => this.summary(s, entries)).sort((a, b) => rank(a.kind) - rank(b.kind) || a.title.localeCompare(b.title)),
      unaccounted: this.store.unaccounted(),
      historyBrokenAt: this.store.history().brokenAt,
    };
  }

  sourceText(id: string): { source: SourceSummary; text: string } | null {
    const source = this.store.source(id);
    return source ? { source: this.summary(source, this.store.entries()), text: source.text } : null;
  }

  history(): { lines: HistoryLine[]; brokenAt: number | null } {
    return this.store.history();
  }

  search(query: string): Promise<SearchHit[]> {
    return this.send<SearchHit[]>({ op: 'search', dir: this.options.dir, query });
  }

  // ---- bringing sources in, when asked ----

  private keep(fetched: Fetched): SourceSummary {
    return this.summary(this.store.addSource(fetched), this.store.entries());
  }

  async addPage(url: string): Promise<SourceSummary> {
    return this.keep(await this.send<Fetched>({ op: 'fetch', url }));
  }

  async addFile(file: string): Promise<SourceSummary> {
    return this.keep(await this.send<Fetched>({ op: 'file', path: file }));
  }

  /** Persist raw bytes already read from an authorized file descriptor via the worker (avoids path TOCTOU). */
  async addFileBuffer(file: string, raw: Buffer): Promise<SourceSummary> {
    return this.keep(await this.send<Fetched>({ op: 'file', path: file, contentBase64: raw.toString('base64') }));
  }

  async addWikipedia(query: string, base?: string): Promise<SourceSummary> {
    return this.keep(await this.send<Fetched>({ op: 'wikipedia', query, base }));
  }

  /**
   * Fetches a source's address again and says whether the words there are still the words
   * kept. Nothing kept is changed: a page that has moved on is offered as a new source.
   */
  async recheck(id: string, base?: string): Promise<{ same: boolean; newer?: SourceSummary }> {
    const source = this.store.source(id);
    if (!source) throw new Error('That source is no longer in the Library.');
    // A Wikipedia article is the kind of source kept with the address of one exact version.
    const wiki = /[?&]oldid=\d+/.test(source.permanent || '');
    const again = /^https?:/i.test(source.from)
      ? wiki ? await this.send<Fetched>({ op: 'wikipedia', query: source.title.replace(/ \(Wikipedia\)$/, ''), base }) : await this.send<Fetched>({ op: 'fetch', url: source.from })
      : await this.send<Fetched>({ op: 'file', path: source.from });
    const kept = this.store.addSource({ ...again, kind: source.kind });
    return kept.id === source.id ? { same: true } : { same: false, newer: this.summary(kept, this.store.entries()) };
  }

  setKind(id: string, kind: SourceKind): SourceSummary {
    return this.summary(this.store.setKind(id, kind), this.store.entries());
  }

  removeSource(id: string): void {
    this.store.removeSource(id);
  }

  // ---- drafts ----

  /** Keeps something the person has begun writing, to finish later. */
  saveDraft(content: EntryDraft): EntryView {
    return this.store.view(this.store.propose(content, 'you'));
  }

  reject(id: string): void {
    this.store.reject(id);
  }

  // ---- entries: only by the person ----

  /** Called for a click on Approve or Save in the Library panel, and from nowhere else. */
  approve(content: EntryDraft, from: { proposal?: string; replaces?: string } = {}): EntryView {
    return this.store.view(this.store.approve(content, from));
  }

  removeEntry(id: string): void {
    this.store.removeEntry(id);
  }

  // ---- review: what has changed in a project since the person last read it ----
  //
  // The reading of files is done in the Library's process. The record it keeps is sealed
  // here, with the key: `seal.json` holds the record's digest and a mark made from it. A
  // change to the record is asked for with that digest, and refused if the record is no
  // longer the one that was sealed.

  private sealFile(root: string): string {
    return path.join(this.options.dir, 'review', reviewId(root), 'seal.json');
  }

  /** The digest last sealed for a project's record, or '' when there is none that can be trusted. */
  private sealedDigest(root: string): string {
    try {
      const kept = JSON.parse(fs.readFileSync(this.sealFile(root), 'utf8'));
      if (kept && typeof kept.digest === 'string' && typeof kept.mark === 'string' && kept.mark === this.store.markOf(`review:${reviewId(root)}:${kept.digest}`)) return kept.digest;
    } catch { /* none */ }
    return '';
  }

  private seal(root: string, digest: string): void {
    fs.mkdirSync(path.dirname(this.sealFile(root)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.sealFile(root), JSON.stringify({ digest, mark: this.store.markOf(`review:${reviewId(root)}:${digest}`) }), { mode: 0o600 });
  }

  private real(root: string): string {
    try { return fs.realpathSync(root); } catch { return path.resolve(String(root)); }
  }

  /** What differs from the record. `intact` is false when the record is not the one sealed here. Changes nothing. */
  async reviewLook(rootGiven: string, thorough = false): Promise<ReviewLook & { intact: boolean }> {
    const root = this.real(rootGiven);
    const seen = await this.send<ReviewLook>({ op: 'review-look', dir: this.options.dir, root, thorough });
    return { ...seen, intact: !seen.started || (!!seen.digest && seen.digest === this.sealedDigest(root)) };
  }

  /** Called for a click on Start (or Start again) in the Review tab: every file is taken as it is now. */
  async reviewStart(rootGiven: string): Promise<{ watched: number; unkept: number; tooMany: boolean; via: string }> {
    const root = this.real(rootGiven);
    const had = fs.existsSync(path.dirname(this.sealFile(root)));
    const made = await this.send<{ id: string; digest: string; watched: number; unkept: number; tooMany: boolean; via: string }>({ op: 'review-start', dir: this.options.dir, root });
    this.seal(root, made.digest);
    this.store.note(had ? 'review started again by you (everything taken as read)' : 'review started by you', `review-${made.id}`, root, made.digest);
    return { watched: made.watched, unkept: made.unkept, tooMany: made.tooMany, via: made.via };
  }

  reviewDiff(rootGiven: string, file: string): Promise<ReviewDiff> {
    return this.send<ReviewDiff>({ op: 'review-diff', dir: this.options.dir, root: this.real(rootGiven), path: file });
  }

  private expect(root: string): string {
    const digest = this.sealedDigest(root);
    if (!digest) throw new Error('The review record for this project was changed outside Vibe, or its seal is missing, so it cannot be trusted to say what you have read. Nothing was done. Start the review again to make a new record.');
    return digest;
  }

  /** Called for a click on "I have read this" in the Review tab, and from nowhere else. */
  async reviewUnderstood(rootGiven: string, file: string, seen: string): Promise<void> {
    const root = this.real(rootGiven);
    const done = await this.send<{ digest: string; path: string; now: string }>({ op: 'review-understood', dir: this.options.dir, root, path: file, seen, expect: this.expect(root) });
    this.seal(root, done.digest);
    this.store.note('file read and accepted by you', `review-${reviewId(root)}`, done.path, done.now);
  }

  /** Called for a click on "Put it back" in the Review tab, and from nowhere else. */
  async reviewPutBack(rootGiven: string, file: string, seen: string): Promise<{ setAside: string }> {
    const root = this.real(rootGiven);
    const done = await this.send<{ digest: string; path: string; was: string; setAside: string }>({ op: 'review-put-back', dir: this.options.dir, root, path: file, seen, expect: this.expect(root) });
    this.seal(root, done.digest);
    this.store.note('file put back by you (the change was turned down)', `review-${reviewId(root)}`, done.path, done.was);
    return { setAside: done.setAside };
  }

  async reviewQuestion(rootGiven: string, file: string, seen: string, note: string): Promise<void> {
    const root = this.real(rootGiven);
    const done = await this.send<{ digest: string; path: string }>({ op: 'review-question', dir: this.options.dir, root, path: file, seen, note, expect: this.expect(root) });
    this.seal(root, done.digest);
    this.store.note(note.trim() ? 'file questioned by you' : 'question on a file removed by you', `review-${reviewId(root)}`, done.path, seen || '');
  }

  async reviewStop(rootGiven: string): Promise<void> {
    const root = this.real(rootGiven);
    await this.send<unknown>({ op: 'review-stop', dir: this.options.dir, root });
    this.store.note('review ended by you', `review-${reviewId(root)}`, root, '');
  }

  /** The text of an approved, unchanged entry, for the person to hand to an agent. */
  forAgent(id: string): string {
    const entry = this.store.entries().find(e => e.id === id);
    if (!entry) throw new Error('That entry is no longer in the Library.');
    const history = this.store.history();
    const unaccounted = this.store.unaccounted();
    return forAgent(this.store.view(entry), {
      historyBrokenAt: history.brokenAt,
      unaccounted: unaccounted.includes(entry.id),
    });
  }
}

/** Reads the Library's key, or makes one. `seal` and `open` wrap it for the disk (the operating system's keyring, where there is one). */
export function loadKey(dir: string, wrap?: { seal: (key: Buffer) => Buffer; open: (stored: Buffer) => Buffer }): { key: Buffer; protected: boolean } {
  fs.mkdirSync(dir, { recursive: true });
  const kept = path.join(dir, wrap ? 'key.sealed' : 'key');
  try {
    const stored = fs.readFileSync(kept);
    const key = wrap ? wrap.open(stored) : stored;
    if (key.length === 32) return { key, protected: !!wrap };
  } catch { /* none yet, or it cannot be opened: a new one is made below */ }
  const other = path.join(dir, wrap ? 'key' : 'key.sealed');
  if (!wrap && fs.existsSync(other)) throw new Error('The Library\'s key is held by this computer\'s keyring, which cannot be reached right now. Nothing is lost: open the Library again when the keyring is unlocked.');
  // Moving from an unprotected key to a protected one keeps the same key, so seals stay good.
  let key: Buffer | null = null;
  if (wrap) { try { const plain = fs.readFileSync(other); if (plain.length === 32) key = plain; } catch { /* no earlier key */ } }
  if (!key) {
    if (fs.existsSync(kept)) throw new Error('The Library\'s key could not be opened. Entries already approved would show as changed with a new key, so none was made. Check that this computer\'s keyring is unlocked.');
    key = crypto.randomBytes(32);
  }
  fs.writeFileSync(kept, wrap ? wrap.seal(key) : key, { mode: 0o600 });
  if (wrap) fs.rmSync(other, { force: true });
  return { key, protected: !!wrap };
}
