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
  inferFallbackProtocolFromUrl,
  normalizeAutoEndpointUrl,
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
  inferFallbackProtocolFromUrl,
  mergeLocalEndpointsForSave,
  normalizeAutoEndpointUrl,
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
  /** Automatically detected runtime adapter (`ollama` or `llamacpp`). */
  detectedProtocol?: LocalEndpointProtocol;
  /** Human-friendly backend label (`Ollama`, `llama.cpp`, `OpenAI-compatible`). */
  detectedBackendLabel?: string;
  error?: string;
}

export interface EndpointDetectionResult {
  online: boolean;
  protocol: LocalEndpointProtocol;
  backendLabel: 'Ollama' | 'llama.cpp' | 'OpenAI-compatible';
  latencyMs: number;
  normalizedUrl: string;
  authStatus?: 401 | 403;
  error?: string;
}

/**
 * Automatically detect whether a local/LAN inference URL is running Ollama,
 * llama.cpp (`llama-server`), or a generic OpenAI-compatible server (LM Studio,
 * vLLM, TabbyAPI, etc.) without asking the user to pick a protocol.
 *
 * Probe order:
 *   1. `GET /api/tags` — Ollama uniquely responds 200 with `{ models: [...] }`.
 *      (Ollama also serves `/v1/models`, so checking `/api/tags` first prevents
 *      misclassifying Ollama as generic OpenAI-compatible.)
 *   2. `GET /v1/models` — llama-server and OpenAI-compatible servers respond 200
 *      with `{ data: [...] }`. Distinguishes `llama.cpp` via `Server` header or `/props`.
 */
