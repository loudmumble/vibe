/**
 * MemoryStore tests — these exercise the JSON fallback path AND prove the store
 * degrades deterministically (same API, no throw) when SQLite cannot be used.
 *
 * The fallback is forced here rather than assumed: better-sqlite3 13 is a
 * Node-API addon, so the same binary loads under plain node and under Electron
 * and an ABI mismatch can no longer be relied on to make the binding fail.
 * Each test starts with a directory sitting where memory.db would be created,
 * which makes opening the database fail on every machine, whether or not the
 * binding loads.
 *
 * The real SQLite path is proven separately; see scripts/prove-memory-sqlite.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MemoryStore } from './memory-store';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibe-mem-'));
  // SQLite cannot open a directory as a database file → tryOpenDb() returns null.
  mkdirSync(join(dir, '.vibe', 'memory.db'), { recursive: true });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('MemoryStore (JSON fallback / deterministic degradation)', () => {
  it('falls back to JSON when the SQLite database cannot be opened', () => {
    const store = new MemoryStore(dir);
    // The database path is unusable → fallback, never a throw.
    expect(store.isSqliteBacked()).toBe(false);
  });

  it('add + list + exact-dedup work and survive a restart', async () => {
    const store = new MemoryStore(dir);
    await store.add({ type: 'preference', content: 'Use tabs not spaces', pinned: false });
    await store.add({ type: 'preference', content: 'Use tabs not spaces', pinned: false }); // exact dup
    await store.add({ type: 'instruction', content: 'Always run tests', pinned: true });

    expect(store.list().length).toBe(2); // exact dup folded

    // Restart: a fresh instance must read the persisted entries back.
    const reopened = new MemoryStore(dir);
    expect(reopened.list().length).toBe(2);
    const contents = reopened.list().map((e) => e.content).sort();
    expect(contents).toEqual(['Always run tests', 'Use tabs not spaces']);
  });

  it('buildContextBlock returns persisted memory without an embedder', async () => {
    const store = new MemoryStore(dir);
    await store.add({ type: 'personal', content: 'User is Alex, a security researcher', pinned: true });
    const block = store.buildContextBlock();
    expect(block).toContain('User is Alex');
  });

  it('imports a pre-existing memory.json (v2) on first load', () => {
    mkdirSync(join(dir, '.vibe'), { recursive: true });
    writeFileSync(
      join(dir, '.vibe', 'memory.json'),
      JSON.stringify({
        version: 2,
        entries: [
          { id: 'x1', type: 'general', content: 'imported fact one', createdAt: new Date().toISOString(), lastReferencedAt: new Date().toISOString(), referenceCount: 0, pinned: false, relevanceScore: 1, updatedAt: Date.now(), importance: 0.5 },
        ],
      }),
      'utf-8',
    );
    const store = new MemoryStore(dir);
    expect(store.list().map((e) => e.content)).toContain('imported fact one');
    expect(existsSync(join(dir, '.vibe', 'memory.json'))).toBe(true); // backup kept
  });

  it('learnPreference awaits persistence and never produces NaN confidence (D-53)', async () => {
    const store = new MemoryStore(dir);
    const first = await store.learnPreference('indent', '2 spaces', 0.6);
    expect(first.content).toBe('indent: 2 spaces');
    expect((first.metadata as Record<string, number>).confidence).toBe(0.6);

    // Simulate a legacy entry whose metadata lacked confidence.
    store.update(first.id, { metadata: {} });
    const updated = await store.learnPreference('indent', 'tabs', 0.8);
    expect(updated.content).toBe('indent: tabs');
    const conf = (updated.metadata as Record<string, number>).confidence;
    expect(Number.isFinite(conf)).toBe(true);
    expect(conf).toBeCloseTo(0.62, 5);
    expect(store.buildPreferenceProfile()).not.toContain('NaN');
  });
});

describe('MemoryStore (SQLite multi-process concurrency, D-53)', () => {
  let sqliteDir: string;

  beforeEach(() => {
    sqliteDir = mkdtempSync(join(tmpdir(), 'vibe-mem-sqlite-'));
  });
  afterEach(() => {
    rmSync(sqliteDir, { recursive: true, force: true });
  });

  it('two MemoryStore instances sharing memory.db do not clobber each other and observe concurrent writes', async () => {
    const storeA = new MemoryStore(sqliteDir);
    const storeB = new MemoryStore(sqliteDir);
    try {
      expect(storeA.isSqliteBacked()).toBe(true);
      expect(storeB.isSqliteBacked()).toBe(true);

      await storeA.add({ type: 'preference', content: 'from process A', pinned: false });
      await storeB.add({ type: 'project', content: 'from process B', pinned: false });
      // Writing again from A must NOT delete B's row!
      await storeA.add({ type: 'instruction', content: 'second from process A', pinned: true });

      const contentsA = storeA.list().map((e) => e.content).sort();
      const contentsB = storeB.list().map((e) => e.content).sort();
      expect(contentsA).toEqual(['from process A', 'from process B', 'second from process A']);
      expect(contentsB).toEqual(['from process A', 'from process B', 'second from process A']);

      // Explicit delete from B removes only that row.
      const rowB = storeB.list('project')[0];
      expect(storeB.delete(rowB.id)).toBe(true);
      expect(storeA.list().map((e) => e.content).sort()).toEqual(['from process A', 'second from process A']);
    } finally {
      storeA.close();
      storeB.close();
    }
  });
});
