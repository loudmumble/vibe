/**
 * What Anthropic's models are and how each must be asked, kept apart from the streaming
 * code so it can be tested without a key.
 *
 * The list comes from the Models API (GET /v1/models), which says for every model the
 * account can use how large its context is, how much it may write, and which ways of
 * thinking it accepts. That last part matters: newer models refuse the older
 * `thinking: { type: "enabled", budget_tokens }` request outright and want
 * `{ type: "adaptive" }`, and refuse a temperature or top_p alongside it.
 */
import type { ProviderModelInfo } from './types';

export const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models';

/** Used when the Models API cannot be reached. The current models, per Anthropic's models overview. */
export const ANTHROPIC_FALLBACK_MODELS: ProviderModelInfo[] = [
  ['claude-opus-5-5', 'Claude Opus 5.5', 'opus'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 'sonnet'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5', 'haiku'],
  ['claude-fable-5-2', 'Claude Fable 5.2', 'fable'],
].map(([id, displayName, family]) => ({
  id, displayName, provider: 'anthropic' as const, supportsTools: true, supportsThinking: true, supportsVision: true,
  contextLength: 1_000_000, family, isFree: false,
  metadata: { maxOutputTokens: '128000', thinkingTypes: 'adaptive', source: 'built-in list' },
}));

interface Supported { supported?: boolean }
interface ApiModel {
  id?: unknown; display_name?: unknown; lifecycle?: unknown; line?: unknown;
  max_input_tokens?: unknown; max_tokens?: unknown;
  capabilities?: { image_input?: Supported; thinking?: Supported & { types?: Record<string, Supported> } } | null;
}

/** One entry of the Models API as Vibe describes a model, or null when it cannot be used. */
export function modelFromApi(entry: unknown): ProviderModelInfo | null {
  const m = (entry ?? {}) as ApiModel;
  if (typeof m.id !== 'string' || !m.id) return null;
  if (m.lifecycle === 'retired') return null; // a retired model refuses every request
  const thinking = m.capabilities?.thinking;
  const types = Object.entries(thinking?.types ?? {}).filter(([, v]) => v?.supported).map(([k]) => k);
  const metadata: Record<string, string> = { source: 'Models API' };
  if (typeof m.max_tokens === 'number' && m.max_tokens > 0) metadata.maxOutputTokens = String(m.max_tokens);
  if (types.length > 0) metadata.thinkingTypes = types.join(',');
  if (typeof m.lifecycle === 'string') metadata.lifecycle = m.lifecycle;
  return {
    id: m.id,
    displayName: (typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id) + (m.lifecycle === 'deprecated' ? ' (deprecated)' : ''),
    provider: 'anthropic',
    supportsTools: true,
    // With no capabilities given, thinking is taken to be there: every model since Claude 3.7 has it.
    supportsThinking: thinking ? thinking.supported === true : true,
    supportsVision: m.capabilities ? m.capabilities.image_input?.supported === true : true,
    contextLength: typeof m.max_input_tokens === 'number' && m.max_input_tokens > 0 ? m.max_input_tokens : 200_000,
    family: typeof m.line === 'string' && m.line ? m.line : familyOf(m.id),
    isFree: false,
    metadata,
  };
}

function familyOf(id: string): string {
  return /(opus|sonnet|haiku|fable|mythos)/.exec(id)?.[1] ?? 'claude';
}

type FetchLike = (url: string, init: { headers: Record<string, string>; redirect?: RequestInit['redirect']; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Every model the key can use, newest first. Throws with words fit to show when it cannot be read. */
export async function fetchAnthropicModels(apiKey: string, apiVersion: string, fetchFn: FetchLike = fetch as unknown as FetchLike, modelsUrl = ANTHROPIC_MODELS_URL): Promise<ProviderModelInfo[]> {
  const out: ProviderModelInfo[] = [];
  let after = '';
  for (let page = 0; page < 10; page++) {
    const res = await fetchFn(`${modelsUrl}?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, {
      redirect: 'error',
      headers: { 'x-api-key': apiKey, 'anthropic-version': apiVersion },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(anthropicErrorText(res.status, await res.text().catch(() => '')));
    const body = (await res.json()) as { data?: unknown[]; has_more?: boolean; last_id?: string | null };
    for (const entry of body.data ?? []) {
      const model = modelFromApi(entry);
      if (model) out.push(model);
    }
    if (!body.has_more || !body.last_id) break;
    after = body.last_id;
  }
  return out;
}

/** An error reply from Anthropic as one sentence, with what to do about the common ones. */
export function anthropicErrorText(status: number, body: string): string {
  let message = body.trim().slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string; type?: string } };
    if (parsed.error?.message) message = parsed.error.message;
  } catch { /* not JSON: shown as it came */ }
  const advice = status === 401 ? ' Check the Anthropic API key in Vibe\'s provider settings.'
    : status === 403 ? ' This key is not allowed to do that (check the key\'s workspace and permissions).'
      : status === 404 ? ' The model name may be wrong or retired: pick a model from the refreshed list.'
        : '';
  return `Anthropic HTTP ${status}: ${message || 'no details given'}${advice}`;
}

export interface ThinkingPlan {
  /** The `thinking` field to send, or undefined to send none. */
  thinking?: Record<string, unknown>;
  /** True when temperature and top_p must be left out for this request. */
  dropSampling: boolean;
  /** The least `max_tokens` this request needs (a thinking budget must fit inside it). */
  minMaxTokens?: number;
}

/**
 * The ways of thinking a model accepts: from the Models API when the list has been read,
 * otherwise from its name (Claude 5 models and Opus 4.7/4.8 take only adaptive thinking;
 * the 4.6 models take both; earlier ones take only a budget).
 */
export function thinkingTypesOf(modelId: string, info?: Pick<ProviderModelInfo, 'metadata'> | null): string[] {
  const listed = info?.metadata?.thinkingTypes;
  if (listed) return listed.split(',').filter(Boolean);
  if (/claude-(opus|sonnet|haiku)-[5-9]|claude-(fable|mythos)-|claude-opus-4-[78]/.test(modelId)) return ['adaptive'];
  if (/claude-(opus|sonnet)-4-6/.test(modelId)) return ['adaptive', 'enabled', 'disabled'];
  return ['enabled', 'disabled'];
}

/** How to ask this model to think (or not), and what else the request must leave out. */
export function thinkingPlan(modelId: string, info: Pick<ProviderModelInfo, 'metadata'> | null | undefined, enableThinking: boolean, budget: number): ThinkingPlan {
  const types = thinkingTypesOf(modelId, info);
  const adaptive = types.includes('adaptive');
  // Adaptive is preferred wherever it exists: a budget is refused by the newest models
  // and deprecated on the ones that still take it.
  if (enableThinking) {
    // `summarized` asks for the reasoning in words; these models otherwise send it empty.
    if (adaptive) return { thinking: { type: 'adaptive', display: 'summarized' }, dropSampling: true };
    if (types.includes('enabled')) return { thinking: { type: 'enabled', budget_tokens: budget }, dropSampling: true, minMaxTokens: budget + 4096 };
    return { dropSampling: false };
  }
  // Models that think by themselves refuse a temperature or top_p unless thinking is off,
  // and only some of them can turn it off.
  if (adaptive && !types.includes('enabled')) {
    return types.includes('disabled') ? { thinking: { type: 'disabled' }, dropSampling: true } : { dropSampling: true };
  }
  return { dropSampling: false };
}

/** A thinking block exactly as the model sent it. It must go back unchanged with the tool call it came with. */
export type ThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

/**
 * Remembers the thinking that came with each tool call. When the model thinks and then
 * calls a tool, the next request must hand those thinking blocks back, unchanged and in
 * front of the tool call, or it is refused. Vibe's own message history keeps only words,
 * so the blocks are kept here, under the id of each tool call they came with.
 */
export class ThinkingMemory {
  private byToolCall = new Map<string, ThinkingBlock[]>();
  constructor(private readonly limit = 500) {}

  remember(toolCallIds: string[], blocks: ThinkingBlock[]): void {
    if (blocks.length === 0) return;
    for (const id of toolCallIds) {
      this.byToolCall.delete(id);
      this.byToolCall.set(id, blocks);
    }
    while (this.byToolCall.size > this.limit) {
      const oldest = this.byToolCall.keys().next().value;
      if (oldest === undefined) break;
      this.byToolCall.delete(oldest);
    }
  }

  /** The blocks that came with a turn's tool calls, or none if they are not known. */
  recall(toolCallIds: string[]): ThinkingBlock[] {
    for (const id of toolCallIds) {
      const blocks = this.byToolCall.get(id);
      if (blocks) return blocks;
    }
    return [];
  }
}
