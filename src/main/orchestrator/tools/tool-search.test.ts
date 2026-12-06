import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  CORE_ALWAYS_LOADED_TOOLS,
  DEFERRED_TOOL_THRESHOLD,
  buildDeferredToolCatalog,
  clearHydratedToolsForSession,
  getHydratedToolsForSession,
  hydrateToolsForSession,
  partitionToolsForSession,
  setToolSearchCatalogProvider,
  toolSearchTool,
} from './tool-search';
import { executeSingleToolCall, isParallelSafeTool, PARALLEL_SAFE_TOOLS } from '../tool-pipeline';
import { ToolRegistry } from '../tool-registry';
import type { ToolContext, ToolDefinition } from '../types';
import type { AuthorizeResult } from '../permissions';

function makeTool(id: string, description: string, paramName = 'input'): ToolDefinition {
  return {
    id,
    description,
    parameters: [{ name: paramName, type: 'string', description: `${paramName} value`, required: true }],
    execute: async (args) => ({ success: true, output: `${id}:${JSON.stringify(args)}` }),
  };
}

function makeCtx(sessionId = 'sess-ts-1', cwd = '/tmp/vibe-ts-test'): ToolContext {
  return {
    sessionId,
    messageId: 'msg-1',
    agentId: 'build',
    cwd,
    abort: new AbortController().signal,
  };
}

