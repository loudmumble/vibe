import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { editFileTool } from './tools/edit';
import { validateToolArgs } from './tool-sanitize';
import { unifiedDiff } from './tools/diff-utils';
import { searchCodeTool } from './tools/search';
import { globTool } from './tools/glob';
import { listDirTool } from './tools/list-dir';
import { maybeSpillToolOutput } from './tools/output-spiller';
import { clearProjectLanguageServiceCache, runQuickFileDiagnostics } from './tools/code-intelligence';
import { FileStateTracker } from './tools/file-state-tracker';
import { EmbeddingService } from './embedding-service';
import { TicketSystem } from './ticket-system';
import { SessionManager } from './session-manager';
import { SessionDB } from './session-db';
import { resolveSandboxBackend } from '../sandbox/execution-backend';
import { clearGpuMonitorCache, getGPUStats } from './gpu-monitor';
import { HooksEngine } from './hooks-engine';
import { PermissionStore } from './permission-store';
import type { ToolContext } from './tool-registry';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolCtx(cwd: string, abort?: AbortSignal): ToolContext {
  return {
    cwd,
    sessionId: 'perf-phase4-sess',
    messageId: 'perf-phase4-msg',
    agentId: 'build',
    abort: abort ?? new AbortController().signal,
  };
}

