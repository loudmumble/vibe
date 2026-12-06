import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { SyntheticWiki } from '../synthetic-wiki';

/**
 * Karpathy LLM-Wiki tools — the agent's read-back/self-curation interface to the
 * synthetic wiki under <cwd>/.vibe/wiki/. The agent searches and reads the wiki
 * instead of re-deriving knowledge via RAG, and files new findings back as pages.
 */

export const wikiSearchTool: ToolDefinition = {
  id: 'wiki_search',
  description:
    'Search the synthetic knowledge wiki for relevant pages (read-back instead of re-deriving). Returns matching page names + snippets. Use this BEFORE re-analyzing something you may have already compiled.',
  parameters: [
    { name: 'query', type: 'string', description: 'What to recall from the wiki', required: true },
    { name: 'limit', type: 'number', description: 'Max results (default 5)', required: false, default: 5 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const query = String(args.query ?? '').trim();
    if (!query) return { success: false, output: 'Missing required parameter: query' };
    const wiki = new SyntheticWiki(ctx.cwd);
    const hits = wiki.search(query, Math.max(1, Math.min(Number(args.limit) || 5, 25)));
    if (hits.length === 0) return { success: true, output: '(no matching wiki pages — consider compiling one with wiki_write)' };
    return {
      success: true,
      output: hits.map(h => `• ${h.page}\n  ${h.snippet}`).join('\n'),
      metadata: { count: hits.length },
    };
  },
};

export const wikiReadTool: ToolDefinition = {
  id: 'wiki_read',
  description: 'Read a full wiki page by name. Use after wiki_search to read the most relevant page(s).',
  parameters: [
    { name: 'page', type: 'string', description: 'Page name (as returned by wiki_search), or "index" for the catalog', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const page = String(args.page ?? '').trim();
    if (!page) return { success: false, output: 'Missing required parameter: page' };
    const wiki = new SyntheticWiki(ctx.cwd);
    if (page === 'index') {
      const idx = wiki.getIndexSummary(100_000);
      return { success: true, output: idx || '(wiki is empty)' };
    }
    const content = wiki.readPage(page);
    if (content === null) {
      const hits = wiki.search(page, 5);
      const hint = hits.length ? `\n\nDid you mean: ${hits.map(h => h.page).join(', ')}` : '';
      return { success: false, output: `No wiki page named "${page}".${hint}` };
    }
    return { success: true, output: content };
  },
};

export const wikiWriteTool: ToolDefinition = {
  id: 'wiki_write',
  description:
    'Create or update a wiki page (you OWN the wiki). Use to compile a source/finding into a durable entity/concept/summary page so it compounds and is not re-derived later. Use [[other-page]] wikilinks to cross-reference. The index and an append-only log are maintained automatically.',
  parameters: [
    { name: 'page', type: 'string', description: 'Page name (e.g. "auth-flow", "ClassName", "decision-2026-06-21")', required: true },
    { name: 'content', type: 'string', description: 'Full markdown content of the page (overwrites the page)', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const page = String(args.page ?? '').trim();
    const content = String(args.content ?? '');
    if (!page) return { success: false, output: 'Missing required parameter: page' };
    if (!content.trim()) return { success: false, output: 'Missing required parameter: content' };
    const wiki = new SyntheticWiki(ctx.cwd);
    const slug = wiki.writePage(page, content);
    return { success: true, output: `Wrote wiki page "${slug}" and updated the index + log.`, metadata: { page: slug } };
  },
};

export const wikiLintTool: ToolDefinition = {
  id: 'wiki_lint',
  description: 'Health-check the wiki: reports orphan pages (no inbound links), stale pages (>60 days), and pages missing from the index. Use periodically to keep the wiki healthy.',
  parameters: [],
  execute: async (_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const wiki = new SyntheticWiki(ctx.cwd);
    const r = wiki.lint();
    const lines = [
      `Pages: ${r.pageCount}`,
      `Orphans (no inbound [[links]]): ${r.orphans.length ? r.orphans.join(', ') : 'none'}`,
      `Stale (>60d): ${r.stale.length ? r.stale.join(', ') : 'none'}`,
      `Missing from index: ${r.missingFromIndex.length ? r.missingFromIndex.join(', ') : 'none'}`,
    ];
    return { success: true, output: lines.join('\n'), metadata: { ...r } };
  },
};

/** All wiki tools as an array for easy registration. */
export const wikiTools: ToolDefinition[] = [
  wikiSearchTool,
  wikiReadTool,
  wikiWriteTool,
  wikiLintTool,
];
