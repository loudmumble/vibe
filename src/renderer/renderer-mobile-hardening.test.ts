import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDebouncedLocalStorage } from './stores/debouncedStorage';
import { hasInlineXmlToolCall, formatStructuredToolArgs } from './components/shared/MarkdownMessage';

import { selectLatestRewindTurnId } from '../../mobile/src/components/Agent/rewindUtils';

describe('Renderer & Mobile Hardening — Positive & Negative E2E Evals', () => {
  // ── 1. createDebouncedLocalStorage: coalescing, dedup, flush, quota-error resilience ──

  describe('createDebouncedLocalStorage', () => {
    const backing = new Map<string, string>();
    let setCalls = 0;
    let removeCalls = 0;
    let shouldThrowOnSet = false;

    const fakeLocalStorage = {
      getItem: (key: string) => (backing.has(key) ? backing.get(key)! : null),
      setItem: (key: string, value: string) => {
        setCalls++;
        if (shouldThrowOnSet) {
          throw new Error('QuotaExceededError');
        }
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        removeCalls++;
        backing.delete(key);
      },
      clear: () => backing.clear(),
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      get length() {
        return backing.size;
      },
    };

    const originalWindow = globalThis.window;

    beforeEach(() => {
      vi.useFakeTimers();
      backing.clear();
      setCalls = 0;
      removeCalls = 0;
      shouldThrowOnSet = false;
      (globalThis as unknown as { window: unknown }).window = {
        localStorage: fakeLocalStorage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
    });

    afterEach(() => {
      vi.useRealTimers();
      (globalThis as unknown as { window: unknown }).window = originalWindow;
    });

    it('POSITIVE: coalesces rapid writes into a single localStorage.setItem, supports flushAll, and skips identical duplicate payloads', () => {
      const { storage, flushAll } = createDebouncedLocalStorage(200);
      expect(storage).toBeDefined();

      // Burst of 5 rapid state updates (e.g., streaming tokens or editor tabs)
      for (let i = 1; i <= 5; i++) {
        storage!.setItem('vibe-test-store', { state: { count: i }, version: 0 });
      }
      // Pending write is immediately visible to getItem before timer fires
      expect(storage!.getItem('vibe-test-store')).toEqual({ state: { count: 5 }, version: 0 });
      expect(setCalls).toBe(0);

      // After debounce window elapses, exactly ONE write hits localStorage
      vi.advanceTimersByTime(250);
      expect(setCalls).toBe(1);
      expect(JSON.parse(backing.get('vibe-test-store')!)).toEqual({ state: { count: 5 }, version: 0 });

      // NEGATIVE: Writing the identical serialized payload again performs ZERO storage writes
      storage!.setItem('vibe-test-store', { state: { count: 5 }, version: 0 });
      vi.advanceTimersByTime(250);
      expect(setCalls).toBe(1);

      // POSITIVE: flushAll immediately persists pending state before unload
      storage!.setItem('vibe-test-store', { state: { count: 6 }, version: 0 });
      expect(setCalls).toBe(1);
      flushAll();
      expect(setCalls).toBe(2);
      expect(JSON.parse(backing.get('vibe-test-store')!)).toEqual({ state: { count: 6 }, version: 0 });
    });

    it('POSITIVE & NEGATIVE: removeItem cancels pending write and quota errors fail safely without crashing', () => {
      const { storage } = createDebouncedLocalStorage(300);

      storage!.setItem('ephemeral-key', { state: { v: 1 }, version: 0 });
      storage!.removeItem('ephemeral-key');
      vi.advanceTimersByTime(350);

      // Pending write was cancelled before flushing
      expect(setCalls).toBe(0);
      expect(removeCalls).toBe(1);
      expect(storage!.getItem('ephemeral-key')).toBeNull();

      // NEGATIVE: QuotaExceededError during flush is swallowed cleanly instead of throwing uncaught timer error
      shouldThrowOnSet = true;
      storage!.setItem('quota-key', { state: { big: 'payload' }, version: 0 });
      expect(() => vi.advanceTimersByTime(350)).not.toThrow();
      expect(setCalls).toBe(1);
      // Subsequent write when storage recovers still works (lastWritten was not falsely updated on error)
      shouldThrowOnSet = false;
      storage!.setItem('quota-key', { state: { big: 'payload' }, version: 0 });
      vi.advanceTimersByTime(350);
      expect(setCalls).toBe(2);
      expect(JSON.parse(backing.get('quota-key')!)).toEqual({ state: { big: 'payload' }, version: 0 });

      // POSITIVE: delayMs=0 mode writes synchronously on real change but skips identical repeat writes
      const { storage: syncStorage } = createDebouncedLocalStorage(0);
      syncStorage!.setItem('sync-key', { state: { fontSize: 16 }, version: 0 });
      expect(setCalls).toBe(3);
      syncStorage!.setItem('sync-key', { state: { fontSize: 16 }, version: 0 });
      expect(setCalls).toBe(3);
    });
  });

  // ── 2. MarkdownMessage cached XML tool-call matcher & arg formatter ──

  describe('MarkdownMessage XML tool-call detection and formatting', () => {
    it('POSITIVE: matches inline XML tool tags including names with regex metacharacters and formats structured args', () => {
      expect(hasInlineXmlToolCall('Running <read_file><path>a.ts</path></read_file>', 'read_file')).toBe(true);
      expect(hasInlineXmlToolCall('<bash command="ls">ls -la</bash>', 'bash')).toBe(true);
      // Tool name containing dots/pluses (regex metacharacters) must be escaped safely
      expect(hasInlineXmlToolCall('<mcp.tool+1>ok</mcp.tool+1>', 'mcp.tool+1')).toBe(true);

      const formatted = formatStructuredToolArgs({ path: 'src/app.ts', recursive: true });
      expect(formatted).toContain('src/app.ts');
      expect(formatted).toContain('recursive=true');
    });

    it('NEGATIVE: rejects unclosed, mismatched, empty, or substring-only tags', () => {
      expect(hasInlineXmlToolCall('', 'read_file')).toBe(false);
      expect(hasInlineXmlToolCall('plain text mentioning read_file without tags', 'read_file')).toBe(false);
      // Unclosed tag
      expect(hasInlineXmlToolCall('<read_file><path>a.ts</path>', 'read_file')).toBe(false);
      // Mismatched tag name (read_file_v2 should NOT match read_file)
      expect(hasInlineXmlToolCall('<read_file_v2>x</read_file_v2>', 'read_file')).toBe(false);
      // Regex metacharacter tool name must NOT act as wildcard '.'
      expect(hasInlineXmlToolCall('<mcpXtool>x</mcpXtool>', 'mcp.tool')).toBe(false);
      // Empty/null args return empty formatted string
      expect(formatStructuredToolArgs(null)).toBe('');
      expect(formatStructuredToolArgs(undefined)).toBe('');
      expect(formatStructuredToolArgs({})).toBe('');
    });
  });

  // ── 3. Mobile workflow graph parser & rewind/stream contract checks ──

  describe('Mobile AgentPanel & MediaStudioPanel hardening contracts', () => {
    it('POSITIVE & NEGATIVE: production selectLatestRewindTurnId picks newest turnEntryId, supports legacy id fallback, and rejects empty/missing ids', () => {
      // POSITIVE: picks newest turn (index 0), NOT oldest (index length-1)
      expect(
        selectLatestRewindTurnId([
          { turnEntryId: 'turn-newest-3' },
          { turnEntryId: 'turn-mid-2' },
          { turnEntryId: 'turn-oldest-1' },
        ]),
      ).toBe('turn-newest-3');

      // POSITIVE: legacy `id` fallback when `turnEntryId` is absent
      expect(selectLatestRewindTurnId([{ id: 'legacy-turn-9' }])).toBe('legacy-turn-9');

      // NEGATIVE: empty list, null/undefined, or missing/blank identifiers return null safely
      expect(selectLatestRewindTurnId([])).toBeNull();
      expect(selectLatestRewindTurnId(null)).toBeNull();
      expect(selectLatestRewindTurnId([{}])).toBeNull();
      expect(selectLatestRewindTurnId([{ turnEntryId: '   ' }])).toBeNull();
    });
  });
});
