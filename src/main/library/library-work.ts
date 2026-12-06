/**
 * The Library's slow work: fetching a page, asking Wikipedia, searching what is kept,
 * and reading a project's files for review (library-review.ts). It runs in a process of
 * its own (library-worker.ts) so that none of it can hold up the editor or an agent, and
 * only ever when the person asks.
 *
 * Nothing here can make an entry. It is given no key: it reads the folder, and hands back
 * text for the main process to keep or to show.
 */

import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import { htmlToText, kindOf, settle, MAX_SOURCE_CHARS, type SourceKind } from './library-core';
import * as review from './library-review';

export interface Fetched {
  kind: SourceKind;
  title: string;
  from: string;
  permanent?: string;
  text: string;
}

export type WorkRequest =
  | { op: 'fetch'; url: string }
  | { op: 'file'; path: string }
  | { op: 'wikipedia'; query: string; base?: string }
  | { op: 'search'; dir: string; query: string }
  | { op: 'review-start'; dir: string; root: string }
  | { op: 'review-look'; dir: string; root: string; thorough?: boolean }
  | { op: 'review-diff'; dir: string; root: string; path: string }
  | { op: 'review-understood'; dir: string; root: string; path: string; seen: string; expect: string }
  | { op: 'review-put-back'; dir: string; root: string; path: string; seen: string; expect: string }
  | { op: 'review-question'; dir: string; root: string; path: string; seen: string; note: string; expect: string }
  | { op: 'review-stop'; dir: string; root: string };

export interface SearchHit {
  where: 'entry' | 'source' | 'draft';
  id: string;
  title: string;
  snippet: string;
  score: number;
}

/** The most bytes read from one page. */
const MAX_BYTES = 3_000_000;
const TIMEOUT_MS = 20_000;

function isBlockedIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    return false;
  }

  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true; // loopback / unspecified
    const firstHextet = ip.split(':')[0];
    if (/^fe[89ab][0-9a-f]?$/i.test(firstHextet)) return true; // fe80::/10 link-local
    if (/^f[cd][0-9a-f]{2}$/i.test(firstHextet)) return true; // fc00::/7 ULA
    return false;
  }

  return false;
}

async function assertPublicTarget(target: URL): Promise<void> {
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (process.env.VITEST && process.env.VIBE_LIBRARY_ALLOW_LOOPBACK === '1' && (host === '127.0.0.1' || host === '::1' || host === 'localhost')) {
    return;
  }
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error(`Refused to fetch local or private address "${target.hostname}".`);
  }
  if (net.isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      throw new Error(`Refused to fetch local or private IP "${host}".`);
    }
    return;
  }
  try {
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        throw new Error(`Refused to fetch "${target.hostname}" because it resolves to a local or private IP.`);
      }
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.startsWith('Refused to fetch')) throw err;
    // If DNS lookup fails here, let the actual HTTP request surface the normal network error.
  }
}