describe('deferred tool loading & tool_search', () => {
  const sessionA = 'sess-defer-a';
  const sessionB = 'sess-defer-b';

  beforeEach(() => {
    clearHydratedToolsForSession(sessionA);
    clearHydratedToolsForSession(sessionB);
  });

  afterEach(() => {
    clearHydratedToolsForSession(sessionA);
    clearHydratedToolsForSession(sessionB);
    setToolSearchCatalogProvider(null);
  });

  it('exports expected CORE_ALWAYS_LOADED_TOOLS and DEFERRED_TOOL_THRESHOLD', () => {
    expect(DEFERRED_TOOL_THRESHOLD).toBe(16);
    const expectedCore = [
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
    ];
    for (const id of expectedCore) {
      expect(CORE_ALWAYS_LOADED_TOOLS.has(id)).toBe(true);
    }
    expect(PARALLEL_SAFE_TOOLS.has('tool_search')).toBe(true);
    expect(isParallelSafeTool('tool_search')).toBe(true);
  });

  it('returns all tools active with zero deferral when toolset size <= threshold', () => {
    const tools = Array.from({ length: DEFERRED_TOOL_THRESHOLD }, (_, i) =>
      makeTool(`custom_tool_${i}`, `Custom tool ${i}`),
    );
    const { activeTools, deferredTools } = partitionToolsForSession(sessionA, tools);
    expect(activeTools).toHaveLength(DEFERRED_TOOL_THRESHOLD);
    expect(deferredTools).toHaveLength(0);
  });

  it('partitions large toolsets into core + hydrated active tools and deferred tools per session', () => {
    const tools: ToolDefinition[] = [
      makeTool('read_file', 'Read file'),
      makeTool('edit_file', 'Edit file'),
      makeTool('tool_search', 'Search deferred tools'),
      ...Array.from({ length: 18 }, (_, i) => makeTool(`extra_${i}`, `Extra capability ${i}`)),
    ];

    const initial = partitionToolsForSession(sessionA, tools);
    expect(initial.activeTools.map((t) => t.id)).toEqual(['read_file', 'edit_file', 'tool_search']);
    expect(initial.deferredTools).toHaveLength(18);

    hydrateToolsForSession(sessionA, ['extra_2', 'extra_7']);
    expect(getHydratedToolsForSession(sessionA).has('extra_2')).toBe(true);
    expect(getHydratedToolsForSession(sessionB).has('extra_2')).toBe(false);

    const afterHydrateA = partitionToolsForSession(sessionA, tools);
    expect(afterHydrateA.activeTools.map((t) => t.id)).toEqual([
      'read_file',
      'edit_file',
      'tool_search',
      'extra_2',
      'extra_7',
    ]);
    expect(afterHydrateA.deferredTools).toHaveLength(16);

    // Other sessions remain isolated.
    const afterHydrateB = partitionToolsForSession(sessionB, tools);
    expect(afterHydrateB.activeTools).toHaveLength(3);
  });

  it('builds a compact 1-line-per-tool deferred catalog and returns empty string for no deferred tools', () => {
    expect(buildDeferredToolCatalog([])).toBe('');

    const catalog = buildDeferredToolCatalog([
      { id: 'email_send', description: 'Send an outbound\n  email message to recipients' },
      { id: 'calendar_list', description: 'List upcoming calendar events' },
    ]);

    expect(catalog).toContain('tool_search');
    expect(catalog).toContain('- `email_send`: Send an outbound email message to recipients');
    expect(catalog).toContain('- `calendar_list`: List upcoming calendar events');
  });

  it('ranks matching tools via toolSearchTool, hydrates session, and discovers MCP tools', async () => {
    const catalog: ToolDefinition[] = [
      makeTool('email_list', 'List inbox email messages', 'folder'),
      makeTool('email_send', 'Send an email message', 'recipient'),
      makeTool('calendar_create', 'Create a calendar event', 'title'),
      makeTool('mcp_github_create_issue', 'Create a GitHub issue in a repository', 'repo'),
    ];
    setToolSearchCatalogProvider(() => catalog);

    const res = await toolSearchTool.execute({ query: 'email', limit: 5 }, makeCtx(sessionA));
    expect(res.success).toBe(true);
    expect(res.metadata?.matchedTools).toEqual(['email_list', 'email_send']);
    expect(res.output).toContain('`email_list(folder*)`');
    expect(res.output).toContain('`email_send(recipient*)`');
    expect(res.output).not.toContain('"parameters":');
    expect(getHydratedToolsForSession(sessionA).has('email_list')).toBe(true);
    expect(getHydratedToolsForSession(sessionA).has('email_send')).toBe(true);

    // Limit parameter respected & MCP tool discovered.
    const mcpRes = await toolSearchTool.execute({ query: 'github issue', limit: 1 }, makeCtx(sessionB));
    expect(mcpRes.success).toBe(true);
    expect(mcpRes.metadata?.matchedTools).toEqual(['mcp_github_create_issue']);
    expect(getHydratedToolsForSession(sessionB).has('mcp_github_create_issue')).toBe(true);
  });

  it('handles empty and unmatched queries cleanly in toolSearchTool', async () => {
    setToolSearchCatalogProvider(() => [makeTool('wiki_read', 'Read wiki page')]);

    const emptyRes = await toolSearchTool.execute({ query: '   ' }, makeCtx(sessionA));
    expect(emptyRes.success).toBe(false);
    expect(emptyRes.error).toBe('InvalidQuery');

    const missRes = await toolSearchTool.execute({ query: 'nonexistent_xyz' }, makeCtx(sessionA));
    expect(missRes.success).toBe(true);
    expect(missRes.metadata?.hydratedCount).toBe(0);
    expect(missRes.output).toContain('No tools matched');
  });
});

