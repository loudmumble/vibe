import type { ToolDefinition, ToolContext, ToolResult } from '../types';

/**
 * Core tools that are always included in the active tool schema list
 * regardless of total toolset size or session hydration state.
 */
export const CORE_ALWAYS_LOADED_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'bash',
  'search_code',
  'glob',
  'list_dir',
  'git_status',
  'git_diff',
  'task_complete',
  'update_task_list',
  'tool_search',
]);

/**
 * Toolset size threshold above which non-core tools are deferred and loaded
 * on demand via `tool_search`. Toolsets at or below this size incur zero
 * deferral overhead.
 */
export const DEFERRED_TOOL_THRESHOLD = 16;

/** Per-session set of deferred tool IDs that have been hydrated via `tool_search`. */
const hydratedToolsBySession = new Map<string, Set<string>>();

/** Provider callback returning the full catalog of available tools (built-in + MCP). */
let catalogProvider: (() => ToolDefinition[]) | null = null;

/**
 * Register a dynamic catalog provider for `tool_search` (e.g. `() => toolRegistry.list()`).
 * Pass `null` to clear the custom provider.
 */
export function setToolSearchCatalogProvider(provider: (() => ToolDefinition[]) | null): void {
  catalogProvider = provider;
}

/** Mark one or more tool IDs as hydrated (active) for the given session. */
export function hydrateToolsForSession(sessionId: string, toolIds: string[]): void {
  if (!sessionId || toolIds.length === 0) return;
  let set = hydratedToolsBySession.get(sessionId);
  if (!set) {
    set = new Set<string>();
    hydratedToolsBySession.set(sessionId, set);
  }
  for (const id of toolIds) {
    if (id) set.add(id);
  }
}

/** Return the read-only set of hydrated tool IDs for the given session. */
export function getHydratedToolsForSession(sessionId: string): ReadonlySet<string> {
  return hydratedToolsBySession.get(sessionId) ?? new Set<string>();
}

/** Clear all hydrated tool state for the given session. */
export function clearHydratedToolsForSession(sessionId: string): void {
  hydratedToolsBySession.delete(sessionId);
}

/**
 * Partition an agent's tool list into `activeTools` (full JSON schemas sent to the model)
 * and `deferredTools` (listed compactly in the system prompt and loaded on demand via `tool_search`).
 *
 * When `allTools.length <= (threshold ?? DEFERRED_TOOL_THRESHOLD)`, returns all tools as active
 * with an empty `deferredTools` list (zero overhead for small toolsets).
 */
export function partitionToolsForSession<T extends { id: string; description: string }>(
  sessionId: string,
  allTools: T[],
  threshold: number = DEFERRED_TOOL_THRESHOLD,
): { activeTools: T[]; deferredTools: T[] } {
  if (allTools.length <= threshold) {
    return { activeTools: allTools, deferredTools: [] };
  }

  const hydrated = getHydratedToolsForSession(sessionId);
  const activeTools: T[] = [];
  const deferredTools: T[] = [];

  for (const tool of allTools) {
    if (CORE_ALWAYS_LOADED_TOOLS.has(tool.id) || hydrated.has(tool.id)) {
      activeTools.push(tool);
    } else {
      deferredTools.push(tool);
    }
  }

  return { activeTools, deferredTools };
}

/**
 * Build a compact, 1-line-per-tool markdown catalog of deferred tools instructing
 * the model to call `tool_search` to load full parameter schemas on demand.
 */
export function buildDeferredToolCatalog(
  deferredTools: Array<{ id: string; description: string }>,
): string {
  if (deferredTools.length === 0) return '';

  const lines = deferredTools.map((tool) => {
    const oneLineDesc = tool.description.replace(/\s+/g, ' ').trim();
    const summary = oneLineDesc.length > 140 ? `${oneLineDesc.slice(0, 137)}...` : oneLineDesc;
    return `- \`${tool.id}\`: ${summary}`;
  });

  return [
    '## Deferred Tools (Load on Demand)',
    'The following additional tools are available. Call `tool_search` with a keyword or tool name to load their full parameter schemas before invoking them:',
    ...lines,
  ].join('\n');
}

