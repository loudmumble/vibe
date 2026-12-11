/**
 * streaming-tool-executor.ts — Early parallel execution of read-only tool calls
 * while the LLM response is still streaming.
 *
 * Semantics:
 * - Parallel-safe tool calls arriving before any mutating tool call begin
 *   executing immediately in the background (bounded by `maxConcurrency`, default 4).
 * - The first non-parallel-safe (mutating) tool call flips `barrierHit = true`
 *   and is queued (along with all subsequent calls) for ordered execution in `finish()`.
 * - `finish()` awaits all pre-started parallel-safe calls, then drains queued
 *   post-barrier calls (batching contiguous parallel-safe runs and serializing
 *   mutating calls), returning all results in exact original enqueue order.
 * - `abort()` marks the executor aborted so unstarted queued calls are skipped cleanly.
 */

import {
  isParallelSafeTool,
  type ToolCallInput,
  type ToolCallPipelineResult,
} from './tool-pipeline';

export interface StreamingToolExecutorOptions {
  /** Maximum number of concurrently executing parallel-safe tools. Default: 4. */
  maxConcurrency?: number;
  /** Execution function for a single tool call at its original enqueue index. */
  execute: (tc: ToolCallInput, index: number) => Promise<ToolCallPipelineResult>;
  /** Predicate deciding whether a tool call is read-only / parallel-safe (and will not prompt for approval). Defaults to `isParallelSafeTool`. */
  isParallelSafe?: (toolName: string, tc: ToolCallInput) => boolean;
  /** Optional abort signal: aborting immediately cancels unstarted queued calls. */
  signal?: AbortSignal;
}

interface PreBarrierPending {
  tc: ToolCallInput;
  index: number;
  resolve: (result: ToolCallPipelineResult | undefined) => void;
  reject: (err: unknown) => void;
}

interface PostBarrierItem {
  tc: ToolCallInput;
  index: number;
  parallelSafe: boolean;
}

export class StreamingToolExecutor {
  private readonly maxConcurrency: number;
  private readonly executeFn: (tc: ToolCallInput, index: number) => Promise<ToolCallPipelineResult>;
  private readonly isParallelSafeFn: (toolName: string, tc: ToolCallInput) => boolean;
  private readonly signal?: AbortSignal;
  private readonly onSignalAbort?: () => void;

  private nextIndex = 0;
  private barrierHit = false;
  private aborted = false;
  private finished = false;
  private activeCount = 0;

  private readonly preBarrierQueue: PreBarrierPending[] = [];
  private readonly preBarrierPromises: Array<{
    index: number;
    promise: Promise<ToolCallPipelineResult | undefined>;
  }> = [];
  private readonly postBarrierQueue: PostBarrierItem[] = [];

