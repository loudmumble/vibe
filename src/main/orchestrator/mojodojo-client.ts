/**
 * MojoDojo Client — HTTP API client for the MojoDojo AI/ML operations toolkit.
 *
 * Communicates with MojoDojo's HTTP server (default http://localhost:9302) for
 * benchmarking, profiling, model comparison, evaluation, knowledge base,
 * and specialization operations.
 *
 * Uses Node.js native fetch (Electron ≥28). No external dependencies.
 */

import log from 'electron-log';

// ─── Request/Response Types ──────────────────────────────────────────────────

export interface MojoDojoHealthResponse {
  status: string;
  uptime?: string;
  version?: string;
}

export interface MojoDojoBenchmarkConfig {
  model: string;
  suite: 'standard' | 'code' | 'reasoning' | 'pentest';
  ollamaUrl?: string;
}

export interface MojoDojoBenchmarkResult {
  model: string;
  suite: string;
  totalScore: number;
  maxScore: number;
  percentage: number;
  results: Array<{
    name: string;
    score: number;
    maxScore: number;
    latencyMs: number;
    response: string;
  }>;
  completedAt: string;
}

export interface MojoDojoProfileConfig {
  model: string;
  ollamaUrl?: string;
}

export interface MojoDojoProfileResult {
  model: string;
  categories: Record<string, number>;
  strengths: string[];
  weaknesses: string[];
  overallRating: number;
  completedAt: string;
}

export interface MojoDojoCompareConfig {
  models: string[];
  prompt: string;
  ollamaUrl?: string;
}

export interface MojoDojoCompareResult {
  prompt: string;
  results: Array<{
    model: string;
    response: string;
    latencyMs: number;
    tokenCount: number;
  }>;
  winner: string;
  reasoning: string;
}

export interface MojoDojoEvaluateConfig {
  model: string;
  prompts: Array<{ prompt: string; expectedKeywords?: string[] }>;
  ollamaUrl?: string;
}

export interface MojoDojoEvaluateResult {
  model: string;
  scores: Array<{
    prompt: string;
    score: number;
    response: string;
    matchedKeywords: string[];
  }>;
  averageScore: number;
}

export interface MojoDojoModelInfo {
  name: string;
  size: string;
  family: string;
  quantization: string;
  modifiedAt: string;
}

export interface MojoDojoSpecializeCheckResult {
  model: string;
  status: 'idle' | 'running' | 'completed' | 'failed';
  progress: number;
  message: string;
}

export interface MojoDojoKBStatsResult {
  totalDocuments: number;
  totalChunks: number;
  totalTokens: number;
  collections: Array<{ name: string; documentCount: number }>;
}

export interface MojoDojoKBSearchConfig {
  query: string;
  collection?: string;
  limit?: number;
}

export interface MojoDojoKBSearchResult {
  results: Array<{
    content: string;
    score: number;
    metadata: Record<string, string>;
    source: string;
  }>;
  totalResults: number;
}

export interface MojoDojoConnectionStatus {
  isConnected: boolean;
  lastChecked: number;
  baseUrl: string;
  serverVersion: string;
  error: string;
}

export interface MojoDojoClientError {
  code: 'CONNECTION_REFUSED' | 'TIMEOUT' | 'SERVER_ERROR' | 'PARSE_ERROR' | 'UNKNOWN';
  message: string;
  statusCode?: number;
}

// ─── MojoDojoClient ──────────────────────────────────────────────────────────

export class MojoDojoClient {
  private baseUrl: string;
  private isConnected: boolean = false;
  private lastChecked: number = 0;
  private serverVersion: string = '';
  private lastError: string = '';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** A check that is under way, shared by everyone who asks while it runs. */
  private probing: Promise<boolean> | null = null;
  private listeners: Array<(connected: boolean) => void> = [];

  constructor(baseUrl: string = 'http://localhost:9302') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  // ── Connection Management ──────────────────────────────────────────────

