/**
 * OpenBrain MCP server — exposes Vibe's persistent memory over stdio MCP so any
 * MCP-capable client (Claude Desktop, Cursor, Claude Code, …) can read and write
 * the SAME persistent memory ("open protocol"). This is a STANDALONE entry point:
 * external clients spawn it, it is not part of the Electron runtime.
 *
 * Register it in a client's MCP config, e.g.:
 *   {
 *     "mcpServers": {
 *       "vibe-openbrain": { "command": "node", "args": ["<vibe>/dist/main/memory-mcp-server.js"] }
 *     }
 *   }
 *
 * It reads/writes ~/.vibe/memory.json — the same store the app uses. Semantic
 * search uses the embedding service when an embedder (Ollama/llama.cpp) is
 * reachable, and degrades to importance/recency ranking otherwise.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MemoryStore, type MemoryType } from './orchestrator/memory-store';

const VALID_TYPES = new Set<string>([
  'preference', 'project', 'personal', 'instruction', 'correction',
  'general', 'session_summary', 'user_preference', 'project_context', 'learned_pattern',
]);
const asType = (v: unknown): MemoryType | undefined =>
  (typeof v === 'string' && VALID_TYPES.has(v)) ? (v as MemoryType) : undefined;

const fmt = (entries: Array<{ type: string; content: string }>): string =>
  entries.map((e) => `- [${e.type}] ${e.content}`).join('\n');

async function main(): Promise<void> {
  // No cwd → loads the user-level store at ~/.vibe/memory.json (shared with the app).
  const store = new MemoryStore();

  const server = new Server(
    { name: 'vibe-openbrain', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'memory_query',
        description: 'Semantically search the user\'s persistent memory and return the most relevant entries.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to recall.' },
            limit: { type: 'number', description: 'Max entries to return (default 5).' },
          },
          required: ['query'],
        },
      },
      {
        name: 'memory_list',
        description: 'List stored memory entries, optionally filtered by type.',
        inputSchema: {
          type: 'object',
          properties: { type: { type: 'string', description: 'Optional memory type filter.' } },
        },
      },
      {
        name: 'memory_add',
        description: 'Add a new fact/preference/instruction to the user\'s persistent memory.',
        inputSchema: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'The memory content.' },
            type: { type: 'string', description: 'Memory type (default: general).' },
          },
          required: ['content'],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    try {
      if (name === 'memory_query') {
        const results = await store.getRelevant({
          query: String(args.query ?? ''),
          limit: Number(args.limit) || 5,
        });
        return { content: [{ type: 'text', text: fmt(results) || '(no matching memories)' }] };
      }
      if (name === 'memory_list') {
        const entries = store.list(asType(args.type));
        return { content: [{ type: 'text', text: fmt(entries) || '(no memories)' }] };
      }
      if (name === 'memory_add') {
        const content = String(args.content ?? '').trim();
        if (!content) return { content: [{ type: 'text', text: 'memory_add requires non-empty content.' }], isError: true };
        const entry = await store.add({ type: asType(args.type) ?? 'general', content, pinned: false });
        return { content: [{ type: 'text', text: `Stored memory ${entry.id}` }] };
      }
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
    }
  });

  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  process.stderr.write(`[openbrain-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
