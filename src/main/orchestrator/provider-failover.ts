/**
 * provider-failover.ts — Automatic provider failover and short-cooldown
 * multi-key rotation for resilient long-horizon agent runs.
 *
 * Behavior:
 *  - Rate limits (429), 503/overloaded, and transient network errors trigger a
 *    30-second cooldown (doubling up to 5 minutes on consecutive failures).
 *  - Auth errors (401/403/invalid API key) bench the failing key or provider
 *    for 15 minutes or until provider settings are updated (`clearProviderHealth`).
 *  - Within a provider configured with `apiKeys: string[]`, healthy keys rotate
 *    automatically before falling over to the next entry in `settings.fallbackProviders`.
 */

import log from 'electron-log';
import type { AIProvider, ProviderConfig, ProviderId, ProviderSettings } from './providers/types';
import type { ProviderRegistry } from './providers/registry';

export type ProviderErrorKind =
  | 'rate_limit'
  | 'auth'
  | 'transient'
  | 'context_overflow'
  | 'abort'
  | 'fatal';

export interface FallbackProviderEntry {
  provider: ProviderId;
  model: string;
}

export interface ProviderFailoverNotice {
  fromProvider: ProviderId;
  fromModel: string;
  toProvider: ProviderId;
  toModel: string;
  reason: string;
  keyRotated: boolean;
}

interface HealthState {
  cooldownUntil: number;
  consecutiveFailures: number;
  lastErrorKind: ProviderErrorKind | null;
  lastReason: string;
}

const INITIAL_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 5 * 60_000;
const AUTH_BENCH_MS = 15 * 60_000;

export function classifyProviderError(err: unknown): ProviderErrorKind {
  if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError') {
    return 'abort';
  }
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  if (!msg) return 'fatal';
  if (msg.includes('aborted') || msg.includes('abort')) return 'abort';
  if (
    msg.includes('context length') ||
    msg.includes('maximum context') ||
    msg.includes('context_length_exceeded') ||
    msg.includes('too many tokens') ||
    msg.includes('prompt is too long')
  ) {
    return 'context_overflow';
  }
  if (
    /\b401\b/.test(msg) ||
    /\b403\b/.test(msg) ||
    msg.includes('api key not valid') ||
    msg.includes('invalid api key') ||
    msg.includes('invalid x-api-key') ||
    msg.includes('authentication_error') ||
    msg.includes('unauthorized') ||
    msg.includes('insufficient_quota') ||
    msg.includes('billing')
  ) {
    return 'auth';
  }
  if (
    /\b429\b/.test(msg) ||
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('too many requests') ||
    msg.includes('overloaded') ||
    /\b529\b/.test(msg) ||
    /\b503\b/.test(msg) ||
    /\b502\b/.test(msg) ||
    /\b504\b/.test(msg) ||
    msg.includes('temporarily unavailable')
  ) {
    return 'rate_limit';
  }
  if (
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up') ||
    msg.includes('network')
  ) {
    return 'transient';
  }
  return 'fatal';
}

export function isFailoverEligible(kind: ProviderErrorKind): boolean {
  return kind === 'rate_limit' || kind === 'auth' || kind === 'transient';
}

