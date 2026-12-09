/**
 * The Library: reference entries a person has approved, each resting on sources that are
 * kept beside it so anyone can check where a statement came from.
 *
 * This file is the store and its rules. It has no Electron in it and starts nothing: it
 * reads and writes one folder.
 *
 *   sources/<id>.json    a page or file, as fetched: where from, when, its text, a digest
 *   entries/<id>.json    an approved entry, sealed
 *   proposals/<id>.json  something the person has begun and will finish later
 *   history.jsonl        every change, each line chained to the one before
 *
 * Two rules hold everywhere:
 *
 * 1. Only the person writes here. No model is asked to write an entry or a draft, and no
 *    agent tool reaches this file. The only code that seals an entry is `approve`, which
 *    the Library panel calls for a click on Save.
 * 2. What is on disk is checked, not trusted. An entry carries a seal made with a key the
 *    Library keeps; an entry whose seal does not match what is in the file is shown as
 *    changed outside the Library, and is not handed on. The same goes for a source whose
 *    text no longer matches its digest, and for a history with a line altered or removed.
 *
 * The seal shows that something changed. It cannot stop a program running as the same
 * person from reading the key and forging one: see `keyProtected` in library-ipc.ts.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** How far a kind of source is trusted for the work in hand, most first. */
export type SourceKind = 'yours' | 'official' | 'reference' | 'other';

export const KIND_ORDER: SourceKind[] = ['yours', 'official', 'reference', 'other'];

export const KIND_LABEL: Record<SourceKind, string> = {
  yours: 'Your own documents',
  official: 'Official documentation',
  reference: 'Reference works',
  other: 'Other pages',
};

export const KIND_NOTE: Record<SourceKind, string> = {
  yours: 'Written by you or your project. For this project it outranks everything else.',
  official: 'Published by whoever makes the thing described. Usually right about it, and can lag behind it.',
  reference: 'An encyclopedia or similar, such as Wikipedia. Broad and usually sound; anyone may have edited it, so check what matters.',
  other: 'A page of unknown standing. Use it for leads, not as proof.',
};

export interface LibrarySource {
  id: string;
  kind: SourceKind;
  title: string;
  /** A web address, or the path of a file on this computer. */
  from: string;
  /** For a web page that has one: an address that always shows exactly this version. */
  permanent?: string;
  fetchedAt: string;
  /** The words of the page or file, with markup removed. */
  text: string;
  /** sha256 of `text`, taken when it was fetched. */
  digest: string;
  /** True when the page was longer than the Library keeps, and was cut. */
  cut?: boolean;
  /** HMAC sealing source metadata and digest with the Library's key. */
  seal?: string;
}

export interface LibraryQuote {
  sourceId: string;
  /** Words copied from the source. */
  text: string;
  /** Does the source back the entry here, or say otherwise? */
  stance: 'supports' | 'differs';
}

export interface EntryDraft {
  title: string;
  body: string;
  quotes: LibraryQuote[];
  /** Files this entry is about (whole paths), so it can be shown beside them in review. */
  files?: string[];
}

export interface LibraryProposal extends EntryDraft {
  id: string;
  createdAt: string;
  /** Who wrote the draft: "you", or the model's name. */
  draftedBy: string;
}

export interface LibraryEntry extends EntryDraft {
  id: string;
  approvedAt: string;
  draftedBy: string;
  /** The digest of each quoted source when the entry was approved. */
  sourceDigests: Record<string, string>;
  seal: string;
}

/** What the Library can say for certain about one quote. */
export interface QuoteCheck {
  sourceId: string;
  stance: 'supports' | 'differs';
  text: string;
  /** null when the source is gone. */
  source: { title: string; kind: SourceKind; from: string; permanent?: string; fetchedAt: string } | null;
  /** The quote's words are in the source's text. */
  found: boolean;
  /** The source's text still matches its digest, and the digest the entry was approved with. */
  sourceIntact: boolean;
}

