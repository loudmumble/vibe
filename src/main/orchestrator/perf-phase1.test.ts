import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import {
  setRuntimeSecretValues,
  setSecretRedactionEnabled,
  StreamDeltaRedactor,
} from './secret-redactor';
import { createDefaultProviderSettings, ProviderRegistry } from './providers/registry';
import { OllamaProvider } from './providers/ollama';
import type { ProviderRequest } from './providers/types';
import { PiAgentLoop } from './pi/pi-agent-loop';
import { SessionManager } from './session-manager';
import { ToolRegistry } from './tool-registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import type { ModelManager } from './model-manager';
import { checkpointManager } from './checkpoint-manager';
import { hooksEngine } from './hooks-engine';
import { resetLifecycleHookSessions } from './harness-middleware';

describe('Phase 1 performance & TTFT fixes', () => {
  beforeEach(() => {
    setSecretRedactionEnabled(true);
    setRuntimeSecretValues([]);
  });

  afterEach(() => {
    setSecretRedactionEnabled(true);
    setRuntimeSecretValues([]);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('StreamDeltaRedactor low-TTFT word-boundary flushing', () => {
    it('emits normal prose immediately on the first word boundary even with a long registered secret', () => {
      // Simulate a 500-char OAuth access token registered in runtime secrets
      setRuntimeSecretValues(['ya29.' + 'X'.repeat(495)]);
      const redactor = new StreamDeltaRedactor();

      const first = redactor.push('Hello ');
      expect(first).toBe('Hello ');

      const second = redactor.push('world! This ');
      expect(second).toBe('world! This ');

      const tail = redactor.flush();
      expect(tail).toBe('');
    });

    it('never leaks secrets split character-by-character or across arbitrary 3-char boundaries', () => {
      const secrets = [
        'sk-ant-api03-abcdefghijklmnopqrstuvwx123456',
        'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
        'my-custom-runtime-token-9876543210',
      ];
      setRuntimeSecretValues([secrets[2]]);

      const payload = [
        'Hello world. ',
        `Anthropic: ${secrets[0]} and `,
        `GitHub: ${secrets[1]}\n`,
        'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sig\n',
        '{"password": "my multi word \\"secret\\" passphrase"} done\n',
        `Custom: ${secrets[2]} end\n`,
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsupersecret\n-----END RSA PRIVATE KEY-----\n',
        'Tail text.',
      ].join('');

      for (const step of [1, 3, 7]) {
        const redactor = new StreamDeltaRedactor();
        let emitted = '';
        for (let i = 0; i < payload.length; i += step) {
          const out = redactor.push(payload.slice(i, i + step));
          for (const s of secrets) expect(out).not.toContain(s);
          expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
          expect(out).not.toContain('passphrase');
          expect(out).not.toContain('MIIEpAIBAAKCAQEAsupersecret');
          emitted += out;
        }
        emitted += redactor.flush();

        for (const s of secrets) expect(emitted).not.toContain(s);
        expect(emitted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
        expect(emitted).not.toContain('passphrase');
        expect(emitted).not.toContain('MIIEpAIBAAKCAQEAsupersecret');
        expect(emitted).toContain('Hello world.');
        expect(emitted).toContain('Tail text.');
      }
    });

    it('flushes non-secret prose containing words like secret or max_tokens without stalling', () => {
      const redactor = new StreamDeltaRedactor();
      let emitted = '';
      emitted += redactor.push('The secret ');
      // Holds " secret " briefly in case ":" or "=" follows
      expect(emitted).toBe('The');
      emitted += redactor.push('to fast streaming is max_tokens=4096 ');
      expect(emitted).toContain('secret to fast streaming is max_tokens=4096 ');
      emitted += redactor.flush();
      expect(emitted).toBe('The secret to fast streaming is max_tokens=4096 ');
    });

    it('still masks whitespace-containing runtime secrets via safe holdback fallback', () => {
      const wsSecret = 'super secret phrase 123456';
      setRuntimeSecretValues([wsSecret]);
      const redactor = new StreamDeltaRedactor();
      const input = 'Prefix ' + wsSecret + ' suffix';
      let emitted = '';
      for (let i = 0; i < input.length; i += 4) {
        emitted += redactor.push(input.slice(i, i + 4));
      }
      emitted += redactor.flush();
      expect(emitted).not.toContain(wsSecret);
      expect(emitted).toContain('[REDACTED]');
    });
  });

  describe('loadProviderSettings in-memory mtime cache', () => {
    it('serves repeated reads from cache, invalidates on external edits/saves, and isolates returned clones', async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-settings-cache-'));
      vi.resetModules();
      vi.doMock('os', async () => ({
        ...(await vi.importActual<typeof import('os')>('os')),
        homedir: () => home,
      }));
      try {
        const mod = await import('./settings-persistence');
        const settings = createDefaultProviderSettings();
        settings.providers.ollama.baseUrl = 'https://cached.test';
        settings.providers.ollama.apiKey = 'secret-cache-key';
        expect(mod.saveProviderSettings(settings)).toBe(true);

        const first = mod.loadProviderSettings();
        expect(first.providers.ollama.apiKey).toBe('secret-cache-key');
        // Mutating the returned object must not corrupt the cached copy
        first.providers.ollama.apiKey = 'mutated';

        const second = mod.loadProviderSettings();
        expect(second.providers.ollama.apiKey).toBe('secret-cache-key');

        // External write with different size/mtime must invalidate cache
        const raw = JSON.parse(fs.readFileSync(mod.PROVIDER_SETTINGS_PATH, 'utf8')) as Record<string, unknown>;
        (raw.providers as Record<string, Record<string, unknown>>).ollama.baseUrl = 'https://updated-external.test';
        fs.writeFileSync(mod.PROVIDER_SETTINGS_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8');
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(mod.PROVIDER_SETTINGS_PATH, future, future);

        const third = mod.loadProviderSettings();
        expect(third.providers.ollama.baseUrl).toBe('https://updated-external.test');

        // Corrupt JSON must fall back cleanly to defaults without caching corrupt state
        fs.writeFileSync(mod.PROVIDER_SETTINGS_PATH, '{broken json', 'utf8');
        const fourth = mod.loadProviderSettings();
        expect(fourth.defaultProvider).toBeDefined();
      } finally {
        vi.doUnmock('os');
        vi.resetModules();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe('OllamaProvider pre-flight caching and 401/403 short-circuit', () => {
    it('skips redundant /api/ps on consecutive requests within TTL for the same resident model when single-GPU safety net is disabled', async () => {
      const provider = new OllamaProvider();
      provider.configure({ id: 'ollama', enabled: true, baseUrl: 'http://127.0.0.1:11434' });
      provider.setSingleGpuParallel(true);

      const calls: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        calls.push(url);
        if (url.endsWith('/api/ps')) {
          return Response.json({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b', context_length: 32768 }] });
        }
        return new Response('{"message":{"content":"ok"},"done":true}\n', { status: 200 });
      });

      const req: ProviderRequest = {
        model: 'qwen3:8b',
        messages: [{ role: 'user', content: 'hi' }],
        contextLength: 32768,
      };
      for await (const _ of provider.stream(req)) { /* drain */ }
      for await (const _ of provider.stream(req)) { /* drain */ }

      expect(calls.filter((u) => u.endsWith('/api/ps'))).toHaveLength(1);
      expect(calls.filter((u) => u.endsWith('/api/chat'))).toHaveLength(2);
    });

    it('short-circuits immediately on HTTP 401 from /api/ps without sending warmup or /api/chat', async () => {
      const provider = new OllamaProvider();
      provider.configure({ id: 'ollama', enabled: true, baseUrl: 'https://auth.test', apiKey: 'bad-key' });

      const calls: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        calls.push(url);
        return new Response('Unauthorized', { status: 401 });
      });

      const chunks = [];
      for await (const c of provider.stream({
        model: 'qwen3:8b',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        chunks.push(c);
      }

      expect(calls).toEqual(['https://auth.test/api/ps']);
      expect(chunks).toEqual([
        expect.objectContaining({ type: 'error', statusCode: 401 }),
      ]);
    });

    it('does not retry permanent HTTP 500 resource-limitation errors', async () => {
      const provider = new OllamaProvider();
      provider.configure({ id: 'ollama', enabled: true, baseUrl: 'http://127.0.0.1:11434' });

      let chatCalls = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/api/ps')) {
          return Response.json({ models: [{ name: 'big:70b', model: 'big:70b', context_length: 32768 }] });
        }
        chatCalls++;
        return new Response('model failed to load: out of memory', { status: 500 });
      });

      const chunks = [];
      for await (const c of provider.stream({
        model: 'big:70b',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        chunks.push(c);
      }

      expect(chatCalls).toBe(1);
      expect(chunks.some((c) => c.type === 'error')).toBe(true);
    });
  });

  describe('ProviderRegistry key rotation retains cachedModels', () => {
    it('keeps cachedModels populated during transient key rotation when no discovery is pending', async () => {
      const settings = createDefaultProviderSettings();
      Object.assign(settings.providers.ollama, { apiKey: 'primary', apiKeys: ['backup'] });
      const registry = new ProviderRegistry(settings);
      const provider = registry.getProvider('ollama')!;
      const catalog = [{ id: 'qwen3:8b', name: 'qwen3:8b', provider: 'ollama' as const, contextLength: 32768 }];
      const listSpy = vi.spyOn(provider, 'listModels').mockResolvedValue(catalog as never);

      await registry.refreshProviderModels('ollama');
      expect(registry.getProviderModels('ollama')).toHaveLength(1);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Rotating key right after a fresh refresh must NOT wipe cachedModels or fire a redundant discovery storm
      registry.selectProviderKey(provider, 1, { ...settings.providers.ollama, apiKey: 'backup' });
      expect(registry.getProviderModels('ollama')).toHaveLength(1);
      expect(listSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('PiAgentLoop lazy pre-mutation auto-checkpoint', () => {
    it('skips git checkpoint on pure Q&A turns and creates it lazily before the first mutating tool', async () => {
      resetLifecycleHookSessions();
      vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});
      const cpSpy = vi.spyOn(checkpointManager, 'createCheckpoint').mockResolvedValue({
        id: 'cp-1',
        cwd: '/tmp/vibe-lazy-cp',
        treeHash: 'a'.repeat(40),
        turnIndex: 0,
        label: 'Before: edit',
        createdAt: Date.now(),
      });

      const callOrder: string[] = [];
      cpSpy.mockImplementation(async () => {
        callOrder.push('checkpoint');
        return {
          id: 'cp-1',
          cwd: '/tmp/vibe-lazy-cp',
          treeHash: 'a'.repeat(40),
          turnIndex: 0,
          label: 'Before: edit',
          createdAt: Date.now(),
        };
      });

      const makeLoop = (chunksPerCall: Array<Array<Record<string, unknown>>>) => {
        let idx = 0;
        const provider = {
          id: 'anthropic' as const,
          displayName: 'Mock',
          isConfigured: () => true,
          configure: () => {},
          dispose: () => {},
          listModels: async () => [],
          formatToolsForProvider: (t: unknown) => t,
          async *stream() {
            callOrder.push(`stream-${idx}`);
            const chunks = chunksPerCall[idx++] ?? [{ type: 'text', text: 'done <promise>DONE</promise>' }, { type: 'done', doneReason: 'stop' }];
            for (const c of chunks) yield c as never;
          },
        };
        const toolRegistry = new ToolRegistry();
        toolRegistry.register({
          id: 'edit_file',
          description: 'edit',
          parameters: [{ name: 'path', type: 'string', description: 'p', required: true }],
          execute: async () => {
            callOrder.push('edit_file');
            return { success: true, output: 'ok' };
          },
        });
        const win = { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow;
        const settings = { retryEnabled: false, autoApprove: true };
        const providerRegistry = {
          getProvider: () => provider,
          getSettings: () => settings,
        } as unknown as ProviderRegistry;
        const modelManager = {
          getAssignment: () => ({ agentId: 'build', provider: 'anthropic', modelName: 'claude-sonnet-4-5' }),
          getModel: () => ({ name: 'claude-sonnet-4-5', provider: 'anthropic', contextLength: 32768 }),
          detectPhase: () => 'implement',
          getPhaseModel: () => null,
        } as unknown as ModelManager;

        return new PiAgentLoop({
          window: win,
          toolRegistry,
          sessionManager: SessionManager.inMemory(),
          modelManager,
          providerRegistry,
          skillRegistry: new SkillRegistry(),
          templateRegistry: new PromptTemplateRegistry(),
          cwd: '/tmp/vibe-lazy-cp',
          onEvent: () => {},
        });
      };

      // 1. Pure Q&A turn — zero checkpoints created
      const qaLoop = makeLoop([[{ type: 'text', text: 'Just an answer.' }, { type: 'done', doneReason: 'stop' }]]);
      await qaLoop.run({ requestId: 'qa-1', agentId: 'build', userMessage: 'What is 2+2?' });
      expect(cpSpy).not.toHaveBeenCalled();

      // 2. Mutating turn — stream-0 starts BEFORE checkpoint, checkpoint runs BEFORE edit_file
      callOrder.length = 0;
      const editLoop = makeLoop([
        [
          { type: 'tool_calls', toolCalls: [{ id: 'tc-1', name: 'edit_file', arguments: { path: 'a.ts' } }] },
          { type: 'done', doneReason: 'tool_calls' },
        ],
        [{ type: 'text', text: 'Edited!' }, { type: 'done', doneReason: 'stop' }],
      ]);
      await editLoop.run({
        requestId: 'edit-1',
        agentId: 'build',
        userMessage: 'Edit a.ts',
        autoApprove: true,
        approvalMode: 'autoApproveAll',
      });
      expect(cpSpy).toHaveBeenCalledTimes(1);
      expect(callOrder.indexOf('stream-0')).toBeLessThan(callOrder.indexOf('checkpoint'));
      expect(callOrder.indexOf('checkpoint')).toBeLessThan(callOrder.indexOf('edit_file'));
    });
  });
});