  getStatus(): MojoDojoConnectionStatus {
    return {
      isConnected: this.isConnected,
      lastChecked: this.lastChecked,
      baseUrl: this.baseUrl,
      serverVersion: this.serverVersion,
      error: this.lastError,
    };
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, '');
    this.setConnected(false);
    this.lastChecked = 0;
    this.serverVersion = '';
    this.lastError = '';
  }

  /**
   * MojoDojo is optional. Vibe looks for it once, a little after starting, and after
   * that only when something is about to use it (see `probe`). There is no retry loop:
   * a Vibe that never uses MojoDojo makes one short request and no more.
   */
  startAutoDiscovery(delayMs: number = 5000): void {
    this.stopAutoDiscovery();
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.probe(0); }, delayMs);
    this.retryTimer.unref?.();
  }

  /** Told whenever MojoDojo is found or lost. */
  onConnectionChange(listener: (connected: boolean) => void): void {
    this.listeners.push(listener);
  }

  private setConnected(connected: boolean): void {
    if (this.isConnected === connected) return;
    this.isConnected = connected;
    for (const listener of this.listeners) {
      try { listener(connected); } catch (err: unknown) { log.warn('[MojoDojoClient] listener failed: ' + (err instanceof Error ? err.message : String(err))); }
    }
  }

  /**
   * Is MojoDojo there? Asks its /health with a short wait, at most once per `maxAgeMs`,
   * and never throws: no answer just means "not there". Callers that would use MojoDojo
   * ask this first and carry on without it when the answer is no.
   */
  probe(maxAgeMs: number = 15000): Promise<boolean> {
    if (this.probing) return this.probing;
    if (this.lastChecked && Date.now() - this.lastChecked < maxAgeMs) return Promise.resolve(this.isConnected);
    this.probing = this.health().then(
      () => true,
      (err: unknown) => {
        log.debug('[MojoDojoClient] not available: ' + (err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)));
        return false;
      },
    ).finally(() => { this.probing = null; });
    return this.probing;
  }

  stopAutoDiscovery(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // ── HTTP Helper ────────────────────────────────────────────────────────

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs: number = 30000,
  ): Promise<T> {
    const url = this.baseUrl + path;
    const options: RequestInit = {
      method,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    };

    if (body !== undefined) {
      options.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (fetchErr: unknown) {
      const fetchMsg = fetchErr instanceof Error ? fetchErr.message + ' ' + fetchErr.name : String(fetchErr);
      this.lastChecked = Date.now();
      this.setConnected(false);

      if (fetchMsg.includes('ECONNREFUSED') || fetchMsg.includes('fetch failed')) {
        this.lastError = 'MojoDojo server not running at ' + this.baseUrl;
        const error: MojoDojoClientError = {
          code: 'CONNECTION_REFUSED',
          message: this.lastError,
        };
        throw error;
      }

      if (fetchMsg.includes('TimeoutError') || fetchMsg.includes('aborted')) {
        this.lastError = 'Request to MojoDojo timed out';
        const error: MojoDojoClientError = {
          code: 'TIMEOUT',
          message: this.lastError,
        };
        throw error;
      }

      this.lastError = fetchMsg;
      const error: MojoDojoClientError = {
        code: 'UNKNOWN',
        message: fetchMsg,
      };
      throw error;
    }

    this.lastChecked = Date.now();

    if (!response.ok) {
      let errorBody = '';
      try {
        errorBody = await response.text();
      } catch (_readErr: unknown) {
        void _readErr;
      }
      this.lastError = 'MojoDojo returned HTTP ' + response.status + ': ' + errorBody;
      const error: MojoDojoClientError = {
        code: 'SERVER_ERROR',
        message: this.lastError,
        statusCode: response.status,
      };
      throw error;
    }

    this.setConnected(true);
    this.lastError = '';

    try {
      const data = (await response.json()) as T;
      return data;
    } catch (parseErr: unknown) {
      const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      this.lastError = 'Failed to parse MojoDojo response: ' + parseMsg;
      const error: MojoDojoClientError = {
        code: 'PARSE_ERROR',
        message: this.lastError,
      };
      throw error;
    }
  }

  // ── API Methods ────────────────────────────────────────────────────────

  async health(): Promise<MojoDojoHealthResponse> {
    // A short wait: a machine that is switched off does not answer at all, and nothing
    // should sit for half a minute finding that out.
    const result = await this.request<MojoDojoHealthResponse>('GET', '/health', undefined, 2500);
    if (result.version) {
      this.serverVersion = result.version;
    }
    return result;
  }

  async benchmark(config: MojoDojoBenchmarkConfig): Promise<MojoDojoBenchmarkResult> {
    return this.request<MojoDojoBenchmarkResult>('POST', '/api/benchmark', {
      model: config.model,
      suite: config.suite,
      ollamaUrl: config.ollamaUrl,
    });
  }

  async profile(model: string, ollamaUrl?: string): Promise<MojoDojoProfileResult> {
    return this.request<MojoDojoProfileResult>('POST', '/api/profile', {
      model,
      ollamaUrl,
    });
  }

  async compare(config: MojoDojoCompareConfig): Promise<MojoDojoCompareResult> {
    return this.request<MojoDojoCompareResult>('POST', '/api/compare', {
      models: config.models,
      prompt: config.prompt,
      ollamaUrl: config.ollamaUrl,
    });
  }

  async evaluate(config: MojoDojoEvaluateConfig): Promise<MojoDojoEvaluateResult> {
    return this.request<MojoDojoEvaluateResult>('POST', '/api/evaluate', {
      model: config.model,
      prompts: config.prompts,
      ollamaUrl: config.ollamaUrl,
    });
  }

  async listModels(): Promise<MojoDojoModelInfo[]> {
    const result = await this.request<{ models: MojoDojoModelInfo[] }>('GET', '/api/models');
    return result.models;
  }

  async specializeCheck(model: string): Promise<MojoDojoSpecializeCheckResult> {
    return this.request<MojoDojoSpecializeCheckResult>('POST', '/api/specialize/check', {
      model,
    });
  }

  async kbStats(): Promise<MojoDojoKBStatsResult> {
    return this.request<MojoDojoKBStatsResult>('GET', '/api/kb/stats');
  }

  async kbSearch(config: MojoDojoKBSearchConfig): Promise<MojoDojoKBSearchResult> {
    return this.request<MojoDojoKBSearchResult>('POST', '/api/kb/search', {
      query: config.query,
      collection: config.collection,
      limit: config.limit,
    });
  }
}