function scoreToolMatch(tool: ToolDefinition, rawQuery: string, tokens: string[]): number {
  const idLower = tool.id.toLowerCase();
  const descLower = tool.description.toLowerCase();
  let score = 0;

  if (idLower === rawQuery) score += 100;
  else if (idLower.startsWith(rawQuery)) score += 60;
  else if (idLower.includes(rawQuery)) score += 40;

  if (descLower.includes(rawQuery)) score += 20;

  for (const token of tokens) {
    if (idLower === token) {
      score += 25;
    } else if (idLower.includes(token)) {
      score += 15;
    }
    if (descLower.includes(token)) {
      score += 6;
    }
    for (const param of tool.parameters) {
      if (
        param.name.toLowerCase().includes(token) ||
        param.description.toLowerCase().includes(token)
      ) {
        score += 3;
        break;
      }
    }
  }

  return score;
}

export const toolSearchTool: ToolDefinition = {
  id: 'tool_search',
  description:
    'Search available deferred and MCP tools by keyword or name and load their full parameter schemas for use in this session.',
  parameters: [
    {
      name: 'query',
      type: 'string',
      description: 'Search query matching tool names, capabilities, or keywords (e.g. "email", "browser", "graphify").',
      required: true,
    },
    {
      name: 'limit',
      type: 'number',
      description: 'Maximum number of matching tools to return and load (default: 8, max: 25).',
      required: false,
      default: 8,
    },
  ],
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawQuery = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const requestedLimit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.floor(args.limit)
      : 8;
    const limit = Math.max(1, Math.min(25, requestedLimit));

    let catalog = catalogProvider ? catalogProvider() : [];

    if (!rawQuery) {
      return {
        success: false,
        output: 'Error: `query` must be a non-empty search string.',
        error: 'InvalidQuery',
      };
    }

    // Filter out tools forbidden for the calling agent so tool_search never
    // hydrates or exposes schemas the agent is not permitted to invoke.
    if (ctx?.agentId) {
      try {
        const { getAgent } = require('../agents') as typeof import('../agents');
        const { isToolAllowedForAgent } = require('../tool-registry') as typeof import('../tool-registry');
        const agent = getAgent(ctx.agentId);
        catalog = catalog.filter((tool) => isToolAllowedForAgent(agent, tool.id).allowed);
      } catch {
        // Unknown or synthetic test agent ID — fall back to full catalog
      }
    }

    const tokens = rawQuery.split(/[\s,/_-]+/).filter(Boolean);

    const ranked = catalog
      .map((tool) => ({ tool, score: scoreToolMatch(tool, rawQuery, tokens) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.id.localeCompare(b.tool.id))
      .slice(0, limit)
      .map((entry) => entry.tool);

    if (ranked.length === 0) {
      return {
        success: true,
        output: `No tools matched query "${rawQuery}". Try broader keywords.`,
        metadata: { matchedTools: [], hydratedCount: 0 },
      };
    }

    const matchedIds = ranked.map((t) => t.id);
    hydrateToolsForSession(ctx.sessionId, matchedIds);

    const summaryLines = ranked.map((t) => {
      const params = (t.parameters ?? [])
        .map((p) => (p.required ? `${p.name}*` : p.name))
        .join(', ');
      const desc = t.description.replace(/\s+/g, ' ').trim();
      const shortDesc = desc.length > 140 ? `${desc.slice(0, 137)}...` : desc;
      return `- \`${t.id}(${params})\`: ${shortDesc}`;
    });

    return {
      success: true,
      output: `Loaded ${ranked.length} tool(s) for this session (full schemas active for next turn):\n${summaryLines.join('\n')}`,
      metadata: {
        matchedTools: matchedIds,
        hydratedCount: matchedIds.length,
      },
    };
  },
};
