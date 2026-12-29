import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  LocalEndpointsProvider,
  decodeLocalEndpointModel,
  encodeLocalEndpointModel,
  mergeLocalEndpointsForSave,
  normalizeEndpointHostPort,
  resolveLocalEndpointKey,
  sanitizeLocalEndpoints,
} from './local-endpoints';
import { providerEndpointError } from './endpoint-validation';
import { createDefaultProviderSettings, ProviderRegistry } from './registry';
import { prepareProviderSettings, sealSecret, isSealed } from '../settings-persistence';
import { ModelManager } from '../model-manager';
import type { LocalEndpointConfig, ProviderConfig, ProviderSettings } from './types';

describe('LocalEndpointsProvider & Multi-Device Local Endpoints', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('model ID encoding and decoding', () => {
    it('round-trips standard and slash-containing model IDs', () => {
      const encoded = encodeLocalEndpointModel('mac-studio', 'qwen3.5:35b');
      expect(encoded).toBe('ep:mac-studio/qwen3.5:35b');
      expect(decodeLocalEndpointModel(encoded)).toEqual({
        endpointId: 'mac-studio',
        modelId: 'qwen3.5:35b',
      });

      const withSlash = encodeLocalEndpointModel('gpu_rig-2', 'org/model-name:q8_0');
      expect(decodeLocalEndpointModel(withSlash)).toEqual({
        endpointId: 'gpu_rig-2',
        modelId: 'org/model-name:q8_0',
      });
    });

    it('rejects malformed qualified model IDs', () => {
      expect(decodeLocalEndpointModel('')).toBeNull();
      expect(decodeLocalEndpointModel('qwen3.5:35b')).toBeNull();
      expect(decodeLocalEndpointModel('ep:')).toBeNull();
      expect(decodeLocalEndpointModel('ep:/model')).toBeNull();
      expect(decodeLocalEndpointModel('ep:only-id/')).toBeNull();
      expect(decodeLocalEndpointModel('ep:no-slash')).toBeNull();
    });
  });

  describe('mergeLocalEndpointsForSave & endpoint validation', () => {
    it('normalizes URLs and preserves masked/omitted keys when URL is unchanged', () => {
      const existing: LocalEndpointConfig[] = [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          protocol: 'llamacpp',
          baseUrl: 'http://192.168.1.50:9931',
          apiKey: 'secret-token-123',
          enabled: true,
        },
      ];

      const res = mergeLocalEndpointsForSave(existing, [
        {
          id: 'mac-studio',
          name: 'Mac Studio M4',
          protocol: 'llamacpp',
          baseUrl: 'http://192.168.1.50:9931/v1/',
          apiKey: '(configured)',
          enabled: true,
        },
      ]);

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.endpoints).toHaveLength(1);
        expect(res.endpoints[0].baseUrl).toBe('http://192.168.1.50:9931');
        expect(res.endpoints[0].apiKey).toBe('secret-token-123');
        expect(res.endpoints[0].name).toBe('Mac Studio M4');
      }
    });

    it('rejects URL change when a saved API key is retained masked or omitted', () => {
      const existing: LocalEndpointConfig[] = [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          protocol: 'llamacpp',
          baseUrl: 'http://192.168.1.50:9931',
          apiKey: 'secret-token-123',
          enabled: true,
        },
      ];

      const maskedAttempt = mergeLocalEndpointsForSave(existing, [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          protocol: 'llamacpp',
          baseUrl: 'http://evil.example.com:9931',
          apiKey: '(configured)',
          enabled: true,
        },
      ]);
      expect(maskedAttempt.ok).toBe(false);

      const omittedAttempt = mergeLocalEndpointsForSave(existing, [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          protocol: 'llamacpp',
          baseUrl: 'http://evil.example.com:9931',
          enabled: true,
        },
      ]);
      expect(omittedAttempt.ok).toBe(false);

      // Explicitly clearing or providing a new key succeeds
      const clearedAttempt = mergeLocalEndpointsForSave(existing, [
        {
          id: 'mac-studio',
          name: 'Mac Studio',
          protocol: 'llamacpp',
          baseUrl: 'http://192.168.1.60:9931',
          apiKey: '',
          enabled: true,
        },
      ]);
      expect(clearedAttempt.ok).toBe(true);
      if (clearedAttempt.ok) {
        expect(clearedAttempt.endpoints[0].apiKey).toBeUndefined();
      }
    });

    it('rejects invalid URLs, duplicate IDs, and insecure non-loopback Ollama keys', () => {
      const badScheme = mergeLocalEndpointsForSave([], [
        { id: 'bad', name: 'Bad', protocol: 'llamacpp', baseUrl: 'file:///etc/passwd', enabled: true },
      ]);
      expect(badScheme.ok).toBe(false);

      const dupIds = mergeLocalEndpointsForSave([], [
        { id: 'box', name: 'Box 1', protocol: 'llamacpp', baseUrl: 'http://127.0.0.1:9931', enabled: true },
        { id: 'box', name: 'Box 2', protocol: 'llamacpp', baseUrl: 'http://127.0.0.1:9932', enabled: true },
      ]);
      expect(dupIds.ok).toBe(false);

      const ollamaHttpKey = mergeLocalEndpointsForSave([], [
        { id: 'remote-ollama', name: 'Remote Ollama', protocol: 'ollama', baseUrl: 'http://192.168.1.50:11434', apiKey: 'key123', enabled: true },
      ]);
      expect(ollamaHttpKey.ok).toBe(false);

      const ollamaHttpsKey = mergeLocalEndpointsForSave([], [
        { id: 'remote-ollama', name: 'Remote Ollama', protocol: 'ollama', baseUrl: 'https://ollama.lan', apiKey: 'key123', enabled: true },
      ]);
      expect(ollamaHttpsKey.ok).toBe(true);
    });

    it('validates local_endpoint in providerEndpointError', () => {
      const validConf: ProviderConfig = {
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          { id: 'gpu-2', name: 'GPU 2', protocol: 'llamacpp', baseUrl: 'http://192.168.1.50:9931', enabled: true },
        ],
      };
      expect(providerEndpointError(validConf)).toBeUndefined();

      const invalidConf: ProviderConfig = {
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          { id: 'gpu 2!', name: 'Bad', protocol: 'llamacpp', baseUrl: 'http://192.168.1.50:9931', enabled: true },
        ],
      };
      expect(providerEndpointError(invalidConf)).toMatch(/Invalid local endpoint ID/);
    });

    it('deduplicates slugs in sanitizeLocalEndpoints', () => {
      const list = sanitizeLocalEndpoints([
        { name: 'Mac Studio', protocol: 'llamacpp', baseUrl: 'http://192.168.1.50:9931' },
        { name: 'Mac Studio', protocol: 'ollama', baseUrl: 'http://192.168.1.51:11434' },
      ]);
      expect(list.map((e) => e.id)).toEqual(['mac-studio', 'mac-studio-2']);
    });
  });

  describe('endpoint host:port normalization and scheduler bucket resolution', () => {
    it('normalizes loopback aliases to 127.0.0.1:<port>', () => {
      expect(normalizeEndpointHostPort('http://localhost:9931')).toBe('127.0.0.1:9931');
      expect(normalizeEndpointHostPort('http://127.0.0.1:9931')).toBe('127.0.0.1:9931');
      expect(normalizeEndpointHostPort('http://[::1]:9931')).toBe('127.0.0.1:9931');
      expect(normalizeEndpointHostPort('http://0.0.0.0:9931')).toBe('127.0.0.1:9931');
      expect(normalizeEndpointHostPort('http://192.168.1.50:9931')).toBe('192.168.1.50:9931');
    });

    it('assigns distinct buckets for different devices/ports and shares bucket when pointing at primary server', () => {
      const settings = createDefaultProviderSettings();
      settings.providers.llamacpp.enabled = true;
      settings.providers.llamacpp.baseUrl = 'http://localhost:9931';
      settings.providers.llamacpp.llamacpp!.baseUrl = 'http://localhost:9931';
      settings.providers.local_endpoint = {
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          { id: 'mac-studio', name: 'Mac Studio', protocol: 'llamacpp', baseUrl: 'http://192.168.1.50:9931', enabled: true },
          { id: 'gpu-port-2', name: 'Local GPU 2', protocol: 'llamacpp', baseUrl: 'http://127.0.0.1:9932', enabled: true },
          { id: 'same-as-primary', name: 'Same', protocol: 'llamacpp', baseUrl: 'http://127.0.0.1:9931', enabled: true },
        ],
      };

      const primaryKey = resolveLocalEndpointKey('llamacpp', 'qwen-big', settings);
      const macKey = resolveLocalEndpointKey('local_endpoint', 'ep:mac-studio/qwen-fast', settings);
      const gpu2Key = resolveLocalEndpointKey('local_endpoint', 'ep:gpu-port-2/qwen-fast', settings);
      const sameKey = resolveLocalEndpointKey('local_endpoint', 'ep:same-as-primary/qwen-fast', settings);

      expect(primaryKey).toBe('local-primary');
      expect(macKey).toBe('endpoint:192.168.1.50:9931');
      expect(gpu2Key).toBe('endpoint:127.0.0.1:9932');
      expect(sameKey).toBe('local-primary');
      expect(macKey).not.toBe(primaryKey);
      expect(gpu2Key).not.toBe(primaryKey);
    });
  });

  describe('LocalEndpointsProvider listModels, stream, and testEndpoint', () => {
    it('discovers models across multiple endpoints even when one endpoint is unreachable', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.startsWith('http://192.168.1.50:9931/v1/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'qwen3-coder-30b' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.startsWith('http://192.168.1.50:9931/props')) {
          return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 32768 } }), { status: 200 });
        }
        throw new Error('ECONNREFUSED');
      });

      const provider = new LocalEndpointsProvider();
      provider.configure({
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          { id: 'mac', name: 'Mac Studio', protocol: 'llamacpp', baseUrl: 'http://192.168.1.50:9931', enabled: true },
          { id: 'offline', name: 'Offline Rig', protocol: 'llamacpp', baseUrl: 'http://192.168.1.99:9931', enabled: true },
        ],
      });

      expect(provider.isConfigured()).toBe(true);
      const models = await provider.listModels();
      expect(models).toHaveLength(1);
      expect(models[0].id).toBe('ep:mac/qwen3-coder-30b');
      expect(models[0].provider).toBe('local_endpoint');
      expect(models[0].endpointId).toBe('mac');
      expect(models[0].endpointName).toBe('Mac Studio');
      expect(models[0].displayName).toContain('Mac Studio');
      expect(fetchMock).toHaveBeenCalled();
      provider.dispose();
    });

    it('yields a clear error chunk when streaming to an unknown or malformed endpoint ID', async () => {
      const provider = new LocalEndpointsProvider();
      provider.configure({ id: 'local_endpoint', enabled: true, localEndpoints: [] });

      const chunksBadFormat = [];
      for await (const c of provider.stream({ model: 'unqualified-model', messages: [] })) {
        chunksBadFormat.push(c);
      }
      expect(chunksBadFormat[0].type).toBe('error');

      const chunksMissing = [];
      for await (const c of provider.stream({ model: 'ep:missing-box/qwen', messages: [] })) {
        chunksMissing.push(c);
      }
      expect(chunksMissing[0].type).toBe('error');
      provider.dispose();
    });

    it('reports online status, latency, and HTTP 401 failures accurately in testEndpoint', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.startsWith('http://192.168.1.50:9931/v1/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'fast-model' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.startsWith('http://192.168.1.50:9931/props')) {
          return new Response('{}', { status: 200 });
        }
        if (url.startsWith('http://192.168.1.60:9931/v1/models')) {
          return new Response('Unauthorized', { status: 401 });
        }
        throw new Error('Connection refused');
      });

      const ok = await LocalEndpointsProvider.testEndpoint({
        id: 'mac',
        name: 'Mac Studio',
        protocol: 'llamacpp',
        baseUrl: 'http://192.168.1.50:9931',
        enabled: true,
      });
      expect(ok.online).toBe(true);
      expect(ok.models.map((m) => m.id)).toEqual(['ep:mac/fast-model']);

      const unauth = await LocalEndpointsProvider.testEndpoint({
        id: 'locked',
        name: 'Locked Server',
        protocol: 'llamacpp',
        baseUrl: 'http://192.168.1.60:9931',
        enabled: true,
      });
      expect(unauth.online).toBe(false);
      expect(unauth.error).toMatch(/401|API key/i);

      const invalid = await LocalEndpointsProvider.testEndpoint({
        id: 'bad',
        name: 'Bad',
        protocol: 'llamacpp',
        baseUrl: 'javascript:alert(1)',
        enabled: true,
      });
      expect(invalid.online).toBe(false);
      expect(invalid.error).toMatch(/Invalid/i);
    });

    it('auto-detects Ollama vs llama.cpp vs generic OpenAI-compatible backends from URL alone', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        // 1. Ollama node (serves BOTH /api/tags and /v1/models — must detect as Ollama!)
        if (url === 'http://192.168.1.10:11434/api/tags') {
          return new Response(
            JSON.stringify({ models: [{ name: 'qwen3:14b' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === 'http://192.168.1.10:11434/api/show') {
          return new Response(JSON.stringify({ model_info: {} }), { status: 200 });
        }
        // 2. llama-server node (/api/tags 404, /v1/models 200 with llama.cpp /props)
        if (url === 'http://192.168.1.20:9931/api/tags') {
          return new Response('Not Found', { status: 404 });
        }
        if (url === 'http://192.168.1.20:9931/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'Qwen4-35B-A3B' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json', server: 'llama.cpp' } },
          );
        }
        if (url === 'http://192.168.1.20:9931/props') {
          return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }), { status: 200 });
        }
        // 3. Generic OpenAI-compatible server (e.g. LM Studio / vLLM — no /api/tags, no /props)
        if (url === 'http://192.168.1.30:1234/api/tags' || url === 'http://192.168.1.30:1234/props') {
          return new Response('Not Found', { status: 404 });
        }
        if (url === 'http://192.168.1.30:1234/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'deepseek-r1-distill' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error('ECONNREFUSED');
      });

      const ollamaRes = await LocalEndpointsProvider.testEndpoint({
        id: 'node-ollama',
        name: 'Ollama Node',
        baseUrl: 'http://192.168.1.10:11434',
        enabled: true,
      });
      expect(ollamaRes.online).toBe(true);
      expect(ollamaRes.detectedProtocol).toBe('ollama');
      expect(ollamaRes.detectedBackendLabel).toBe('Ollama');
      expect(ollamaRes.models.map((m) => m.id)).toEqual(['ep:node-ollama/qwen3:14b']);

      const llamaRes = await LocalEndpointsProvider.testEndpoint({
        id: 'node-llama',
        name: 'Llama Node',
        baseUrl: 'http://192.168.1.20:9931',
        enabled: true,
      });
      expect(llamaRes.online).toBe(true);
      expect(llamaRes.detectedProtocol).toBe('llamacpp');
      expect(llamaRes.detectedBackendLabel).toBe('llama.cpp');
      expect(llamaRes.models.map((m) => m.id)).toEqual(['ep:node-llama/Qwen4-35B-A3B']);

      const oaiRes = await LocalEndpointsProvider.testEndpoint({
        id: 'node-vllm',
        name: 'vLLM Node',
        baseUrl: 'http://192.168.1.30:1234/v1',
        enabled: true,
      });
      expect(oaiRes.online).toBe(true);
      expect(oaiRes.detectedProtocol).toBe('llamacpp');
      expect(oaiRes.detectedBackendLabel).toBe('OpenAI-compatible');
      expect(oaiRes.normalizedUrl).toBe('http://192.168.1.30:1234');
      expect(oaiRes.models.map((m) => m.id)).toEqual(['ep:node-vllm/deepseek-r1-distill']);

      // Offline URL fallback infers protocol cleanly without requiring manual selection
      const offlineOllama = await LocalEndpointsProvider.testEndpoint({
        id: 'off-1',
        name: 'Offline Ollama',
        baseUrl: 'http://192.168.1.99:11434',
        enabled: true,
      });
      expect(offlineOllama.online).toBe(false);
      expect(offlineOllama.detectedProtocol).toBe('ollama');

      const mergeAuto = mergeLocalEndpointsForSave([], [
        { id: 'auto-1', name: 'Auto 1', baseUrl: 'http://192.168.1.10:11434', enabled: true } as LocalEndpointConfig,
        { id: 'auto-2', name: 'Auto 2', baseUrl: 'http://192.168.1.20:9931', enabled: true } as LocalEndpointConfig,
      ]);
      expect(mergeAuto.ok).toBe(true);
      if (mergeAuto.ok) {
        expect(mergeAuto.endpoints.map((e) => e.protocol)).toEqual(['ollama', 'llamacpp']);
      }
    });
  });

  describe('settings-persistence secret sealing for localEndpoints', () => {
    it('seals and opens localEndpoints API keys cleanly', () => {
      const sealedKey = sealSecret('my-lan-endpoint-secret');
      expect(isSealed(sealedKey)).toBe(true);

      const rawSettings = createDefaultProviderSettings();
      rawSettings.providers.local_endpoint = {
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          {
            id: 'rig-2',
            name: 'Rig 2',
            protocol: 'llamacpp',
            baseUrl: 'http://192.168.1.77:9931',
            apiKey: sealedKey,
            enabled: true,
          },
        ],
      };

      const opened = prepareProviderSettings(rawSettings);
      expect(opened.providers.local_endpoint.localEndpoints?.[0].apiKey).toBe('my-lan-endpoint-secret');
    });
  });

  describe('ModelManager.getPhaseModel dual-endpoint routing vs single-GPU guard', () => {
    function makeSettingsWithTwoDevices(): ProviderSettings {
      const settings = createDefaultProviderSettings();
      settings.providers.llamacpp.enabled = true;
      settings.providers.llamacpp.baseUrl = 'http://localhost:9931';
      settings.providers.llamacpp.llamacpp!.baseUrl = 'http://localhost:9931';
      settings.providers.local_endpoint = {
        id: 'local_endpoint',
        enabled: true,
        localEndpoints: [
          {
            id: 'device-2',
            name: 'Device 2',
            protocol: 'llamacpp',
            baseUrl: 'http://192.168.1.50:9931',
            enabled: true,
          },
        ],
      };
      settings.defaultProvider = 'llamacpp';
      settings.defaultModel = 'qwen-heavy';
      settings.singleGpuParallelEnabled = false;
      return settings;
    }

    it('allows Tier 2 phase routing on a different local endpoint even with 1 GPU and singleGpuParallelEnabled=false', () => {
      const settings = makeSettingsWithTwoDevices();
      const registry = new ProviderRegistry(settings);
      const mm = new ModelManager(registry);
      // Mock primary assignment on localhost:9931
      vi.spyOn(mm, 'getAssignment').mockReturnValue({
        agentId: 'build',
        provider: 'llamacpp',
        modelName: 'qwen-heavy',
        reason: 'default',
      });

      // Set Tier 1 on primary llama-server and Tier 2 on secondary LAN endpoint
      mm.setTierModelOverrides('qwen-heavy', 'ep:device-2/qwen-fast', 'llamacpp', 'local_endpoint');

      const tierConfig = {
        enabled: true,
        phaseMap: ModelManager.DEFAULT_PHASE_MAP,
        escalationThreshold: 2,
      };

      const buildPhase = mm.getPhaseModel('build', tierConfig, 'build', 0);
      expect(buildPhase).not.toBeNull();
      expect(buildPhase!.provider).toBe('local_endpoint');
      expect(buildPhase!.model).toBe('ep:device-2/qwen-fast');
      expect(buildPhase!.tier).toBe(2);
      registry.dispose();
    });

    it('still engages single-GPU swap guard when primary and Tier 2 share the exact same endpoint', () => {
      const settings = makeSettingsWithTwoDevices();
      const registry = new ProviderRegistry(settings);
      const mm = new ModelManager(registry);
      vi.spyOn(mm, 'getAssignment').mockReturnValue({
        agentId: 'build',
        provider: 'llamacpp',
        modelName: 'qwen-heavy',
        reason: 'default',
      });

      // Tier 2 also on primary llamacpp -> same bucket -> guard keeps primary model
      mm.setTierModelOverrides('qwen-heavy', 'qwen-small', 'llamacpp', 'llamacpp');

      const tierConfig = {
        enabled: true,
        phaseMap: ModelManager.DEFAULT_PHASE_MAP,
        escalationThreshold: 2,
      };

      const buildPhase = mm.getPhaseModel('build', tierConfig, 'build', 0);
      expect(buildPhase).not.toBeNull();
      expect(buildPhase!.provider).toBe('llamacpp');
      expect(buildPhase!.model).toBe('qwen-heavy');
      registry.dispose();
    });
  });
});
