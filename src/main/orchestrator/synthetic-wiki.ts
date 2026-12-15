/**
 * SyntheticWiki — an agent-owned, self-maintaining knowledge wiki implementing
 * Andrej Karpathy's "LLM Wiki" pattern (https://gist.github.com/karpathy/442a6bf…).
 *
 * Complementary to OpenBrain (memory-store): OpenBrain is the structured
 * source-of-truth record store; this wiki is the SYNTHESIS layer the agent
 * compiles from sources/memory and reads back instead of re-deriving via RAG
 * ("stop re-deriving, start compiling").
 *
 * Layout (under <cwd>/.vibe/wiki/):
 *   pages/<slug>.md   — LLM-owned entity / concept / summary pages
 *   index.md          — auto-maintained catalog (one line per page)
 *   log.md            — append-only chronological log: `## [YYYY-MM-DD] kind | title`
 *
 * The agent owns the pages; the index and log are maintained by this service so
 * the wiki stays consistent regardless of how the agent writes.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync, statSync } from 'fs';
import { join } from 'path';
import log from 'electron-log';

export interface WikiSearchHit { page: string; score: number; snippet: string }
export interface WikiLintReport { orphans: string[]; stale: string[]; missingFromIndex: string[]; pageCount: number }

export class SyntheticWiki {
  private readonly wikiDir: string;
  private readonly pagesDir: string;

  constructor(cwd: string) {
    this.wikiDir = join(cwd, '.vibe', 'wiki');
    this.pagesDir = join(this.wikiDir, 'pages');
  }

  private ensure(): void { mkdirSync(this.pagesDir, { recursive: true }); }

  private slug(name: string): string {
    return name.trim().toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'untitled';
  }

  private pagePath(name: string): string { return join(this.pagesDir, this.slug(name) + '.md'); }

  listPages(): string[] {
    if (!existsSync(this.pagesDir)) return [];
    try {
      return readdirSync(this.pagesDir).filter(f => f.endsWith('.md')).map(f => f.replace(/\.md$/, ''));
    } catch { return []; }
  }

  readPage(name: string): string | null {
    const p = this.pagePath(name);
    if (!existsSync(p)) return null;
    try { return readFileSync(p, 'utf-8'); } catch { return null; }
  }

  /** Create or overwrite a page (the LLM owns page content). Updates index + log. */
  writePage(name: string, content: string): string {
    this.ensure();
    const slug = this.slug(name);
    writeFileSync(join(this.pagesDir, slug + '.md'), content.endsWith('\n') ? content : content + '\n', 'utf-8');
    this.rebuildIndex();
    this.appendLog('write', slug);
    return slug;
  }

  /** Keyword search across pages (term frequency + slug match). Tool-driven read-back. */
  search(query: string, limit = 5, prelistedPages?: string[]): WikiSearchHit[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const hits: WikiSearchHit[] = [];
    for (const name of (prelistedPages ?? this.listPages())) {
      const content = this.readPage(name) ?? '';
      const lc = content.toLowerCase();
      let score = 0;
      for (const t of terms) {
        score += lc.split(t).length - 1;
        if (this.slug(name).includes(t)) score += 3;
      }
      if (score > 0) {
        const idx = Math.max(0, lc.indexOf(terms[0]));
        const snippet = content.slice(Math.max(0, idx - 60), idx + 160).replace(/\s+/g, ' ').trim();
        hits.push({ page: name, score, snippet });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  appendLog(kind: string, title: string): void {
    this.ensure();
    const date = new Date().toISOString().slice(0, 10);
    try { appendFileSync(join(this.wikiDir, 'log.md'), `## [${date}] ${kind} | ${title}\n`, 'utf-8'); }
    catch (err) { log.debug('[SyntheticWiki] appendLog failed:', err); }
  }

  /** Index content for read-back awareness (injected/queried so the agent knows what exists). */
  getIndexSummary(maxChars = 1500): string {
    const idx = join(this.wikiDir, 'index.md');
    if (!existsSync(idx)) return '';
    try { return readFileSync(idx, 'utf-8').slice(0, maxChars); } catch { return ''; }
  }

  /**
   * Build a budget-capped read-back block for prompt injection (FIX_PLAN E3):
   * the top wiki search hits for the current query plus the wiki index, so the
   * agent reads existing knowledge back instead of re-deriving it via RAG.
   * Returns '' when no wiki pages exist. Never throws (best-effort fs reads).
   */
  buildReadBackBlock(query: string, budget = 1500): string {
    let pages: string[];
    try { pages = this.listPages(); } catch { return ''; }
    if (pages.length === 0) return '';

    const parts: string[] = [];
    const q = (query ?? '').trim();
    if (q) {
      const hits = this.search(q, 3, pages);
      if (hits.length > 0) {
        parts.push('Relevant existing pages (read these back — do not re-derive):');
        for (const h of hits) parts.push(`- [[${h.page}]] ${h.snippet}`);
      }
    }
    const idx = this.getIndexSummary(Math.max(0, budget - 200));
    if (idx) parts.push('', 'Wiki index:', idx);
    if (parts.length === 0) return '';

    let block = ['## Project Knowledge Wiki (synthesized memory)', ...parts].join('\n');
    if (block.length > budget) block = block.slice(0, budget);
    return block;
  }

  /** Health check: orphan pages (no inbound [[links]]), stale pages, pages missing from index. */
  lint(): WikiLintReport {
    const pages = this.listPages();
    const inbound = new Map<string, number>();
    for (const name of pages) inbound.set(this.slug(name), 0);

    const stale: string[] = [];
    for (const name of pages) {
      const content = this.readPage(name) ?? '';
      for (const lnk of content.match(/\[\[([^\]]+)\]\]/g) ?? []) {
        const target = this.slug(lnk.replace(/\[\[|\]\]/g, ''));
        if (inbound.has(target)) inbound.set(target, (inbound.get(target) ?? 0) + 1);
      }
      try {
        const ageDays = (Date.now() - statSync(this.pagePath(name)).mtimeMs) / 86_400_000;
        if (ageDays > 60) stale.push(name);
      } catch { /* ignore */ }
    }

    const indexContent = this.getIndexSummary(100_000);
    const orphans = pages.filter(n => (inbound.get(this.slug(n)) ?? 0) === 0);
    const missingFromIndex = pages.filter(n => !indexContent.includes(this.slug(n)));
    return { orphans, stale, missingFromIndex, pageCount: pages.length };
  }

  /** Regenerate index.md from the current pages (one catalog line per page). */
  private rebuildIndex(): void {
    const pages = this.listPages().sort();
    let md = `# Wiki Index\n\n> Auto-maintained catalog — ${pages.length} page(s). Do not edit by hand; it is regenerated on every page write.\n\n`;
    for (const name of pages) {
      const content = this.readPage(name) ?? '';
      const firstProse = content.split('\n').find(l => l.trim() && !l.startsWith('#'))?.slice(0, 120) ?? '';
      md += `- [[${this.slug(name)}]] — ${firstProse}\n`;
    }
    try { writeFileSync(join(this.wikiDir, 'index.md'), md, 'utf-8'); }
    catch (err) { log.debug('[SyntheticWiki] rebuildIndex failed:', err); }
  }
}