/** Collect all unique, non-empty API keys configured for a provider. */
export function getProviderKeyPool(config: ProviderConfig | undefined): string[] {
  if (!config) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (k: unknown) => {
    if (typeof k === 'string') {
      const trimmed = k.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  };
  if (config.id === 'google' && config.google?.useAntigravity) return [];
  add(config.id === 'google' ? config.google?.geminiApiKey ?? config.apiKey : config.apiKey);
  if (Array.isArray(config.apiKeys)) {
    for (const k of config.apiKeys) add(k);
  }
  return out;
}

class ProviderFailoverManager {
  private health = new Map<string, HealthState>();

  private keySlot(providerId: ProviderId, keyIndex: number): string {
    return `${providerId}::key:${keyIndex}`;
  }

  private providerSlot(providerId: ProviderId): string {
    return `${providerId}::provider`;
  }

  isCooledDown(slot: string, now = Date.now()): boolean {
    const state = this.health.get(slot);
    return !!state && state.cooldownUntil > now;
  }

  getRemainingCooldownMs(slot: string, now = Date.now()): number {
    const state = this.health.get(slot);
    if (!state) return 0;
    return Math.max(0, state.cooldownUntil - now);
  }

  recordFailure(
    providerId: ProviderId,
    kind: ProviderErrorKind,
    reason: string,
    keyIndex?: number,
    now = Date.now(),
  ): number {
    const slot = keyIndex !== undefined ? this.keySlot(providerId, keyIndex) : this.providerSlot(providerId);
    const prev = this.health.get(slot);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const durationMs =
      kind === 'auth'
        ? AUTH_BENCH_MS
        : Math.min(MAX_COOLDOWN_MS, INITIAL_COOLDOWN_MS * Math.pow(2, consecutiveFailures - 1));
    this.health.set(slot, {
      cooldownUntil: now + durationMs,
      consecutiveFailures,
      lastErrorKind: kind,
      lastReason: reason.slice(0, 200),
    });
    return durationMs;
  }

  recordSuccess(providerId: ProviderId, keyIndex?: number): void {
    this.health.delete(this.providerSlot(providerId));
    if (keyIndex !== undefined) {
      this.health.delete(this.keySlot(providerId, keyIndex));
    }
  }

  /** Clear health benches (e.g. when provider credentials are updated in Settings). */
  clearProviderHealth(providerId?: ProviderId): void {
    if (!providerId) {
      this.health.clear();
      return;
    }
    const prefix = `${providerId}::`;
    for (const key of Array.from(this.health.keys())) {
      if (key.startsWith(prefix)) this.health.delete(key);
    }
  }

  /**
   * Pick the first healthy API key for `providerId` from its configured key pool.
   */
  pickHealthyKey(
    providerId: ProviderId,
    config: ProviderConfig | undefined,
    now = Date.now(),
  ): { apiKey: string | undefined; keyIndex: number; poolSize: number } {
    const pool = getProviderKeyPool(config);
    if (pool.length === 0) return { apiKey: undefined, keyIndex: -1, poolSize: 0 };
    for (let i = 0; i < pool.length; i++) {
      if (!this.isCooledDown(this.keySlot(providerId, i), now)) {
        return { apiKey: pool[i], keyIndex: i, poolSize: pool.length };
      }
    }
    // A transient cooldown is a preference. Never resend a rejected credential.
    let bestIdx = -1;
    let bestUntil = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const state = this.health.get(this.keySlot(providerId, i));
      // A model-specific permission denial can still allow a different model.
      if (state?.lastErrorKind === 'auth') {
        const modelDenied = /\b403\b/.test(state.lastReason) && /(?:access to|allowed to use|permission.*for) (?:this |that |the )?model/i.test(state.lastReason);
        if (!modelDenied) continue;
      }
      const until = state?.cooldownUntil ?? 0;
      if (until < bestUntil) {
        bestUntil = until;
        bestIdx = i;
      }
    }
    return { apiKey: pool[bestIdx], keyIndex: bestIdx, poolSize: pool.length };
  }

  /**
   * Build the ordered candidate list: primary first, followed by configured
   * `settings.fallbackProviders` (deduplicated).
   */
  resolveCandidates(
    primary: FallbackProviderEntry,
    settings: ProviderSettings,
    registry: ProviderRegistry,
    primaryProvider?: AIProvider,
  ): Array<{ providerId: ProviderId; model: string; provider: AIProvider; isFallback: boolean }> {
    const ordered: Array<{ provider: ProviderId; model: string; isFallback: boolean }> = [
      { provider: primary.provider, model: primary.model, isFallback: false },
    ];
    const seen = new Set<string>([`${primary.provider}::${primary.model}`]);
    for (const fb of settings.fallbackProviders ?? []) {
      if (!fb?.provider || !fb?.model) continue;
      const key = `${fb.provider}::${fb.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push({ provider: fb.provider, model: fb.model, isFallback: true });
    }

    const candidates: Array<{ providerId: ProviderId; model: string; provider: AIProvider; isFallback: boolean }> = [];
    for (const item of ordered) {
      const prov = !item.isFallback && primaryProvider ? primaryProvider : registry.getProvider(item.provider);
      if (prov && (!item.isFallback && primaryProvider ? true : prov.isConfigured())) {
        candidates.push({
          providerId: item.provider,
          model: item.model,
          provider: prov,
          isFallback: item.isFallback,
        });
      }
    }
    return candidates;
  }

  /**
   * Execute a provider call with automatic multi-key rotation and ordered
   * fallback-chain failover on rate-limit, auth, and transient errors.
   */
  async executeWithFailover<T>(options: {
    primary: FallbackProviderEntry;
    primaryProvider?: AIProvider;
    registry: ProviderRegistry;
    onFallback?: (notice: ProviderFailoverNotice) => void;
    run: (target: { provider: AIProvider; providerId: ProviderId; model: string }) => Promise<T>;
  }): Promise<T> {
    const settings = options.registry.getSettings();
    const candidates = this.resolveCandidates(
      options.primary,
      settings,
      options.registry,
      options.primaryProvider,
    );
    if (candidates.length === 0) {
      throw new Error(`Provider ${options.primary.provider} is not configured and no fallbacks are available.`);
    }

    const now = Date.now();
    // Prioritize non-cooled candidates while keeping primary first if all are cooling.
    const healthyFirst = [
      ...candidates.filter((c) => !this.isCooledDown(this.providerSlot(c.providerId), now)),
      ...candidates.filter((c) => this.isCooledDown(this.providerSlot(c.providerId), now)),
    ];

    let lastErr: unknown = null;
    let prevTarget = options.primary;

    // A different model on the same provider still uses the rejected credentials.
    const denied = new Set<ProviderId>();
    const generation = (id: ProviderId) => options.registry.getProviderGeneration?.(id);
    const revisions = new Map(candidates.map(c => [c.providerId, generation(c.providerId)]));
    for (let idx = 0; idx < healthyFirst.length; idx++) {
      const cand = healthyFirst[idx];
      if (denied.has(cand.providerId)) continue;
      const conf = settings?.providers?.[cand.providerId];
      const keyPool = getProviderKeyPool(conf);
      const maxKeyAttempts = Math.max(1, keyPool.length);

      for (let attempt = 0; attempt < maxKeyAttempts; attempt++) {
        if (generation(cand.providerId) !== revisions.get(cand.providerId)) {
          break; // Skip only the superseded candidate. Independent fallbacks remain eligible.
        }
        // The fallback list is editable independently of provider credentials.
        if (cand.isFallback && !options.registry.getSettings().fallbackProviders?.some(
          entry => entry.provider === cand.providerId && entry.model === cand.model,
        )) break;
        const picked = this.pickHealthyKey(cand.providerId, conf);
        if (picked.poolSize && picked.keyIndex < 0) {
          lastErr ??= new Error(`${cand.providerId} credentials are temporarily unavailable after an authentication failure. Check provider settings or retry after cooldown.`);
          break;
        }
        // A shared provider may still hold a backup key when the primary recovers.
        if (picked.apiKey && conf && (picked.poolSize > 1 || (!conf.apiKey?.trim() && !conf.google?.geminiApiKey?.trim()))) {
          const selected = conf.id === 'google' && conf.google
            ? { ...conf, google: { ...conf.google, geminiApiKey: picked.apiKey } }
            : { ...conf, apiKey: picked.apiKey };
          if (options.registry.selectProviderKey) {
            options.registry.selectProviderKey(cand.provider, picked.keyIndex, selected);
          } else {
            cand.provider.configure(selected);
          }
        }

        if (idx > 0 || attempt > 0) {
          const reason = lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'provider error');
          const notice: ProviderFailoverNotice = {
            fromProvider: prevTarget.provider,
            fromModel: prevTarget.model,
            toProvider: cand.providerId,
            toModel: cand.model,
            reason: reason.slice(0, 160),
            keyRotated: idx === 0 && attempt > 0,
          };
          log.warn(
            `[ProviderFailover] Switching ${notice.fromProvider}/${notice.fromModel} -> ${notice.toProvider}/${notice.toModel}` +
            (notice.keyRotated ? ' (API key rotated)' : '') +
            `: ${notice.reason}`,
          );
          options.onFallback?.(notice);
        }

        try {
          const res = await options.run({
            provider: cand.provider,
            providerId: cand.providerId,
            model: cand.model,
          });
          if (generation(cand.providerId) !== revisions.get(cand.providerId)) return res;
          this.recordSuccess(cand.providerId, picked.keyIndex >= 0 ? picked.keyIndex : undefined);
          return res;
        } catch (err: unknown) {
          lastErr = err;
          const kind = classifyProviderError(err);
          const msg = err instanceof Error ? err.message : String(err);

          if (!isFailoverEligible(kind)) {
            // Abort, context overflow, or non-retryable fatal errors surface immediately.
            throw err;
          }

          if (generation(cand.providerId) !== revisions.get(cand.providerId)) {
            // Never record failures against credentials installed while this attempt ran.
            prevTarget = { provider: cand.providerId, model: cand.model };
            break;
          }
          if (picked.keyIndex >= 0) {
            this.recordFailure(cand.providerId, kind, msg, picked.keyIndex);
          }

          // If another healthy key exists in this provider's pool, rotate before moving to next provider.
          const remainingHealthyKey =
            keyPool.length > 1 &&
            keyPool.some((_, ki) => !this.isCooledDown(this.keySlot(cand.providerId, ki)));
          if (remainingHealthyKey) {
            prevTarget = { provider: cand.providerId, model: cand.model };
            continue;
          }

          // All keys for this provider failed — cool down the provider slot and move to next fallback.
          if (kind === 'auth' && /\b401\b|unauthorized|api key not valid|invalid (?:api|x-api)[ -]key/i.test(msg)) {
            denied.add(cand.providerId);
          }
          this.recordFailure(cand.providerId, kind, msg);
          prevTarget = { provider: cand.providerId, model: cand.model };
          break;
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'All configured providers failed'));
  }

  /**
   * Inspect configured fallback providers and report their readiness + cooldown status.
   */
  checkFallbackProviders(registry: ProviderRegistry): Array<{
    provider: ProviderId;
    model: string;
    configured: boolean;
    keyCount: number;
    cooldownMs: number;
    status: 'ready' | 'cooldown' | 'unconfigured';
  }> {
    const settings = registry.getSettings();
    const now = Date.now();
    return (settings.fallbackProviders ?? []).map((fb) => {
      const prov = registry.getProvider(fb.provider);
      const configured = !!(prov && prov.isConfigured());
      const keyCount = getProviderKeyPool(settings.providers[fb.provider]).length;
      const cooldownMs = this.getRemainingCooldownMs(this.providerSlot(fb.provider), now);
      return {
        provider: fb.provider,
        model: fb.model,
        configured,
        keyCount,
        cooldownMs,
        status: !configured ? 'unconfigured' : cooldownMs > 0 ? 'cooldown' : 'ready',
      };
    });
  }
}

export const providerFailover = new ProviderFailoverManager();