  constructor(options: StreamingToolExecutorOptions) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 4));
    this.executeFn = options.execute;
    this.isParallelSafeFn = options.isParallelSafe ?? ((name) => isParallelSafeTool(name));
    this.signal = options.signal;
    if (this.signal) {
      if (this.signal.aborted) {
        this.aborted = true;
      } else {
        this.onSignalAbort = () => this.abort();
        this.signal.addEventListener('abort', this.onSignalAbort, { once: true });
      }
    }
  }

  /**
   * Enqueue a tool call as it arrives from the provider stream.
   * Returns its sequential 0-based index.
   */
  enqueue(tc: ToolCallInput): number {
    const index = this.nextIndex++;
    if (this.aborted || this.finished) {
      return index;
    }

    const safe = this.isParallelSafeFn(tc.function.name, tc);

    if (!this.barrierHit && safe) {
      let resolve!: (result: ToolCallPipelineResult | undefined) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<ToolCallPipelineResult | undefined>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Prevent unhandled rejection warnings if a pre-started tool rejects before finish() awaits it.
      promise.catch(() => {});

      this.preBarrierPromises.push({ index, promise });
      this.preBarrierQueue.push({ tc, index, resolve, reject });
      this.pumpPreBarrier();
    } else {
      this.barrierHit = true;
      this.postBarrierQueue.push({ tc, index, parallelSafe: safe });
    }

    return index;
  }

  /**
   * Mark the executor aborted. Any unstarted queued calls (both pre-barrier waiting
   * for a concurrency slot and post-barrier queued calls) will be skipped cleanly.
   */
  abort(): void {
    this.aborted = true;
    while (this.preBarrierQueue.length > 0) {
      const pending = this.preBarrierQueue.shift()!;
      pending.resolve(undefined);
    }
  }

  /**
   * Await all pre-started parallel-safe calls, execute any queued post-barrier calls
   * in order (batching contiguous parallel-safe runs and serializing mutating calls),
   * and return all completed results in exact original enqueue order.
   */
  async finish(): Promise<ToolCallPipelineResult[]> {
    this.finished = true;
    if (this.signal?.aborted) {
      this.abort();
    }
    const results: Array<ToolCallPipelineResult | undefined> = new Array(this.nextIndex);
    try {

    // 1. Harvest all pre-started parallel-safe promises.
    if (this.preBarrierPromises.length > 0) {
      const settled = await Promise.all(
        this.preBarrierPromises.map(async ({ index, promise }) => ({
          index,
          outcome: await promise,
        })),
      );
      for (const { index, outcome } of settled) {
        if (outcome !== undefined) {
          results[index] = outcome;
          if (outcome.aborted) {
            this.aborted = true;
          }
        }
      }
    }

    // 2. Drain post-barrier queue unless aborted.
    if (!this.aborted && this.postBarrierQueue.length > 0) {
      type Segment = { parallel: boolean; items: PostBarrierItem[] };
      const segments: Segment[] = [];

      for (const item of this.postBarrierQueue) {
        if (item.parallelSafe) {
          const prev = segments[segments.length - 1];
          if (prev && prev.parallel) {
            prev.items.push(item);
          } else {
            segments.push({ parallel: true, items: [item] });
          }
        } else {
          segments.push({ parallel: false, items: [item] });
        }
      }

      for (const segment of segments) {
        if (this.aborted) break;

        if (!segment.parallel || segment.items.length === 1) {
          const item = segment.items[0];
          const outcome = await this.executeFn(item.tc, item.index);
          results[item.index] = outcome;
          if (outcome.aborted || this.aborted) {
            this.aborted = true;
            break;
          }
        } else {
          const workerCount = Math.min(this.maxConcurrency, segment.items.length);
          let cursor = 0;

          const worker = async (): Promise<void> => {
            while (true) {
              const pos = cursor++;
              if (pos >= segment.items.length) return;
              if (this.aborted || this.signal?.aborted) {
                this.aborted = true;
                return;
              }
              const item = segment.items[pos];
              const outcome = await this.executeFn(item.tc, item.index);
              results[item.index] = outcome;
              if (outcome.aborted || this.signal?.aborted) {
                this.aborted = true;
              }
            }
          };

          await Promise.all(Array.from({ length: workerCount }, () => worker()));
          if (this.aborted) break;
        }
      }
    }

    return results.filter((r): r is ToolCallPipelineResult => r !== undefined);
    } finally {
      if (this.signal && this.onSignalAbort) {
        this.signal.removeEventListener('abort', this.onSignalAbort);
      }
    }
  }

  private pumpPreBarrier(): void {
    while (!this.aborted && this.activeCount < this.maxConcurrency && this.preBarrierQueue.length > 0) {
      const item = this.preBarrierQueue.shift()!;
      this.activeCount++;
      Promise.resolve()
        .then(() => this.executeFn(item.tc, item.index))
        .then(
          (res) => {
            this.activeCount--;
            item.resolve(res);
            this.pumpPreBarrier();
          },
          (err) => {
            this.activeCount--;
            item.reject(err);
            this.pumpPreBarrier();
          },
        );
    }
  }
}
