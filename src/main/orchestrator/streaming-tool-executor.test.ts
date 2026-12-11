import { describe, it, expect } from 'vitest';
import { StreamingToolExecutor } from './streaming-tool-executor';
import type { ToolCallInput, ToolCallPipelineResult } from './tool-pipeline';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeResult(name: string, output: string, aborted = false): ToolCallPipelineResult {
  return {
    normalizedId: name,
    parsedArgs: {},
    result: { success: true, output, terminate: false },
    denied: false,
    aborted,
    durationMs: 1,
    startedAt: Date.now(),
  };
}

describe('StreamingToolExecutor', () => {
  it('returns empty array when finish() is called with no enqueued calls', async () => {
    const executor = new StreamingToolExecutor({
      execute: async (tc) => makeResult(tc.function.name, 'ok'),
    });
    expect(await executor.finish()).toEqual([]);
  });

  it('starts parallel-safe tools immediately upon enqueue() before finish() is called and preserves order', async () => {
    const started: string[] = [];
    const delays: Record<string, number> = {
      'tc-0': 50,
      'tc-1': 10,
      'tc-2': 30,
    };

    const executor = new StreamingToolExecutor({
      maxConcurrency: 4,
      execute: async (tc) => {
        started.push(tc.id);
        await sleep(delays[tc.id] ?? 15);
        return makeResult(tc.function.name, `out:${tc.id}`);
      },
    });

    expect(executor.enqueue({ id: 'tc-0', function: { name: 'read_file', arguments: { path: 'a.ts' } } })).toBe(0);
    expect(executor.enqueue({ id: 'tc-1', function: { name: 'glob', arguments: { pattern: '*.ts' } } })).toBe(1);
    expect(executor.enqueue({ id: 'tc-2', function: { name: 'search_code', arguments: { query: 'foo' } } })).toBe(2);

    // Yield microtasks so pre-started promises begin executing before finish() is ever invoked.
    await sleep(5);
    expect(started).toEqual(['tc-0', 'tc-1', 'tc-2']);

    const results = await executor.finish();
    expect(results.map((r) => r.result.output)).toEqual(['out:tc-0', 'out:tc-1', 'out:tc-2']);
  });

  it('respects maxConcurrency for pre-barrier streaming reads', async () => {
    let active = 0;
    let maxActive = 0;

    const executor = new StreamingToolExecutor({
      maxConcurrency: 2,
      execute: async (tc) => {
        active++;
        if (active > maxActive) maxActive = active;
        try {
          await sleep(25);
          return makeResult(tc.function.name, `out:${tc.id}`);
        } finally {
          active--;
        }
      },
    });

    for (let i = 0; i < 5; i++) {
      executor.enqueue({ id: `r-${i}`, function: { name: 'read_file', arguments: { path: `f${i}.ts` } } });
    }

    const results = await executor.finish();
    expect(maxActive).toBe(2);
    expect(results.map((r) => r.result.output)).toEqual(['out:r-0', 'out:r-1', 'out:r-2', 'out:r-3', 'out:r-4']);
  });

  it('enforces strict barrier on first mutating tool and batches post-barrier parallel runs', async () => {
    const events: string[] = [];
    let postReadActive = 0;
    let postReadMaxActive = 0;

    const executor = new StreamingToolExecutor({
      maxConcurrency: 4,
      execute: async (tc) => {
        events.push(`start:${tc.id}`);
        if (tc.id.startsWith('post-r')) {
          postReadActive++;
          if (postReadActive > postReadMaxActive) postReadMaxActive = postReadActive;
        }
        try {
          await sleep(25);
          events.push(`end:${tc.id}`);
          return makeResult(tc.function.name, `out:${tc.id}`);
        } finally {
          if (tc.id.startsWith('post-r')) {
            postReadActive--;
          }
        }
      },
    });

    // Pre-barrier read starts immediately.
    executor.enqueue({ id: 'pre-r0', function: { name: 'read_file', arguments: { path: 'a.ts' } } });
    // Mutating tool hits barrier — must not start until finish() AND pre-r0 finishes.
    executor.enqueue({ id: 'mut-1', function: { name: 'write_file', arguments: { path: 'a.ts', content: 'x' } } });
    // Post-barrier reads must not start before mut-1 finishes, then run concurrently.
    executor.enqueue({ id: 'post-r2', function: { name: 'read_file', arguments: { path: 'b.ts' } } });
    executor.enqueue({ id: 'post-r3', function: { name: 'read_file', arguments: { path: 'c.ts' } } });
    // Second mutating tool waits for post-r2 & post-r3.
    executor.enqueue({ id: 'mut-4', function: { name: 'bash', arguments: { command: 'echo done' } } });

    await sleep(5);
    expect(events).toEqual(['start:pre-r0']);

    const results = await executor.finish();
    expect(results.map((r) => r.result.output)).toEqual([
      'out:pre-r0',
      'out:mut-1',
      'out:post-r2',
      'out:post-r3',
      'out:mut-4',
    ]);
    expect(events.indexOf('end:pre-r0')).toBeLessThan(events.indexOf('start:mut-1'));
    expect(events.indexOf('end:mut-1')).toBeLessThan(events.indexOf('start:post-r2'));
    expect(events.indexOf('end:mut-1')).toBeLessThan(events.indexOf('start:post-r3'));
    expect(events.indexOf('end:post-r2')).toBeLessThan(events.indexOf('start:mut-4'));
    expect(events.indexOf('end:post-r3')).toBeLessThan(events.indexOf('start:mut-4'));
    expect(postReadMaxActive).toBe(2);
  });

  it('skips unstarted queued calls cleanly when abort() is called', async () => {
    const executed: string[] = [];

    const executor = new StreamingToolExecutor({
      maxConcurrency: 1,
      execute: async (tc) => {
        executed.push(tc.id);
        await sleep(30);
        return makeResult(tc.function.name, `out:${tc.id}`);
      },
    });

    executor.enqueue({ id: 'r-0', function: { name: 'read_file', arguments: { path: '0.ts' } } });
    executor.enqueue({ id: 'r-1', function: { name: 'read_file', arguments: { path: '1.ts' } } });
    executor.enqueue({ id: 'w-2', function: { name: 'write_file', arguments: { path: '2.ts', content: 'x' } } });

    await sleep(5);
    executor.abort();

    const results = await executor.finish();
    // Only r-0 had already started; r-1 (waiting on slot) and w-2 (post-barrier) were skipped.
    expect(executed).toEqual(['r-0']);
    expect(results.map((r) => r.result.output)).toEqual(['out:r-0']);
  });

  it('aborts queued calls automatically when AbortSignal fires', async () => {
    const executed: string[] = [];
    const controller = new AbortController();

    const executor = new StreamingToolExecutor({
      maxConcurrency: 1,
      signal: controller.signal,
      execute: async (tc) => {
        executed.push(tc.id);
        await sleep(30);
        return makeResult(tc.function.name, `out:${tc.id}`, controller.signal.aborted);
      },
    });

    executor.enqueue({ id: 'r-0', function: { name: 'read_file', arguments: { path: '0.ts' } } });
    executor.enqueue({ id: 'r-1', function: { name: 'read_file', arguments: { path: '1.ts' } } });
    executor.enqueue({ id: 'w-2', function: { name: 'write_file', arguments: { path: '2.ts', content: 'x' } } });

    await sleep(5);
    controller.abort();

    const results = await executor.finish();
    expect(executed).toEqual(['r-0']);
    expect(results.map((r) => r.result.output)).toEqual(['out:r-0']);
  });
});
