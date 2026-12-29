export interface InferenceAcquireRequest {
  slotId: string;
  provider: string;
  model: string;
  /**
   * Concurrency bucket key (e.g. `'local-primary'` or `'endpoint:192.168.1.50:9931'`).
   * Requests targeting distinct endpoints run concurrently without blocking each other,
   * while requests sharing the same endpoint serialize/respect its slot limit.
   * Defaults to `'local-primary'` when omitted.
   */
  endpointKey?: string;
  singleGpuParallelEnabled?: boolean;
  maxLocalParallelSlots?: number;
  maxLoadedModels?: number;
  signal?: AbortSignal;
}

export interface InferencePermit {
  release: () => void;
  waitedMs: number;
  wasQueued: boolean;
}

export interface LocalInferenceSlotSummary {
  slotId: string;
  provider: string;
  model: string;
  endpointKey?: string;
}

export interface LocalInferenceSchedulerStatus {
  activeCount: number;
  queuedCount: number;
  activeSlots: LocalInferenceSlotSummary[];
  queuedSlots: LocalInferenceSlotSummary[];
}

interface ActiveEntry {
  id: number;
  slotId: string;
  provider: string;
  model: string;
  endpointKey: string;
}

interface QueuedWaiter {
  req: InferenceAcquireRequest;
  enqueuedAt: number;
  resolve: (permit: InferencePermit) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

const DEFAULT_ENDPOINT_KEY = 'local-primary';

function normalizeBucketKey(endpointKey?: string): string {
  const trimmed = endpointKey?.trim();
  return trimmed ? trimmed : DEFAULT_ENDPOINT_KEY;
}

export function isLocalInferenceProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return (
    normalized === 'ollama' ||
    normalized === 'llamacpp' ||
    normalized === 'local_endpoint' ||
    normalized === 'comfyui'
  );
}

function resolveMaxSlots(req: InferenceAcquireRequest): number {
  if (!req.singleGpuParallelEnabled) {
    return 1;
  }
  const raw = req.maxLocalParallelSlots ?? 2;
  const clamped = Math.max(1, Math.min(8, Math.floor(raw)));
  return Number.isFinite(clamped) ? clamped : 2;
}

function resolveMaxModels(req: InferenceAcquireRequest): number {
  const raw = req.maxLoadedModels ?? 1;
  const clamped = Math.max(1, Math.floor(raw));
  return Number.isFinite(clamped) ? clamped : 1;
}

export class LocalInferenceScheduler {
  private readonly active: ActiveEntry[] = [];
  private readonly queue: QueuedWaiter[] = [];
  private nextEntryId = 1;

  public acquire(req: InferenceAcquireRequest): Promise<InferencePermit> {
    if (!isLocalInferenceProvider(req.provider)) {
      return Promise.resolve({
        release: () => {},
        waitedMs: 0,
        wasQueued: false,
      });
    }

    if (req.signal?.aborted) {
      return Promise.reject(
        new Error('Aborted while waiting for local GPU slot'),
      );
    }

    const bucket = normalizeBucketKey(req.endpointKey);
    const hasQueuedAheadInBucket = this.queue.some(
      (w) => normalizeBucketKey(w.req.endpointKey) === bucket,
    );
    if (!hasQueuedAheadInBucket && this.canRunNow(req)) {
      return Promise.resolve(this.grantPermit(req, 0, false));
    }

    return new Promise<InferencePermit>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        req,
        enqueuedAt: Date.now(),
        resolve,
        reject,
      };

      if (req.signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          waiter.cleanupAbort?.();
          reject(new Error('Aborted while waiting for local GPU slot'));
          // Removing an aborted waiter from the head of its bucket may unblock
          // subsequent waiters in the same bucket.
          this.drainQueue();
        };

