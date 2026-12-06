import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  executeToolCallBatch,
  isParallelSafeTool,
  PARALLEL_SAFE_TOOLS,
  type ToolCallInput,
} from './tool-pipeline';
import { ToolRegistry } from './tool-registry';
import type { ToolContext } from './types';
import type { AuthorizeResult } from './permissions';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('tool-pipeline parallel batch execution', () => {
  const cwd = '/tmp/vibe-parallel-test';

  const makeCtx = (signal?: AbortSignal): ToolContext => ({
    sessionId: 'sess-parallel',
    messageId: 'msg-parallel',
    agentId: 'build',
    cwd,
    abort: signal ?? new AbortController().signal,
  });

  const allowAuth = () => {
    const release = vi.fn();
    const authorize = vi.fn<typeof import('./permissions').authorizeToolCall>(
      async (): Promise<AuthorizeResult> => ({
        allowed: true,
        outcome: 'allowed',
        release,
      }),
    );
    return { authorize, release };
  };

  let registry: ToolRegistry;

  beforeEach(() => {
    registry = new ToolRegistry();
  });

  it('classifies strictly read-only / delegate tools as parallel-safe and mutating tools as barriers', () => {
    const expectedSafe = [
      'read_file',
      'list_dir',
      'search_code',
      'glob',
      'semantic_search',
      'git_status',
      'git_diff',
      'git_log',
      'wiki_search',
      'wiki_read',
      'graphify_query',
      'graphify_path',
      'graphify_explain',
      'binary_analyze',
      'decompile',
      'delegate',
    ];
    for (const id of expectedSafe) {
      expect(PARALLEL_SAFE_TOOLS.has(id)).toBe(true);
      expect(isParallelSafeTool(id)).toBe(true);
    }

    for (const mutating of ['write_file', 'edit_file', 'bash', 'update_task_list', 'task_complete']) {
      expect(isParallelSafeTool(mutating)).toBe(false);
    }
  });

  it('runs 4 parallel read_file calls concurrently and returns results in exact original order', async () => {
    let active = 0;
    let maxActive = 0;
    // Stagger durations so later calls finish before earlier calls, proving output order is preserved.
    const delays: Record<string, number> = {
      'file-0.ts': 60,
      'file-1.ts': 10,
      'file-2.ts': 40,
      'file-3.ts': 20,
    };

    registry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'File path', required: true }],
      execute: async (args) => {
        const p = String(args.path);
        active++;
        if (active > maxActive) maxActive = active;
        try {
          await sleep(delays[p] ?? 25);
          return { success: true, output: `content:${p}` };
        } finally {
          active--;
        }
      },
    });

    const { authorize } = allowAuth();
    const toolCalls: ToolCallInput[] = [
      { id: 'tc-0', function: { name: 'read_file', arguments: { path: 'file-0.ts' } } },
      { id: 'tc-1', function: { name: 'read_file', arguments: { path: 'file-1.ts' } } },
      { id: 'tc-2', function: { name: 'read_file', arguments: { path: 'file-2.ts' } } },
      { id: 'tc-3', function: { name: 'read_file', arguments: { path: 'file-3.ts' } } },
    ];

    const outcomes = await executeToolCallBatch({
      toolCalls,
      buildOptions: () => ({
        toolRegistry: registry,
        toolCtx: makeCtx(),
        requestId: 'req-par-1',
        cwd,
        authorize,
      }),
    });

    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(outcomes).toHaveLength(4);
    expect(outcomes.map((o) => o.result.output)).toEqual([
      'content:file-0.ts',
      'content:file-1.ts',
      'content:file-2.ts',
      'content:file-3.ts',
    ]);
  });

  it('treats mutating write_file between two read_file calls as a strict barrier', async () => {
    const events: string[] = [];

    registry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'File path', required: true }],
      execute: async (args) => {
        const p = String(args.path);
        events.push(`start:read:${p}`);
        await sleep(25);
        events.push(`end:read:${p}`);
        return { success: true, output: `read:${p}` };
      },
    });

    registry.register({
      id: 'write_file',
      description: 'Write a file',
      parameters: [
        { name: 'path', type: 'string', description: 'File path', required: true },
        { name: 'content', type: 'string', description: 'Content', required: true },
      ],
      execute: async (args) => {
        const p = String(args.path);
        events.push(`start:write:${p}`);
        await sleep(25);
        events.push(`end:write:${p}`);
        return { success: true, output: `wrote:${p}` };
      },
    });

    const { authorize } = allowAuth();
    const toolCalls: ToolCallInput[] = [
      { id: 'tc-r1', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
      { id: 'tc-w1', function: { name: 'write_file', arguments: { path: 'a.ts', content: 'v2' } } },
      { id: 'tc-r2', function: { name: 'read_file', arguments: { path: 'a.ts' } } },
    ];

    const outcomes = await executeToolCallBatch({
      toolCalls,
      buildOptions: () => ({
        toolRegistry: registry,
        toolCtx: makeCtx(),
        requestId: 'req-barrier-1',
        cwd,
        authorize,
      }),
    });

    expect(outcomes).toHaveLength(3);
    expect(outcomes.map((o) => o.result.output)).toEqual(['read:a.ts', 'wrote:a.ts', 'read:a.ts']);
    expect(events).toEqual([
      'start:read:a.ts',
      'end:read:a.ts',
      'start:write:a.ts',
      'end:write:a.ts',
      'start:read:a.ts',
      'end:read:a.ts',
    ]);
  });

  it('respects maxConcurrency bound (maxConcurrency: 2 across 5 reads never exceeds 2 active)', async () => {
    let active = 0;
    let maxActive = 0;

    registry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'File path', required: true }],
      execute: async (args) => {
        const p = String(args.path);
        active++;
        if (active > maxActive) maxActive = active;
        try {
          await sleep(25);
          return { success: true, output: `read:${p}` };
        } finally {
          active--;
        }
      },
    });

    const { authorize } = allowAuth();
    const toolCalls: ToolCallInput[] = Array.from({ length: 5 }, (_, i) => ({
      id: `tc-${i}`,
      function: { name: 'read_file', arguments: { path: `f${i}.ts` } },
    }));

    const outcomes = await executeToolCallBatch({
      toolCalls,
      maxConcurrency: 2,
      buildOptions: () => ({
        toolRegistry: registry,
        toolCtx: makeCtx(),
        requestId: 'req-bound-1',
        cwd,
        authorize,
      }),
    });

    expect(maxActive).toBe(2);
    expect(outcomes).toHaveLength(5);
    expect(outcomes.map((o) => o.result.output)).toEqual([
      'read:f0.ts',
      'read:f1.ts',
      'read:f2.ts',
      'read:f3.ts',
      'read:f4.ts',
    ]);
  });

  it('short-circuits remaining segments cleanly when signal is aborted between segments', async () => {
    const controller = new AbortController();
    const executed: string[] = [];

    registry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'File path', required: true }],
      execute: async (args) => {
        const p = String(args.path);
        executed.push(`read:${p}`);
        controller.abort();
        return { success: true, output: `read:${p}` };
      },
    });

    registry.register({
      id: 'write_file',
      description: 'Write a file',
      parameters: [
        { name: 'path', type: 'string', description: 'File path', required: true },
        { name: 'content', type: 'string', description: 'Content', required: true },
      ],
      execute: async (args) => {
        const p = String(args.path);
        executed.push(`write:${p}`);
        return { success: true, output: `wrote:${p}` };
      },
    });

    const { authorize } = allowAuth();
    const toolCalls: ToolCallInput[] = [
      { id: 'tc-1', function: { name: 'read_file', arguments: { path: 'first.ts' } } },
      { id: 'tc-2', function: { name: 'write_file', arguments: { path: 'second.ts', content: 'x' } } },
      { id: 'tc-3', function: { name: 'read_file', arguments: { path: 'third.ts' } } },
    ];

    const outcomes = await executeToolCallBatch({
      toolCalls,
      buildOptions: () => ({
        toolRegistry: registry,
        toolCtx: makeCtx(controller.signal),
        requestId: 'req-abort-1',
        cwd,
        signal: controller.signal,
        authorize,
      }),
    });

    expect(executed).toEqual(['read:first.ts']);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].result.output).toBe('read:first.ts');
  });
});
