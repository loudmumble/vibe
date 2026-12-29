import { describe, it, expect } from 'vitest';
import {
  LocalInferenceScheduler,
  isLocalInferenceProvider,
  localInferenceScheduler,
} from './local-inference-scheduler';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('LocalInferenceScheduler', () => {
  it('identifies local vs cloud inference providers accurately', () => {
    expect(isLocalInferenceProvider('ollama')).toBe(true);
    expect(isLocalInferenceProvider('llamacpp')).toBe(true);
    expect(isLocalInferenceProvider('Ollama')).toBe(true);
    expect(isLocalInferenceProvider('anthropic')).toBe(false);
    expect(isLocalInferenceProvider('openai')).toBe(false);
    expect(isLocalInferenceProvider('google')).toBe(false);
    expect(isLocalInferenceProvider('openrouter')).toBe(false);
    expect(localInferenceScheduler).toBeInstanceOf(LocalInferenceScheduler);
  });

  it('passes cloud providers through immediately with zero queueing', async () => {
    const scheduler = new LocalInferenceScheduler();

    const permits = await Promise.all([
      scheduler.acquire({
        slotId: 'slot-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      }),
      scheduler.acquire({
        slotId: 'slot-2',
        provider: 'openai',
        model: 'gpt-5',
      }),
      scheduler.acquire({
        slotId: 'slot-3',
        provider: 'google',
        model: 'gemini-2.5-pro',
      }),
    ]);

    for (const p of permits) {
      expect(p.wasQueued).toBe(false);
      expect(p.waitedMs).toBe(0);
    }

    const status = scheduler.getStatus();
    expect(status.activeCount).toBe(0);
    expect(status.queuedCount).toBe(0);

    // Calling release is a safe no-op
    for (const p of permits) {
      p.release();
      p.release();
    }
  });

  it('serializes local requests in FIFO order when singleGpuParallelEnabled is disabled', async () => {
    const scheduler = new LocalInferenceScheduler();
    const order: string[] = [];

    const p1 = await scheduler.acquire({
      slotId: 'slot-1',
      provider: 'ollama',
      model: 'qwen2.5-coder:32b',
    });
    expect(p1.wasQueued).toBe(false);
    order.push('slot-1');

    const p2Promise = scheduler
      .acquire({
        slotId: 'slot-2',
        provider: 'ollama',
        model: 'qwen2.5-coder:32b',
      })
      .then((permit) => {
        order.push('slot-2');
        return permit;
      });

    const p3Promise = scheduler
      .acquire({
        slotId: 'slot-3',
        provider: 'llamacpp',
        model: 'qwen2.5-coder:32b',
      })
      .then((permit) => {
        order.push('slot-3');
        return permit;
      });

    await flushMicrotasks();
    expect(order).toEqual(['slot-1']);
    expect(scheduler.getStatus()).toEqual({
      activeCount: 1,
      queuedCount: 2,
      activeSlots: [
        { slotId: 'slot-1', provider: 'ollama', model: 'qwen2.5-coder:32b' },
      ],
      queuedSlots: [
        { slotId: 'slot-2', provider: 'ollama', model: 'qwen2.5-coder:32b' },
        { slotId: 'slot-3', provider: 'llamacpp', model: 'qwen2.5-coder:32b' },
      ],
    });

    // Release p1 twice to verify idempotency
    p1.release();
    p1.release();

    const p2 = await p2Promise;
    expect(p2.wasQueued).toBe(true);
    expect(p2.waitedMs).toBeGreaterThanOrEqual(0);
    expect(order).toEqual(['slot-1', 'slot-2']);
    expect(scheduler.getStatus().activeCount).toBe(1);
    expect(scheduler.getStatus().queuedCount).toBe(1);

    p2.release();
    const p3 = await p3Promise;
    expect(p3.wasQueued).toBe(true);
    expect(order).toEqual(['slot-1', 'slot-2', 'slot-3']);

    p3.release();
    expect(scheduler.getStatus().activeCount).toBe(0);
    expect(scheduler.getStatus().queuedCount).toBe(0);
  });

  it('allows same-model continuous batching up to maxLocalParallelSlots', async () => {
    const scheduler = new LocalInferenceScheduler();

    const p1 = await scheduler.acquire({
      slotId: 'slot-1',
      provider: 'ollama',
      model: 'qwen2.5-coder:14b',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 1,
    });

    const p2 = await scheduler.acquire({
      slotId: 'slot-2',
      provider: 'ollama',
      model: 'qwen2.5-coder:14b',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 1,
    });

    expect(p1.wasQueued).toBe(false);
    expect(p2.wasQueued).toBe(false);
    expect(scheduler.getStatus().activeCount).toBe(2);
    expect(scheduler.getStatus().queuedCount).toBe(0);

    let p3Resolved = false;
    const p3Promise = scheduler
      .acquire({
        slotId: 'slot-3',
        provider: 'ollama',
        model: 'qwen2.5-coder:14b',
        singleGpuParallelEnabled: true,
        maxLocalParallelSlots: 2,
        maxLoadedModels: 1,
      })
      .then((permit) => {
        p3Resolved = true;
        return permit;
      });

    await flushMicrotasks();
    expect(p3Resolved).toBe(false);
    expect(scheduler.getStatus().queuedCount).toBe(1);

    p1.release();
    const p3 = await p3Promise;
    expect(p3Resolved).toBe(true);
    expect(p3.wasQueued).toBe(true);
    expect(scheduler.getStatus().activeCount).toBe(2);
    expect(scheduler.getStatus().queuedCount).toBe(0);

    p2.release();
    p3.release();
    expect(scheduler.getStatus().activeCount).toBe(0);
  });

  it('guards against different-model VRAM thrashing when maxLoadedModels is 1', async () => {
    const scheduler = new LocalInferenceScheduler();

    const pA = await scheduler.acquire({
      slotId: 'slot-a',
      provider: 'llamacpp',
      model: 'model-A',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 1,
    });

    let pBResolved = false;
    const pBPromise = scheduler
      .acquire({
        slotId: 'slot-b',
        provider: 'llamacpp',
        model: 'model-B',
        singleGpuParallelEnabled: true,
        maxLocalParallelSlots: 2,
        maxLoadedModels: 1,
      })
      .then((permit) => {
        pBResolved = true;
        return permit;
      });

    await flushMicrotasks();
    expect(pBResolved).toBe(false);
    expect(scheduler.getStatus().activeCount).toBe(1);
    expect(scheduler.getStatus().queuedCount).toBe(1);

    pA.release();
    const pB = await pBPromise;
    expect(pBResolved).toBe(true);
    expect(pB.wasQueued).toBe(true);
    expect(scheduler.getStatus().activeSlots).toEqual([
      { slotId: 'slot-b', provider: 'llamacpp', model: 'model-B' },
    ]);

    // When maxLoadedModels is 2, a second distinct model can run concurrently
    const pC = await scheduler.acquire({
      slotId: 'slot-c',
      provider: 'llamacpp',
      model: 'model-C',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 2,
    });
    expect(pC.wasQueued).toBe(false);
    expect(scheduler.getStatus().activeCount).toBe(2);

    pB.release();
    pC.release();
  });

  it('rejects and removes a queued waiter when its AbortSignal aborts', async () => {
    const scheduler = new LocalInferenceScheduler();

    const p1 = await scheduler.acquire({
      slotId: 'slot-1',
      provider: 'ollama',
      model: 'llama3.3',
    });

    const abortController = new AbortController();
    const p2Promise = scheduler.acquire({
      slotId: 'slot-2',
      provider: 'ollama',
      model: 'llama3.3',
      signal: abortController.signal,
    });

    const p3Promise = scheduler.acquire({
      slotId: 'slot-3',
      provider: 'ollama',
      model: 'llama3.3',
    });

    await flushMicrotasks();
    expect(scheduler.getStatus().queuedCount).toBe(2);

    abortController.abort();

    await expect(p2Promise).rejects.toThrow(
      'Aborted while waiting for local GPU slot',
    );
    expect(scheduler.getStatus().queuedCount).toBe(1);
    expect(scheduler.getStatus().queuedSlots.map((s) => s.slotId)).toEqual([
      'slot-3',
    ]);

    // Releasing p1 wakes p3 cleanly
    p1.release();
    const p3 = await p3Promise;
    expect(p3.wasQueued).toBe(true);
    p3.release();
    expect(scheduler.getStatus().activeCount).toBe(0);
    expect(scheduler.getStatus().queuedCount).toBe(0);

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      scheduler.acquire({
        slotId: 'slot-4',
        provider: 'ollama',
        model: 'llama3.3',
        signal: preAborted.signal,
      }),
    ).rejects.toThrow('Aborted while waiting for local GPU slot');
  });

  it('prevents model-switch starvation via strict head-of-line FIFO barrier', async () => {
    const scheduler = new LocalInferenceScheduler();
    const acquired: string[] = [];

    const pA1 = await scheduler.acquire({
      slotId: 'slot-a1',
      provider: 'ollama',
      model: 'model-A',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 1,
    });
    const pA2 = await scheduler.acquire({
      slotId: 'slot-a2',
      provider: 'ollama',
      model: 'model-A',
      singleGpuParallelEnabled: true,
      maxLocalParallelSlots: 2,
      maxLoadedModels: 1,
    });

    // Model-B arrives first and waits for model-A to drain.
    const pBPromise = scheduler
      .acquire({
        slotId: 'slot-b',
        provider: 'ollama',
        model: 'model-B',
        singleGpuParallelEnabled: true,
        maxLocalParallelSlots: 2,
        maxLoadedModels: 1,
      })
      .then((p) => {
        acquired.push('slot-b');
        return p;
      });

    // Another model-A arrives AFTER model-B — must not cut in front of model-B.
    const pA3Promise = scheduler
      .acquire({
        slotId: 'slot-a3',
        provider: 'ollama',
        model: 'model-A',
        singleGpuParallelEnabled: true,
        maxLocalParallelSlots: 2,
        maxLoadedModels: 1,
      })
      .then((p) => {
        acquired.push('slot-a3');
        return p;
      });

    await flushMicrotasks();
    // Releasing only pA1 leaves pA2 active on model-A, so model-B is still blocked
    // and model-A3 MUST wait behind model-B instead of starving it.
    pA1.release();
    await flushMicrotasks();
    expect(acquired).toEqual([]);

    // Releasing pA2 frees the GPU so model-B runs first.
    pA2.release();
    const pB = await pBPromise;
    expect(acquired).toEqual(['slot-b']);

    pB.release();
    const pA3 = await pA3Promise;
    expect(acquired).toEqual(['slot-b', 'slot-a3']);
    pA3.release();
  });

  it('recognizes local_endpoint and grants concurrent permits across distinct endpointKey buckets', async () => {
    expect(isLocalInferenceProvider('local_endpoint')).toBe(true);
    const scheduler = new LocalInferenceScheduler();

    const pPrimary = await scheduler.acquire({
      slotId: 'slot-primary',
      provider: 'llamacpp',
      model: 'qwen-heavy',
      endpointKey: 'local-primary',
    });
    const pDevice2 = await scheduler.acquire({
      slotId: 'slot-dev2',
      provider: 'local_endpoint',
      model: 'ep:mac-studio/qwen-fast',
      endpointKey: 'endpoint:192.168.1.50:9931',
    });

    expect(pPrimary.wasQueued).toBe(false);
    expect(pDevice2.wasQueued).toBe(false);
    expect(scheduler.getStatus().activeCount).toBe(2);
    expect(scheduler.getStatus().queuedCount).toBe(0);

    // A second request on Device 1 queues, while a request on Device 3 runs immediately
    let queuedDev1Resolved = false;
    const pPrimary2Promise = scheduler
      .acquire({
        slotId: 'slot-primary-2',
        provider: 'llamacpp',
        model: 'qwen-heavy',
        endpointKey: 'local-primary',
      })
      .then((p) => {
        queuedDev1Resolved = true;
        return p;
      });

    // Queue a second request on Device 2 behind pDevice2 — releasing pDevice2 must wake
    // Device 2's waiter even though Device 1's waiter sits ahead of it in the global queue!
    let queuedDev2Resolved = false;
    const pDevice2NextPromise = scheduler
      .acquire({
        slotId: 'slot-dev2-next',
        provider: 'local_endpoint',
        model: 'ep:mac-studio/qwen-fast',
        endpointKey: 'endpoint:192.168.1.50:9931',
      })
      .then((p) => {
        queuedDev2Resolved = true;
        return p;
      });

    await flushMicrotasks();
    expect(queuedDev1Resolved).toBe(false);
    expect(queuedDev2Resolved).toBe(false);

    // Releasing Device 2 MUST unblock Device 2's queued waiter without being blocked by Device 1's waiter
    pDevice2.release();
    const pDevice2Next = await pDevice2NextPromise;
    expect(queuedDev2Resolved).toBe(true);
    expect(pDevice2Next.wasQueued).toBe(true);
    expect(queuedDev1Resolved).toBe(false);

    pPrimary.release();
    const pPrimary2 = await pPrimary2Promise;
    expect(queuedDev1Resolved).toBe(true);

    pDevice2Next.release();
    pPrimary2.release();
    expect(scheduler.getStatus().activeCount).toBe(0);
    expect(scheduler.getStatus().queuedCount).toBe(0);
  });
});
