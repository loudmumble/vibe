/**
 * ollama-client.ts — shared plumbing for code that talks to Ollama outside the
 * orchestrator's OllamaProvider (the plain-chat IPC handlers and the mobile API).
 *
 *  - resolveOllamaUrl():      one place that turns settings into a usable base URL
 *  - readNdjson():            NDJSON reader that survives lines split across chunks
 *  - resolveOllamaChatHints(): per-model request fields derived from what the
 *                             server reports, never from the model's name
 *
 * No Electron imports, so it is safe to load from api-server.ts and from tests.
 */

import { fetchSavedOllama } from './orchestrator/providers/ollama-fetch';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { DEFAULT_OLLAMA_URL, normalizeOllamaEndpoint } from './orchestrator/providers/types';

const PROVIDER_SETTINGS_PATH = path.join(os.homedir(), '.vibe', 'provider_settings.json');

/** Upper bound for a single chat request, matching OllamaProvider.stream(). */
export const OLLAMA_CHAT_TIMEOUT_MS = 600_000;

/** Timeout for the small metadata lookups made before a chat request. */
const HINT_LOOKUP_TIMEOUT_MS = 3000;

/** How long a model's reported capabilities are trusted before asking again. */
const CAPABILITY_TTL_MS = 10 * 60 * 1000;

// ─── Endpoint resolution ────────────────────────────────────────────────────

/**
 * Resolve the Ollama base URL: explicit override → provider_settings.json →
 * legacy config value (if the caller has one) → OLLAMA_HOST → default.
 * Every source goes through normalizeOllamaEndpoint().
 */
export function resolveOllamaUrl(override?: string | null, legacyConfigUrl?: string | null): string {
  const fromOverride = normalizeOllamaEndpoint(override);
  if (fromOverride) return fromOverride;
  try {
    if (fs.existsSync(PROVIDER_SETTINGS_PATH)) {
      const provSettings = JSON.parse(fs.readFileSync(PROVIDER_SETTINGS_PATH, 'utf-8')) as Record<string, unknown>;
      const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
      const saved = providers?.ollama?.baseUrl;
      const fromSettings = normalizeOllamaEndpoint(typeof saved === 'string' ? saved : undefined);
      if (fromSettings) return fromSettings;
      if (providers?.ollama?.apiKey || (Array.isArray(providers?.ollama?.apiKeys) && providers.ollama.apiKeys.length)) {
        return DEFAULT_OLLAMA_URL;
      }
    }
  } catch (settingsErr: unknown) {
    log.warn('[ollama-client] Could not read provider settings:', settingsErr instanceof Error ? settingsErr.message : String(settingsErr));
  }
  return normalizeOllamaEndpoint(legacyConfigUrl) ?? DEFAULT_OLLAMA_URL;
}

// ─── NDJSON streaming ───────────────────────────────────────────────────────

/** The subset of an /api/chat stream line that callers here care about. */
export interface OllamaChatLine {
  message?: {
    role?: string;
    content?: string;
    /** Reasoning trace — current servers stream it here, separately from content. */
    thinking?: string;
  };
  done?: boolean;
  done_reason?: string;
  /** Ollama reports a mid-stream failure as a line carrying only this field. */
  error?: string;
}

/**
 * Yield one parsed object per NDJSON line. A network chunk can end in the
 * middle of a line (and in the middle of a multi-byte character), so the tail
 * is buffered until its newline arrives instead of being parsed — and dropped —
 * on its own.
 */
export async function* readNdjson<T>(body: AsyncIterable<Uint8Array>): AsyncGenerator<T> {
  const decoder = new TextDecoder();
  let buffer = '';

  const parseLine = (line: string): T | undefined => {
    const trimmed = line.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed) as T;
    } catch (parseErr: unknown) {
      log.debug('[ollama-client] Skipping malformed NDJSON line (' + trimmed.length + ' chars):',
        parseErr instanceof Error ? parseErr.message : String(parseErr));
      return undefined;
    }
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const parsed = parseLine(line);
      if (parsed !== undefined) yield parsed;
    }
  }

  buffer += decoder.decode();
  const last = parseLine(buffer);
  if (last !== undefined) yield last;
}

