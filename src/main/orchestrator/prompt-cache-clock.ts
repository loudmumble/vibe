/**
 * prompt-cache-clock.ts — Tracks per-session prompt-cache liveness windows and
 * optional opt-in idle cold-cache compaction.
 *
 * Cloud providers (Anthropic, OpenAI, Google, OpenRouter) maintain server-side
 * prompt prefix caches with bounded TTL windows (~5 minutes default, 1h extended).
 * Local engines (llama.cpp, Ollama) keep the KV cache resident in VRAM while the
 * model remains loaded.
 */

import type { ProviderId } from './providers/types';

export type CacheClockStatus = 'warm' | 'cold' | 'local_kv' | 'unknown';

export interface CacheClockSnapshot {
  sessionId: string;
  status: CacheClockStatus;
  providerId: ProviderId | null;
  model: string | null;
  lastHitAt: number | null;
  expiresAt: number | null;
  remainingMs: number;
  ttlMs: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  contextGeneration: number;
}

export interface RecordCacheEventInput {
  providerId: ProviderId;
  model: string;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  inputTokens?: number;
  /** Optional explicit TTL override (e.g. 3_600_000 for Anthropic 1h cache). */
  ttlMs?: number;
  now?: number;
}

interface SessionClockEntry {
  providerId: ProviderId | null;
  model: string | null;
  lastHitAt: number | null;
  ttlMs: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  contextGeneration: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_CLOUD_TTL_MS: Partial<Record<ProviderId, number>> = {
  anthropic: 5 * 60 * 1000,
  openai: 5 * 60 * 1000,
  google: 5 * 60 * 1000,
  openrouter: 5 * 60 * 1000,
};

function isLocalProvider(providerId: ProviderId | null): boolean {
  return providerId === 'ollama' || providerId === 'llamacpp';
}

const MAX_CACHE_CLOCKS = 128;
const clocks = new Map<string, SessionClockEntry>();

function getOrCreate(sessionId: string): SessionClockEntry {
  let entry = clocks.get(sessionId);
  if (!entry) {
    // Evict oldest entries if map grows beyond backstop cap
    while (clocks.size >= MAX_CACHE_CLOCKS) {
      const oldestKey = clocks.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = clocks.get(oldestKey);
      if (oldest?.idleTimer) clearTimeout(oldest.idleTimer);
      clocks.delete(oldestKey);
    }
    entry = {
      providerId: null,
      model: null,
      lastHitAt: null,
      ttlMs: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      contextGeneration: 0,
      idleTimer: null,
    };
    clocks.set(sessionId, entry);
  }
  return entry;
}

/**
 * Record completion of a provider turn and refresh the session's prompt-cache
 * liveness window.
 */
export function recordCacheEvent(
  sessionId: string,
  input: RecordCacheEventInput,
): CacheClockSnapshot {
  const entry = getOrCreate(sessionId);
  const now = input.now ?? Date.now();
  const switchedProviderOrModel =
    (entry.providerId !== null && entry.providerId !== input.providerId) ||
    (entry.model !== null && entry.model !== input.model);

  if (switchedProviderOrModel) {
    entry.contextGeneration += 1;
  }

  entry.providerId = input.providerId;
  entry.model = input.model;
  entry.lastHitAt = now;
  entry.cacheReadTokens = Math.max(0, input.cacheReadTokens ?? 0);
  entry.cacheCreationTokens = Math.max(0, input.cacheCreationTokens ?? 0);
  entry.ttlMs = isLocalProvider(input.providerId)
    ? 0
    : (input.ttlMs ?? DEFAULT_CLOUD_TTL_MS[input.providerId] ?? 5 * 60 * 1000);

  return getCacheWindow(sessionId, now);
}

/**
 * Return the current cache-window snapshot for a session.
 */
export function getCacheWindow(sessionId: string, now = Date.now()): CacheClockSnapshot {
  const entry = clocks.get(sessionId);
  if (!entry || !entry.providerId || entry.lastHitAt === null) {
    return {
      sessionId,
      status: 'unknown',
      providerId: entry?.providerId ?? null,
      model: entry?.model ?? null,
      lastHitAt: null,
      expiresAt: null,
      remainingMs: 0,
      ttlMs: 0,
      cacheReadTokens: entry?.cacheReadTokens ?? 0,
      cacheCreationTokens: entry?.cacheCreationTokens ?? 0,
      contextGeneration: entry?.contextGeneration ?? 0,
    };
  }

  if (isLocalProvider(entry.providerId)) {
    return {
      sessionId,
      status: 'local_kv',
      providerId: entry.providerId,
      model: entry.model,
      lastHitAt: entry.lastHitAt,
      expiresAt: null,
      remainingMs: 0,
      ttlMs: 0,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      contextGeneration: entry.contextGeneration,
    };
  }

  const expiresAt = entry.lastHitAt + entry.ttlMs;
  const remainingMs = Math.max(0, expiresAt - now);
  return {
    sessionId,
    status: remainingMs > 0 ? 'warm' : 'cold',
    providerId: entry.providerId,
    model: entry.model,
    lastHitAt: entry.lastHitAt,
    expiresAt,
    remainingMs,
    ttlMs: entry.ttlMs,
    cacheReadTokens: entry.cacheReadTokens,
    cacheCreationTokens: entry.cacheCreationTokens,
    contextGeneration: entry.contextGeneration,
  };
}

/** True when a cloud prompt cache is still within its TTL window (or local KV is active). */
export function cacheCertainlyWarm(sessionId: string, now = Date.now()): boolean {
  const snap = getCacheWindow(sessionId, now);
  return snap.status === 'warm' || snap.status === 'local_kv';
}

/** True when a tracked cloud prompt cache TTL has expired. */
export function cacheCertainlyCold(sessionId: string, now = Date.now()): boolean {
  return getCacheWindow(sessionId, now).status === 'cold';
}

/**
 * Advance the session's context generation (e.g. when a new user turn begins or
 * compaction runs) and cancel any pending idle cold-cache compaction timer.
 */
export function bumpContextGeneration(sessionId: string): number {
  const entry = getOrCreate(sessionId);
  entry.contextGeneration += 1;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  return entry.contextGeneration;
}

/** Cancel any pending idle compaction timer for a session. */
export function cancelIdleCompaction(sessionId: string): void {
  const entry = clocks.get(sessionId);
  if (entry?.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

/**
 * Schedule opt-in idle cold-cache compaction. Strictly disabled when
 * `delaySeconds <= 0` (the default). If the user resumes the session before the
 * timer fires (`bumpContextGeneration`), the callback is skipped.
 */
export function scheduleIdleCompaction(
  sessionId: string,
  delaySeconds: number | undefined,
  onCompact: () => Promise<void> | void,
): boolean {
  cancelIdleCompaction(sessionId);
  if (!delaySeconds || delaySeconds <= 0) return false;

  const entry = getOrCreate(sessionId);
  // Local KV caches don't expire on a cloud TTL clock — skip automatic idle compaction.
  if (isLocalProvider(entry.providerId)) return false;
  const expectedGen = entry.contextGeneration;
  const delayMs = Math.max(1_000, Math.round(delaySeconds * 1_000));

  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    const latest = clocks.get(sessionId);
    if (!latest || latest.contextGeneration !== expectedGen) return;
    void Promise.resolve(onCompact()).catch(() => {
      // Best-effort background compaction; never crash the main process.
    });
  }, delayMs);

  // Do not keep Node/Electron alive solely for an idle compaction timer.
  if (typeof entry.idleTimer.unref === 'function') {
    entry.idleTimer.unref();
  }
  return true;
}

/** Clear tracked cache state and cancel timers (for session teardown or tests). */
export function clearCacheClock(sessionId?: string): void {
  if (sessionId) {
    cancelIdleCompaction(sessionId);
    clocks.delete(sessionId);
    return;
  }
  for (const id of Array.from(clocks.keys())) {
    cancelIdleCompaction(id);
  }
  clocks.clear();
}
