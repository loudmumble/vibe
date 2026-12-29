/**
 * Pure utilities for named multi-device local endpoints (`local_endpoint`).
 * Kept free of provider class imports to avoid circular module initialization
 * chains (e.g. model-manager → llamacpp → compaction → agents → ModelManager).
 */

import type {
  LocalEndpointConfig,
  LocalEndpointProtocol,
  ProviderSettings,
} from './types';
import {
  DEFAULT_OLLAMA_URL,
  isLoopbackEndpoint,
  normalizeLlamaCppUrl,
  normalizeOllamaEndpoint,
  resolveLlamaCppServer,
} from './types';
import { credentialTransportError } from './endpoint-validation';

export const LOCAL_ENDPOINT_MODEL_PREFIX = 'ep:';
export const DEFAULT_LOCAL_SCHEDULER_BUCKET = 'local-primary';

export interface DecodedLocalEndpointModel {
  endpointId: string;
  modelId: string;
}

/** Encode an endpoint ID and raw model ID into a qualified `local_endpoint` model ID. */
export function encodeLocalEndpointModel(endpointId: string, modelId: string): string {
  return `${LOCAL_ENDPOINT_MODEL_PREFIX}${endpointId}/${modelId}`;
}

/** Decode a qualified `local_endpoint` model ID (`ep:<endpointId>/<modelId>`). */
export function decodeLocalEndpointModel(qualifiedModelId: string): DecodedLocalEndpointModel | null {
  if (!qualifiedModelId || !qualifiedModelId.startsWith(LOCAL_ENDPOINT_MODEL_PREFIX)) {
    return null;
  }
  const rest = qualifiedModelId.slice(LOCAL_ENDPOINT_MODEL_PREFIX.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) {
    return null;
  }
  const endpointId = rest.slice(0, slashIdx);
  const modelId = rest.slice(slashIdx + 1);
  if (!endpointId || !modelId) {
    return null;
  }
  return { endpointId, modelId };
}

/** Normalize any local endpoint URL regardless of backend, stripping trailing `/v1` or `/api`. */
export function normalizeAutoEndpointUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  const pathPrefix = parsed.pathname.replace(/\/+$/, '').replace(/\/(?:v1|api)$/i, '');
  const auth = parsed.username
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return `${parsed.protocol}//${auth}${parsed.host}${pathPrefix}`;
}

/**
 * Infer a sensible fallback backend protocol from a URL when live probing
 * hasn't run yet or the server is currently offline (port 11434 or `/api` -> ollama).
 */
export function inferFallbackProtocolFromUrl(rawUrl: string | null | undefined): LocalEndpointProtocol {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return 'llamacpp';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.port === '11434') return 'ollama';
    if (/\/api\/?$/i.test(parsed.pathname)) return 'ollama';
  } catch {
    // Fall through to default
  }
  return 'llamacpp';
}

/** Normalize an endpoint URL according to its protocol; returns null if invalid. */
export function normalizeLocalEndpointUrl(
  protocol: LocalEndpointProtocol,
  rawUrl: string | null | undefined,
): string | null {
  return protocol === 'ollama'
    ? normalizeOllamaEndpoint(rawUrl)
    : normalizeLlamaCppUrl(rawUrl);
}

/** Generate a clean, valid slug ID from a user-provided label or existing ID. */
export function sanitizeEndpointSlug(raw: string | undefined, fallbackIndex: number): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '')
    .slice(0, 48);
  return cleaned || `endpoint-${fallbackIndex + 1}`;
}

