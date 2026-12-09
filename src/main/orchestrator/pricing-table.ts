/**
 * pricing-table.ts — Per-million-token pricing estimates, prompt-cache savings
 * calculations, and per-session USD spend tracking / hard cap checks.
 *
 * Local providers (ollama, llamacpp) always report $0.
 */

export interface ModelPricing {
  /** USD per 1M uncached input tokens */
  inputPerMillion: number;
  /** USD per 1M output tokens */
  outputPerMillion: number;
  /** USD per 1M cache-read input tokens (typically 10% of input on Anthropic, 25–50% on OpenAI/Gemini) */
  cacheReadPerMillion: number;
  /** USD per 1M cache-creation input tokens (typically 125% of input on Anthropic) */
  cacheWritePerMillion: number;
}

export interface UsageLike {
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface CostEstimate {
  costUsd: number;
  cacheSavingsUsd: number;
  cacheHitRate: number;
  isLocal: boolean;
}

const PRICING_RULES: Array<{ match: RegExp; pricing: ModelPricing }> = [
  // Anthropic Claude
  { match: /claude.*opus/i, pricing: { inputPerMillion: 15.0, outputPerMillion: 75.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75 } },
  { match: /claude.*sonnet/i, pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 } },
  { match: /claude.*haiku/i, pricing: { inputPerMillion: 0.8, outputPerMillion: 4.0, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1.0 } },
  // OpenAI / Codex
  { match: /^(o3|gpt-5-codex|gpt-5)(?:$|-)/i, pricing: { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0 } },
  { match: /^(o4-mini|codex-mini)/i, pricing: { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275, cacheWritePerMillion: 1.1 } },
  { match: /^gpt-4\.1-nano/i, pricing: { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025, cacheWritePerMillion: 0.1 } },
  { match: /^gpt-4\.1-mini/i, pricing: { inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0.4 } },
  { match: /^gpt-4\.1|^gpt-4o/i, pricing: { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5, cacheWritePerMillion: 2.0 } },
  // Google Gemini
  { match: /gemini-.*pro/i, pricing: { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.3125, cacheWritePerMillion: 1.25 } },
  { match: /gemini-.*flash-lite/i, pricing: { inputPerMillion: 0.075, outputPerMillion: 0.3, cacheReadPerMillion: 0.01875, cacheWritePerMillion: 0.075 } },
  { match: /gemini-.*flash/i, pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.0375, cacheWritePerMillion: 0.15 } },
];

export function lookupModelPricing(model: string, provider?: string): ModelPricing | null {
  if (provider === 'ollama' || provider === 'llamacpp') return null;
  const clean = (model || '').trim();
  if (!clean) return null;
  for (const rule of PRICING_RULES) {
    if (rule.match.test(clean)) return rule.pricing;
  }
  return null;
}

export function estimateCost(model: string, usage: UsageLike, provider?: string): CostEstimate {
  const pricing = lookupModelPricing(model, provider);
  const prompt = Math.max(0, usage.promptTokens ?? 0);
  const completion = Math.max(0, usage.completionTokens ?? 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheCreationTokens ?? 0);

  // Providers emit promptTokens inclusive of cached input tokens (D-13).
  // Subtract cacheRead + cacheWrite (clamped at 0) so cached tokens are billed only at cache rates.
  const uncachedPrompt = Math.max(0, prompt - cacheRead - cacheWrite);
  const totalInput = Math.max(prompt, cacheRead + cacheWrite);
  const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : 0;

  if (!pricing) {
    return { costUsd: 0, cacheSavingsUsd: 0, cacheHitRate, isLocal: true };
  }

  const uncachedInputCost = (uncachedPrompt / 1_000_000) * pricing.inputPerMillion;
  const cacheReadCost = (cacheRead / 1_000_000) * pricing.cacheReadPerMillion;
  const cacheWriteCost = (cacheWrite / 1_000_000) * pricing.cacheWritePerMillion;
  const outputCost = (completion / 1_000_000) * pricing.outputPerMillion;

  const costUsd = uncachedInputCost + cacheReadCost + cacheWriteCost + outputCost;
  const cacheSavingsUsd = Math.max(
    0,
    (cacheRead / 1_000_000) * (pricing.inputPerMillion - pricing.cacheReadPerMillion),
  );

  return { costUsd, cacheSavingsUsd, cacheHitRate, isLocal: false };
}

export class SessionSpendTracker {
  private totalCostUsd = 0;
  private totalCacheSavingsUsd = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  private totalCacheReadTokens = 0;
  private totalCacheWriteTokens = 0;

  record(model: string, usage: UsageLike, provider?: string): CostEstimate {
    const est = estimateCost(model, usage, provider);
    this.totalCostUsd += est.costUsd;
    this.totalCacheSavingsUsd += est.cacheSavingsUsd;
    this.totalPromptTokens += Math.max(0, usage.promptTokens ?? 0);
    this.totalCompletionTokens += Math.max(0, usage.completionTokens ?? 0);
    this.totalCacheReadTokens += Math.max(0, usage.cacheReadTokens ?? 0);
    this.totalCacheWriteTokens += Math.max(0, usage.cacheCreationTokens ?? 0);
    return est;
  }

  getSummary(): {
    costUsd: number;
    cacheSavingsUsd: number;
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheHitRate: number;
  } {
    const totalInput = Math.max(this.totalPromptTokens, this.totalCacheReadTokens + this.totalCacheWriteTokens);
    return {
      costUsd: this.totalCostUsd,
      cacheSavingsUsd: this.totalCacheSavingsUsd,
      promptTokens: this.totalPromptTokens,
      completionTokens: this.totalCompletionTokens,
      cacheReadTokens: this.totalCacheReadTokens,
      cacheWriteTokens: this.totalCacheWriteTokens,
      cacheHitRate: totalInput > 0 ? this.totalCacheReadTokens / totalInput : 0,
    };
  }

  exceedsCap(maxSpendUsd: number): boolean {
    return maxSpendUsd > 0 && this.totalCostUsd >= maxSpendUsd;
  }

  reset(): void {
    this.totalCostUsd = 0;
    this.totalCacheSavingsUsd = 0;
    this.totalPromptTokens = 0;
    this.totalCompletionTokens = 0;
    this.totalCacheReadTokens = 0;
    this.totalCacheWriteTokens = 0;
  }
}