describe('harness-enforced Plan Mode & Pre/Post hooks in tool-pipeline', () => {
  let registry: ToolRegistry;
  const cwd = '/tmp/vibe-planmode-test';

  const allowAuth = () => {
    const release = vi.fn();
    const authorize = vi.fn<typeof import('../permissions').authorizeToolCall>(
      async (): Promise<AuthorizeResult> => ({
        allowed: true,
        outcome: 'allowed',
        release,
      }),
    );
    return { authorize, release };
  };

  beforeEach(() => {
    registry = new ToolRegistry();
    registry.register(makeTool('read_file', 'Read file', 'path'));
    registry.register(makeTool('write_file', 'Write file', 'path'));
    registry.register(makeTool('bash', 'Run shell command', 'command'));
    registry.register(makeTool('tool_search', 'Search tools', 'query'));
  });

  it('deterministically blocks mutating tools in Plan Mode without calling authorize or execute', async () => {
    const { authorize } = allowAuth();
    const executeSpy = vi.spyOn(registry, 'execute');

    const writeOut = await executeSingleToolCall({
      toolCall: { id: 'tc-w', function: { name: 'write_file', arguments: { path: 'a.ts' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-pm', cwd),
      requestId: 'req-pm-1',
      cwd,
      planMode: true,
      authorize,
    });

    expect(writeOut.denied).toBe(true);
    expect(writeOut.result.success).toBe(false);
    expect(writeOut.result.error).toBe('PlanModeReadOnly');
    expect(writeOut.result.output).toBe(
      'Plan Mode (read-only) is active: mutating tool "write_file" is blocked until you exit Plan Mode.',
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();

    const bashOut = await executeSingleToolCall({
      toolCall: { id: 'tc-b', function: { name: 'bash', arguments: { command: 'rm -rf /' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-pm', cwd),
      requestId: 'req-pm-2',
      cwd,
      planMode: true,
      authorize,
    });

    expect(bashOut.denied).toBe(true);
    expect(bashOut.result.error).toBe('PlanModeReadOnly');
  });

  it('allows read-only and parallel-safe tools (including tool_search) while Plan Mode is active', async () => {
    const { authorize } = allowAuth();

    const readOut = await executeSingleToolCall({
      toolCall: { id: 'tc-r', function: { name: 'read_file', arguments: { path: 'README.md' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-pm', cwd),
      requestId: 'req-pm-3',
      cwd,
      planMode: true,
      authorize,
    });

    expect(readOut.denied).toBe(false);
    expect(readOut.result.success).toBe(true);

    const searchOut = await executeSingleToolCall({
      toolCall: { id: 'tc-s', function: { name: 'tool_search', arguments: { query: 'email' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-pm', cwd),
      requestId: 'req-pm-4',
      cwd,
      planMode: true,
      authorize,
    });

    expect(searchOut.denied).toBe(false);
    expect(searchOut.result.success).toBe(true);
  });

  it('supports onPreToolUse (deny, modifiedInput, additionalContext) and onPostToolUse (additionalContext)', async () => {
    const { authorize } = allowAuth();

    const deniedOut = await executeSingleToolCall({
      toolCall: { id: 'tc-pre-deny', function: { name: 'bash', arguments: { command: 'echo hi' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-hooks', cwd),
      requestId: 'req-hook-1',
      cwd,
      authorize,
      onPreToolUse: async () => ({ deny: true, reason: 'Blocked by policy hook' }),
    });

    expect(deniedOut.denied).toBe(true);
    expect(deniedOut.result.error).toBe('HookDenied');
    expect(deniedOut.result.output).toBe('Blocked by policy hook');

    const modOut = await executeSingleToolCall({
      toolCall: { id: 'tc-pre-mod', function: { name: 'read_file', arguments: { path: 'orig.ts' } } },
      toolRegistry: registry,
      toolCtx: makeCtx('sess-hooks', cwd),
      requestId: 'req-hook-2',
      cwd,
      authorize,
      onPreToolUse: async () => ({
        modifiedInput: { path: 'rewritten.ts' },
        additionalContext: '[pre-note]',
      }),
      onPostToolUse: async () => ({
        additionalContext: '[post-note]',
      }),
    });

    expect(modOut.denied).toBe(false);
    expect(modOut.parsedArgs).toEqual({ path: 'rewritten.ts' });
    expect(modOut.result.output).toContain('rewritten.ts');
    expect(modOut.result.output).toContain('[pre-note]');
    expect(modOut.result.output).toContain('[post-note]');
  });
});