/** Sanitize and deduplicate an array of local endpoint definitions for persistence/runtime. */
export function sanitizeLocalEndpoints(rawList: unknown): LocalEndpointConfig[] {
  if (!Array.isArray(rawList)) return [];
  const usedIds = new Set<string>();
  const out: LocalEndpointConfig[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<LocalEndpointConfig> & { protocol?: string };
    const trimmedUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
    const protocol: LocalEndpointProtocol =
      raw.protocol === 'ollama'
        ? 'ollama'
        : raw.protocol === 'llamacpp'
          ? 'llamacpp'
          : inferFallbackProtocolFromUrl(trimmedUrl);

    let id = sanitizeEndpointSlug(raw.id || raw.name, i);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id.slice(0, 44)}-${suffix}`)) suffix++;
      id = `${id.slice(0, 44)}-${suffix}`;
    }
    usedIds.add(id);

    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    const normalizedUrl = normalizeLocalEndpointUrl(protocol, trimmedUrl);
    const contextSize =
      typeof raw.contextSize === 'number' && Number.isFinite(raw.contextSize) && raw.contextSize > 0
        ? Math.floor(raw.contextSize)
        : undefined;
    const defaultModel =
      typeof raw.defaultModel === 'string' && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : undefined;
    const apiKey =
      typeof raw.apiKey === 'string' && raw.apiKey.trim()
        ? raw.apiKey.trim()
        : undefined;

    out.push({
      id,
      name,
      protocol,
      baseUrl: normalizedUrl ?? trimmedUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      enabled: raw.enabled !== false,
      ...(contextSize !== undefined ? { contextSize } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    });
  }

  return out;
}

/**
 * Validate and merge an incoming `localEndpoints` array from the renderer against
 * the currently persisted list. Preserves masked/omitted API keys ONLY when the
 * endpoint's normalized URL is unchanged; rejects URL changes paired with retained
 * masked credentials so keys cannot be redirected to a different host.
 */
export function mergeLocalEndpointsForSave(
  existingList: LocalEndpointConfig[] | undefined,
  incomingList: LocalEndpointConfig[],
): { ok: true; endpoints: LocalEndpointConfig[] } | { ok: false; error: string } {
  if (!Array.isArray(incomingList)) {
    return { ok: false, error: 'localEndpoints must be an array.' };
  }
  const existingById = new Map<string, LocalEndpointConfig>();
  for (const ep of existingList ?? []) {
    if (ep?.id) existingById.set(ep.id, ep);
  }

  const seenIds = new Set<string>();
  const merged: LocalEndpointConfig[] = [];

  for (let i = 0; i < incomingList.length; i++) {
    const raw = incomingList[i] as LocalEndpointConfig & { protocol?: string };
    if (!raw || typeof raw !== 'object') {
      return { ok: false, error: `Local endpoint at index ${i} is invalid.` };
    }
    const id = (raw.id ?? '').trim();
    if (!id || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id)) {
      return {
        ok: false,
        error: `Invalid local endpoint ID "${id || '(empty)'}". Use lowercase letters, digits, hyphens, or underscores.`,
      };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate local endpoint ID "${id}".` };
    }
    seenIds.add(id);

    let resolvedProtocol: LocalEndpointProtocol;
    if (raw.protocol === 'llamacpp' || raw.protocol === 'ollama') {
      resolvedProtocol = raw.protocol;
    } else if (raw.protocol === undefined || raw.protocol === 'auto' || raw.protocol === '') {
      resolvedProtocol = inferFallbackProtocolFromUrl(raw.baseUrl);
    } else {
      return {
        ok: false,
        error: `Invalid protocol "${String(raw.protocol)}" for local endpoint "${raw.name || id}".`,
      };
    }
    const normalizedUrl = normalizeLocalEndpointUrl(resolvedProtocol, raw.baseUrl);
    if (!normalizedUrl) {
      return {
        ok: false,
        error: `Invalid URL "${raw.baseUrl}" for local endpoint "${raw.name || id}". Enter a host or an HTTP(S) URL.`,
      };
    }

    const oldEp = existingById.get(id);
    const oldNormalizedUrl = oldEp
      ? normalizeLocalEndpointUrl(oldEp.protocol, oldEp.baseUrl)
      : null;
    const keepsMaskedOrOmittedKey =
      raw.apiKey === undefined || raw.apiKey === '(configured)';

    if (oldEp?.apiKey?.trim() && oldNormalizedUrl !== normalizedUrl && keepsMaskedOrOmittedKey) {
      return {
        ok: false,
        error: `Endpoint "${raw.name || id}": enter a new API key or clear the saved key before switching servers.`,
      };
    }

    const finalApiKey = keepsMaskedOrOmittedKey
      ? oldEp?.apiKey?.trim() || undefined
      : (raw.apiKey ?? '').trim() || undefined;

    if (resolvedProtocol === 'ollama' && finalApiKey) {
      const transportErr = credentialTransportError(normalizedUrl);
      if (transportErr) {
        return { ok: false, error: `${raw.name || id}: ${transportErr}` };
      }
    }

    const contextSize =
      typeof raw.contextSize === 'number' && Number.isFinite(raw.contextSize) && raw.contextSize > 0
        ? Math.floor(raw.contextSize)
        : undefined;
    const defaultModel =
      typeof raw.defaultModel === 'string' && raw.defaultModel.trim()
        ? raw.defaultModel.trim()
        : undefined;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;

    merged.push({
      id,
      name,
      protocol: resolvedProtocol,
      baseUrl: normalizedUrl,
      ...(finalApiKey !== undefined ? { apiKey: finalApiKey } : {}),
      enabled: raw.enabled !== false,
      ...(contextSize !== undefined ? { contextSize } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    });
  }

  return { ok: true, endpoints: merged };
}

