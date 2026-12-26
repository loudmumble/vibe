/**
 * What the OpenAI and OpenRouter providers share: reading a Chat Completions stream, and
 * the handful of rules about what a request may carry. Kept apart from the network code so
 * it can be tested without a key.
 */
import type { ProviderModelInfo, ProviderStreamChunk, ProviderToolCall, TokenUsage } from './types';

// ─── Reading the stream ──────────────────────────────────────────────────────

interface StreamChunk {
  error?: { message?: string; code?: unknown } | string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  } | null;
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
}

/**
 * Reads the `data:` lines of one streamed reply.
 *
 * The reply is over at `[DONE]` or when the connection closes, not at `finish_reason`:
 * the token counts arrive in a chunk of their own after it. So nothing is called finished
 * until `end()`, which hands over the tool calls and one `done` with the counts.
 */
export class ChatStreamReader {
  private tools = new Map<number, { id: string; name: string; arguments: string }>();
  private usage: TokenUsage | undefined;
  private finishReason: string | null = null;
  private sawDone = false;
  private sawAnything = false;
  private failed = false;

  constructor(private readonly who: string, private readonly newId: () => string = () => Math.random().toString(36).slice(2, 10)) {}

  /** One `data:` payload (without the prefix). */
  data(payload: string): ProviderStreamChunk[] {
    if (payload === '[DONE]') { this.sawDone = true; return []; }
    let chunk: StreamChunk;
    try { chunk = JSON.parse(payload) as StreamChunk; } catch { return []; } // a keep-alive or a cut line
    this.sawAnything = true;
    const out: ProviderStreamChunk[] = [];

    if (chunk.error) {
      this.failed = true;
      const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message ?? JSON.stringify(chunk.error);
      return [{ type: 'error', error: `${this.who} stream error: ${message}` }];
    }
    if (chunk.usage) {
      const p = chunk.usage.prompt_tokens ?? 0;
      const c = chunk.usage.completion_tokens ?? 0;
      const cached = chunk.usage.prompt_tokens_details?.cached_tokens;
      this.usage = {
        promptTokens: p,
        completionTokens: c,
        totalTokens: chunk.usage.total_tokens ?? p + c,
        ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}),
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta ?? {};
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (thought) out.push({ type: 'thinking', text: thought });
    if (delta.content) out.push({ type: 'text', text: delta.content });
    for (const tc of delta.tool_calls ?? []) {
      const index = tc.index ?? 0;
      const existing = this.tools.get(index);
      if (existing) {
        if (tc.function?.name && !existing.name) existing.name = tc.function.name;
        if (tc.function?.arguments) existing.arguments += tc.function.arguments;
      } else {
        this.tools.set(index, { id: tc.id || this.newId(), name: tc.function?.name ?? '', arguments: tc.function?.arguments ?? '' });
      }
    }
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    return out;
  }

  /** The reply is over: its tool calls, then how it ended. */
  end(aborted: boolean): ProviderStreamChunk[] {
    if (this.failed) return [];
    const out: ProviderStreamChunk[] = [];
    if (aborted) return [{ type: 'done', doneReason: 'abort', usage: this.usage }];
    if (!this.sawDone && !this.finishReason) {
      // Closed early. Half a tool call is not a tool call, so nothing is run.
      return [{ type: 'error', error: this.sawAnything
        ? `The connection to ${this.who} closed before the reply was complete.`
        : `${this.who} closed the connection without replying.`, rateLimitReason: 'SERVER_ERROR' }];
    }
    if (this.tools.size > 0) {
      const calls: ProviderToolCall[] = [];
      for (const [, t] of [...this.tools.entries()].sort((a, b) => a[0] - b[0])) {
        let args: Record<string, unknown> = {};
        if (t.arguments.trim()) {
          try { args = JSON.parse(t.arguments) as Record<string, unknown>; }
          catch { return [{ type: 'error', error: `${this.who} sent arguments for the tool "${t.name}" that are not valid JSON: ${t.arguments.slice(0, 200)}` }]; }
        }
        calls.push({ id: t.id, name: t.name, arguments: args });
      }
      out.push({ type: 'tool_calls', toolCalls: calls });
    }
    out.push({ type: 'done', doneReason: this.finishReason === 'length' ? 'length' : 'stop', usage: this.usage });
    return out;
  }
}

/** Splits a streamed body into `data:` payloads, across chunk boundaries. */
export class SseLines {
  private buffer = '';
  push(text: string): string[] {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    const out: string[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('data:')) out.push(t.slice(5).trim());
    }
    return out;
  }
  /** What is left when the body ends without a final newline. */
  rest(): string[] {
    const t = this.buffer.trim();
    this.buffer = '';
    return t.startsWith('data:') ? [t.slice(5).trim()] : [];
  }
}

