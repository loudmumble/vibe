import type { PersistStorage, StorageValue } from 'zustand/middleware';

/**
 * Debounced, deduplicating localStorage adapter for Zustand `persist`.
 *
 * Eliminates synchronous `JSON.stringify` + `localStorage.setItem` stalls on
 * every editor keystroke and streamed AI token chunk:
 * - Defers `JSON.stringify(...)` until the debounce timer fires (or `flushAll`)
 * - Skips writes completely when the serialized string is identical to the last value
 * - Coalesces rapid mutations within `delayMs` into a single write
 * - Flushes pending writes synchronously on `beforeunload` / `pagehide`
 * - Gracefully returns null/no-op when `localStorage` is unavailable (e.g. Node unit tests)
 */
export function createDebouncedLocalStorage<S = unknown>(delayMs = 400): {
  storage: PersistStorage<S>;
  flushAll: () => void;
} {
  const lastWritten = new Map<string, string>();
  const pendingValues = new Map<string, StorageValue<S>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const getBackend = (): Storage | null => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        return window.localStorage;
      }
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
        return globalThis.localStorage;
      }
    } catch {
      // Storage unavailable (private browsing / restricted env)
    }
    return null;
  };

  const flushKey = (name: string): void => {
    const timer = timers.get(name);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(name);
    }
    if (!pendingValues.has(name)) return;
    const val = pendingValues.get(name)!;
    pendingValues.delete(name);
    const backend = getBackend();
    if (!backend) return;
    try {
      const serialized = JSON.stringify(val);
      if (lastWritten.get(name) === serialized) return;
      backend.setItem(name, serialized);
      lastWritten.set(name, serialized);
    } catch {
      // Quota exceeded or storage blocked — never throw during UI updates
    }
  };

  const flushAll = (): void => {
    for (const key of [...pendingValues.keys()]) {
      flushKey(key);
    }
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeunload', flushAll);
    window.addEventListener('pagehide', flushAll);
  }

  const storage: PersistStorage<S> = {
    getItem: (name: string): StorageValue<S> | null => {
      if (pendingValues.has(name)) return pendingValues.get(name) ?? null;
      const backend = getBackend();
      if (!backend) return null;
      try {
        const raw = backend.getItem(name);
        if (raw === null) return null;
        lastWritten.set(name, raw);
        return JSON.parse(raw) as StorageValue<S>;
      } catch {
        return null;
      }
    },
    setItem: (name: string, value: StorageValue<S>): void => {
      pendingValues.set(name, value);
      if (delayMs <= 0) {
        flushKey(name);
        return;
      }
      if (timers.has(name)) return;
      const t = setTimeout(() => flushKey(name), delayMs);
      timers.set(name, t);
    },
    removeItem: (name: string): void => {
      const timer = timers.get(name);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(name);
      }
      pendingValues.delete(name);
      lastWritten.delete(name);
      const backend = getBackend();
      if (!backend) return;
      try {
        backend.removeItem(name);
      } catch {
        // ignore
      }
    },
  };

  return {
    storage,
    flushAll,
  };
}
