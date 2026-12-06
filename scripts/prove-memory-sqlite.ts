/**
 * Proof for FIX_PLAN E1: the real SQLite-backed OpenBrain store.
 * Run under the Electron node ABI (so better-sqlite3 loads):
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/.bin/tsx scripts/prove-memory-sqlite.ts
 *
 * Proves, against an actual memory.db file:
 *   1. SQLite backend is active (not the JSON fallback)
 *   2. memory.json is imported once on first open (idempotent migration marker)
 *   3. a new entry write-throughs to the DB file (verified by direct SQL)
 *   4. Float32Array embeddings persist as BLOBs and round-trip exactly
 *   5. entries survive a process "restart" (fresh MemoryStore instance)
 *   6. re-opening does NOT double-import the JSON
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MemoryStore } from '../src/main/orchestrator/memory-store';

const Database = require('better-sqlite3');
const dir = mkdtempSync(join(tmpdir(), 'vibe-mem-sqlite-'));
const dbPath = join(dir, '.vibe', 'memory.db');
let failures = 0;
const check = (name: string, cond: boolean) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};
const rowCount = (): number => {
  const db = new Database(dbPath, { readonly: true });
  const n = (db.prepare('SELECT COUNT(*) AS n FROM thoughts').get() as { n: number }).n;
  db.close();
  return n;
};

async function main(): Promise<void> {
  // Seed a pre-existing memory.json with two entries.
  mkdirSync(join(dir, '.vibe'), { recursive: true });
  writeFileSync(
    join(dir, '.vibe', 'memory.json'),
    JSON.stringify({
      version: 2,
      entries: [
        { id: 's1', type: 'preference', content: 'seed pref one', createdAt: new Date().toISOString(), lastReferencedAt: new Date().toISOString(), referenceCount: 0, pinned: false, relevanceScore: 1, updatedAt: Date.now(), importance: 0.5 },
        { id: 's2', type: 'instruction', content: 'seed instruction two', createdAt: new Date().toISOString(), lastReferencedAt: new Date().toISOString(), referenceCount: 0, pinned: true, relevanceScore: 1, updatedAt: Date.now(), importance: 0.9 },
      ],
    }),
    'utf-8',
  );

  // (1) open → SQLite active, (2) JSON imported
  const store = new MemoryStore(dir);
  check('1. SQLite backend active (isSqliteBacked)', store.isSqliteBacked());
  check('1b. memory.db file created', existsSync(dbPath));
  check('2. memory.json imported (2 rows in DB)', rowCount() === 2);
  check('2b. memory.json kept as backup', existsSync(join(dir, '.vibe', 'memory.json')));

  // (3) new entry write-throughs to the DB file
  const added = await store.add({ type: 'personal', content: 'user is Jason', pinned: false });
  check('3. add() write-throughs to DB (3 rows)', rowCount() === 3);

  // (4) embedding BLOB round-trip
  const vec = new Float32Array([0.11, -0.22, 0.33, 0.44, 0.55]);
  store.update(added.id, { embedding: vec });
  const reopened = new MemoryStore(dir);
  const got = reopened.get(added.id);
  const emb = got?.embedding;
  const roundtrips = !!emb && emb.length === 5 &&
    Array.from(emb).every((x, i) => Math.abs(x - vec[i]) < 1e-6);
  check('4. Float32 embedding persists as BLOB and round-trips', roundtrips);

  // (5) entries survive restart
  check('5. entries survive restart (3 loaded)', reopened.list().length === 3);
  check('5b. seed content present after restart', reopened.list().some((e) => e.content === 'seed pref one'));

  // (6) no double-import on a third open
  const third = new MemoryStore(dir);
  check('6. idempotent migration (still 3 rows, no re-import)', rowCount() === 3 && third.list().length === 3);

  rmSync(dir, { recursive: true, force: true });
  console.log(failures === 0 ? '\nALL_SQLITE_PROOFS_PASSED' : `\n${failures} PROOF(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('PROOF_ERROR', e); process.exit(1); });