// ─── What a request may carry ────────────────────────────────────────────────

/** Models that reason before answering: the o-series and GPT-5 family (with or without a vendor prefix). */
export function isReasoningModel(model: string): boolean {
  const name = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model;
  return /^(o\d|gpt-5)/i.test(name) && !/chat/i.test(name);
}

export interface ChatTuning { temperature?: number; topP?: number; maxTokens?: number; reasoningEffort?: string; enableThinking?: boolean }

/**
 * The sampling, length and reasoning fields for OpenAI's own API.
 *  - A reasoning model refuses `max_tokens`, `temperature` and `top_p`; it takes
 *    `max_completion_tokens` and `reasoning_effort`. (`reasoning: { effort }` belongs to a
 *    different API and is refused here.)
 *  - `max_completion_tokens` is what OpenAI's API wants for every model now. Other servers
 *    that copy the API may only know `max_tokens`, so they keep it.
 */
export function openAiFields(model: string, request: ChatTuning, isOpenAiHost: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const reasoning = isReasoningModel(model);
  if (!reasoning) {
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
  }
  if (request.maxTokens !== undefined) body[isOpenAiHost || reasoning ? 'max_completion_tokens' : 'max_tokens'] = request.maxTokens;
  if (reasoning) {
    const effort = request.reasoningEffort ?? (request.enableThinking ? 'high' : undefined);
    if (effort) body.reasoning_effort = effort;
  }
  return body;
}

/** An error reply as one sentence, with what to do about the common ones. */
export function chatErrorText(who: string, status: number, body: string): string {
  let message = body.trim().slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string };
    const m = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    if (m) message = m;
  } catch { /* not JSON: shown as it came */ }
  const advice = status === 401 ? ` Check the ${who} API key in Vibe's provider settings.`
    : status === 402 ? ' The account has no credit left for this.'
      : status === 404 ? ' The model name may be wrong or no longer offered: pick a model from the refreshed list.'
        : '';
  return `${who} HTTP ${status}: ${message || 'no details given'}${advice}`;
}

// ─── OpenAI's model list ─────────────────────────────────────────────────────

/** Names in OpenAI's list that are not chat models. */
const NOT_CHAT = /(embedding|whisper|tts|audio|realtime|transcribe|image|dall-e|moderation|sora|babbage|davinci|search|computer-use|instruct)/i;

/** One entry of GET /v1/models as Vibe describes a model, or null when it is not a chat model. */
export function openAiModelFromApi(entry: unknown, known: ProviderModelInfo[]): ProviderModelInfo | null {
  const id = (entry as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || !id) return null;
  if (!/^(gpt-|o\d|chatgpt-|codex-)/i.test(id) || NOT_CHAT.test(id)) return null;
  const same = known.find((k) => k.id === id) ?? known.find((k) => id.startsWith(`${k.id}-`));
  if (same) return { ...same, id, displayName: same.id === id ? same.displayName : id };
  const reasoning = isReasoningModel(id);
  return {
    id, displayName: id, provider: 'openai', supportsTools: true, supportsThinking: reasoning, supportsVision: true,
    // The list does not say how large a model's context is; this is the least any current one has.
    contextLength: 128_000,
    family: /^(o\d)/i.exec(id)?.[1] ?? /^(gpt-[\d.]+o?)/i.exec(id)?.[1] ?? 'gpt',
    isFree: false, metadata: { source: 'Models API' },
  };
}

type FetchLike = (url: string, init: { redirect?: RequestInit['redirect']; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** The chat models a key can use. `chatUrl` is the chat-completions address the provider is set to. */
export async function fetchOpenAiModels(chatUrl: string, apiKey: string, known: ProviderModelInfo[], fetchFn: FetchLike = fetch as unknown as FetchLike): Promise<ProviderModelInfo[]> {
  const url = chatUrl.replace(/\/(?:chat\/completions|responses)\/?$/, '') + '/models';
  const res = await fetchFn(url, { redirect: 'error', headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(chatErrorText('OpenAI', res.status, await res.text().catch(() => '')));
  const body = (await res.json()) as { data?: unknown[] };
  const models = (body.data ?? []).map((e) => openAiModelFromApi(e, known)).filter((m): m is ProviderModelInfo => m !== null);
  return models.sort((a, b) => a.id.localeCompare(b.id));
}