        req.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupAbort = () => {
          req.signal?.removeEventListener('abort', onAbort);
          waiter.cleanupAbort = undefined;
        };
      }

      this.queue.push(waiter);
    });
  }

  /**
   * Synchronous non-blocking permit acquisition for admission hooks (such as Electron
   * `webRequest.onBeforeRequest`) that cannot await a queued slot. Returns a permit
   * immediately when a slot is free, or `null` when the local GPU is already busy.
   */
  public tryAcquire(req: InferenceAcquireRequest): InferencePermit | null {
    if (!isLocalInferenceProvider(req.provider)) {
      return { release: () => {}, waitedMs: 0, wasQueued: false };
    }
    if (req.signal?.aborted) {
      return null;
    }
    const bucket = normalizeBucketKey(req.endpointKey);
    const hasQueuedAheadInBucket = this.queue.some(
      (w) => normalizeBucketKey(w.req.endpointKey) === bucket,
    );
    if (hasQueuedAheadInBucket || !this.canRunNow(req)) {
      return null;
    }
    return this.grantPermit(req, 0, false);
  }

  public getStatus(): LocalInferenceSchedulerStatus {
    return {
      activeCount: this.active.length,
      queuedCount: this.queue.length,
      activeSlots: this.active.map((a) => ({
        slotId: a.slotId,
        provider: a.provider,
        model: a.model,
        ...(a.endpointKey !== DEFAULT_ENDPOINT_KEY ? { endpointKey: a.endpointKey } : {}),
      })),
      queuedSlots: this.queue.map((q) => {
        const key = normalizeBucketKey(q.req.endpointKey);
        return {
          slotId: q.req.slotId,
          provider: q.req.provider,
          model: q.req.model,
          ...(key !== DEFAULT_ENDPOINT_KEY ? { endpointKey: key } : {}),
        };
      }),
    };
  }

  private canRunNow(req: InferenceAcquireRequest): boolean {
    const bucket = normalizeBucketKey(req.endpointKey);
    const bucketActive = this.active.filter((a) => a.endpointKey === bucket);

    const maxSlots = resolveMaxSlots(req);
    if (bucketActive.length >= maxSlots) {
      return false;
    }

    if (bucketActive.length === 0) {
      return true;
    }

    if (bucketActive.some((a) => a.model === req.model)) {
      return true;
    }

    const maxModels = resolveMaxModels(req);
    const distinctActiveModels = new Set(bucketActive.map((a) => a.model));
    return distinctActiveModels.size < maxModels;
  }

  private grantPermit(
    req: InferenceAcquireRequest,
    waitedMs: number,
    wasQueued: boolean,
  ): InferencePermit {
    const entry: ActiveEntry = {
      id: this.nextEntryId++,
      slotId: req.slotId,
      provider: req.provider,
      model: req.model,
      endpointKey: normalizeBucketKey(req.endpointKey),
    };
    this.active.push(entry);

    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      const idx = this.active.indexOf(entry);
      if (idx !== -1) {
        this.active.splice(idx, 1);
      }
      this.drainQueue();
    };

    return {
      release,
      waitedMs,
      wasQueued,
    };
  }

  private drainQueue(): void {
    // First purge any aborted waiters anywhere in the queue so they never block FIFO head.
    for (let j = this.queue.length - 1; j >= 0; j--) {
      const w = this.queue[j];
      if (w.req.signal?.aborted) {
        this.queue.splice(j, 1);
        w.cleanupAbort?.();
        w.reject(new Error('Aborted while waiting for local GPU slot'));
      }
    }

    // Strict FIFO *per endpoint bucket*: a blocked waiter on Device A must not
    // head-of-line-block a runnable waiter targeting Device B, while waiters on
    // the same bucket preserve strict FIFO so model-switch waiters are never starved.
    const blockedBuckets = new Set<string>();
    let i = 0;
    while (i < this.queue.length) {
      const waiter = this.queue[i];
      if (waiter.req.signal?.aborted) {
        this.queue.splice(i, 1);
        waiter.cleanupAbort?.();
        waiter.reject(new Error('Aborted while waiting for local GPU slot'));
        continue;
      }

      const bucket = normalizeBucketKey(waiter.req.endpointKey);
      if (blockedBuckets.has(bucket)) {
        i++;
        continue;
      }

      if (this.canRunNow(waiter.req)) {
        this.queue.splice(i, 1);
        waiter.cleanupAbort?.();
        const waitedMs = Math.max(0, Date.now() - waiter.enqueuedAt);
        const permit = this.grantPermit(waiter.req, waitedMs, true);
        waiter.resolve(permit);
        continue;
      }

      blockedBuckets.add(bucket);
      i++;
    }
  }
}

export const localInferenceScheduler = new LocalInferenceScheduler();