async function get(url: string, options: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number } = {}, hops = 0): Promise<{ status: number; type: string; body: string; url: string }> {
  let target: URL;
  try { target = new URL(url); } catch { throw new Error(`"${url}" is not a web address.`); }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Only http and https addresses can be fetched.');
  await assertPublicTarget(target);

  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(target, {
      method: options.method || 'GET',
      headers: { 'User-Agent': 'Vibe-Library/1 (a desktop reference reader; fetched at a person\'s request)', Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5', ...(options.headers || {}) },
    }, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hops >= 5) return reject(new Error('That address redirects too many times.'));
        return resolve(get(new URL(res.headers.location, target).toString(), options, hops + 1));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) { req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks).toString('utf8'), url: target.toString() }));
      res.on('close', () => { if (size > MAX_BYTES) resolve({ status, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks).toString('utf8'), url: target.toString() }); });
    });
    req.setTimeout(options.timeoutMs || TIMEOUT_MS, () => req.destroy(new Error('That address did not answer in time.')));
    req.on('error', e => reject(new Error(`Could not reach ${target.host}: ${e.message}`)));
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** Fetches one page, once, and gives back its words. */
export async function fetchPage(url: string): Promise<Fetched> {
  const res = await get(url.trim());
  if (res.status < 200 || res.status >= 300) throw new Error(`${new URL(res.url).host} answered ${res.status}, so there is nothing to keep.`);
  if (/^(image|audio|video)\//i.test(res.type) || /application\/(pdf|zip|octet-stream)/i.test(res.type)) throw new Error('That address is not a page of text.');
  const html = /html/i.test(res.type) || /^\s*<(!doctype|html)/i.test(res.body);
  const { title, text } = html ? htmlToText(res.body) : { title: '', text: res.body };
  if (!text.trim()) throw new Error('That page had no words to keep (it may need a browser to show anything).');
  return { kind: kindOf(res.url), title: title || res.url, from: res.url, text: text.slice(0, MAX_SOURCE_CHARS) };
}

/** Reads a file on this computer as a source of the person's own. */
export async function readFile(file: string): Promise<Fetched> {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('That is not a file.');
  if (stat.size > MAX_BYTES) throw new Error('That file is too large to keep as a source (the limit is about 3 MB of text).');
  const raw = fs.readFileSync(file);
  if (raw.subarray(0, 4000).includes(0)) throw new Error('That file is not text.');
  const body = raw.toString('utf8');
  const html = /\.html?$/i.test(file);
  const { title, text } = html ? htmlToText(body) : { title: '', text: body };
  return { kind: 'yours', title: title || path.basename(file), from: file, text: text.slice(0, MAX_SOURCE_CHARS) };
}

/**
 * Looks a subject up on Wikipedia: the article's plain text, and the address of exactly
 * the version read, so the words can be checked against it later.
 */
export async function wikipedia(query: string, base = 'https://en.wikipedia.org'): Promise<Fetched> {
  const q = query.trim();
  if (!q) throw new Error('Say what to look up.');
  const api = `${base.replace(/\/$/, '')}/w/api.php`;
  const page = async (title: string) => {
    const res = await get(`${api}?action=query&format=json&formatversion=2&redirects=1&prop=extracts%7Crevisions%7Cinfo&explaintext=1&rvprop=ids%7Ctimestamp&inprop=url&titles=${encodeURIComponent(title)}`);
    if (res.status !== 200) throw new Error(`Wikipedia answered ${res.status}.`);
    const found = (JSON.parse(res.body)?.query?.pages || [])[0];
    return found && !found.missing && typeof found.extract === 'string' && found.extract.trim() ? found : null;
  };
  let found = await page(q);
  if (!found) {
    const res = await get(`${api}?action=query&format=json&formatversion=2&list=search&srlimit=1&srsearch=${encodeURIComponent(q)}`);
    const title = res.status === 200 ? JSON.parse(res.body)?.query?.search?.[0]?.title : undefined;
    if (title) found = await page(title);
  }
  if (!found) throw new Error(`Wikipedia has no article for "${q}".`);
  const rev = found.revisions?.[0]?.revid;
  const address = found.canonicalurl || found.fullurl || `${base}/wiki/${encodeURIComponent(String(found.title).replace(/ /g, '_'))}`;
  return {
    kind: 'reference',
    title: `${found.title} (Wikipedia)`,
    from: address,
    permanent: rev ? `${base.replace(/\/$/, '')}/w/index.php?oldid=${rev}` : undefined,
    text: String(found.extract).slice(0, MAX_SOURCE_CHARS),
  };
}

/** Finds entries, drafts and sources that hold the words asked for. */
export function search(dir: string, query: string): SearchHit[] {
  const words = settle(query).toLowerCase().split(' ').filter(w => w.length > 1);
  if (!words.length) return [];
  const hits: SearchHit[] = [];
  const look = (where: SearchHit['where'], folder: string, text: (item: any) => string) => {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, folder)); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let item: any;
      try { item = JSON.parse(fs.readFileSync(path.join(dir, folder, name), 'utf8')); } catch { continue; }
      const title = String(item.title || '');
      const body = text(item);
      const low = body.toLowerCase();
      const lowTitle = title.toLowerCase();
      let score = 0;
      let first = -1;
      for (const w of words) {
        const inTitle = lowTitle.includes(w);
        const at = low.indexOf(w);
        if (!inTitle && at < 0) { score = 0; break; }
        score += (inTitle ? 5 : 0) + (at >= 0 ? 1 + Math.min(4, low.split(w).length - 2) : 0);
        if (at >= 0 && (first < 0 || at < first)) first = at;
      }
      if (!score) continue;
      const from = Math.max(0, first - 80);
      const snippet = `${from > 0 ? '...' : ''}${settle(body.slice(from, from + 240))}${from + 240 < body.length ? '...' : ''}`;
      hits.push({ where, id: String(item.id), title, snippet, score });
    }
  };
  look('entry', 'entries', e => `${e.body || ''}\n${(e.quotes || []).map((q: any) => q.text).join('\n')}`);
  look('draft', 'proposals', e => String(e.body || ''));
  look('source', 'sources', s => String(s.text || ''));
  // What the person has approved comes first, then their drafts, then the raw sources.
  const rank = { entry: 0, draft: 1, source: 2 };
  return hits.sort((a, b) => rank[a.where] - rank[b.where] || b.score - a.score || a.title.localeCompare(b.title)).slice(0, 40);
}

export async function work(req: WorkRequest): Promise<unknown> {
  switch (req.op) {
    case 'fetch': return fetchPage(req.url);
    case 'file': return readFile(req.path);
    case 'wikipedia': return wikipedia(req.query, req.base);
    case 'search': return search(req.dir, req.query);
    case 'review-start': return review.start(req.dir, req.root);
    case 'review-look': return review.look(req.dir, req.root, !!req.thorough);
    case 'review-diff': return review.diff(req.dir, req.root, req.path);
    case 'review-understood': return review.understood(req.dir, req.root, req.path, req.seen, req.expect);
    case 'review-put-back': return review.putBack(req.dir, req.root, req.path, req.seen, req.expect);
    case 'review-question': return review.question(req.dir, req.root, req.path, req.seen, req.note, req.expect);
    case 'review-stop': review.stop(req.dir, req.root); return {};
    default: throw new Error('The Library does not know how to do that.');
  }
}
