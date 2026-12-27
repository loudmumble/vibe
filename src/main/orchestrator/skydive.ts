import { llamaCppAuthHeaders, type ProviderConfig } from './providers/types';

type Message = { role: string; content: string };
export interface LocalTurn {
  config: ProviderConfig;
  model: string;
  context: Message[];
  current: () => boolean;
}

export interface LiveSession {
  open(): Promise<void>;
  partial(text: string, speech: string): Promise<void>;
  finish(text: string, speech: string, signal: AbortSignal): Promise<{ text: string; reused: number }>;
  close(): void;
}

export function loopbackServer(config: ProviderConfig) {
  if (!config.enabled || config.id !== 'llamacpp' || config.llamacpp?.mode !== 'server') {
    throw new Error('Skydive requires an assigned local server.');
  }
  const raw = (config.llamacpp.baseUrl || config.baseUrl)?.trim();
  if (!raw) throw new Error('Configure a loopback address first.');
  const url = new URL(raw.includes('://') ? raw : 'http://' + raw);
  if (url.pathname === '/v1' || url.pathname === '/v1/') url.pathname = '/';
  const apiKey = config.apiKey;
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Skydive only supports a loopback llama.cpp server.');
  }
  // Do not resolve host names or follow redirects to another machine.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return { origin: url.origin, apiKey };
}

let lease: LocalPrefill | undefined;
export function reservedServer(configuredUrl: string) {
  if (!lease) return false;
  const url = new URL(configuredUrl);
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.port === new URL(lease.origin).port;
}

/** A single-client llama-server. A slot id is not a server-side lock, so also
 * check the actual reused prefix before exposing any generated content. */
export class LocalPrefill implements LiveSession {
  readonly origin: string;
  private readonly headers: Record<string, string>;
  private readonly abort = new AbortController();
  private previous?: { tokens: number[]; beforeSpeech: number; text: string };
  private phase: 'opening' | 'ready' | 'prefilling' | 'final' | 'closed' = 'opening';
  private slot?: number;
  private capacity = 0;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(private turn: LocalTurn, private transport: typeof fetch = fetch) {
    if (turn.config.id === 'ollama') throw new Error('Stock Ollama does not support live input.');
    const { origin, apiKey } = loopbackServer(turn.config);
    this.origin = origin;
    this.headers = llamaCppAuthHeaders(apiKey, { 'Content-Type': 'application/json' });
  }

  private check() {
    if (lease !== this || this.abort.signal.aborted || !this.turn.current()) {
      throw new Error('Skydive session changed or was cancelled.');
    }
  }

