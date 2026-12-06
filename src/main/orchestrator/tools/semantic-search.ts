import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { getEmbeddingService } from '../embedding-service';
import log from 'electron-log';

export const semanticSearchTool: ToolDefinition = {
  id: 'semantic_search',
  description:
    'Search the project codebase using natural language. Finds semantically similar code and text ' +
    'based on meaning, not just keywords. Use this when grep/glob would miss conceptual matches.',
  parameters: [
    {
      name: 'query',
      type: 'string',
      description: 'Natural language search query',
      required: true,
    },
    {
      name: 'top_k',
      type: 'number',
      description: 'Number of results to return (default: 5)',
      required: false,
      default: 5,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const query = args.query as string | undefined;
    if (!query) {
      return { success: false, output: 'Missing required parameter: query' };
    }

    const topK = typeof args.top_k === 'number' && args.top_k > 0 ? args.top_k : 5;

    const service = getEmbeddingService();
    if (!service) {
      return {
        success: false,
        output: 'Embedding service is not initialized. Semantic search is unavailable.',
      };
    }

    try {
      const results = await service.search(query, topK);

      if (results.length === 0) {
        const stats = service.getStats();
        const indexNote = stats.totalChunks === 0
          ? ' The index is empty — run indexing on the project directory first.'
          : '';

        return {
          success: true,
          output: `No results found for "${query}".${indexNote}`,
          metadata: { resultCount: 0 },
        };
      }

      const formatted = results
        .map((r) => {
          const scoreStr = r.score.toFixed(4);
          const chunkLabel = r.chunkIndex > 0 ? ` (chunk ${r.chunkIndex})` : '';
          return `[score: ${scoreStr}] ${r.filePath}${chunkLabel}:\n\`\`\`\n${r.content}\n\`\`\``;
        })
        .join('\n\n');

      return {
        success: true,
        output: formatted,
        metadata: { resultCount: results.length },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[SemanticSearch] Search failed: ${msg}`);
      return { success: false, output: `Semantic search failed: ${msg}` };
    }
  },
};
