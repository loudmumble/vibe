/**
 * The Gemini API's own model list (API-key mode), kept apart so it can be tested without a
 * key. GET /v1beta/models says for each model what it is called, how large its context is,
 * and whether it can be asked to generate content at all.
 */
import type { ProviderModelInfo } from './types';

export const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

interface ApiModel {
  name?: unknown; displayName?: unknown; inputTokenLimit?: unknown; outputTokenLimit?: unknown;
  supportedGenerationMethods?: unknown; thinking?: unknown;
}

/** One entry of the list as Vibe describes a model, or null when it is not a chat model. */
export function geminiModelFromApi(entry: unknown): ProviderModelInfo | null {
  const m = (entry ?? {}) as ApiModel;
  if (typeof m.name !== 'string' || !m.name) return null;
  const id = m.name.replace(/^models\//, '');
  const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
  if (!methods.includes('generateContent')) return null; // embeddings, and the like
  if (!/^gemini-/i.test(id) || /(embedding|image|tts|audio|live|robotics|computer-use)/i.test(id)) return null;
  const metadata: Record<string, string> = { source: 'Models API' };
  if (typeof m.outputTokenLimit === 'number') metadata.maxOutputTokens = String(m.outputTokenLimit);
  return {
    id,
    displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : id,
    provider: 'google',
    supportsTools: true,
    // The list says so for newer models; before 2.5 no Gemini model could be asked to think.
    supportsThinking: typeof m.thinking === 'boolean' ? m.thinking : !/^gemini-(1|2\.0)/.test(id),
    supportsVision: true,
    contextLength: typeof m.inputTokenLimit === 'number' && m.inputTokenLimit > 0 ? m.inputTokenLimit : 1_000_000,
    family: /^(gemini-[\d.]+)/.exec(id)?.[1] ?? 'gemini',
    isFree: false,
    metadata,
  };
}

type FetchLike = (url: string, init: { headers: Record<string, string>; redirect?: RequestInit['redirect']; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Every chat model the key can use. Throws with words fit to show when the list cannot be read. */
export async function fetchGeminiModels(apiKey: string, fetchFn: FetchLike = fetch as unknown as FetchLike, modelsUrl = GEMINI_MODELS_URL): Promise<ProviderModelInfo[]> {
  const out: ProviderModelInfo[] = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const res = await fetchFn(`${modelsUrl}?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
      redirect: 'error',
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(googleErrorText(res.status, await res.text().catch(() => '')));
    const body = (await res.json()) as { models?: unknown[]; nextPageToken?: string };
    for (const entry of body.models ?? []) {
      const model = geminiModelFromApi(entry);
      if (model) out.push(model);
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return out;
}

/** An error reply from Google as one sentence, with what to do about the common ones. */
export function googleErrorText(status: number, body: string): string {
  let message = body.trim().slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } } | Array<{ error?: { message?: string } }>;
    const m = (Array.isArray(parsed) ? parsed[0] : parsed)?.error?.message;
    if (m) message = m;
  } catch { /* not JSON: shown as it came */ }
  const advice = status === 400 && /API key/i.test(message) ? ' Check the Gemini API key in Vibe\'s provider settings.'
    : status === 403 ? ' This key is not allowed to use that model or API.'
      : status === 404 ? ' The model name may be wrong or no longer offered: pick a model from the refreshed list.'
        : '';
  return `Google API HTTP ${status}: ${message || 'no details given'}${advice}`;
}

/**
 * Remembers the signature Gemini attaches to a tool call. Newer Gemini models refuse the
 * next request unless each of their tool calls is handed back with the signature it came
 * with. Vibe's message history keeps only the call's name and arguments, so the
 * signatures are kept here, under the id Vibe gave the call.
 */
export class SignatureMemory {
  private byCall = new Map<string, string>();
  constructor(private readonly limit = 1000) {}
  remember(callId: string, signature: string | undefined): void {
    if (!signature) return;
    this.byCall.delete(callId);
    this.byCall.set(callId, signature);
    while (this.byCall.size > this.limit) {
      const oldest = this.byCall.keys().next().value;
      if (oldest === undefined) break;
      this.byCall.delete(oldest);
    }
  }
  recall(callId: string): string | undefined { return this.byCall.get(callId); }
}
