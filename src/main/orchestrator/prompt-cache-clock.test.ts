import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bumpContextGeneration,
  cacheCertainlyCold,
  cacheCertainlyWarm,
  clearCacheClock,
  getCacheWindow,
  recordCacheEvent,
  scheduleIdleCompaction,
} from './prompt-cache-clock';

describe('prompt-cache-clock', () => {
  beforeEach(() => {
    clearCacheClock();
    vi.useFakeTimers();
  });

  afterEach(() => {
    clearCacheClock();
    vi.useRealTimers();
  });

  it('tracks cloud prompt cache warm -> cold transitions over its 5-minute TTL', () => {
    const t0 = 1_700_000_000_000;
    const snap = recordCacheEvent('s1', {
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
      cacheReadTokens: 12000,
      now: t0,
    });
    expect(snap.status).toBe('warm');
    expect(snap.remainingMs).toBe(300_000);
    expect(cacheCertainlyWarm('s1', t0 + 120_000)).toBe(true);
    expect(cacheCertainlyCold('s1', t0 + 120_000)).toBe(false);

    expect(cacheCertainlyWarm('s1', t0 + 305_000)).toBe(false);
    expect(cacheCertainlyCold('s1', t0 + 305_000)).toBe(true);
  });

  it('reports local_kv for ollama and llamacpp providers without cloud TTL expiry', () => {
    const t0 = 1_700_000_000_000;
    const snap = recordCacheEvent('s-local', {
      providerId: 'llamacpp',
      model: 'qwen-35b',
      now: t0,
    });
    expect(snap.status).toBe('local_kv');
    expect(snap.expiresAt).toBeNull();
    expect(cacheCertainlyWarm('s-local', t0 + 9_999_999)).toBe(true);
    expect(cacheCertainlyCold('s-local', t0 + 9_999_999)).toBe(false);
  });

  it('keeps idle compaction disabled by default and cancels when context generation bumps', async () => {
    const fn = vi.fn();
    expect(scheduleIdleCompaction('s2', 0, fn)).toBe(false);
    expect(scheduleIdleCompaction('s2', undefined, fn)).toBe(false);

    expect(scheduleIdleCompaction('s2', 60, fn)).toBe(true);
    bumpContextGeneration('s2');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fn).not.toHaveBeenCalled();

    expect(scheduleIdleCompaction('s2', 10, fn)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getCacheWindow('missing').status).toBe('unknown');
  });
});
