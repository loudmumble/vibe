/**
 * Local Endpoints Provider — manages an arbitrary array of named local/LAN
 * inference endpoints (llama.cpp / OpenAI-compatible servers and Ollama nodes).
 *
 * Each configured endpoint exposes its models under the `local_endpoint`
 * provider using a qualified model ID (`ep:<endpointId>/<modelId>`) so every
 * orchestrator surface (Pi, Mythos, Legacy, Dual-Model tiers, sub-agents,
 * Auditor, Parallel Sessions, Arena, fallback chains) can target any device
 * transparently without duplicating provider plumbing.
 */

import log from 'electron-log';
import type {
  AIProvider,
  LocalEndpointConfig,
  LocalEndpointProtocol,
  ProviderConfig,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  UnifiedToolDef,
} from './types';
import { llamaCppAuthHeaders, normalizeToolDef } from './types';
import { credentialTransportError } from './endpoint-validation';
import {
  decodeLocalEndpointModel,
  encodeLocalEndpointModel,
  normalizeLocalEndpointUrl,
  sanitizeEndpointSlug,
  sanitizeLocalEndpoints,
} from './local-endpoint-utils';
import { LlamaCppProvider } from './llamacpp';
import { OllamaProvider } from './ollama';

export {
  DEFAULT_LOCAL_SCHEDULER_BUCKET,
  LOCAL_ENDPOINT_MODEL_PREFIX,
  decodeLocalEndpointModel,
  encodeLocalEndpointModel,
  mergeLocalEndpointsForSave,
  normalizeEndpointHostPort,
  normalizeLocalEndpointUrl,
  resolveLocalEndpointKey,
  sanitizeEndpointSlug,
  sanitizeLocalEndpoints,
  type DecodedLocalEndpointModel,
} from './local-endpoint-utils';

export interface LocalEndpointTestResult {
  online: boolean;
  latencyMs: number;
  models: ProviderModelInfo[];
  normalizedUrl?: string;
  error?: string;
}

function buildChildProviderConfig(ep: LocalEndpointConfig): ProviderConfig {
  const normalizedUrl = normalizeLocalEndpointUrl(ep.protocol, ep.baseUrl) ?? ep.baseUrl;
  if (ep.protocol === 'ollama') {
    return {
      id: 'ollama',
      enabled: ep.enabled,
      baseUrl: normalizedUrl,
      apiKey: ep.apiKey,
    };
  }
  return {
    id: 'llamacpp',
    enabled: ep.enabled,
    baseUrl: normalizedUrl,
    apiKey: ep.apiKey,
    llamacpp: {
      mode: 'server',
      baseUrl: normalizedUrl,
      binaryPath: '',
      args: [],
      contextSize: ep.contextSize ?? 32768,
      defaultModel: ep.defaultModel,
    },
  };
}

interface EndpointEntry {
  config: LocalEndpointConfig;
  provider: LlamaCppProvider | OllamaProvider;
}

export class LocalEndpointsProvider implements AIProvider {
  readonly id = 'local_endpoint' as const;
  readonly displayName = 'Local Endpoints (Multi-Device)';

  private enabled = false;
  private entries: Map<string, EndpointEntry> = new Map();

  isConfigured(): boolean {
    return this.enabled && this.entries.size > 0;
  }

  configure(config: ProviderConfig): void {
    this.dispose();
    const endpoints = sanitizeLocalEndpoints(config.localEndpoints);
    this.enabled = config.enabled;

    for (const ep of endpoints) {
      if (!ep.enabled) continue;
      const normalizedUrl = normalizeLocalEndpointUrl(ep.protocol, ep.baseUrl);
      if (!normalizedUrl) {
        log.warn(`[LocalEndpointsProvider] Skipping endpoint "${ep.id}" with invalid URL "${ep.baseUrl}"`);
        continue;
      }
      if (ep.protocol === 'ollama' && ep.apiKey?.trim() && credentialTransportError(normalizedUrl)) {
        log.warn(`[LocalEndpointsProvider] Skipping Ollama endpoint "${ep.id}" due to credential transport policy`);
        continue;
      }
      const child: LlamaCppProvider | OllamaProvider =
        ep.protocol === 'ollama' ? new OllamaProvider() : new LlamaCppProvider();
      child.configure(buildChildProviderConfig({ ...ep, baseUrl: normalizedUrl }));
      this.entries.set(ep.id, { config: { ...ep, baseUrl: normalizedUrl }, provider: child });
    }

    if (this.entries.size > 0) {
      log.info(
        `[LocalEndpointsProvider] Configured ${this.entries.size} endpoint(s): ` +
          Array.from(this.entries.values())
            .map((e) => `${e.config.id}(${e.config.protocol}@${e.config.baseUrl})`)
            .join(', '),
      );
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      try {
        entry.provider.dispose();
      } catch (err: unknown) {
        log.warn(`[LocalEndpointsProvider] Error disposing endpoint "${entry.config.id}":`, err);
      }
    }
    this.entries.clear();
  }

  getEndpointConfig(endpointId: string): LocalEndpointConfig | undefined {
    return this.entries.get(endpointId)?.config;
  }

