export interface InferenceAcquireRequest {
  slotId: string;
  provider: string;
  model: string;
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
}

interface QueuedWaiter {
  req: InferenceAcquireRequest;
  enqueuedAt: number;
  resolve: (permit: InferencePermit) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

export function isLocalInferenceProvider(provider: string): boolean {
  const normalized = provider.trim().toLowerCase();
  return normalized === 'ollama' || normalized === 'llamacpp' || normalized === 'comfyui';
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

    if (this.canRunNow(req)) {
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
    if (!this.canRunNow(req)) {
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
      })),
      queuedSlots: this.queue.map((q) => ({
        slotId: q.req.slotId,
        provider: q.req.provider,
        model: q.req.model,
      })),
    };
  }

  private canRunNow(req: InferenceAcquireRequest): boolean {
    const maxSlots = resolveMaxSlots(req);
    if (this.active.length >= maxSlots) {
      return false;
    }

    if (this.active.length === 0) {
      return true;
    }

    if (this.active.some((a) => a.model === req.model)) {
      return true;
    }

    const maxModels = resolveMaxModels(req);
    const distinctActiveModels = new Set(this.active.map((a) => a.model));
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

    // Strict FIFO at the head of the queue: grant consecutive runnable waiters
    // from index 0, and stop at the first blocked waiter so a model-switch waiter
    // cannot be starved indefinitely by arriving same-model requests.
    while (this.queue.length > 0) {
      const waiter = this.queue[0];
      if (waiter.req.signal?.aborted) {
        this.queue.shift();
        waiter.cleanupAbort?.();
        waiter.reject(new Error('Aborted while waiting for local GPU slot'));
        continue;
      }

      if (this.canRunNow(waiter.req)) {
        this.queue.shift();
        waiter.cleanupAbort?.();
        const waitedMs = Math.max(0, Date.now() - waiter.enqueuedAt);
        const permit = this.grantPermit(waiter.req, waitedMs, true);
        waiter.resolve(permit);
        continue;
      }

      break;
    }
  }
}

export const localInferenceScheduler = new LocalInferenceScheduler();
