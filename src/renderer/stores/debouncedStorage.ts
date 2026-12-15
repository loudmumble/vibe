import { createJSONStorage, type StateStorage } from 'zustand/middleware';

/**
 * Debounced, deduplicating localStorage adapter for Zustand `persist`.
 *
 * Eliminates synchronous `localStorage.setItem(JSON.stringify(...))` stalls on
 * every editor keystroke and streamed AI token chunk:
 * - Skips writes completely when the serialized string is identical to the last value
 * - Coalesces rapid mutations within `delayMs` into a single write
 * - Flushes pending writes synchronously on `beforeunload` / `pagehide`
 * - Gracefully returns null/no-op when `localStorage` is unavailable (e.g. Node unit tests)
 */
export function createDebouncedLocalStorage(delayMs = 400) {
  const lastWritten = new Map<string, string>();
  const pendingValues = new Map<string, string>();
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
    const val = pendingValues.get(name);
    if (val === undefined) return;
    pendingValues.delete(name);
    const backend = getBackend();
    if (!backend) return;
    try {
      backend.setItem(name, val);
      lastWritten.set(name, val);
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

  const rawStorage: StateStorage = {
    getItem: (name: string): string | null => {
      if (pendingValues.has(name)) return pendingValues.get(name) ?? null;
      const backend = getBackend();
      if (!backend) return null;
      try {
        const val = backend.getItem(name);
        if (val !== null) lastWritten.set(name, val);
        return val;
      } catch {
        return null;
      }
    },
    setItem: (name: string, value: string): void => {
      if (pendingValues.get(name) === value) return;
      if (!pendingValues.has(name) && lastWritten.get(name) === value) return;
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
    storage: createJSONStorage(() => rawStorage),
    flushAll,
  };
}