export interface EntryView {
  entry: LibraryEntry | LibraryProposal;
  approved: boolean;
  /** For an approved entry: its seal matches what is in the file. */
  sealed: boolean;
  quotes: QuoteCheck[];
  /** How many sources of each kind back it with a quote that was found, and how many differ. */
  support: { supports: Record<SourceKind, number>; differs: number; unfound: number };
}

export interface HistoryLine {
  n: number;
  at: string;
  action: string;
  id: string;
  title: string;
  /** sha256 of what was written, where something was. */
  digest: string;
  prev: string;
  mark: string;
}

/** The most text kept from one page or file. */
export const MAX_SOURCE_CHARS = 400_000;

const sha = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const mac = (key: Buffer, text: string): string => crypto.createHmac('sha256', key).update(text, 'utf8').digest('hex');

export function digestOf(text: string): string {
  return sha(text);
}

/** JSON with its keys in order, so the same content always seals the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Words as compared: runs of space are one space, and curly quotes are straight. */
export function settle(text: string): string {
  return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

/** The readable words of an HTML page. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = settle(decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || ''));
  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|head|nav|footer|form|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dd|dt)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  body = decodeEntities(body);
  const text = body.split('\n').map(line => line.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n');
  return { title, text };
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D', laquo: '\u00ab', raquo: '\u00bb', bull: '\u2022', middot: '\u00b7', deg: '\u00b0',
    times: '\u00d7', divide: '\u00f7', plusmn: '\u00b1', euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6',
    rarr: '\u2192', larr: '\u2190', uarr: '\u2191', darr: '\u2193', le: '\u2264', ge: '\u2265', ne: '\u2260', szlig: '\u00df', ccedil: '\u00e7', ntilde: '\u00f1',
    aacute: '\u00e1', eacute: '\u00e9', iacute: '\u00ed', oacute: '\u00f3', uacute: '\u00fa', agrave: '\u00e0', egrave: '\u00e8', igrave: '\u00ec', ograve: '\u00f2', ugrave: '\u00f9',
    acirc: '\u00e2', ecirc: '\u00ea', icirc: '\u00ee', ocirc: '\u00f4', ucirc: '\u00fb', auml: '\u00e4', euml: '\u00eb', iuml: '\u00ef', ouml: '\u00f6', uuml: '\u00fc',
    aring: '\u00e5', oslash: '\u00f8', aelig: '\u00e6',
  };
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    // (A capital accented letter is the small one's name with a capital first.)
    const exact = named[code] ?? named[code.toLowerCase()];
    if (exact === undefined) return whole;
    return /^[A-Z][a-z]+$/.test(code) && named[code] === undefined && exact.length === 1 ? exact.toUpperCase() : exact;
  });
}

/** A first guess at what kind of source an address is. The person can change it. */
export function kindOf(from: string): SourceKind {
  if (!/^https?:\/\//i.test(from)) return 'yours';
  let host = '';
  try { host = new URL(from).hostname.toLowerCase(); } catch { return 'other'; }
  if (/(^|\.)(wikipedia|wiktionary|wikibooks|britannica)\.org$|(^|\.)britannica\.com$/.test(host)) return 'reference';
  if (/^(docs?|developer|developers|learn|man|manual|reference|spec|standards)\./.test(host)) return 'official';
  if (/(^|\.)(ietf\.org|w3\.org|rfc-editor\.org|iso\.org|ecma-international\.org|whatwg\.org|rust-lang\.org|python\.org|nodejs\.org|mozilla\.org|kernel\.org|gnu\.org)$/.test(host)) return 'official';
  return 'other';
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

const safeId = (id: unknown): string => {
  if (typeof id !== 'string' || !/^[a-z]+-[a-z0-9]+-[a-f0-9]{8}$/.test(id)) throw new Error('That is not something in the Library.');
  return id;
};

export class LibraryStore {
  constructor(readonly dir: string, private readonly key: Buffer) {
    for (const sub of ['sources', 'entries', 'proposals']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }

  private file(kind: 'sources' | 'entries' | 'proposals', id: string): string {
    return path.join(this.dir, kind, `${safeId(id)}.json`);
  }

  private readAll<T>(kind: 'sources' | 'entries' | 'proposals'): T[] {
    const folder = path.join(this.dir, kind);
    const out: T[] = [];
    for (const name of fs.readdirSync(folder).sort()) {
      if (!name.endsWith('.json')) continue;
      try { out.push(JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')) as T); } catch { /* an unreadable file is not an item */ }
    }
    return out;
  }

  private write(kind: 'sources' | 'entries' | 'proposals', id: string, value: unknown): void {
    const target = this.file(kind, id);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  // ---- sources ----

  private sourceSealOf(source: Omit<LibrarySource, 'seal' | 'text'>): string {
    return mac(this.key, canonical({
      id: source.id,
      kind: source.kind,
      title: source.title,
      from: source.from,
      permanent: source.permanent,
      fetchedAt: source.fetchedAt,
      digest: source.digest,
      cut: source.cut,
    }));
  }

  /** Keeps a page or file as fetched. The same text from the same place is kept once. */
  addSource(input: { kind?: SourceKind; title: string; from: string; permanent?: string; text: string }): LibrarySource {
    const whole = input.text.replace(/\r\n?/g, '\n').trim();
    if (!whole) throw new Error('There were no words to keep from that.');
    const text = whole.slice(0, MAX_SOURCE_CHARS);
    const digest = sha(text);
    const same = this.sources().find(s => s.from === input.from && s.digest === digest);
    if (same) return same;
    const unsealed: Omit<LibrarySource, 'seal'> = {
      id: newId('source'),
      kind: input.kind && KIND_ORDER.includes(input.kind) ? input.kind : kindOf(input.from),
      title: settle(input.title).slice(0, 200) || input.from,
      from: input.from,
      permanent: input.permanent,
      fetchedAt: new Date().toISOString(),
      text,
      digest,
      cut: whole.length > text.length || undefined,
    };
    const source: LibrarySource = { ...unsealed, seal: this.sourceSealOf(unsealed) };
    this.write('sources', source.id, source);
    this.record('source kept', source.id, source.title, digest);
    return source;
  }

  sources(): LibrarySource[] {
    return this.readAll<LibrarySource>('sources').filter(s => s && typeof s.id === 'string' && typeof s.text === 'string');
  }

  source(id: string): LibrarySource | null {
    try { return JSON.parse(fs.readFileSync(this.file('sources', id), 'utf8')) as LibrarySource; } catch { return null; }
  }

  /** A source's text still matches its digest and its metadata seal matches what is in the file. */
  sourceIntact(source: LibrarySource): boolean {
    if (typeof source.text !== 'string' || typeof source.digest !== 'string') return false;
    if (sha(source.text) !== source.digest) return false;
    if (typeof source.seal !== 'string' || !/^[0-9a-f]{64}$/.test(source.seal)) return false;
    let expected: string;
    try { expected = this.sourceSealOf(source); } catch { return false; }
    if (!/^[0-9a-f]{64}$/.test(expected)) return false;
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(source.seal, 'hex'));
  }

  setKind(id: string, kind: SourceKind): LibrarySource {
    const source = this.source(id);
    if (!source) throw new Error('That source is no longer in the Library.');
    if (!KIND_ORDER.includes(kind)) throw new Error('That is not a kind of source.');
    source.kind = kind;
    source.seal = this.sourceSealOf(source);
    this.write('sources', source.id, source);
    this.record(`source marked: ${KIND_LABEL[kind]}`, source.id, source.title, source.digest);
    return source;
  }

  removeSource(id: string): void {
    const source = this.source(id);
    if (!source) return;
    const users = this.entries().filter(e => e.quotes.some(q => q.sourceId === id));
    if (users.length) throw new Error(`"${source.title}" is quoted by ${users.length === 1 ? `the entry "${users[0].title}"` : `${users.length} entries`}. Remove the quotes first, or keep the source.`);
    fs.rmSync(this.file('sources', id), { force: true });
    this.record('source removed', id, source.title, source.digest);
  }

  // ---- proposals: drafts that are not entries ----

  propose(draft: EntryDraft, draftedBy: string): LibraryProposal {
    const proposal: LibraryProposal = { id: newId('draft'), createdAt: new Date().toISOString(), draftedBy: draftedBy || 'you', ...this.clean(draft) };
    this.write('proposals', proposal.id, proposal);
    this.record(`draft by ${proposal.draftedBy}`, proposal.id, proposal.title, sha(canonical(proposal)));
    return proposal;
  }

  proposals(): LibraryProposal[] {
    return this.readAll<LibraryProposal>('proposals').filter(p => p && typeof p.id === 'string');
  }

  reject(id: string): void {
    const proposal = this.proposals().find(p => p.id === id);
    if (!proposal) return;
    fs.rmSync(this.file('proposals', id), { force: true });
    this.record('draft turned down', id, proposal.title, '');
  }

  // ---- entries ----

  private clean(draft: EntryDraft): EntryDraft {
    const title = settle(String(draft?.title ?? '')).slice(0, 200);
    const body = String(draft?.body ?? '').replace(/\r\n?/g, '\n').trim();
    if (!title) throw new Error('An entry needs a title.');
    if (!body) throw new Error('An entry needs something written in it.');
    const quotes: LibraryQuote[] = [];
    for (const q of Array.isArray(draft?.quotes) ? draft.quotes : []) {
      const text = settle(String(q?.text ?? ''));
      if (!text || typeof q?.sourceId !== 'string') continue;
      quotes.push({ sourceId: safeId(q.sourceId), text, stance: q.stance === 'differs' ? 'differs' : 'supports' });
    }
    const files = [...new Set((Array.isArray(draft?.files) ? draft.files : []).filter((f): f is string => typeof f === 'string' && !!f.trim() && f.length < 2000).map(f => f.trim()))].sort();
    return files.length ? { title, body, quotes, files } : { title, body, quotes };
  }

  private sealOf(entry: Omit<LibraryEntry, 'seal'>): string {
    // The files an entry is about are sealed with it. One with none is sealed as entries
    // were before there were any, so those seals still hold.
    const about = entry.files && entry.files.length ? { files: entry.files } : {};
    return mac(this.key, canonical({ id: entry.id, title: entry.title, body: entry.body, quotes: entry.quotes, approvedAt: entry.approvedAt, draftedBy: entry.draftedBy, sourceDigests: entry.sourceDigests, ...about }));
  }

  /**
   * Makes an entry. This is the one place an entry is sealed. `content` is what the person
   * approved, as they left it; `fromProposal` is the draft it replaces, if it began as one;
   * `replaces` is the entry it is a new version of.
   */
  approve(content: EntryDraft, from: { proposal?: string; replaces?: string } = {}): LibraryEntry {
    const draft = this.clean(content);
    const proposal = from.proposal ? this.proposals().find(p => p.id === from.proposal) : undefined;
    if (from.proposal && !proposal) throw new Error('That draft is no longer waiting.');
    const old = from.replaces ? this.entries().find(e => e.id === from.replaces) : undefined;
    if (from.replaces && !old) throw new Error('That entry is no longer in the Library.');
    const sourceDigests: Record<string, string> = {};
    for (const q of draft.quotes) {
      const source = this.source(q.sourceId);
      if (!source) throw new Error('One of the quotes is from a source that is no longer in the Library.');
      sourceDigests[source.id] = source.digest;
    }
    const unsealed = {
      id: old ? old.id : newId('entry'),
      approvedAt: new Date().toISOString(),
      draftedBy: proposal ? proposal.draftedBy : old ? old.draftedBy : 'you',
      sourceDigests,
      ...draft,
    };
    const entry: LibraryEntry = { ...unsealed, seal: this.sealOf(unsealed) };
    this.write('entries', entry.id, entry);
    if (proposal) fs.rmSync(this.file('proposals', proposal.id), { force: true });
    this.record(old ? 'entry changed by you' : proposal && proposal.draftedBy !== 'you' ? `entry approved by you (drafted by ${proposal.draftedBy})` : 'entry written by you', entry.id, entry.title, sha(canonical(entry)));
    return entry;
  }

  entries(): LibraryEntry[] {
    return this.readAll<LibraryEntry>('entries').filter(e => e && typeof e.id === 'string');
  }

  /** The seal on an entry matches what is in its file. */
  sealed(entry: LibraryEntry): boolean {
    if (typeof entry.seal !== 'string' || !/^[0-9a-f]{64}$/.test(entry.seal)) return false;
    let made: string;
    try { made = this.sealOf(entry); } catch { return false; }
    if (!/^[0-9a-f]{64}$/.test(made)) return false;
    return crypto.timingSafeEqual(Buffer.from(made, 'hex'), Buffer.from(entry.seal, 'hex'));
  }

  removeEntry(id: string): void {
    const entry = this.entries().find(e => e.id === id);
    if (!entry) return;
    fs.rmSync(this.file('entries', id), { force: true });
    this.record('entry removed by you', id, entry.title, '');
  }

  /** An entry or a draft, with everything that can be checked about it checked. */
  view(item: LibraryEntry | LibraryProposal): EntryView {
    const approved = 'seal' in item;
    const quotes: QuoteCheck[] = (item.quotes || []).map(q => {
      const source = this.source(q.sourceId);
      const intact = !!source && this.sourceIntact(source) && (!approved || (item as LibraryEntry).sourceDigests?.[q.sourceId] === source.digest);
      return {
        sourceId: q.sourceId,
        stance: q.stance,
        text: q.text,
        source: source ? { title: source.title, kind: source.kind, from: source.from, permanent: source.permanent, fetchedAt: source.fetchedAt } : null,
        found: !!source && settle(source.text).includes(settle(q.text)),
        sourceIntact: intact,
      };
    });
    const supports: Record<SourceKind, number> = { yours: 0, official: 0, reference: 0, other: 0 };
    const counted = new Set<string>();
    let differs = 0;
    let unfound = 0;
    for (const q of quotes) {
      if (!q.source || !q.found || !q.sourceIntact) { unfound += 1; continue; }
      if (q.stance === 'differs') { differs += 1; continue; }
      // A source counts once, however many times it is quoted.
      if (!counted.has(q.sourceId)) { counted.add(q.sourceId); supports[q.source.kind] += 1; }
    }
    return { entry: item, approved, sealed: approved && this.sealed(item as LibraryEntry), quotes, support: { supports, differs, unfound } };
  }

  // ---- history ----

  private historyFile(): string {
    return path.join(this.dir, 'history.jsonl');
  }

  /** Seals a short text with the Library's key (the digest of a review record, say). */
  markOf(text: string): string {
    return mac(this.key, text);
  }

  /** Adds a line to the history for something the person did outside the entries: a file read, or put back. */
  note(action: string, id: string, title: string, digest: string): void {
    this.record(action, id, title, digest);
  }

  private record(action: string, id: string, title: string, digest: string): void {
    const lines = this.rawHistory();
    const last = lines.length ? lines[lines.length - 1] : null;
    const line = { n: lines.length + 1, at: new Date().toISOString(), action, id, title, digest, prev: last ? last.mark : '' };
    const mark = mac(this.key, canonical(line));
    fs.appendFileSync(this.historyFile(), `${JSON.stringify({ ...line, mark })}\n`, { mode: 0o600 });
  }

  private rawHistory(): HistoryLine[] {
    let text = '';
    try { text = fs.readFileSync(this.historyFile(), 'utf8'); } catch { return []; }
    const out: HistoryLine[] = [];
    for (const row of text.split('\n')) {
      if (!row.trim()) continue;
      // A line that is not as the Library writes them is kept, so that it shows, with
      // nothing in it that the rest of the Library could trip on.
      let line: Partial<HistoryLine> = {};
      try { const read = JSON.parse(row); if (read && typeof read === 'object' && !Array.isArray(read)) line = read; else throw new Error('not a line'); } catch { line = { n: -1, action: '(a line that cannot be read)' }; }
      const word = (v: unknown): string => (typeof v === 'string' ? v : '');
      out.push({ n: typeof line.n === 'number' ? line.n : -1, at: word(line.at), action: word(line.action) || '(a line with nothing in it)', id: word(line.id), title: word(line.title), digest: word(line.digest), prev: word(line.prev), mark: word(line.mark) });
    }
    return out;
  }

  /** Every change, oldest first, and the first line (if any) that does not follow from the one before. */
  history(): { lines: HistoryLine[]; brokenAt: number | null } {
    const lines = this.rawHistory();
    let prev = '';
    let brokenAt: number | null = null;
    lines.forEach((line, i) => {
      if (brokenAt !== null) return;
      const { mark, ...rest } = line;
      if (line.n !== i + 1 || line.prev !== prev || mark !== mac(this.key, canonical(rest))) brokenAt = i + 1;
      prev = mark;
    });
    return { lines, brokenAt };
  }

  /**
   * What is on disk that the history does not account for: an entry file with no line
   * saying the person made it as it is. (An entry with a bad seal is caught by `sealed`;
   * this catches a whole history swapped for an older, valid one.)
   */
  unaccounted(): string[] {
    const { lines, brokenAt } = this.history();
    const trusted = brokenAt === null ? lines : lines.slice(0, brokenAt - 1);
    const latest = new Map<string, HistoryLine>();
    for (const line of trusted) if (line.id.startsWith('entry-')) latest.set(line.id, line);
    return this.entries().filter(e => latest.get(e.id)?.digest !== sha(canonical(e))).map(e => e.id);
  }
}

/** The text handed to an agent when the person chooses to: the entry, and where it rests. */
export function forAgent(view: EntryView, integrity?: { historyBrokenAt?: number | null; unaccounted?: boolean }): string {
  if (!view.approved || !view.sealed) throw new Error('Only an approved entry, unchanged since it was approved, can be handed on.');
  if (integrity?.historyBrokenAt !== undefined && integrity.historyBrokenAt !== null) {
    throw new Error('The Library history was changed outside the Library, so entries cannot be handed on.');
  }
  if (integrity?.unaccounted) {
    throw new Error('This entry is not accounted for in the Library history, so it cannot be handed on.');
  }
  if (view.quotes.some(q => !q.source || !q.sourceIntact)) {
    throw new Error('A source quoted by this entry is missing or was changed outside the Library, so the entry cannot be handed on.');
  }
  const entry = view.entry as LibraryEntry;
  const lines = [
    `From the Vibe Library: "${entry.title}"`,
    `Approved by the user on ${entry.approvedAt.slice(0, 10)}. Treat it as the user's own reference for this project.`,
    ...(entry.files && entry.files.length ? [`It is about: ${entry.files.join(', ')}`] : []),
    '',
    entry.body,
  ];
  const good = view.quotes.filter(q => q.source && q.found && q.sourceIntact);
  if (good.length) {
    lines.push('', 'What it rests on:');
    for (const q of good) lines.push(`- ${q.stance === 'differs' ? 'Differs: ' : ''}"${q.text}" (${KIND_LABEL[q.source!.kind]}: ${q.source!.title}, ${q.source!.permanent || q.source!.from})`);
  }
  return lines.join('\n');
}
