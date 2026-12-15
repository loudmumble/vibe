import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrowserWindow } from 'electron';
import { clampProviderMessagesToBudget } from './compaction';
import { SessionManager } from './session-manager';
import { SessionDB } from './session-db';
import { MemoryStore } from './memory-store';
import { SyntheticWiki } from './synthetic-wiki';
import { clearCacheClock, getCacheWindow, recordCacheEvent } from './prompt-cache-clock';
import {
  redactSecrets,
  setRuntimeSecretValues,
  setSecretRedactionEnabled,
} from './secret-redactor';
import { MythosAgentLoop } from './mythos/mythos-agent-loop';
import { PiAgentLoop } from './pi/pi-agent-loop';
import { ToolRegistry } from './tool-registry';
import { ModelManager } from './model-manager';
import { ProviderRegistry, createDefaultProviderSettings } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { parseGoalCommand } from './goal-contract';
import type { ProviderMessage, ProviderRequest, ProviderStreamChunk } from './providers/types';
import type { OrchestratorStreamEvent } from './types';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Orchestrator Harness Hardening — Positive & Negative E2E Evals', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setRuntimeSecretValues([]);
    setSecretRedactionEnabled(true);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  });

  // ── 1. clampProviderMessagesToBudget: atomic tool rounds + lone surrogates ──

  describe('clampProviderMessagesToBudget', () => {
    it('POSITIVE: removes old assistant.toolCalls + contiguous tool results as an atomic unit', () => {
      const msgs: ProviderMessage[] = [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'First task' },
        {
          role: 'assistant',
          content: 'Running bash',
          toolCalls: [{ id: 'tc-1', name: 'bash', arguments: { command: 'ls' } }],
        },
        { role: 'tool', toolCallId: 'tc-1', toolName: 'bash', content: 'A'.repeat(2400) },
        { role: 'tool', toolCallId: 'tc-2', toolName: 'read_file', content: 'B'.repeat(2400) },
        { role: 'user', content: 'Second task' },
        { role: 'assistant', content: 'Done with second task' },
        { role: 'user', content: 'Final question' },
      ];

      clampProviderMessagesToBudget(msgs, 1200, 'hybrid', '[TestClamp]');

      // System prompt (idx 0) and final message must survive
      expect(msgs[0].role).toBe('system');
      expect(msgs[msgs.length - 1].content).toBe('Final question');
      // NEGATIVE invariant: NO orphaned role: 'tool' message may ever remain without its preceding assistant.toolCalls
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i].role === 'tool') {
          let j = i - 1;
          while (j >= 0 && msgs[j].role === 'tool') j--;
          expect(j).toBeGreaterThanOrEqual(0);
          expect(msgs[j].role).toBe('assistant');
          expect(msgs[j].toolCalls?.length ?? 0).toBeGreaterThan(0);
        }
      }
    });

    it('NEGATIVE: never splits an active trailing tool round or leaves lone UTF-16 surrogates', () => {
      const emojiBurst = '🔥'.repeat(2000); // surrogate pairs
      const msgs: ProviderMessage[] = [
        { role: 'system', content: 'Sys' },
        { role: 'system', content: '[Conversation Summary] ' + 'S'.repeat(1200) },
        {
          role: 'assistant',
          content: 'Calling tool',
          toolCalls: [{ id: 'tc-live', name: 'read_file', arguments: { path: 'a.ts' } }],
        },
        { role: 'tool', toolCallId: 'tc-live', toolName: 'read_file', content: emojiBurst },
      ];

      clampProviderMessagesToBudget(msgs, 800, 'hybrid', '[TestClampTrailing]');

      // Active trailing tool round stays paired (assistant + tool both preserved)
      const assistantIdx = msgs.findIndex((m) => m.role === 'assistant');
      const toolIdx = msgs.findIndex((m) => m.role === 'tool');
      expect(assistantIdx).toBeGreaterThan(0);
      expect(toolIdx).toBe(assistantIdx + 1);
      // Historical compaction summary (index 1) was trimmed before touching the trailing round
      expect(msgs.filter((m) => m.role === 'system')).toHaveLength(1);
      // Verify truncated content produces strictly valid JSON without lone surrogates
      const toolContent = msgs[toolIdx].content ?? '';
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(toolContent)).toBe(false);

      // Multi-tool active trailing round: budget applies across ALL tool results (not just last message)
      const multiMsgs: ProviderMessage[] = [
        { role: 'system', content: 'Sys' },
        {
          role: 'assistant',
          content: 'Running 3 tools',
          toolCalls: [
            { id: 't1', name: 'read_file', arguments: { path: 'a.ts' } },
            { id: 't2', name: 'read_file', arguments: { path: 'b.ts' } },
            { id: 't3', name: 'read_file', arguments: { path: 'c.ts' } },
          ],
        },
        { role: 'tool', toolCallId: 't1', toolName: 'read_file', content: 'X'.repeat(4000) },
        { role: 'tool', toolCallId: 't2', toolName: 'read_file', content: 'Y'.repeat(4000) },
        { role: 'tool', toolCallId: 't3', toolName: 'read_file', content: 'Z'.repeat(4000) },
      ];
      clampProviderMessagesToBudget(multiMsgs, 1200, 'hybrid', '[TestMultiTrailing]');
      const multiTools = multiMsgs.filter((m) => m.role === 'tool');
      expect(multiTools.map((m) => m.toolCallId)).toEqual(['t1', 't2', 't3']);
      expect(multiTools[0].content!.length).toBeLessThan(4000);
      expect(multiTools[1].content!.length).toBeLessThan(4000);
      expect(multiTools[2].content!.length).toBeLessThan(4000);
    });
  });

  // ── 2. MythosAgentLoop: toolCallId/toolName in Coda & no orphaned tool roles in Reasoning ──

  describe('MythosAgentLoop cloud tool-turn contract', () => {
    it('POSITIVE & NEGATIVE: preserves toolCallId/toolName in Coda and strips tool role in Reasoning pass', async () => {
      const tmp = makeTempDir('vibe-mythos-contract-');
      tempDirs.push(tmp);
      const sm = SessionManager.inMemory();
      sm.appendMessage({ id: 'u1', role: 'user', content: 'Inspect foo.ts', timestamp: Date.now() });
      sm.appendMessage({
        id: 'a1',
        role: 'assistant',
        content: 'Reading foo.ts',
        toolCalls: [{ id: 'call_abc123', function: { name: 'read_file', arguments: { path: 'foo.ts' } } }],
        timestamp: Date.now(),
      });
      sm.appendToolResult('call_abc123', 'export const x = 42;');

      const capturedRequests: ProviderRequest[] = [];
      const mockProvider = {
        id: 'anthropic' as const,
        name: 'Anthropic',
        configure: () => {},
        isConfigured: () => true,
        listModels: async () => [],
        async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
          capturedRequests.push(req);
          yield { type: 'text', text: '<promise>DONE</promise>' };
          yield { type: 'done', doneReason: 'stop', usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } };
        },
      };

      const providerRegistry = new ProviderRegistry();
      (providerRegistry as unknown as { providers: Map<string, unknown> }).providers.set('anthropic', mockProvider);
      const mythosDefaults = createDefaultProviderSettings();
      providerRegistry.updateSettings({
        ...mythosDefaults,
        defaultProvider: 'anthropic',
        defaultModel: 'claude-test',
        providers: {
          ...mythosDefaults.providers,
          ollama: { ...mythosDefaults.providers.ollama, enabled: false },
          anthropic: { ...mythosDefaults.providers.anthropic, enabled: true, apiKey: 'sk-ant-test' },
        },
      });

      const modelManager = new ModelManager(providerRegistry);
      modelManager.assignModelsToAgents();

      const loop = new MythosAgentLoop({
        window: null as unknown as BrowserWindow,
        toolRegistry: new ToolRegistry(),
        sessionManager: sm,
        modelManager,
        providerRegistry,
        skillRegistry: new SkillRegistry(),
        templateRegistry: new PromptTemplateRegistry(),
        cwd: tmp,
        onEvent: () => {},
      });

      await loop.run({
        requestId: 'req-mythos-1',
        agentId: 'build',
        userMessage: 'Summarize what you found',
        mythosLoopCount: 1,
        maxIterOverride: 1,
      });

      // Prelude (reasoning), Recurrence (reasoning), Coda (final acting pass)
      expect(capturedRequests.length).toBeGreaterThanOrEqual(2);
      const reasoningReqs = capturedRequests.slice(0, -1);
      const codaReq = capturedRequests[capturedRequests.length - 1];

      // NEGATIVE: Reasoning passes must NEVER send orphaned role:'tool' messages or toolCalls
      for (const rReq of reasoningReqs) {
        expect(rReq.messages.some((m) => m.role === 'tool')).toBe(false);
        expect(rReq.messages.some((m) => (m.toolCalls?.length ?? 0) > 0)).toBe(false);
        expect(rReq.messages.some((m) => m.role === 'user' && (m.content ?? '').includes('[Tool result (read_file)]'))).toBe(true);
      }

      // POSITIVE: Coda pass preserves exact toolCallId and toolName on role:'tool'
      const codaToolMsg = codaReq.messages.find((m) => m.role === 'tool');
      expect(codaToolMsg).toBeDefined();
      expect(codaToolMsg?.toolCallId).toBe('call_abc123');
      expect(codaToolMsg?.toolName).toBe('read_file');
    });
  });

  // ── 3. PiAgentLoop: /goal enrichment injection (iteration === 1) + destroyed window resilience ──

  describe('PiAgentLoop goal enrichment & destroyed BrowserWindow guard', () => {
    it('POSITIVE & NEGATIVE: injects goalEnrichmentBlock on iteration 1 only and survives destroyed BrowserWindow', async () => {
      const tmp = makeTempDir('vibe-pi-goal-');
      tempDirs.push(tmp);
      const sm = SessionManager.inMemory();
      const capturedSystemPrompts: string[] = [];
      let callCount = 0;

      const mockProvider = {
        id: 'openai' as const,
        name: 'OpenAI',
        configure: () => {},
        isConfigured: () => true,
        listModels: async () => [],
        async *stream(req: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
          callCount++;
          capturedSystemPrompts.push(req.messages.map((m) => m.content ?? '').join('\n'));
          if (callCount === 1) {
            yield {
              type: 'tool_calls',
              toolCalls: [{ id: 'tc-ping-1', name: 'ping_test', arguments: {} }],
            };
          } else {
            yield { type: 'text', text: 'Finished <promise>DONE</promise>' };
          }
          yield { type: 'done', doneReason: 'stop', usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 } };
        },
      };

      const providerRegistry = new ProviderRegistry();
      (providerRegistry as unknown as { providers: Map<string, unknown> }).providers.set('openai', mockProvider);
      const piDefaults = createDefaultProviderSettings();
      providerRegistry.updateSettings({
        ...piDefaults,
        defaultProvider: 'openai',
        defaultModel: 'gpt-test',
        agentModelOverrides: {
          ...piDefaults.agentModelOverrides,
          explore: { provider: 'openai', model: 'gpt-test' },
        },
        providers: {
          ...piDefaults.providers,
          ollama: { ...piDefaults.providers.ollama, enabled: false },
          openai: { ...piDefaults.providers.openai, enabled: true, apiKey: 'sk-test' },
        },
      });
      const modelManager = new ModelManager(providerRegistry);
      modelManager.assignModelsToAgents();

      const toolRegistry = new ToolRegistry();
      toolRegistry.register({
        id: 'ping_test',
        description: 'No-op test ping tool',
        parameters: [],
        execute: async () => ({ success: true, output: 'pong' }),
      });

      // Simulate a destroyed Electron BrowserWindow whose webContents.send would throw
      const destroyedWindow = {
        isDestroyed: () => true,
        webContents: {
          send: () => {
            throw new Error('Object has been destroyed');
          },
        },
      } as unknown as BrowserWindow;

      const loop = new PiAgentLoop({
        window: destroyedWindow,
        toolRegistry,
        sessionManager: sm,
        modelManager,
        providerRegistry,
        skillRegistry: new SkillRegistry(),
        templateRegistry: new PromptTemplateRegistry(),
        cwd: tmp,
      });

      const parsedGoal = parseGoalCommand('/goal Verify end-to-end enrichment');
      expect(parsedGoal.matched && parsedGoal.action === 'start').toBe(true);
      const goalContract = parsedGoal.matched && parsedGoal.action === 'start' ? parsedGoal.contract : undefined;

      // Must NOT throw even though window is destroyed and has no onEvent callback
      await expect(
        loop.run({
          requestId: 'req-pi-goal-1',
          agentId: 'explore',
          userMessage: 'Execute goal',
          maxIterOverride: 3,
          goalContract,
          goalEnrichmentBlock: '<goal_enrichment>UNIQUE_ENRICHMENT_MARKER_991</goal_enrichment>',
        }),
      ).resolves.toBeUndefined();

      expect(capturedSystemPrompts.length).toBeGreaterThanOrEqual(2);
      // POSITIVE: injected on iteration 1
      expect(capturedSystemPrompts[0]).toContain('UNIQUE_ENRICHMENT_MARKER_991');
      // NEGATIVE: NOT re-injected on iteration 2
      expect(capturedSystemPrompts[1]).not.toContain('UNIQUE_ENRICHMENT_MARKER_991');
    });
  });

  // ── 4. SessionManager: SQLite fallback reload non-duplication & O(1) toolCallIdToName ──

  describe('SessionManager SQLite reload & O(1) toolCallIdToName index', () => {
    it('POSITIVE & NEGATIVE: loadPersistedSession does not duplicate SQLite rows and preserves toolName lookup', () => {
      const tmp = makeTempDir('vibe-session-sqlite-');
      tempDirs.push(tmp);
      const dbPath = path.join(tmp, 'sessions.db');
      const sessionsDir = path.join(tmp, 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });

      const db = new SessionDB(dbPath);
      try {
        const sid = 'sess-sqlite-only-1';
        db.createSession(sid, 'build', tmp, 'Test SQLite Session');
        db.addMessage(sid, { role: 'user', content: 'Hello', timestamp: 1000 });
        db.addMessage(sid, { role: 'assistant', content: 'Hi there', timestamp: 2000 });

        // First fallback load (no JSONL file exists)
        const loaded1 = SessionManager.loadPersistedSession(db, sid, sessionsDir);
        expect(loaded1).not.toBeNull();
        expect(loaded1!.getSessionFile()).toBe(path.join(sessionsDir, `${sid}.jsonl`));
        expect(loaded1!.buildSessionContext().messages).toHaveLength(2);

        // NEGATIVE: SQLite must still have exactly 2 rows — NOT 4!
        const dbAfter1 = db.getSession(sid);
        expect(dbAfter1?.messages).toHaveLength(2);

        // Second reload still sees exactly 2 rows
        const loaded2 = SessionManager.loadPersistedSession(db, sid, sessionsDir);
        expect(loaded2!.buildSessionContext().messages).toHaveLength(2);
        expect(db.getSession(sid)?.messages).toHaveLength(2);

        // POSITIVE: Subsequent appends DO persist to SQLite and resolve toolName via O(1) index
        loaded2!.appendMessage({
          id: 'a-tool',
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'tc-fast-1', function: { name: 'grep_files', arguments: {} } }],
          timestamp: 3000,
        });
        loaded2!.appendToolResult('tc-fast-1', 'match line 1');

        const ctx = loaded2!.buildSessionContext();
        const tr = ctx.messages.find((m) => m.role === 'tool');
        expect(tr?.toolName).toBe('grep_files');

        // POSITIVE: First JSONL flush included session_name so title survives JSONL fast-path reload
        const reloadedFromJsonl = SessionManager.loadPersistedSession(db, sid, sessionsDir);
        expect(reloadedFromJsonl?.getSessionName()).toBe('Test SQLite Session');
      } finally {
        db.close();
      }
    });
  });

  // ── 5. MemoryStore: alignment-safe BLOB, recordReference:false, decay expiration ──

  describe('MemoryStore caching, alignment safety, and decay expiration', () => {
    it('POSITIVE & NEGATIVE: avoids inflating referenceCount when recordReference is false, and expires old unpinned memories while keeping pinned ones', async () => {
      const tmp = makeTempDir('vibe-memory-hardening-');
      tempDirs.push(tmp);
      const store = new MemoryStore(tmp);

      const m1 = await store.add({ type: 'project', content: 'Use Vitest for all unit tests', pinned: false });
      const initialRef = store.get(m1.id)?.referenceCount ?? 0;
      const blockNoRef = store.buildContextBlock({ recordReference: false });
      expect(blockNoRef).toContain('Use Vitest for all unit tests');
      expect(store.get(m1.id)?.referenceCount).toBe(initialRef);

      const blockWithRef = store.buildContextBlock({ recordReference: true });
      expect(blockWithRef).toContain('Use Vitest for all unit tests');
      expect(store.get(m1.id)?.referenceCount).toBe(initialRef + 1);

      // Verify decay expiration: old unpinned entry with low score expires, pinned entry survives with floor >= 0.1
      const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
      const unpinnedOld = await store.add({ type: 'project', content: 'Stale ephemeral note', pinned: false });
      const pinnedOld = await store.add({ type: 'instruction', content: 'Permanent rule', pinned: true });

      const internalEntries = (store as unknown as { entries: Array<{ id: string; createdAt: string; relevanceScore: number }> }).entries;
      for (const e of internalEntries) {
        if (e.id === unpinnedOld.id || e.id === pinnedOld.id) {
          e.createdAt = oldIso;
          e.relevanceScore = 0.1;
        }
      }

      store.decayMemories();

      // POSITIVE: unpinned stale entry decayed from 0.1 -> 0 and was expired
      expect(store.get(unpinnedOld.id)).toBeUndefined();
      // NEGATIVE: pinned old entry was NOT expired and retained its 0.1 floor & top priority
      expect(store.get(pinnedOld.id)).toBeDefined();
      expect(store.get(pinnedOld.id)!.relevanceScore).toBeGreaterThanOrEqual(0.1);
      const blockAfterDecay = store.buildContextBlock({ recordReference: false });
      expect(blockAfterDecay.indexOf('Permanent rule')).toBeLessThan(blockAfterDecay.indexOf('Use Vitest'));

      // Verify embedding round-trip works across reloads without Float32Array alignment errors
      const emb = new Float32Array([0.25, 0.5, 0.75, 1.0]);
      const vecNote = await store.add({ type: 'project', content: 'Vectorized note', pinned: false });
      store.update(vecNote.id, { embedding: emb });
      const store2 = new MemoryStore(tmp);
      const reloaded = store2.list().find((e) => e.content === 'Vectorized note');
      expect(reloaded?.embedding).toBeInstanceOf(Float32Array);
      expect(Array.from(reloaded!.embedding!)).toEqual([0.25, 0.5, 0.75, 1.0]);
    });
  });

  // ── 6. SyntheticWiki: zero workspace pollution on read-only workspaces ──

  describe('SyntheticWiki read-only behavior', () => {
    it('NEGATIVE & POSITIVE: does not create .vibe/wiki on read-only checks, but reads back written pages', () => {
      const tmp = makeTempDir('vibe-wiki-clean-');
      tempDirs.push(tmp);
      const wiki = new SyntheticWiki(tmp);

      // NEGATIVE: clean workspace must NOT be polluted by read-only calls
      expect(wiki.listPages()).toEqual([]);
      expect(wiki.buildReadBackBlock('architecture')).toBe('');
      expect(fs.existsSync(path.join(tmp, '.vibe'))).toBe(false);

      // POSITIVE: writing a page creates the wiki and returns it in buildReadBackBlock
      wiki.writePage('architecture', 'Vibe uses Electron main process + React renderer.');
      expect(wiki.listPages()).toEqual(['architecture']);
      const block = wiki.buildReadBackBlock('Electron renderer');
      expect(block).toContain('[[architecture]]');
      expect(block).toContain('Wiki index:');
    });
  });

  // ── 7. prompt-cache-clock: cleanup & bounded map cap ──

  describe('prompt-cache-clock cleanup and bounds', () => {
    it('POSITIVE & NEGATIVE: clears explicitly and bounds total entries when >128 sessions register', () => {
      const base = `test-clock-${Date.now()}`;
      for (let i = 0; i < 140; i++) {
        recordCacheEvent(`${base}-${i}`, { providerId: 'anthropic', model: 'claude-3-5', cacheReadTokens: 10 });
      }
      // Oldest entries (0..11) were evicted by the 128-entry cap
      expect(getCacheWindow(`${base}-0`).status).toBe('unknown');
      // Most recent entry is still warm
      expect(getCacheWindow(`${base}-139`).status).toBe('warm');

      // Explicit clearCacheClock resets to unknown
      clearCacheClock(`${base}-139`);
      expect(getCacheWindow(`${base}-139`).status).toBe('unknown');

      // Clean up test entries
      for (let i = 0; i < 140; i++) clearCacheClock(`${base}-${i}`);
    });
  });

  // ── 8. secret-redactor: cached runtime literals + regex metacharacter safety ──

  describe('secret-redactor cached literal replacement', () => {
    it('POSITIVE & NEGATIVE: redacts longest-first literal secrets containing regex metacharacters and skips short strings', () => {
      const longSecret = 'sec$(test)+[abc]*1234567890_longer';
      const shortPrefix = 'sec$(test)+[abc]*1234';
      setRuntimeSecretValues([shortPrefix, longSecret, 'too-short']);

      const out = redactSecrets(`token=${longSecret} and literal=too-short and dup=${longSecret}`);
      expect(out).not.toContain(longSecret);
      expect(out).toContain('too-short');
      expect(out).toContain('sec$***[REDACTED]');

      // NEGATIVE: disabled redaction leaves text untouched unless force: true
      setSecretRedactionEnabled(false);
      expect(redactSecrets(`raw=${longSecret}`)).toContain(longSecret);
      expect(redactSecrets(`raw=${longSecret}`, { force: true })).not.toContain(longSecret);
    });
  });
});