// ─── Per-model request hints ────────────────────────────────────────────────

export interface OllamaChatHints {
  /**
   * Set to false when the server says the model can think. These callers have
   * no reasoning UI, and a thinking-capable model otherwise reasons by default —
   * a long silent wait that can spend the whole output budget before any text.
   * Left undefined when the server does not report capabilities (older servers,
   * or a model that would reject the field).
   */
  think?: false;
  /**
   * Context size the model is currently loaded with, when the server reports it.
   * Sending the same value keeps Ollama from reloading the model; sending none
   * would fall back to the server default and can trigger a reload.
   */
  numCtx?: number;
}

const capabilityCache = new Map<string, { capabilities: string[] | null; at: number }>();

/** Capabilities from /api/show, or null when the server does not report them. */
async function fetchModelCapabilities(baseUrl: string, model: string): Promise<string[] | null> {
  const key = baseUrl + '\n' + model;
  const cached = capabilityCache.get(key);
  if (cached && Date.now() - cached.at < CAPABILITY_TTL_MS) return cached.capabilities;

  const res = await fetchSavedOllama(`${baseUrl}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // `model` is the current field; `name` is kept for older servers.
    body: JSON.stringify({ model, name: model }),
    signal: AbortSignal.timeout(HINT_LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { capabilities?: unknown };
  const capabilities = Array.isArray(data.capabilities)
    ? data.capabilities.filter((c): c is string => typeof c === 'string')
    : null;
  capabilityCache.set(key, { capabilities, at: Date.now() });
  return capabilities;
}

/** Context length the server has this exact model loaded with, or 0 if not loaded / not reported. */
async function fetchLoadedContext(baseUrl: string, model: string): Promise<number> {
  const res = await fetchSavedOllama(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(HINT_LOOKUP_TIMEOUT_MS) });
  if (!res.ok) return 0;
  const data = (await res.json()) as { models?: Array<{ name?: string; model?: string; context_length?: number }> };
  const entry = (data.models ?? []).find((m) => m.name === model || m.model === model);
  return entry && typeof entry.context_length === 'number' && entry.context_length > 0 ? entry.context_length : 0;
}

/**
 * Work out the model-specific fields for a plain /api/chat request from what the
 * server reports. Lookup failures never block the chat — the request simply goes
 * out without the corresponding hint.
 */
export async function resolveOllamaChatHints(baseUrl: string, model: string): Promise<OllamaChatHints> {
  const hints: OllamaChatHints = {};
  const [capabilities, loadedCtx] = await Promise.allSettled([
    fetchModelCapabilities(baseUrl, model),
    fetchLoadedContext(baseUrl, model),
  ]);

  if (capabilities.status === 'fulfilled') {
    if (capabilities.value?.includes('thinking')) hints.think = false;
  } else {
    log.debug('[ollama-client] /api/show lookup failed for "' + model + '":', String(capabilities.reason));
  }

  if (loadedCtx.status === 'fulfilled') {
    if (loadedCtx.value > 0) hints.numCtx = loadedCtx.value;
  } else {
    log.debug('[ollama-client] /api/ps lookup failed:', String(loadedCtx.reason));
  }

  return hints;
}

/**
 * Apply hints to an /api/chat payload in place. `options` is created only when
 * there is something to put in it.
 */
export function applyOllamaChatHints(payload: Record<string, unknown>, hints: OllamaChatHints): void {
  if (hints.think === false) payload.think = false;
  if (hints.numCtx !== undefined) {
    const options = (payload.options as Record<string, unknown> | undefined) ?? {};
    if (options.num_ctx === undefined) options.num_ctx = hints.numCtx;
    payload.options = options;
  }
}

/**
 * Text to show for a finished turn. A model that produced reasoning but no
 * answer (budget spent while thinking, or a server that ignored think:false)
 * still said something — surface it rather than returning an empty reply.
 */
export function finalChatText(content: string, thinking: string): string {
  return content.trim().length > 0 ? content : thinking.trim();
}