/**
 * Canonicalize a URL to `<canonicalHost>:<port>` for concurrency bucket comparison.
 * Loopback variants (`localhost`, `*.localhost`, `127.*`, `0.0.0.0`, `::1`, `::`)
 * all normalize to `127.0.0.1`.
 */
export function normalizeEndpointHostPort(
  rawUrl: string | null | undefined,
  defaultPort?: string,
): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'http://' + trimmed;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return null;

  const canonicalHost =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\./.test(host) ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::'
      ? '127.0.0.1'
      : host;

  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : defaultPort ?? '80');
  return `${canonicalHost}:${port}`;
}

/**
 * Resolve the `LocalInferenceScheduler` concurrency bucket key for a provider/model call.
 *
 * - Primary loopback `ollama` / `llamacpp` / `comfyui` share `local-primary` so a single-GPU
 *   machine serializes primary local inference safely (preserving all existing guarantees).
 * - A remote primary server (non-loopback) gets its own `endpoint:<host>:<port>` bucket.
 * - A named `local_endpoint` (`ep:<id>/<model>`) gets its own `endpoint:<host>:<port>` bucket,
 *   EXCEPT when its normalized `host:port` matches an enabled primary `llamacpp` or `ollama`
 *   server — in which case it shares that primary server's bucket so pointing two entries at
 *   the exact same server never double-schedules it.
 */
export function resolveLocalEndpointKey(
  providerId: string,
  model: string,
  settings?: ProviderSettings | null,
): string {
  const pid = (providerId || '').trim().toLowerCase();

  if (pid === 'comfyui') {
    return DEFAULT_LOCAL_SCHEDULER_BUCKET;
  }

  const primaryLlamaUrl = settings?.providers?.llamacpp
    ? resolveLlamaCppServer(settings.providers.llamacpp).baseUrl
    : null;
  const primaryOllamaUrl = settings?.providers?.ollama
    ? normalizeOllamaEndpoint(settings.providers.ollama.baseUrl) ?? DEFAULT_OLLAMA_URL
    : null;

  const primaryLlamaKey =
    primaryLlamaUrl && !isLoopbackEndpoint(primaryLlamaUrl)
      ? `endpoint:${normalizeEndpointHostPort(primaryLlamaUrl, '11435') ?? primaryLlamaUrl}`
      : DEFAULT_LOCAL_SCHEDULER_BUCKET;
  const primaryOllamaKey =
    primaryOllamaUrl && !isLoopbackEndpoint(primaryOllamaUrl)
      ? `endpoint:${normalizeEndpointHostPort(primaryOllamaUrl, '11434') ?? primaryOllamaUrl}`
      : DEFAULT_LOCAL_SCHEDULER_BUCKET;

  if (pid === 'llamacpp') {
    return primaryLlamaKey;
  }
  if (pid === 'ollama') {
    return primaryOllamaKey;
  }

  if (pid === 'local_endpoint') {
    const decoded = decodeLocalEndpointModel(model);
    if (!decoded) return DEFAULT_LOCAL_SCHEDULER_BUCKET;

    const endpoints = settings?.providers?.local_endpoint?.localEndpoints ?? [];
    const ep = endpoints.find((entry) => entry.id === decoded.endpointId);
    if (!ep) return `endpoint:${decoded.endpointId}`;

    const defaultPort = ep.protocol === 'ollama' ? '11434' : '11435';
    const epHostPort = normalizeEndpointHostPort(ep.baseUrl, defaultPort);
    if (!epHostPort) return `endpoint:${ep.id}`;

    if (
      settings?.providers?.llamacpp?.enabled &&
      primaryLlamaUrl &&
      normalizeEndpointHostPort(primaryLlamaUrl, '11435') === epHostPort
    ) {
      return primaryLlamaKey;
    }
    if (
      settings?.providers?.ollama?.enabled &&
      primaryOllamaUrl &&
      normalizeEndpointHostPort(primaryOllamaUrl, '11434') === epHostPort
    ) {
      return primaryOllamaKey;
    }

    return `endpoint:${epHostPort}`;
  }

  return DEFAULT_LOCAL_SCHEDULER_BUCKET;
}