  private async request<T>(path: string, body?: object): Promise<T> {
    this.check();
    const response = await this.transport(this.origin + path, {
      method: body ? 'POST' : 'GET', headers: this.headers, redirect: 'error',
      signal: this.abort.signal, body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Local llama.cpp denied access to ${path} (HTTP ${response.status}). Check the API key and permissions.`);
    }
    if (!response.ok) throw new Error('Local llama.cpp does not support Skydive: ' + path);
    const data = await response.json();
    this.check();
    return data as T;
  }

  private async verifyServer() {
    const models = await this.request<{ data: { id: string }[] }>('/v1/models');
    const slots = await this.request('/slots');
    const slot = Array.isArray(slots) && slots.find(s =>
      Number.isSafeInteger(s?.id) && s.id >= 0 && s.is_processing === false &&
      (this.slot === undefined || s.id === this.slot));
    if (models.data?.length !== 1 || models.data[0].id !== this.turn.model ||
        !slot || !Number.isInteger(slot.n_ctx) || slot.n_ctx < 128) {
      throw new Error('Skydive needs the assigned local model and an idle llama.cpp slot.');
    }
    this.slot = slot.id;
    this.capacity = slot.n_ctx;
  }

  async open() {
    if (lease || this.phase !== 'opening') throw new Error('Skydive is already in use.');
    lease = this;
    this.expiry = setTimeout(() => this.close(), 90_000);
    try {
      await this.verifyServer();
      this.phase = 'ready';
    } catch (e) {
      this.close();
      throw e;
    }
  }

  private async tokenize(content: string): Promise<number[]> {
    const { tokens } = await this.request<{ tokens: number[] }>('/tokenize', { content, add_special: false, parse_special: true });
    if (!Array.isArray(tokens) || !tokens.every(Number.isSafeInteger)) throw new Error('Invalid llama.cpp tokens.');
    return tokens;
  }

  private cachedBeforeSpeech?: { prefix: string; length: number };

  private async prepare(text: string, speech: string, final: boolean) {
    if (!speech.trim() || !text.endsWith(speech) || text.length > 100_000) throw new Error('Invalid dictated prompt.');
    await this.verifyServer();
    const { prompt } = await this.request<{ prompt: string }>('/apply-template', {
      model: this.turn.model, messages: [...this.turn.context, { role: 'user', content: text }],
      add_generation_prompt: true,
    });
    const at = typeof prompt === 'string' ? prompt.lastIndexOf(text) : -1;
    if (at < 0) throw new Error('The model template changed the dictated text.');
    // Keep the user turn open until finalization. Appending assistant markers to
    // partials forces recurrent models to rewind past their usable cache.
    const fullContent = final ? prompt : prompt.slice(0, at + text.length);
    const beforeSpeechStr = prompt.slice(0, at + text.length - speech.length);
    let tokens: number[];
    let beforeSpeech: number;
    if (this.cachedBeforeSpeech && this.cachedBeforeSpeech.prefix === beforeSpeechStr) {
      tokens = await this.tokenize(fullContent);
      beforeSpeech = this.cachedBeforeSpeech.length;
    } else {
      const [fullTokens, preTokens] = await Promise.all([
        this.tokenize(fullContent),
        this.tokenize(beforeSpeechStr),
      ]);
      tokens = fullTokens;
      beforeSpeech = preTokens.length;
      this.cachedBeforeSpeech = { prefix: beforeSpeechStr, length: beforeSpeech };
    }
    if (tokens.length + 64 > this.capacity) throw new Error('Not enough local model context for Skydive.');
    return { tokens, beforeSpeech, text };
  }

  private async evaluate(tokens: number[], count: number) {
    const result = await this.request<{
      id_slot: number; model?: string; tokens_evaluated: number; truncated: boolean;
      content: string; stop_type?: string; tokens_predicted: number; tokens_cached: number; timings: { cache_n: number };
    }>('/completion', {
      model: this.turn.model, id_slot: this.slot, cache_prompt: true, stream: false,
      prompt: tokens, n_predict: count,
      // Some llama-server builds sample once before checking a zero budget.
      // Permit only an end marker, never a response token, on a prefill.
      ...(count === 0 ? { grammar: 'root ::= ""' } : {}),
    });
    this.check();
    if (result.id_slot !== this.slot || result.truncated || result.tokens_evaluated !== tokens.length ||
        (result.model && result.model !== this.turn.model)) throw new Error('Local model or slot changed.');
    return result;
  }

  async partial(text: string, speech: string) {
    if (this.phase !== 'ready') throw new Error('A Skydive operation is already active.');
    this.check();
    if (this.previous?.text === text) return;
    this.phase = 'prefilling';
    try {
      const next = await this.prepare(text, speech, false);
      const result = await this.evaluate(next.tokens, 0);
      const onlyEndMarker = result.tokens_predicted === 1 && result.stop_type === 'eos';
      if ((result.tokens_predicted !== 0 && !onlyEndMarker) || result.content !== '' ||
          !Number.isInteger(result.tokens_cached) || result.tokens_cached <= next.beforeSpeech) {
        throw new Error('Server did not confirm a generation-free speech prefill.');
      }
      this.check();
      this.previous = next;
      this.phase = 'ready';
    } catch (e) {
      this.close();
      throw e;
    }
  }

  async finish(text: string, speech: string, signal: AbortSignal) {
    if (this.phase !== 'ready' || !this.previous) throw new Error('No live prefill to finalize.');
    this.phase = 'final';
    const cancel = () => this.close();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw new Error('Cancelled.');
      const next = await this.prepare(text, speech, true);
      let common = 0;
      while (common < next.tokens.length && next.tokens[common] === this.previous.tokens[common]) common++;
      const boundary = Math.max(next.beforeSpeech, this.previous.beforeSpeech);
      if (common <= boundary) throw new Error('The final speech did not match the prefilled prefix.');
      const result = await this.evaluate(next.tokens, Math.min(2048, this.capacity - next.tokens.length));
      const reused = result.timings?.cache_n;
      if (!Number.isInteger(reused) || reused <= boundary || reused > common ||
          typeof result.content !== 'string' || !result.content.trim()) {
        throw new Error('Local model did not confirm reuse of the dictated tokens.');
      }
      this.check();
      return { text: result.content, reused };
    } finally {
      signal.removeEventListener('abort', cancel);
      this.close();
    }
  }

  close() {
    clearTimeout(this.expiry);
    this.phase = 'closed';
    this.abort.abort();
    this.previous = undefined;
    this.cachedBeforeSpeech = undefined;
    if (lease === this) lease = undefined;
  }
}
