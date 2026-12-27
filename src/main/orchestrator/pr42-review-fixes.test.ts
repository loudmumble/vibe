import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HooksEngine } from './hooks-engine';
import { PermissionStore } from './permission-store';
import { StreamDeltaRedactor, setSecretRedactionEnabled } from './secret-redactor';
import { SessionManager } from './session-manager';
import {
  clearProjectLanguageServiceCache,
  findReferencesTool,
  runQuickFileDiagnostics,
} from './tools/code-intelligence';
import { EmbeddingService } from './embedding-service';
import { CheckpointManager } from './checkpoint-manager';
import { ProviderRegistry, createDefaultProviderSettings } from './providers/registry';
import { OllamaProvider } from './providers/ollama';
import type { ProviderModelInfo } from './providers/types';
import { FileStateTracker } from './tools/file-state-tracker';
import {
  getSandboxConfig,
  setSandboxConfig,
  invalidateSandboxConfigCache,
} from '../sandbox/sandbox-config';
import type { ToolContext } from './tool-registry';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeToolCtx(cwd: string): ToolContext {
  return {
    cwd,
    sessionId: 'pr42-review-sess',
    messageId: 'pr42-review-msg',
    agentId: 'build',
    abort: new AbortController().signal,
  };
}

describe('PR #42 code-review regression tests', () => {
  const tmpDirs: string[] = [];
  const homeEnvKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const originalHome = process.env[homeEnvKey];

  beforeEach(() => {
    setSecretRedactionEnabled(true);
    clearProjectLanguageServiceCache();
    invalidateSandboxConfigCache();
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env[homeEnvKey];
    } else {
      process.env[homeEnvKey] = originalHome;
    }
    vi.restoreAllMocks();
    clearProjectLanguageServiceCache();
    invalidateSandboxConfigCache();
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('HooksEngine symlink target invalidation', () => {
    it('invalidates cached user hooks and workspace hooks SHA-256 when a symlink target is edited or deleted', async () => {
      const root = makeTmpDir('vibe-hooks-sym-');
      tmpDirs.push(root);
      const userDir = path.join(root, 'user');
      const wsDir = path.join(root, 'ws');
      fs.mkdirSync(userDir, { mode: 0o700, recursive: true });
      fs.mkdirSync(path.join(wsDir, '.vibe'), { mode: 0o700, recursive: true });

      const userTarget = path.join(userDir, 'hooks-real.json');
      const userLink = path.join(userDir, 'hooks.json');
      fs.writeFileSync(
        userTarget,
        JSON.stringify({ hooks: [{ id: 'u-v1', event: 'PreToolUse', command: 'echo v1' }] }),
        { mode: 0o600 },
      );
      fs.symlinkSync(userTarget, userLink);

      const wsTarget = path.join(wsDir, '.vibe', 'ws-real.json');
      const wsLink = path.join(wsDir, '.vibe', 'hooks.json');
      fs.writeFileSync(
        wsTarget,
        JSON.stringify({ hooks: [{ id: 'ws-v1', event: 'PreToolUse', command: 'echo ws-v1' }] }),
        { mode: 0o600 },
      );
      fs.symlinkSync(wsTarget, wsLink);

      const store = new PermissionStore(path.join(root, 'perms.json'));
      const seenCommands: string[] = [];
      const engine = new HooksEngine({
        userHooksPath: userLink,
        permissionStore: store,
        commandRunner: async (cmd) => {
          seenCommands.push(cmd);
          return { exitCode: 0, stdout: '{}', stderr: '' };
        },
      });

      // Initial load picks up v1 from user symlink target
      await engine.runHooks('PreToolUse', { toolName: 'bash', cwd: wsDir });
      expect(seenCommands).toEqual(['echo v1']);

      const wsInspect1 = engine.inspectHooks(wsDir);
      expect(wsInspect1.workspaceHooksPresent).toBe(true);
      const sha1 = wsInspect1.workspaceHooksSha256;
      expect(sha1).toBeTruthy();

      // Edit symlink targets in place (symlink lstat metadata is unchanged!)
      fs.writeFileSync(
        userTarget,
        JSON.stringify({ hooks: [{ id: 'u-v2', event: 'PreToolUse', command: 'echo v2-updated' }] }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        wsTarget,
        JSON.stringify({ hooks: [{ id: 'ws-v2', event: 'PreToolUse', command: 'echo ws-v2-updated' }] }),
        { mode: 0o600 },
      );

      await engine.runHooks('PreToolUse', { toolName: 'bash', cwd: wsDir });
      expect(seenCommands).toEqual(['echo v1', 'echo v2-updated']);

      const wsInspect2 = engine.inspectHooks(wsDir);
      expect(wsInspect2.workspaceHooksPresent).toBe(true);
      expect(wsInspect2.workspaceHooksSha256).not.toBe(sha1);

      // Delete workspace symlink target -> dangling symlink must invalidate cached workspace hooks
      fs.unlinkSync(wsTarget);
      const wsInspect3 = engine.inspectHooks(wsDir);
      expect(wsInspect3.workspaceHooksPresent).toBe(false);
    });
  });

  describe('sandbox-config symlink target invalidation & transient read failure recovery', () => {
    it('invalidates cache when symlink target changes and does not cache defaults on transient read failure', () => {
      const fakeHome = makeTmpDir('vibe-sbx-cfg-');
      tmpDirs.push(fakeHome);
      const vibeDir = path.join(fakeHome, '.vibe');
      fs.mkdirSync(vibeDir, { mode: 0o700, recursive: true });
      process.env[homeEnvKey] = fakeHome;

      const targetPath = path.join(vibeDir, 'sandbox-real.json');
      const linkPath = path.join(vibeDir, 'sandbox.json');
      fs.writeFileSync(
        targetPath,
        JSON.stringify({ backend: 'bwrap', allowNetworkInAgent: false, containerImage: 'ubuntu:24.04' }),
        { mode: 0o600 },
      );
      fs.symlinkSync(targetPath, linkPath);

      expect(getSandboxConfig()).toMatchObject({ backend: 'bwrap', allowNetworkInAgent: false });

      // In-place edit of symlink target must invalidate cache
      fs.writeFileSync(
        targetPath,
        JSON.stringify({ backend: 'docker', allowNetworkInAgent: true, containerImage: 'alpine:3.20' }),
        { mode: 0o600 },
      );
      expect(getSandboxConfig()).toMatchObject({
        backend: 'docker',
        allowNetworkInAgent: true,
        containerImage: 'alpine:3.20',
      });

      // Simulate transient unreadable file (0o000 -> fails readFileSync, returns defaults),
      // then restore readability (0o600): saved policy must be restored.
      // Only run where POSIX permissions actually block reads (non-Windows, non-root).
      if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
        invalidateSandboxConfigCache();
        fs.chmodSync(targetPath, 0o000);
        try {
          expect(getSandboxConfig().backend).toBe('auto');
        } finally {
          fs.chmodSync(targetPath, 0o600);
        }
        expect(getSandboxConfig()).toMatchObject({
          backend: 'docker',
          allowNetworkInAgent: true,
          containerImage: 'alpine:3.20',
        });
      }
    });
  });

  describe('StreamDeltaRedactor X-Authorization and long open quoted assignments', () => {
    it('redacts X-Authorization headers split across chunks', () => {
      const redactor = new StreamDeltaRedactor();
      const out1 = redactor.push('Header: X-Authorization: ');
      const out2 = redactor.push('Bearer ');
      const out3 = redactor.push('my_super_secret_token_9876543210\n');
      const out4 = redactor.flush();
      const combined = out1 + out2 + out3 + out4;
      expect(combined).not.toContain('my_super_secret_token_9876543210');
      expect(combined).toContain('X-Authorization: Bearer ***[REDACTED]');
    });

    it('holds open quoted secret assignments beyond 512 chars until closing quote while still emitting ordinary prose immediately', () => {
      const redactor = new StreamDeltaRedactor();
      // Ordinary prose flushes immediately at whitespace
      expect(redactor.push('Hello world ')).toBe('Hello world ');

      const longBody = 'word '.repeat(130) + 'FINAL_SECRET_TAIL';
      expect(longBody.length).toBeGreaterThan(600);

      let emitted = '';
      emitted += redactor.push('api_key="');
      // Stream in 40-char chunks so buffer crosses 512 chars while quote is still open
      for (let i = 0; i < longBody.length; i += 40) {
        const piece = redactor.push(longBody.slice(i, i + 40));
        expect(piece).toBe('');
        emitted += piece;
      }
      emitted += redactor.push('" done ');
      emitted += redactor.flush();

      expect(emitted).not.toContain('FINAL_SECRET_TAIL');
      expect(emitted).toContain('api_key="***[REDACTED]"');
      expect(emitted).toContain('done ');
    });
  });

  describe('SessionManager.newSession() contextCache invalidation', () => {
    it('does not reuse cached context or tokenUsage from a previous session after newSession()', () => {
      const sm = SessionManager.inMemory();
      sm.appendMessage({
        id: 'm1',
        role: 'user',
        content: 'Previous session message with lots of words to inflate token count',
        timestamp: Date.now(),
      });
      const beforeCtx = sm.buildSessionContext();
      const beforeTokens = sm.getTokenUsage();
      expect(beforeCtx.messages).toHaveLength(1);
      expect(beforeTokens).toBeGreaterThan(0);

      sm.newSession();
      expect(sm.buildSessionContext().messages).toHaveLength(0);
      expect(sm.getTokenUsage()).toBe(0);

      // Even after adding 1 entry (same entry count & deterministic entry ID '00000001'), must not collide
      sm.appendMessage({
        id: 'm2',
        role: 'user',
        content: 'hi',
        timestamp: Date.now(),
      });
      const afterCtx = sm.buildSessionContext();
      expect(afterCtx.messages).toHaveLength(1);
      expect(afterCtx.messages[0].content).toBe('hi');
      expect(sm.getTokenUsage()).toBeLessThan(beforeTokens);
    });
  });

  describe('code-intelligence root-file refresh and inherited tsconfig invalidation', () => {
    it('discovers newly added and removed project files on cached service reuse', async () => {
      const dir = makeTmpDir('vibe-ci-roots-');
      tmpDirs.push(dir);
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true } }),
      );
      fs.writeFileSync(path.join(dir, 'a.ts'), 'export function alphaNeedle(): number { return 1; }\n');

      // Warm the LanguageService cache
      const r1 = await findReferencesTool.execute(
        { file: 'a.ts', symbol: 'alphaNeedle' },
        makeToolCtx(dir),
      );
      expect(r1.success).toBe(true);
      expect(r1.output).toContain('a.ts');
      expect(r1.output).not.toContain('b.ts');

      // Add a brand-new project file referencing alphaNeedle after cache is warm
      const bPath = path.join(dir, 'b.ts');
      fs.writeFileSync(bPath, 'import { alphaNeedle } from "./a";\nexport const val = alphaNeedle();\n');

      const r2 = await findReferencesTool.execute(
        { file: 'a.ts', symbol: 'alphaNeedle' },
        makeToolCtx(dir),
      );
      expect(r2.success).toBe(true);
      expect(r2.output).toContain('b.ts');

      // Remove b.ts -> should no longer appear in find_references
      fs.unlinkSync(bPath);
      const r3 = await findReferencesTool.execute(
        { file: 'a.ts', symbol: 'alphaNeedle' },
        makeToolCtx(dir),
      );
      expect(r3.success).toBe(true);
      expect(r3.output).not.toContain('b.ts');
    });

    it('invalidates cached LanguageService when an inherited tsconfig changes', () => {
      const dir = makeTmpDir('vibe-ci-extends-');
      tmpDirs.push(dir);
      const baseCfg = path.join(dir, 'tsconfig.base.json');
      const childCfg = path.join(dir, 'tsconfig.json');
      const srcFile = path.join(dir, 'check.ts');

      fs.writeFileSync(baseCfg, JSON.stringify({ compilerOptions: { strictNullChecks: false } }));
      fs.writeFileSync(childCfg, JSON.stringify({ extends: './tsconfig.base.json' }));
      fs.writeFileSync(srcFile, 'export const x: string = null;\n');

      // With strictNullChecks: false -> clean (null)
      const d1 = runQuickFileDiagnostics(srcFile, dir);
      expect(d1).toBeNull();

      // Update base config ONLY (child tsconfig.json mtime is untouched!)
      fs.writeFileSync(baseCfg, JSON.stringify({ compilerOptions: { strictNullChecks: true, noImplicitAny: true } }));

      const d2 = runQuickFileDiagnostics(srcFile, dir);
      expect(d2).not.toBeNull();
      expect(d2).toContain('TS2322');
    });
  });

  describe('EmbeddingService retries incomplete files with unchanged mtime', () => {
    it('retries files whose chunks partially failed even when mtime is unchanged, while reusing fully indexed files', async () => {
      const dir = makeTmpDir('vibe-embed-retry-');
      tmpDirs.push(dir);
      fs.writeFileSync(path.join(dir, 'good.ts'), 'export const good = 1;\n', 'utf-8');
      const longLines = Array.from({ length: 40 }, (_, i) => `export const line_${i} = "payload_${i}_data";`).join('\n');
      fs.writeFileSync(path.join(dir, 'partial.ts'), longLines, 'utf-8');

      let failSecondChunk = true;
      let goodEmbedCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/tags')) throw new Error('ECONNREFUSED');
        if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
        if (url.endsWith('/embedding')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
          const text = body.content ?? '';
          if (text.includes('export const good')) {
            goodEmbedCalls++;
          }
          if (failSecondChunk && text.includes('line_30')) {
            return new Response('temporary failure', { status: 500 });
          }
          return new Response(JSON.stringify({ embedding: [1, 0, 0] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      });

      const svc = new EmbeddingService({
        baseUrl: 'http://127.0.0.1:19993',
        llamacppUrl: 'http://127.0.0.1:19994',
        chunkSize: 400,
        chunkOverlap: 50,
      });

      const firstCount = await svc.indexDirectory(dir);
      expect(goodEmbedCalls).toBe(1);

      // Recovery: without modifying mtime of either file, re-indexing must retry partial.ts but reuse good.ts
      failSecondChunk = false;
      const secondCount = await svc.indexDirectory(dir);
      expect(secondCount).toBeGreaterThan(firstCount);
      expect(goodEmbedCalls).toBe(1);
    });
  });

  describe('ProviderRegistry empty catalog rediscovery after key rotation', () => {
    it('immediately refreshes when cached catalog is empty after key rotation, but throttles populated catalogs', async () => {
      const settings = createDefaultProviderSettings();
      settings.providers.openai = { ...settings.providers.openai, id: 'openai', enabled: true, apiKey: 'key-bad' };
      const reg = new ProviderRegistry(settings);
      const openai = reg.getProvider('openai')!;
      let listCalls = 0;
      let modelsToReturn: ProviderModelInfo[] = [];

      vi.spyOn(openai, 'listModels').mockImplementation(async () => {
        listCalls++;
        return modelsToReturn;
      });

      // Initial discovery returns empty catalog (e.g. bad key)
      const initial = await reg.refreshProviderModels('openai');
      expect(initial).toEqual([]);
      expect(listCalls).toBe(1);

      // Rotate to a valid key within 60s -> empty catalog MUST trigger immediate refresh
      modelsToReturn = [
        {
          id: 'gpt-4o',
          displayName: 'GPT-4o',
          provider: 'openai',
          supportsTools: true,
          supportsThinking: false,
          contextLength: 128000,
          family: 'gpt-4o',
          isFree: false,
          metadata: {},
        },
      ];
      reg.selectProviderKey(openai, 1, { id: 'openai', enabled: true, apiKey: 'key-good' });
      await new Promise((r) => setTimeout(r, 20));
      expect(listCalls).toBe(2);

      // Rotate again within 60s now that catalog is populated -> should be suppressed
      reg.selectProviderKey(openai, 2, { id: 'openai', enabled: true, apiKey: 'key-good-2' });
      await new Promise((r) => setTimeout(r, 20));
      expect(listCalls).toBe(2);
    });
  });

  describe('CheckpointManager repo-root cache only caches confirmed repos', () => {
    it('does not cache fallback non-repo paths and discovers newly initialized git repos', () => {
      const dir = makeTmpDir('vibe-cp-repo-');
      tmpDirs.push(dir);
      const subDir = path.join(dir, 'nested');
      fs.mkdirSync(subDir, { recursive: true });
      const persistDir = path.join(dir, 'cp-store');

      const mgr = new CheckpointManager(persistDir);
      expect(mgr.listCheckpoints(subDir)).toEqual([]);

      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
      const resolved = (mgr as unknown as { resolveRepoRootCached: (c: string) => string }).resolveRepoRootCached(subDir);
      expect(resolved).toBe(fs.realpathSync(dir));
    });
  });

  describe('OllamaProvider single-GPU safety net revalidates /api/ps', () => {
    it('does not bypass /api/ps via cachedResident when single-GPU safety net is active', async () => {
      const prov = new OllamaProvider();
      prov.configure({ id: 'ollama', enabled: true, baseUrl: 'http://127.0.0.1:19995' });
      (prov as unknown as {
        _psResidentCache: { baseUrl: string; model: string; numCtx: number; at: number } | null;
      })._psResidentCache = {
        baseUrl: 'http://127.0.0.1:19995',
        model: 'model-a:latest',
        numCtx: 32768,
        at: Date.now(),
      };

      let psCalls = 0;
      let chatBodyModel = '';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/ps')) {
          psCalls++;
          return new Response(JSON.stringify({ models: [{ name: 'model-b:latest', model: 'model-b:latest' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/chat')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
          chatBodyModel = parsed.model ?? '';
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true }) + '\n'),
              );
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      });

      const chunks: unknown[] = [];
      for await (const c of prov.stream({
        model: 'model-a:latest',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        chunks.push(c);
      }

      expect(psCalls).toBe(1);
      expect(chatBodyModel).toBe('model-b:latest');
    });
  });

  describe('Round-2 review regression tests', () => {
    it('HooksEngine invalidates cached trust and rejection when a symlink target parent dir permissions change', async () => {
      if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
        return;
      }
      const root = makeTmpDir('vibe-hooks-parent-');
      tmpDirs.push(root);
      const userDir = path.join(root, 'user');
      const nestedDir = path.join(userDir, 'nested');
      fs.mkdirSync(nestedDir, { mode: 0o700, recursive: true });
      fs.chmodSync(userDir, 0o700);
      fs.chmodSync(nestedDir, 0o700);

      const target = path.join(nestedDir, 'real-hooks.json');
      const link = path.join(userDir, 'hooks.json');
      fs.writeFileSync(
        target,
        JSON.stringify({ hooks: [{ id: 'p1', event: 'PreToolUse', command: 'echo ok' }] }),
        { mode: 0o600 },
      );
      fs.symlinkSync(target, link);

      const store = new PermissionStore(path.join(root, 'perms.json'));
      const engine = new HooksEngine({ userHooksPath: link, permissionStore: store });

      expect(engine.inspectHooks(root).userHooksTrusted).toBe(true);
      expect(engine.hasActiveToolHooks(root)).toBe(true);

      // Make nested parent world-writable -> must invalidate cached trust
      fs.chmodSync(nestedDir, 0o777);
      try {
        expect(engine.inspectHooks(root).userHooksTrusted).toBe(false);
        expect(engine.hasActiveToolHooks(root)).toBe(false);
      } finally {
        fs.chmodSync(nestedDir, 0o700);
      }

      // Repair nested parent permissions -> must invalidate cached rejection
      expect(engine.inspectHooks(root).userHooksTrusted).toBe(true);
    });

    it('FileStateTracker requires a fresh read after session eviction while preserving first-write for untracked sessions', () => {
      const dir = makeTmpDir('vibe-fst-evict-');
      tmpDirs.push(dir);
      const existingFile = path.join(dir, 'app.ts');
      const newFile = path.join(dir, 'brand-new.ts');
      fs.writeFileSync(existingFile, 'export const a = 1;\n', 'utf-8');

      const tracker = new FileStateTracker();
      tracker.recordFileState('sess-0', existingFile);
      expect(tracker.checkFileStaleness('sess-0', existingFile).stale).toBe(false);

      // Evict sess-0 by inserting 64 newer sessions
      for (let i = 1; i <= 64; i++) {
        tracker.recordFileState(`sess-${i}`, existingFile);
      }

      // Evicted session must require a fresh read before editing existingFile
      expect(tracker.checkFileStaleness('sess-0', existingFile).stale).toBe(true);
      // Brand-new non-existent file creation is still allowed
      expect(tracker.checkFileStaleness('sess-0', newFile).stale).toBe(false);
      // After a fresh read, existingFile is no longer stale
      tracker.recordFileState('sess-0', existingFile);
      expect(tracker.checkFileStaleness('sess-0', existingFile).stale).toBe(false);

      // Never-tracked session preserves first-write behavior
      expect(tracker.checkFileStaleness('never-tracked', existingFile).stale).toBe(false);
    });

    it('CheckpointManager resolves updated repo root when symlinked cwd changes target', () => {
      const root = makeTmpDir('vibe-cp-symcwd-');
      tmpDirs.push(root);
      const repoA = path.join(root, 'repo-a');
      const repoB = path.join(root, 'repo-b');
      fs.mkdirSync(repoA, { recursive: true });
      fs.mkdirSync(repoB, { recursive: true });
      execFileSync('git', ['init'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['init'], { cwd: repoB, stdio: 'ignore' });

      const linkCwd = path.join(root, 'active-link');
      fs.symlinkSync(repoA, linkCwd);

      const mgr = new CheckpointManager(path.join(root, 'cp-store'));
      const resolve = (c: string) =>
        (mgr as unknown as { resolveRepoRootCached: (p: string) => string }).resolveRepoRootCached(c);

      expect(resolve(linkCwd)).toBe(fs.realpathSync(repoA));

      // Repoint symlink to repoB -> must resolve repoB, not stale repoA
      fs.unlinkSync(linkCwd);
      fs.symlinkSync(repoB, linkCwd);
      expect(resolve(linkCwd)).toBe(fs.realpathSync(repoB));
    });

    it('code-intelligence tracks package.json tsconfig extends and extensionless missing extends targets', () => {
      const dir = makeTmpDir('vibe-ci-pkg-ext-');
      tmpDirs.push(dir);
      const pkgDir = path.join(dir, 'node_modules', 'my-ts-preset');
      fs.mkdirSync(pkgDir, { recursive: true });
      const looseCfg = path.join(pkgDir, 'loose.json');
      const strictCfg = path.join(pkgDir, 'strict.json');
      const pkgJson = path.join(pkgDir, 'package.json');
      fs.writeFileSync(looseCfg, JSON.stringify({ compilerOptions: { strictNullChecks: false } }));
      fs.writeFileSync(strictCfg, JSON.stringify({ compilerOptions: { strictNullChecks: true } }));
      fs.writeFileSync(pkgJson, JSON.stringify({ name: 'my-ts-preset', tsconfig: './loose.json' }));

      const childCfg = path.join(dir, 'tsconfig.json');
      fs.writeFileSync(childCfg, JSON.stringify({ extends: 'my-ts-preset' }));
      const srcFile = path.join(dir, 'index.ts');
      fs.writeFileSync(srcFile, 'export const v: string = null;\n');

      // Resolves loose.json via package.json "tsconfig" -> clean
      expect(runQuickFileDiagnostics(srcFile, dir)).toBeNull();

      // Update package.json "tsconfig" field to ./strict.json -> must invalidate cache and report TS2322
      fs.writeFileSync(pkgJson, JSON.stringify({ name: 'my-ts-preset', tsconfig: './strict.json' }));
      const diag = runQuickFileDiagnostics(srcFile, dir);
      expect(diag).not.toBeNull();
      expect(diag).toContain('TS2322');

      // Extensionless missing relative extends: creating ./missing-base.json must invalidate cache
      clearProjectLanguageServiceCache();
      const dir2 = makeTmpDir('vibe-ci-missing-ext-');
      tmpDirs.push(dir2);
      const src2 = path.join(dir2, 'a.ts');
      fs.writeFileSync(path.join(dir2, 'tsconfig.json'), JSON.stringify({ extends: './missing-base' }));
      fs.writeFileSync(src2, 'export const s: string = null;\n');
      expect(runQuickFileDiagnostics(src2, dir2)).toBeNull();

      fs.writeFileSync(path.join(dir2, 'missing-base.json'), JSON.stringify({ compilerOptions: { strictNullChecks: true } }));
      const diag2 = runQuickFileDiagnostics(src2, dir2);
      expect(diag2).not.toBeNull();
      expect(diag2).toContain('TS2322');
    });

    it('setSandboxConfig invalidates cache so concurrent external edits are picked up on next read', () => {
      const fakeHome = makeTmpDir('vibe-sbx-inval-');
      tmpDirs.push(fakeHome);
      process.env[homeEnvKey] = fakeHome;

      setSandboxConfig({ backend: 'bwrap', allowNetworkInAgent: true });
      const cfgPath = path.join(fakeHome, '.vibe', 'sandbox.json');
      // External editor replaces file immediately after setSandboxConfig
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ backend: 'docker', allowNetworkInAgent: false, containerImage: 'ubuntu:24.04' }),
        { mode: 0o600 },
      );

      expect(getSandboxConfig()).toMatchObject({
        backend: 'docker',
        allowNetworkInAgent: false,
      });
    });

    it('StreamDeltaRedactor holds long padded Authorization headers and drainSafeProse emits prose while retaining open secrets', () => {
      // 1. Long padded Authorization header (>512 chars of spaces) stays buffered and redacted
      const longAuthRedactor = new StreamDeltaRedactor();
      const pad = ' '.repeat(600);
      expect(longAuthRedactor.push(`Authorization:${pad}Bearer `)).toBe('');
      const finalOut = longAuthRedactor.push('super_secret_token_xyz123\n') + longAuthRedactor.flush();
      expect(finalOut).not.toContain('super_secret_token_xyz123');
      expect(finalOut).toContain('***[REDACTED]');

      // 2. drainSafeProse drains held trailing prose without losing open secret context
      const proseRedactor = new StreamDeltaRedactor();
      const p1 = proseRedactor.push('Checking the file now.');
      const drained = proseRedactor.drainSafeProse();
      expect(p1 + drained).toBe('Checking the file now.');

      const secretRedactor = new StreamDeltaRedactor();
      const beforeTool = secretRedactor.push('Header: Authorization: Bearer ');
      expect(beforeTool).toBe('Header:');
      expect(secretRedactor.drainSafeProse()).toBe('');
      const afterTool = secretRedactor.push('split_across_tool_secret_999\n') + secretRedactor.flush();
      expect(beforeTool + afterTool).not.toContain('split_across_tool_secret_999');
      expect(beforeTool + afterTool).toContain('Header: Authorization: Bearer ***[REDACTED]');
    });

    it('code-intelligence resolves bare node_modules/<name>.json config files and invalidates on edits', () => {
      const dir = makeTmpDir('vibe-ci-bare-nm-');
      tmpDirs.push(dir);
      const nmDir = path.join(dir, 'node_modules');
      fs.mkdirSync(nmDir, { recursive: true });
      const sharedCfg = path.join(nmDir, 'shared-config.json');
      fs.writeFileSync(sharedCfg, JSON.stringify({ compilerOptions: { strictNullChecks: false } }));
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ extends: 'shared-config' }));
      const srcFile = path.join(dir, 'index.ts');
      fs.writeFileSync(srcFile, 'export const v: string = null;\n');

      expect(runQuickFileDiagnostics(srcFile, dir)).toBeNull();

      fs.writeFileSync(sharedCfg, JSON.stringify({ compilerOptions: { strictNullChecks: true } }));
      const diag = runQuickFileDiagnostics(srcFile, dir);
      expect(diag).not.toBeNull();
      expect(diag).toContain('TS2322');
    });
  });
});


