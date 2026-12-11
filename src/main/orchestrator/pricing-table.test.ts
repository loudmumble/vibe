import { describe, it, expect } from 'vitest';
import { estimateCost, lookupModelPricing, SessionSpendTracker } from './pricing-table';

describe('pricing-table', () => {
  it('returns $0 for local providers regardless of model name', () => {
    expect(lookupModelPricing('qwen3-coder', 'ollama')).toBeNull();
    expect(lookupModelPricing('claude-sonnet-4-5', 'llamacpp')).toBeNull();
    const est = estimateCost('qwen3-coder', { promptTokens: 50_000, completionTokens: 2_000 }, 'ollama');
    expect(est.costUsd).toBe(0);
    expect(est.isLocal).toBe(true);
  });

  it('computes accurate Claude Sonnet cost and prompt-cache savings without double-billing cached tokens (D-13)', () => {
    const est = estimateCost(
      'claude-sonnet-4-5',
      {
        promptTokens: 1_000_000, // total input tokens inclusive of 900k cache read
        completionTokens: 10_000,
        cacheReadTokens: 900_000,
        cacheCreationTokens: 0,
      },
      'anthropic',
    );
    // Uncached: 0.1 * $3 = $0.30; Cache read: 0.9 * $0.30 = $0.27; Output: 0.01 * $15 = $0.15 -> $0.72
    expect(est.costUsd).toBeCloseTo(0.72, 5);
    // Savings: 0.9 * ($3.00 - $0.30) = $2.43
    expect(est.cacheSavingsUsd).toBeCloseTo(2.43, 5);
    expect(est.cacheHitRate).toBeCloseTo(0.9, 5);
    expect(est.isLocal).toBe(false);
  });

  it('tracks cumulative spend and triggers hard spend cap', () => {
    const tracker = new SessionSpendTracker();
    tracker.record('gpt-4.1', { promptTokens: 500_000, completionTokens: 50_000 }, 'openai');
    // 0.5 * $2 + 0.05 * $8 = $1.40
    expect(tracker.getSummary().costUsd).toBeCloseTo(1.4, 5);
    expect(tracker.exceedsCap(0)).toBe(false); // 0 = disabled
    expect(tracker.exceedsCap(2.0)).toBe(false);
    expect(tracker.exceedsCap(1.0)).toBe(true);

    tracker.reset();
    expect(tracker.getSummary().costUsd).toBe(0);
  });
});
