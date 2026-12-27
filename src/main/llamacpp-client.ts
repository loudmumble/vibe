/**
 * llamacpp-client.ts — shared plumbing for code that talks to a llama.cpp server
 * outside the orchestrator's LlamaCppProvider (status widgets, the plain-chat IPC
 * handler, the embedding service).
 *
 *  - loadLlamaCppServer():    the configured server URL and API key, from the
 *                             one settings accessor that can open sealed keys
 *  - fetchLlamaCppStatus():   reachability, whether our key is accepted, and the
 *                             loaded model(s), using endpoints every llama-server
 *                             has regardless of how it was started
 *
 * Every request built here carries the API key (see llamaCppAuthHeaders): a
 * server started with `--api-key` answers 401 to anything without it.
 */

import log from 'electron-log';
import { loadProviderSettings } from './orchestrator/settings-persistence';
import { providerFailover } from './orchestrator/provider-failover';
import {
  llamaCppAuthHeaders,
  normalizeLlamaCppUrl,
  resolveLlamaCppServer,
  type LlamaCppServer,
} from './orchestrator/providers/types';

const STATUS_TIMEOUT_MS = 3000;

/**
 * The llama.cpp server as configured in provider settings. `overrideUrl` (when
 * it is a usable address) replaces the URL only — the key always comes from
 * settings, so a caller can never be handed a key for a server it chose itself.
 */
export function loadLlamaCppServer(overrideUrl?: string | null): LlamaCppServer {
  const config = loadProviderSettings().providers.llamacpp;
  const configured = resolveLlamaCppServer(config);
  const override = normalizeLlamaCppUrl(overrideUrl);
  if (override && override !== configured.baseUrl) {
    return { baseUrl: override, apiKey: '' };
  }
  const picked = providerFailover.pickHealthyKey('llamacpp', config);
  return {
    baseUrl: configured.baseUrl,
    apiKey: picked.apiKey || configured.apiKey,
  };
}

export interface LlamaCppStatus {
  /** The server answered at all. */
  online: boolean;
  /** False when the server refused our key (or wants one and we have none). */
  authorized: boolean;
  /** Model ids the server reports — for a plain llama-server, the one it loaded. */
  models: string[];
  /** Context size from /props (0 when not reported). */
  contextLength: number;
  /** What went wrong, in words fit for the UI; empty when all is well. */
  error: string;
}

interface ModelsBody {
  data?: Array<{ id?: string }>;
  models?: Array<{ name?: string; model?: string }>;
}

interface PropsBody {
  model_alias?: string;
  model_path?: string;
  default_generation_settings?: { n_ctx?: number; model?: string };
}

function baseName(modelPath: string): string {
  return modelPath.split(/[\\/]/).pop() || modelPath;
}

export interface FetchLlamaCppStatusOptions {
  /**
   * When false, skip the secondary `/props` request if `/v1/models` already
   * returned at least one model ID (useful for lightweight status badges that
   * do not consume `contextLength`). Defaults to true.
   */
  includeProps?: boolean;
}

/**
 * Ask a llama.cpp server what state it is in. Uses /v1/models and /props, which
 * exist on every llama-server; /slots is deliberately avoided because it is
 * disabled unless the server was started with --slots. Never throws.
 */
export async function fetchLlamaCppStatus(
  server: LlamaCppServer,
  options?: FetchLlamaCppStatusOptions,
): Promise<LlamaCppStatus> {
  const status: LlamaCppStatus = { online: false, authorized: true, models: [], contextLength: 0, error: '' };
  const headers = llamaCppAuthHeaders(server.apiKey);
  const redirect = headers.Authorization ? ('error' as const) : ('follow' as const);

  let modelsRes: Response;
  try {
    modelsRes = await fetch(`${server.baseUrl}/v1/models`, {
      headers,
      redirect,
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  } catch (connErr: unknown) {
    status.error = 'llama.cpp server at ' + server.baseUrl + ' is not reachable';
    log.debug('[llamacpp-client] ' + status.error + ': ' + (connErr instanceof Error ? connErr.message : String(connErr)));
    return status;
  }

  status.online = true;
  if (modelsRes.status === 401 || modelsRes.status === 403) {
    status.authorized = false;
    status.error = server.apiKey
      ? 'llama.cpp server at ' + server.baseUrl + ' rejected the configured API key'
      : 'llama.cpp server at ' + server.baseUrl + ' requires an API key';
    return status;
  }

  if (modelsRes.ok) {
    try {
      const body = (await modelsRes.json()) as ModelsBody;
      const ids = [
        ...(body.data ?? []).map((m) => m.id),
        ...(body.models ?? []).map((m) => m.name ?? m.model),
      ].filter((id): id is string => typeof id === 'string' && id.length > 0);
      status.models = [...new Set(ids)];
    } catch (parseErr: unknown) {
      log.debug('[llamacpp-client] Unreadable /v1/models body: ' + (parseErr instanceof Error ? parseErr.message : String(parseErr)));
    }
  }

  if (options?.includeProps === false && status.models.length > 0) {
    return status;
  }

  try {
    const propsRes = await fetch(`${server.baseUrl}/props`, {
      headers,
      redirect,
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (propsRes.status === 401 || propsRes.status === 403) {
      status.authorized = false;
      status.error = server.apiKey
        ? 'llama.cpp server at ' + server.baseUrl + ' rejected the configured API key'
        : 'llama.cpp server at ' + server.baseUrl + ' requires an API key';
      return status;
    }
    if (propsRes.ok) {
      const props = (await propsRes.json()) as PropsBody;
      const nCtx = props.default_generation_settings?.n_ctx;
      if (typeof nCtx === 'number' && nCtx > 0) status.contextLength = nCtx;
      // Older builds do not list the model under /v1/models with a useful id.
      const propsModel = props.model_alias || props.model_path || props.default_generation_settings?.model;
      if (status.models.length === 0 && propsModel) status.models = [baseName(propsModel)];
    }
  } catch (propsErr: unknown) {
    log.debug('[llamacpp-client] /props lookup failed: ' + (propsErr instanceof Error ? propsErr.message : String(propsErr)));
  }

  return status;
}