export async function detectLocalEndpointBackend(
  rawUrl: string,
  apiKey?: string,
): Promise<EndpointDetectionResult> {
  const start = Date.now();
  const normalizedUrl = normalizeAutoEndpointUrl(rawUrl);
  const fallbackProtocol = inferFallbackProtocolFromUrl(rawUrl);
  if (!normalizedUrl) {
    return {
      online: false,
      protocol: fallbackProtocol,
      backendLabel: fallbackProtocol === 'ollama' ? 'Ollama' : 'llama.cpp',
      latencyMs: 0,
      normalizedUrl: rawUrl,
      error: `Invalid URL "${rawUrl}". Enter a host or HTTP(S) URL.`,
    };
  }

  const trimmedKey = apiKey?.trim() || '';
  const ollamaTransportBlocked = Boolean(trimmedKey && credentialTransportError(normalizedUrl));
  const llamaHeaders = llamaCppAuthHeaders(trimmedKey || undefined);
  const ollamaHeaders = ollamaTransportBlocked ? {} : llamaHeaders;
  const llamaRedirect: 'error' | 'follow' = llamaHeaders.Authorization ? 'error' : 'follow';
  const ollamaRedirect: 'error' | 'follow' = ollamaHeaders.Authorization ? 'error' : 'follow';

  let lastErrorMsg = '';
  let authStatus: 401 | 403 | undefined;

  // 1. Probe Ollama native endpoint first (/api/tags)
  try {
    const res = await fetch(`${normalizedUrl}/api/tags`, {
      headers: ollamaHeaders,
      redirect: ollamaRedirect,
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401 || res.status === 403) {
      authStatus = res.status;
    } else if (res.ok) {
      const body = await res.json().catch(() => null) as { models?: unknown } | null;
      if (body && Array.isArray(body.models)) {
        const latencyMs = Math.max(0, Date.now() - start);
        if (ollamaTransportBlocked) {
          return {
            online: false,
            protocol: 'ollama',
            backendLabel: 'Ollama',
            latencyMs,
            normalizedUrl,
            error: credentialTransportError(normalizedUrl) ?? 'Ollama API key requires HTTPS or loopback.',
          };
        }
        return {
          online: true,
          protocol: 'ollama',
          backendLabel: 'Ollama',
          latencyMs,
          normalizedUrl,
        };
      }
    }
  } catch (err: unknown) {
    lastErrorMsg = err instanceof Error ? err.message : String(err);
  }

  // 2. Probe OpenAI-compatible / llama-server endpoint (/v1/models)
  try {
    const res = await fetch(`${normalizedUrl}/v1/models`, {
      headers: llamaHeaders,
      redirect: llamaRedirect,
      signal: AbortSignal.timeout(4000),
    });
    const latencyMs = Math.max(0, Date.now() - start);
    if (res.status === 401 || res.status === 403) {
      return {
        online: false,
        protocol: 'llamacpp',
        backendLabel: 'llama.cpp',
        latencyMs,
        normalizedUrl,
        authStatus: res.status,
        error: trimmedKey
          ? `Endpoint rejected the API key (HTTP ${res.status}).`
          : `Endpoint requires an API key (HTTP ${res.status}).`,
      };
    }
    if (res.ok) {
      const serverHeader = (res.headers.get('server') || '').toLowerCase();
      let backendLabel: 'llama.cpp' | 'OpenAI-compatible' =
        serverHeader.includes('llama') ? 'llama.cpp' : 'OpenAI-compatible';

      if (backendLabel !== 'llama.cpp') {
        try {
          const propsRes = await fetch(`${normalizedUrl}/props`, {
            headers: llamaHeaders,
            redirect: llamaRedirect,
            signal: AbortSignal.timeout(1500),
          });
          if (propsRes.ok) {
            const propsJson = await propsRes.json().catch(() => null) as Record<string, unknown> | null;
            if (propsJson && ('default_generation_settings' in propsJson || 'total_slots' in propsJson || 'model_path' in propsJson)) {
              backendLabel = 'llama.cpp';
            }
          }
        } catch {
          // Non-fatal: generic OpenAI-compatible servers don't expose /props
        }
      }

      return {
        online: true,
        protocol: 'llamacpp',
        backendLabel,
        latencyMs,
        normalizedUrl,
      };
    }
    lastErrorMsg = `Endpoint returned HTTP ${res.status} from /v1/models.`;
  } catch (err: unknown) {
    lastErrorMsg = err instanceof Error ? err.message : String(err);
  }

  const latencyMs = Math.max(0, Date.now() - start);
  if (authStatus) {
    return {
      online: false,
      protocol: fallbackProtocol,
      backendLabel: fallbackProtocol === 'ollama' ? 'Ollama' : 'llama.cpp',
      latencyMs,
      normalizedUrl,
      authStatus,
      error: trimmedKey
        ? `Endpoint rejected the API key (HTTP ${authStatus}).`
        : `Endpoint requires an API key (HTTP ${authStatus}).`,
    };
  }
  return {
    online: false,
    protocol: fallbackProtocol,
    backendLabel: fallbackProtocol === 'ollama' ? 'Ollama' : 'llama.cpp',
    latencyMs,
    normalizedUrl,
    error: `Could not reach ${normalizedUrl}: ${lastErrorMsg || 'No Ollama or OpenAI-compatible API responded.'}`,
  };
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
   * Auto-detect backend protocol (Ollama vs llama.cpp vs OpenAI-compatible),
   * test connectivity, and discover models for a candidate LocalEndpointConfig
   * without mutating the live registry.
   */
  static async testEndpoint(
    ep: Omit<LocalEndpointConfig, 'protocol'> & { protocol?: LocalEndpointProtocol | 'auto' },
  ): Promise<LocalEndpointTestResult> {
    const detected = await detectLocalEndpointBackend(ep.baseUrl, ep.apiKey);
    if (!detected.online) {
      return {
        online: false,
        latencyMs: detected.latencyMs,
        models: [],
        normalizedUrl: detected.normalizedUrl,
        detectedProtocol: detected.protocol,
        detectedBackendLabel: detected.backendLabel,
        error: detected.error,
      };
    }

    const safeEp: LocalEndpointConfig = {
      ...ep,
      id: sanitizeEndpointSlug(ep.id || ep.name, 0),
      name: ep.name?.trim() || sanitizeEndpointSlug(ep.id, 0),
      protocol: detected.protocol,
      baseUrl: detected.normalizedUrl,
      enabled: true,
    };
    const child: LlamaCppProvider | OllamaProvider =
      detected.protocol === 'ollama' ? new OllamaProvider() : new LlamaCppProvider();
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
          endpointUrl: detected.normalizedUrl,
        },
      }));
      return {
        online: true,
        latencyMs: detected.latencyMs,
        models,
        normalizedUrl: detected.normalizedUrl,
        detectedProtocol: detected.protocol,
        detectedBackendLabel: detected.backendLabel,
      };
    } finally {
      child.dispose();
    }
  }
}