  async listModels(): Promise<ProviderModelInfo[]> {
    if (!this.isConfigured()) return [];

    const tasks = Array.from(this.entries.values()).map(async ({ config, provider }) => {
      try {
        const rawModels = await provider.listModels();
        return rawModels.map<ProviderModelInfo>((m) => ({
          ...m,
          id: encodeLocalEndpointModel(config.id, m.id),
          displayName: `${config.name} · ${m.displayName || m.id}`,
          provider: 'local_endpoint',
          endpointId: config.id,
          endpointName: config.name,
          metadata: {
            ...m.metadata,
            endpointId: config.id,
            endpointName: config.name,
            endpointProtocol: config.protocol,
            endpointUrl: config.baseUrl,
          },
        }));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[LocalEndpointsProvider] Failed to list models from "${config.name}" (${config.baseUrl}): ${msg}`);
        return [];
      }
    });

    const settled = await Promise.allSettled(tasks);
    const aggregated: ProviderModelInfo[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        aggregated.push(...result.value);
      }
    }
    return aggregated;
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    const decoded = decodeLocalEndpointModel(request.model);
    if (!decoded) {
      yield {
        type: 'error',
        error: `Invalid local_endpoint model identifier "${request.model}". Expected format "ep:<endpointId>/<modelId>".`,
      };
      return;
    }

    const entry = this.entries.get(decoded.endpointId);
    if (!entry) {
      yield {
        type: 'error',
        error: `Local endpoint "${decoded.endpointId}" is not configured or is disabled. Check Settings → AI & Models → Local Endpoints.`,
      };
      return;
    }

    const unwrappedRequest: ProviderRequest = {
      ...request,
      model: decoded.modelId,
    };

    yield* entry.provider.stream(unwrappedRequest);
  }

  formatToolsForProvider(tools: UnifiedToolDef[]): unknown {
    const first = this.entries.values().next().value as EndpointEntry | undefined;
    if (first) {
      return first.provider.formatToolsForProvider(tools);
    }
    return tools.map(normalizeToolDef);
  }

  /**
   * Test connectivity and discover models for a single candidate LocalEndpointConfig
   * without mutating the live registry.
   */
  static async testEndpoint(ep: LocalEndpointConfig): Promise<LocalEndpointTestResult> {
    const start = Date.now();
    const protocol: LocalEndpointProtocol = ep.protocol === 'ollama' ? 'ollama' : 'llamacpp';
    const normalizedUrl = normalizeLocalEndpointUrl(protocol, ep.baseUrl);
    if (!normalizedUrl) {
      return {
        online: false,
        latencyMs: 0,
        models: [],
        error: `Invalid ${protocol === 'ollama' ? 'Ollama' : 'llama.cpp'} URL "${ep.baseUrl}". Enter a host or HTTP(S) URL.`,
      };
    }

    if (protocol === 'ollama' && ep.apiKey?.trim()) {
      const transportErr = credentialTransportError(normalizedUrl);
      if (transportErr) {
        return { online: false, latencyMs: 0, models: [], normalizedUrl, error: transportErr };
      }
    }

    const probePath = protocol === 'ollama' ? '/api/tags' : '/v1/models';
    const probeUrl = `${normalizedUrl}${probePath}`;
    const headers = llamaCppAuthHeaders(ep.apiKey);
    const redirect: 'error' | 'follow' = headers.Authorization ? 'error' : 'follow';

    try {
      const res = await fetch(probeUrl, {
        headers,
        redirect,
        signal: AbortSignal.timeout(5000),
      });
      const latencyMs = Math.max(0, Date.now() - start);
      if (res.status === 401 || res.status === 403) {
        return {
          online: false,
          latencyMs,
          models: [],
          normalizedUrl,
          error: ep.apiKey?.trim()
            ? `Endpoint rejected the API key (HTTP ${res.status}).`
            : `Endpoint requires an API key (HTTP ${res.status}).`,
        };
      }
      if (!res.ok) {
        return {
          online: false,
          latencyMs,
          models: [],
          normalizedUrl,
          error: `Endpoint returned HTTP ${res.status} from ${probePath}.`,
        };
      }

      const safeEp: LocalEndpointConfig = {
        ...ep,
        id: sanitizeEndpointSlug(ep.id || ep.name, 0),
        name: ep.name?.trim() || sanitizeEndpointSlug(ep.id, 0),
        protocol,
        baseUrl: normalizedUrl,
        enabled: true,
      };
      const child: LlamaCppProvider | OllamaProvider =
        protocol === 'ollama' ? new OllamaProvider() : new LlamaCppProvider();
      try {
        child.configure(buildChildProviderConfig(safeEp));
        const rawModels = await child.listModels();
        const models: ProviderModelInfo[] = rawModels.map((m) => ({
          ...m,
          id: encodeLocalEndpointModel(safeEp.id, m.id),
          displayName: `${safeEp.name} · ${m.displayName || m.id}`,
          provider: 'local_endpoint',
          endpointId: safeEp.id,
          endpointName: safeEp.name,
          metadata: {
            ...m.metadata,
            endpointId: safeEp.id,
            endpointName: safeEp.name,
            endpointProtocol: safeEp.protocol,
            endpointUrl: normalizedUrl,
          },
        }));
        return { online: true, latencyMs, models, normalizedUrl };
      } finally {
        child.dispose();
      }
    } catch (err: unknown) {
      const latencyMs = Math.max(0, Date.now() - start);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        online: false,
        latencyMs,
        models: [],
        normalizedUrl,
        error: `Could not reach ${normalizedUrl}: ${msg}`,
      };
    }
  }
}
