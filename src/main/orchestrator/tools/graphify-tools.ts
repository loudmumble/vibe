import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { getGraphifyService } from '../graphify-service';
import log from 'electron-log';

const GRAPHIFY_INSTALL_HINT =
  'Install graphify: `uv tool install graphifyy` then run "Rebuild Knowledge Graph" from the Scope drawer.';

const GRAPHIFY_BUILD_HINT =
  'Knowledge graph not built yet. Click "Rebuild Knowledge Graph" in the Scope drawer first.';

export const graphifyQueryTool: ToolDefinition = {
  id: 'graphify_query',
  description:
    'Query the project knowledge graph for structural codebase understanding. ' +
    'Finds how modules connect, what depends on what, and which files are architectural centers. ' +
    'Use this when you need to understand project structure or relationships between components, ' +
    'rather than reading files one by one. Prefer this over grep when you need architectural context.',
  parameters: [
    {
      name: 'query',
      type: 'string',
      description: 'Natural language question about the codebase (e.g. "how does auth connect to the database")',
      required: true,
    },
    {
      name: 'dfs',
      type: 'boolean',
      description: 'Use depth-first search instead of breadth-first (default: false)',
      required: false,
      default: false,
    },
    {
      name: 'budget',
      type: 'number',
      description: 'Max tokens in response (default: 1500)',
      required: false,
      default: 1500,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const query = args.query as string | undefined;
    if (!query) {
      return { success: false, output: 'Missing required parameter: query' };
    }

    const dfs = typeof args.dfs === 'boolean' ? args.dfs : false;
    const budget = typeof args.budget === 'number' && args.budget > 0 ? args.budget : 1500;

    const service = getGraphifyService();

    if (!service.getStatus().installed) {
      return { success: false, output: `graphify CLI not found. ${GRAPHIFY_INSTALL_HINT}` };
    }

    if (!service.getStatus().graphBuilt) {
      return { success: false, output: GRAPHIFY_BUILD_HINT };
    }

    try {
      const result = await service.queryGraph(query, { dfs, budget });

      if (result.error) {
        return { success: false, output: `Knowledge graph query failed: ${result.error}` };
      }

      return {
        success: true,
        output: result.summary || 'No results found for the given query.',
        metadata: { nodeCount: result.nodes.length, edgeCount: result.edges.length },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[GraphifyQuery] Query failed: ${msg}`);
      return { success: false, output: `Knowledge graph query error: ${msg}` };
    }
  },
};

export const graphifyPathTool: ToolDefinition = {
  id: 'graphify_path',
  description:
    'Find the shortest dependency path between two entities in the project knowledge graph. ' +
    'Traces how one module reaches another through imports, calls, and uses relationships.',
  parameters: [
    {
      name: 'from',
      type: 'string',
      description: 'Source entity name (e.g. "AuthService")',
      required: true,
    },
    {
      name: 'to',
      type: 'string',
      description: 'Target entity name (e.g. "DatabasePool")',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const from = args.from as string | undefined;
    const to = args.to as string | undefined;

    if (!from || !to) {
      return { success: false, output: 'Missing required parameters: from and to' };
    }

    const service = getGraphifyService();

    if (!service.getStatus().installed) {
      return { success: false, output: `graphify CLI not found. ${GRAPHIFY_INSTALL_HINT}` };
    }

    if (!service.getStatus().graphBuilt) {
      return { success: false, output: GRAPHIFY_BUILD_HINT };
    }

    try {
      const result = await service.shortestPath(from, to);

      if (result.error) {
        return { success: false, output: `Path search failed: ${result.error}` };
      }

      if (!result.found) {
        return { success: true, output: `No path found from "${from}" to "${to}" in the knowledge graph.` };
      }

      const pathStr = result.path.length > 0
        ? result.path.join(' → ')
        : `Path from "${from}" to "${to}" found (see graph for details)`;

      return {
        success: true,
        output: `Shortest path: ${pathStr}`,
        metadata: { pathLength: result.path.length },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[GraphifyPath] Path search failed: ${msg}`);
      return { success: false, output: `Knowledge graph path error: ${msg}` };
    }
  },
};

export const graphifyExplainTool: ToolDefinition = {
  id: 'graphify_explain',
  description:
    'Explain a concept, module, or function by analyzing its connections in the project knowledge graph. ' +
    'Shows what it depends on, what depends on it, and its community context.',
  parameters: [
    {
      name: 'entity',
      type: 'string',
      description: 'Entity name to explain (e.g. "RateLimiter", "UserService", "config")',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const entity = args.entity as string | undefined;

    if (!entity) {
      return { success: false, output: 'Missing required parameter: entity' };
    }

    const service = getGraphifyService();

    if (!service.getStatus().installed) {
      return { success: false, output: `graphify CLI not found. ${GRAPHIFY_INSTALL_HINT}` };
    }

    if (!service.getStatus().graphBuilt) {
      return { success: false, output: GRAPHIFY_BUILD_HINT };
    }

    try {
      const node = await service.getNode(entity);
      const neighbors = await service.getNeighbors(entity);

      if (!node && neighbors.length === 0) {
        return {
          success: true,
          output: `Entity "${entity}" not found in the knowledge graph. Try a different name or rebuild the graph.`,
        };
      }

      const parts: string[] = [];

      if (node) {
        parts.push(`## ${node.label}`);
        parts.push(`- Type: ${node.fileType}`);
        if (node.sourceFile) parts.push(`- Source: ${node.sourceFile}`);
        if (node.community !== undefined) parts.push(`- Community: ${node.community}`);
      } else {
        parts.push(`## ${entity}`);
      }

      if (neighbors.length > 0) {
        const inbound = neighbors.filter(e => e.target === entity || e.target.toLowerCase() === entity.toLowerCase());
        const outbound = neighbors.filter(e => e.source === entity || e.source.toLowerCase() === entity.toLowerCase());

        if (outbound.length > 0) {
          parts.push('');
          parts.push('**Depends on:**');
          for (const e of outbound.slice(0, 10)) {
            parts.push(`  - ${e.target} (${e.relation}, ${e.confidence})`);
          }
        }

        if (inbound.length > 0) {
          parts.push('');
          parts.push('**Used by:**');
          for (const e of inbound.slice(0, 10)) {
            parts.push(`  - ${e.source} (${e.relation}, ${e.confidence})`);
          }
        }
      }

      return {
        success: true,
        output: parts.join('\n'),
        metadata: { neighborCount: neighbors.length },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[GraphifyExplain] Explain failed: ${msg}`);
      return { success: false, output: `Knowledge graph explain error: ${msg}` };
    }
  },
};

export const graphifyTools: ToolDefinition[] = [
  graphifyQueryTool,
  graphifyPathTool,
  graphifyExplainTool,
];