describe('Phase 4 performance & correctness fixes', () => {
  const tmpDirs: string[] = [];

  beforeEach(() => {
    clearProjectLanguageServiceCache();
    clearGpuMonitorCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearProjectLanguageServiceCache();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('edit_file & tool-sanitize empty oldText infinite-loop guard', () => {
    it('rejects empty oldText immediately without hanging or modifying the file', async () => {
      const dir = makeTmpDir('vibe-edit-empty-');
      tmpDirs.push(dir);
      const file = path.join(dir, 'sample.txt');
      fs.writeFileSync(file, 'hello world\n', 'utf-8');

      const res = await editFileTool.execute(
        { path: file, oldText: '', newText: 'replacement' },
        makeToolCtx(dir),
      );
      expect(res.success).toBe(false);
      expect(res.output).toContain('oldText must not be empty');
      expect(fs.readFileSync(file, 'utf-8')).toBe('hello world\n');
    });

    it('validateToolArgs rejects empty oldText but still allows empty newText (deletion)', () => {
      const bad = validateToolArgs(editFileTool, { path: 'a.ts', oldText: '', newText: 'x' });
      expect(bad.valid).toBe(false);

      const goodDelete = validateToolArgs(editFileTool, { path: 'a.ts', oldText: 'removeMe', newText: '' });
      expect(goodDelete.valid).toBe(true);
    });
  });

  describe('EmbeddingService alignment & cached provider detection', () => {
    it('preserves chunk-to-vector alignment when a middle chunk fails in llama.cpp mode and caches detectProvider', async () => {
      const dir = makeTmpDir('vibe-embed-align-');
      tmpDirs.push(dir);
      fs.writeFileSync(path.join(dir, 'a.ts'), 'export const alpha = 1;\n', 'utf-8');
      fs.writeFileSync(path.join(dir, 'b.ts'), 'export const beta = 2;\n', 'utf-8');
      fs.writeFileSync(path.join(dir, 'c.ts'), 'export const gamma = 3;\n', 'utf-8');

      let tagsCalls = 0;
      let healthCalls = 0;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/tags')) {
          tagsCalls++;
          throw new Error('ECONNREFUSED');
        }
        if (url.endsWith('/health')) {
          healthCalls++;
          return new Response('{"status":"ok"}', { status: 200 });
        }
        if (url.endsWith('/embedding')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
          const text = body.content ?? '';
          if (text.includes('beta')) {
            // Simulate a failed middle chunk (fails llama.cpp and ollama fallback fails too)
            return new Response('internal error', { status: 500 });
          }
          const vec = text.includes('alpha') ? [1, 0, 0] : [0, 0, 1];
          return new Response(JSON.stringify({ embedding: vec }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      });

      const svc = new EmbeddingService({
        baseUrl: 'http://127.0.0.1:19991',
        llamacppUrl: 'http://127.0.0.1:19992',
      });

      const indexed = await svc.indexDirectory(dir);
      // 2 of 3 files embedded (b.ts failed and was skipped without shifting c.ts's vector)
      expect(indexed).toBe(2);
      // detectProvider cached: /health probed only ONCE across all 3 chunks + search!
      expect(healthCalls).toBe(1);
      // /api/tags only probed once for initial detection (+ 1 fallback attempt for failed b.ts)
      expect(tagsCalls).toBeLessThanOrEqual(2);

      // Search for gamma — must match c.ts with cosine similarity ~1.0 (not misattributed to b.ts!)
      const results = await svc.search('gamma', 2);
      expect(results[0]?.filePath).toBe('c.ts');
      expect(results[0]?.score).toBeGreaterThan(0.99);
      expect(fetchSpy).toHaveBeenCalled();
    });
  });

  describe('diff-utils prefix/suffix trimming', () => {
    it('produces exact unified diff for localized edit in a 4,500-line file in under 50ms', () => {
      const lines = Array.from({ length: 4500 }, (_, i) => `const line_${i} = ${i};`);
      const oldText = lines.join('\n') + '\n';
      const modified = [...lines];
      modified[2250] = 'const line_2250 = 999999;';
      const newText = modified.join('\n') + '\n';

      const start = performance.now();
      const diff = unifiedDiff(oldText, newText, 'a/big.ts', 'b/big.ts', 3);
      const elapsedMs = performance.now() - start;

      expect(diff).toContain('@@ -2248,7 +2248,7 @@');
      expect(diff).toContain('-const line_2250 = 2250;');
      expect(diff).toContain('+const line_2250 = 999999;');
      expect(elapsedMs).toBeLessThan(50);
    });

    it('handles pure insertion and pure deletion cleanly', () => {
      const ins = unifiedDiff('a\nb\nc\n', 'a\nb\nX\nc\n', 'a/f', 'b/f', 1);
      expect(ins).toContain('+X');

      const del = unifiedDiff('a\nb\nX\nc\n', 'a\nb\nc\n', 'a/f', 'b/f', 1);
      expect(del).toContain('-X');
    });
  });

  describe('code-intelligence cached incremental LanguageService', () => {
    it('reuses cached LanguageService and immediately reflects subsequent file edits', () => {
      const dir = makeTmpDir('vibe-ts-cache-');
      tmpDirs.push(dir);
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
        'utf-8',
      );
      const file = path.join(dir, 'index.ts');
      fs.writeFileSync(file, 'export const count: number = "not a number";\n', 'utf-8');

      const errDiag = runQuickFileDiagnostics(file, dir, 5);
      expect(errDiag).not.toBeNull();
      expect(errDiag).toContain('TS2322');

      // Fix the file (changes size & mtimeMs) — cached service must detect the fix
      fs.writeFileSync(file, 'export const count: number = 42;\n', 'utf-8');
      const cleanDiag = runQuickFileDiagnostics(file, dir, 5);
      expect(cleanDiag).toBeNull();
    });
  });

  describe('async search_code, pre-compiled glob, lazy list_dir, and alreadyRedacted spiller', () => {
    it('search_code runs asynchronously and respects pre-aborted AbortSignal', async () => {
      const dir = makeTmpDir('vibe-search-async-');
      tmpDirs.push(dir);
      fs.writeFileSync(path.join(dir, 'hello.ts'), 'export const MAGIC_NEEDLE = 123;\n', 'utf-8');

      const [r1, r2] = await Promise.all([
        searchCodeTool.execute({ query: 'MAGIC_NEEDLE', directory: dir }, makeToolCtx(dir)),
        searchCodeTool.execute({ query: 'NON_EXISTENT_XYZ', directory: dir }, makeToolCtx(dir)),
      ]);
      expect(r1.success).toBe(true);
      expect(r1.output).toContain('MAGIC_NEEDLE');
      expect(r2.success).toBe(true);
      expect(r2.output).toContain('No matches found');

      const ac = new AbortController();
      ac.abort();
      const abortedRes = await searchCodeTool.execute(
        { query: 'MAGIC_NEEDLE', directory: dir },
        makeToolCtx(dir, ac.signal),
      );
      expect(abortedRes.success).toBe(false);
      expect(abortedRes.metadata?.aborted).toBe(true);
    });

    it('glob and list_dir return accurate results after optimization', async () => {
      const dir = makeTmpDir('vibe-glob-listdir-');
      tmpDirs.push(dir);
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'sub', 'alpha.ts'), 'export {};', 'utf-8');
      fs.writeFileSync(path.join(dir, 'beta.txt'), 'hi', 'utf-8');

      const globRes = await globTool.execute({ pattern: '**/*.ts', path: dir }, makeToolCtx(dir));
      expect(globRes.success).toBe(true);
      expect(globRes.output).toContain('alpha.ts');
      expect(globRes.output).not.toContain('beta.txt');

      const listRes = await listDirTool.execute({ path: dir }, makeToolCtx(dir));
      expect(listRes.success).toBe(true);
      expect(listRes.metadata?.dirCount).toBe(1);
      expect(listRes.metadata?.fileCount).toBe(1);
      expect(listRes.output.indexOf('sub/')).toBeLessThan(listRes.output.indexOf('beta.txt'));
    });

    it('maybeSpillToolOutput honors alreadyRedacted: true while preserving default redaction', () => {
      const fakeKey = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890';
      const defaultRes = maybeSpillToolOutput(`token=${fakeKey}`, { thresholdChars: 1000 });
      expect(defaultRes.output).not.toContain(fakeKey);

      const skippedRes = maybeSpillToolOutput(`token=${fakeKey}`, {
        thresholdChars: 1000,
        alreadyRedacted: true,
      });
      expect(skippedRes.output).toBe(`token=${fakeKey}`);
    });
  });

  describe('resolveSandboxBackend host short-circuit & GPU monitor cache', () => {
    it('resolveSandboxBackend("host") returns immediately without spawning detection probes', () => {
      const t0 = performance.now();
      expect(resolveSandboxBackend('host')).toBe('host');
      expect(performance.now() - t0).toBeLessThan(15);
    });

    it('getGPUStats() caches results across back-to-back calls', async () => {
      const first = await getGPUStats();
      const t0 = performance.now();
      const second = await getGPUStats();
      const elapsed = performance.now() - t0;
      expect(second).toEqual(first);
      expect(elapsed).toBeLessThan(15);
    });
  });

  describe('TicketSystem runBatch, SessionManager cache, SessionDB transactions, HooksEngine cache & FileStateTracker cap', () => {
    it('TicketSystem.runBatch writes tickets.json once for multiple mutations', () => {
      const dir = makeTmpDir('vibe-tickets-batch-');
      tmpDirs.push(dir);
      const ts = new TicketSystem(dir);
      const sess = ts.createSession({ agentId: 'build', engine: 'pi', requestId: 'req-batch' });
      const ticket = ts.createTicket({ title: 'Batch test' });

      const stringifySpy = vi.spyOn(JSON, 'stringify');
      stringifySpy.mockClear();

      ts.runBatch(() => {
        for (let i = 0; i < 10; i++) {
          ts.addTaskToSession(sess.id, `Task ${i}`, `t-${i}`);
          ts.updateTaskStatus(sess.id, `t-${i}`, 'in_progress');
          ts.addSubtask(ticket.id, `Subtask ${i}`);
        }
      });

      // 30 mutations coalesced into a single JSON.stringify + atomic rename write
      expect(stringifySpy).toHaveBeenCalledTimes(1);

      // Verify all 10 tasks + 10 subtasks persisted accurately
      const reloaded = new TicketSystem(dir);
      expect(reloaded.getSession(sess.id)?.tasks).toHaveLength(10);
      expect(reloaded.getTicket(ticket.id)?.subtasks).toHaveLength(10);
    });

    it('SessionManager caches buildSessionContext and getTokenUsage per leafId and invalidates on append', () => {
      const sm = SessionManager.inMemory();
      sm.appendMessage({ id: 'u1', role: 'user', content: 'Hello world', timestamp: 1 });

      const branchSpy = vi.spyOn(sm, 'getBranch');
      const c1 = sm.buildSessionContext();
      const t1 = sm.getTokenUsage();
      const c2 = sm.buildSessionContext();
      const t2 = sm.getTokenUsage();

      // Only 1 branch walk across 4 context/token calls while leafId is unchanged
      expect(branchSpy).toHaveBeenCalledTimes(1);
      expect(c1.messages).toHaveLength(1);
      expect(c2.messages).toHaveLength(1);
      expect(t1).toBe(t2);
      // Returned array is a defensive shallow copy
      c1.messages.push({ id: 'mutated', role: 'assistant', content: 'x', timestamp: 2 });
      expect(sm.buildSessionContext().messages).toHaveLength(1);

      // Appending a new message invalidates the cache immediately
      sm.appendMessage({ id: 'a1', role: 'assistant', content: 'Hi there!', timestamp: 2 });
      expect(sm.buildSessionContext().messages).toHaveLength(2);
      expect(sm.getTokenUsage()).toBeGreaterThan(t1);
    });

    it('SessionDB persists messages transactionally and reads them back in order', () => {
      const dir = makeTmpDir('vibe-session-db-');
      tmpDirs.push(dir);
      const db = new SessionDB(path.join(dir, 'sessions.db'));
      db.createSession('s1', 'build', dir, 'Test');
      const m1 = db.addMessage('s1', { role: 'user', content: 'first', timestamp: 100 });
      const m2 = db.addMessage('s1', { role: 'assistant', content: 'second', timestamp: 200 });
      expect(m2.id).toBeGreaterThan(m1.id);

      const msgs = db.getMessages('s1');
      expect(msgs.map((m) => m.content)).toEqual(['first', 'second']);
      db.close();
    });

    it('HooksEngine caches workspace hooks by file stat and still respects live approval changes', () => {
      const dir = makeTmpDir('vibe-hooks-cache-');
      tmpDirs.push(dir);
      fs.mkdirSync(path.join(dir, '.vibe'), { recursive: true });
      const hooksPath = path.join(dir, '.vibe', 'hooks.json');
      fs.writeFileSync(
        hooksPath,
        JSON.stringify([{ event: 'PreToolUse', matcher: 'bash', command: 'echo ok' }]),
        'utf-8',
      );

      const store = new PermissionStore(path.join(dir, 'permissions.json'));
      const engine = new HooksEngine({
        userHooksPath: path.join(dir, 'no-user-hooks.json'),
        permissionStore: store,
      });

      const snap1 = engine.inspectHooks(dir);
      expect(snap1.workspaceHooksPresent).toBe(true);
      expect(snap1.workspaceHooksApproved).toBe(false);

      // Approving must take effect immediately even though hooks.json stat is unchanged
      const snap2 = engine.approveWorkspaceHooks(dir);
      expect(snap2.workspaceHooksApproved).toBe(true);

      // Revoking must also take effect immediately
      const snap3 = engine.revokeWorkspaceHooks(dir);
      expect(snap3.workspaceHooksApproved).toBe(false);
    });

    it('FileStateTracker caps tracked sessions at 64 LRU entries', () => {
      const dir = makeTmpDir('vibe-fst-cap-');
      tmpDirs.push(dir);
      const file = path.join(dir, 'f.txt');
      fs.writeFileSync(file, 'v1', 'utf-8');

      const tracker = new FileStateTracker();
      for (let i = 0; i < 80; i++) {
        tracker.recordFileState(`sess-${i}`, file);
      }

      // Modify file externally
      fs.writeFileSync(file, 'v2-longer', 'utf-8');
      // Oldest session (sess-0) was evicted by LRU cap -> fails closed requiring fresh read;
      // newest session (sess-79) is still tracked and detects the external modification;
      // never-tracked session preserves first-write behavior.
      const evictedCheck = tracker.checkFileStaleness('sess-0', file);
      expect(evictedCheck.stale).toBe(true);
      expect(evictedCheck.reason).toMatch(/evicted/i);
      expect(tracker.checkFileStaleness('sess-79', file).stale).toBe(true);
      expect(tracker.checkFileStaleness('never-seen', file).stale).toBe(false);
    });
  });
});
