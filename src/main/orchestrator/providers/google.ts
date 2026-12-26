/**
 * Google Provider — Gemini API (standard) + Antigravity (free OAuth) support.
 *
 * Two modes:
 *   1. Standard Gemini API key — direct API calls with x-goog-api-key header
 *   2. Antigravity OAuth — Google Cloud Code Assist free tier via OAuth tokens,
 *      multi-account rotation, rate limit backoff. Replicates the
 *      opencode-antigravity-auth plugin's core functionality.
 *
 * Streaming: SSE (Server-Sent Events)
 * Tools: functionDeclarations with UPPERCASE types, stripped unsupported fields
 * Model routing: Claude and Gemini models through the same Antigravity endpoint
 */

import { credentialTransportError } from './endpoint-validation';
import { describeError } from './error-detail';
import { GEMINI_MODELS_URL, SignatureMemory, fetchGeminiModels, googleErrorText } from './google-models';
import { addRuntimeSecretValues } from '../secret-redactor';
import * as crypto from 'crypto';
import log from 'electron-log';
import type {
  AIProvider,
  CitationRef,
  ProviderConfig,
  GoogleOAuthAccount,
  ProviderModelInfo,
  ProviderRequest,
  ProviderStreamChunk,
  UnifiedToolDef,
  RateLimitReason,
  RateLimitState,
  GoogleOAuthTokenResponse,
  GoogleUserInfo,
  GoogleOAuthAuthorization,
  TokenUsage,
} from './types';
import {
  ANTIGRAVITY_CLIENT_ID,
  ANTIGRAVITY_CLIENT_SECRET,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_SCOPES,
  ANTIGRAVITY_ENDPOINT,
  GEMINI_CLI_ENDPOINT,
  GOOGLE_AUTH_URL,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
  QUOTA_EXHAUSTED_BACKOFFS,
  RATE_LIMIT_EXCEEDED_BACKOFF,
  MODEL_CAPACITY_EXHAUSTED_BASE_BACKOFF,
  SERVER_ERROR_BACKOFF,
} from './types';

// ─── Gemini API Types ───────────────────────────────────────────────────────

interface GeminiCandidate {
  content?: {
    parts?: GeminiPart[];
    role?: string;
  };
  finishReason?: string;
  groundingMetadata?: {
    groundingChunks?: Array<{
      web?: { uri?: string; title?: string };
    }>;
  };
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: unknown };
  /** Comes with a tool call (or a thought) and must be handed back with it. */
  thoughtSignature?: string;
}

interface GeminiStreamChunk {
  candidates?: GeminiCandidate[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  error?: { code: number; message: string; status: string };
}

// ─── Schema Translation Constants ───────────────────────────────────────────

const UNSUPPORTED_SCHEMA_FIELDS = new Set([
  'additionalProperties', '$schema', '$id', '$comment', '$ref', '$defs',
  'definitions', 'const', 'contentMediaType', 'contentEncoding',
  'if', 'then', 'else', 'not', 'patternProperties', 'dependentSchemas',
  'dependentRequired', 'unevaluatedProperties', 'unevaluatedItems',
  'prefixItems', 'contains', 'minContains', 'maxContains',
  'propertyNames', 'examples', 'default', 'deprecated',
]);

// ─── GoogleProvider ─────────────────────────────────────────────────────────

export class GoogleProvider implements AIProvider {
  readonly id = 'google' as const;
  readonly displayName = 'Google (Gemini / Antigravity)';

  private endpointError?: string;
  private discoveryRevision = 0;
  private enabled: boolean = false;
  private useAntigravity: boolean = false;
  private geminiApiKey: string = '';
  /** API-key mode: the models the key can use, as last read from the Gemini API. */
  private liveModels: ProviderModelInfo[] | null = null;
  private liveModelsReadAt = 0;
  private liveModelsKey = '';
  private modelsUrl = GEMINI_MODELS_URL;
  private readonly signatures = new SignatureMemory();
  private accounts: GoogleOAuthAccount[] = [];
  private endpointStyle: 'antigravity' | 'gemini-cli' = 'antigravity';
  private endpointOverride: string = '';

  isConfigured(): boolean {
    if (!this.enabled) return false;
    if (this.useAntigravity) {
      return this.accounts.some((a) => a.healthy && a.refreshToken.length > 0);
    }
    return this.geminiApiKey.length > 0;
  }

  configure(config: ProviderConfig): void {
    this.endpointError = config.baseUrl?.trim() ? credentialTransportError(config.baseUrl) : undefined;
    this.enabled = config.enabled;
    const base = config.baseUrl?.trim().replace(/\/+$/, '');
    const modelsUrl = base ? base + (/\/v[0-9]+(?:beta)?$/.test(base) ? '/models' : '/v1beta/models') : GEMINI_MODELS_URL;
    const gCfg = config.google ?? { accounts: [], useAntigravity: false, endpointStyle: 'antigravity' };
    const key = (gCfg.geminiApiKey ?? config.apiKey ?? '').trim();
    if (modelsUrl !== this.modelsUrl || key !== this.geminiApiKey || gCfg.useAntigravity !== this.useAntigravity) {
      this.discoveryRevision++;
      this.liveModels = null;
    }
    this.modelsUrl = modelsUrl;
    this.useAntigravity = gCfg.useAntigravity;
    this.geminiApiKey = key;
    this.accounts = gCfg.accounts ?? [];
    this.endpointStyle = gCfg.endpointStyle ?? 'antigravity';
    this.endpointOverride = gCfg.endpointOverride ?? '';
    const secrets: Array<string | undefined> = [this.geminiApiKey];
    for (const acct of this.accounts) {
      secrets.push(acct.refreshToken, acct.accessToken);
    }
    addRuntimeSecretValues(secrets);
  }

  dispose(): void {
    // No persistent connections
  }

  // ── Model Discovery ─────────────────────────────────────────────────────

  async listModels(): Promise<ProviderModelInfo[]> {
    if (this.endpointError && !this.useAntigravity) throw new Error(this.endpointError);
    const revision = this.discoveryRevision;
    // With an API key, Google itself says which models there are; the built-in list
    // below goes out of date and is only what is shown when that cannot be read.
    if (!this.useAntigravity && this.geminiApiKey) {
      if (this.liveModels && this.liveModelsKey === this.geminiApiKey && Date.now() - this.liveModelsReadAt < 10 * 60_000) return this.liveModels;
      try {
        const live = await fetchGeminiModels(this.geminiApiKey, undefined, this.modelsUrl);
        if (revision !== this.discoveryRevision) return [];
        if (live.length > 0) {
          this.liveModels = live;
          this.liveModelsKey = this.geminiApiKey;
          this.liveModelsReadAt = Date.now();
          return live;
        }
      } catch (err: unknown) {
        log.warn(`[GoogleProvider] Could not read the model list: ${describeError(err)}`);
      }
    }

    const models: ProviderModelInfo[] = [
      // Gemini 3 family
      {
        id: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro',
        provider: 'google',
        supportsTools: true,
        supportsThinking: true,
        contextLength: 1_000_000,
        family: 'gemini-3',
        isFree: this.useAntigravity,
        metadata: {},
      },
      {
        id: 'gemini-3-flash',
        displayName: 'Gemini 3 Flash',
        provider: 'google',
        supportsTools: true,
        supportsThinking: true,
        contextLength: 1_000_000,
        family: 'gemini-3',
        isFree: this.useAntigravity,
        metadata: {},
      },
      // Gemini 2.5 family
      {
        id: 'gemini-2.5-pro-preview-06-05',
        displayName: 'Gemini 2.5 Pro',
        provider: 'google',
        supportsTools: true,
        supportsThinking: true,
        contextLength: 1_048_576,
        family: 'gemini-2.5',
        isFree: this.useAntigravity,
        metadata: {},
      },
      {
        id: 'gemini-2.5-flash-preview-05-20',
        displayName: 'Gemini 2.5 Flash',
        provider: 'google',
        supportsTools: true,
        supportsThinking: true,
        contextLength: 1_048_576,
        family: 'gemini-2.5',
        isFree: this.useAntigravity,
        metadata: {},
      },
    ];

    // Antigravity also provides access to Claude models via Google's backend
    if (this.useAntigravity) {
      models.push(
        {
          id: 'claude-opus-4-6-thinking',
          displayName: 'Claude Opus 4.6 (via Antigravity)',
          provider: 'google',
          supportsTools: true,
          supportsThinking: true,
          contextLength: 200_000,
          family: 'claude',
          isFree: true,
          metadata: { note: 'Proxied through Google Antigravity' },
        },
        {
          id: 'claude-sonnet-4-6',
          displayName: 'Claude Sonnet 4.6 (via Antigravity)',
          provider: 'google',
          supportsTools: true,
          supportsThinking: false,
          contextLength: 200_000,
          family: 'claude',
          isFree: true,
          metadata: { note: 'Proxied through Google Antigravity' },
        },
      );
    }

    return models;
  }

  // ── Streaming ─────────────────────────────────────────────────────────────

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderStreamChunk> {
    if (this.endpointError && !this.useAntigravity) {
      yield { type: 'error', error: this.endpointError };
      return;
    }
    const modelFamily = this.getModelFamily(request.model);
    let url: string;
    let headers: Record<string, string>;

    if (this.useAntigravity) {
      // Antigravity OAuth mode
      const tokenResult = await this.getAccessToken(modelFamily);
      if (!tokenResult) {
        yield { type: 'error', error: 'No healthy Antigravity account available' };
        return;
      }

      const endpoint = this.endpointOverride ||
        (this.endpointStyle === 'gemini-cli' ? GEMINI_CLI_ENDPOINT : ANTIGRAVITY_ENDPOINT);
      url = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;
      headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${tokenResult.token}`,
      };
    } else {
      // Standard Gemini API key mode
      const modelPath = request.model.replace(/^models\//, '');
      url = `${this.modelsUrl}/${modelPath}:streamGenerateContent?alt=sse`;
      headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.geminiApiKey,
      };
    }

    const body = this.buildGeminiBody(request);

    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'error',
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      const msg = describeError(err);
      yield { type: 'error', error: `Google API request failed: ${msg}` };
      return;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const statusCode = res.status;

      // Track rate limits for Antigravity
      if (this.useAntigravity && (statusCode === 429 || statusCode === 503 || statusCode === 529 || statusCode === 500)) {
        const reason = this.parseRateLimitReason(statusCode, errText);
        const account = this.selectAccount(modelFamily);
        if (account) {
          this.recordRateLimit(account, modelFamily, reason);
        }
        yield {
          type: 'error',
          error: `Google API ${statusCode}: ${errText}`,
          statusCode,
          isRateLimit: true,
          rateLimitReason: reason,
        };
        return;
      }

      yield { type: 'error', error: googleErrorText(statusCode, errText), statusCode };
      return;
    }

    const reader = res.body;
    if (!reader) {
      yield { type: 'error', error: 'No response body from Google API' };
      return;
    }

    yield* this.parseGeminiSSE(reader, request.signal);
  }

  // ── Tool Format Translation ─────────────────────────────────────────────

  formatToolsForProvider(tools: UnifiedToolDef[]): unknown {
    const functionDeclarations = tools.map((tool) => ({
      name: tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
      description: tool.description,
      parameters: this.toGeminiSchema(tool.parameters),
    }));

    return [{ functionDeclarations }];
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // OAuth Flow Helpers (called by IPC handler, not by stream directly)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Build the Google OAuth authorization URL with PKCE challenge.
   * Returns the URL to open in a browser window and the state for callback matching.
   */
  buildAuthorizationUrl(projectId: string = ''): GoogleOAuthAuthorization {
    const codeVerifier = this.generateCodeVerifier();
    const codeChallenge = this.generateCodeChallenge(codeVerifier);

    const state = Buffer.from(JSON.stringify({
      verifier: codeVerifier,
      projectId,
      nonce: crypto.randomUUID(),
    })).toString('base64url');

    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set('client_id', ANTIGRAVITY_CLIENT_ID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', ANTIGRAVITY_REDIRECT_URI);
    url.searchParams.set('scope', ANTIGRAVITY_SCOPES.join(' '));
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('state', state);

    return { authUrl: url.toString(), codeVerifier, state };
  }

  /**
   * Exchange an OAuth authorization code for tokens.
   * Returns the new account to be stored in config.
   */
  async exchangeAuthCode(code: string, state: string): Promise<GoogleOAuthAccount> {
    let parsed: { verifier: string; projectId: string };
    try {
      parsed = JSON.parse(Buffer.from(state, 'base64url').toString());
    } catch (_e: unknown) {
      throw new Error('Invalid OAuth state parameter');
    }

    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        client_id: ANTIGRAVITY_CLIENT_ID,
        client_secret: ANTIGRAVITY_CLIENT_SECRET,
        code,
        grant_type: 'authorization_code',
        redirect_uri: ANTIGRAVITY_REDIRECT_URI,
        code_verifier: parsed.verifier,
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text().catch(() => '');
      throw new Error(`Token exchange failed (${tokenRes.status}): ${errText}`);
    }

    const tokenData = (await tokenRes.json()) as GoogleOAuthTokenResponse;

    // Fetch user email for display
    let email = 'unknown@gmail.com';
    try {
      const userInfoRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { 'Authorization': `Bearer ${tokenData.access_token}` },
      });
      if (userInfoRes.ok) {
        const userInfo = (await userInfoRes.json()) as GoogleUserInfo;
        email = userInfo.email;
      }
    } catch (_e: unknown) {
      log.warn('[GoogleProvider] Failed to fetch user info:', _e);
    }

    // Fetch project ID if not provided
    let projectId = parsed.projectId;
    if (!projectId) {
      try {
        projectId = await this.fetchProjectId(tokenData.access_token);
      } catch (_e: unknown) {
        log.warn('[GoogleProvider] Failed to fetch project ID:', _e);
        projectId = '';
      }
    }

    return {
      email,
      refreshToken: tokenData.refresh_token,
      projectId,
      accessToken: tokenData.access_token,
      tokenExpiresAt: Date.now() + (tokenData.expires_in * 1000),
      rateLimits: {},
      healthy: true,
    };
  }

  /** Get current accounts (for Settings UI display) */
  getAccounts(): GoogleOAuthAccount[] {
    return this.accounts;
  }

  /** Add an account (after OAuth flow) */
  addAccount(account: GoogleOAuthAccount): void {
    // Remove existing account with same email
    this.accounts = this.accounts.filter((a) => a.email !== account.email);
    this.accounts.push(account);
    addRuntimeSecretValues([account.refreshToken, account.accessToken]);
  }

  /** Remove an account */
  removeAccount(email: string): void {
    this.accounts = this.accounts.filter((a) => a.email !== email);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: Token Management
  // ═══════════════════════════════════════════════════════════════════════════

  private async getAccessToken(
    modelFamily: string,
  ): Promise<{ token: string; projectId: string } | null> {
    const account = this.selectAccount(modelFamily);
    if (!account) return null;

    // Check if existing access token is still valid (with 5min buffer)
    if (account.accessToken && account.tokenExpiresAt && account.tokenExpiresAt > Date.now() + 300_000) {
      return { token: account.accessToken, projectId: account.projectId };
    }

    // Refresh the token
    try {
      await this.refreshAccessToken(account);
      if (account.accessToken) {
        return { token: account.accessToken, projectId: account.projectId };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[GoogleProvider] Token refresh failed for ${account.email}: ${msg}`);
      account.healthy = false;
    }

    // Try next account
    const fallback = this.accounts.find(
      (a) => a !== account && a.healthy && a.refreshToken.length > 0,
    );
    if (fallback) {
      try {
        await this.refreshAccessToken(fallback);
        if (fallback.accessToken) {
          return { token: fallback.accessToken, projectId: fallback.projectId };
        }
      } catch (_e: unknown) {
        log.error('[GoogleProvider] Fallback account refresh also failed');
      }
    }

    return null;
  }

  private async refreshAccessToken(account: GoogleOAuthAccount): Promise<void> {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: account.refreshToken,
        client_id: ANTIGRAVITY_CLIENT_ID,
        client_secret: ANTIGRAVITY_CLIENT_SECRET,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');

      // Check for revoked token
      if (errText.includes('invalid_grant')) {
        account.healthy = false;
        throw new Error(`Token revoked for ${account.email}`);
      }

      throw new Error(`Token refresh failed (${res.status}): ${errText}`);
    }

    const data = (await res.json()) as { access_token: string; expires_in: number };
    account.accessToken = data.access_token;
    account.tokenExpiresAt = Date.now() + (data.expires_in * 1000);
    addRuntimeSecretValues([data.access_token]);
  }

  private async fetchProjectId(accessToken: string): Promise<string> {
    const res = await fetch(
      'https://cloudresourcemanager.googleapis.com/v1/projects?filter=lifecycleState%3AACTIVE&pageSize=1',
      { headers: { 'Authorization': `Bearer ${accessToken}` } },
    );

    if (!res.ok) return '';

    const data = (await res.json()) as { projects?: Array<{ projectId: string }> };
    return data.projects?.[0]?.projectId ?? '';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: Account Rotation & Rate Limits
  // ═══════════════════════════════════════════════════════════════════════════

  private selectAccount(modelFamily: string): GoogleOAuthAccount | null {
    const now = Date.now();
    const eligible = this.accounts.filter((a) => {
      if (!a.healthy || !a.refreshToken) return false;
      const rl = a.rateLimits[modelFamily];
      if (rl && rl.backoffUntil > now) return false;
      return true;
    });

    if (eligible.length > 0) return eligible[0];

    // All accounts rate-limited — pick the one with earliest backoff expiry
    const rateLimited = this.accounts
      .filter((a) => a.healthy && a.refreshToken.length > 0)
      .sort((a, b) => {
        const aBackoff = a.rateLimits[modelFamily]?.backoffUntil ?? 0;
        const bBackoff = b.rateLimits[modelFamily]?.backoffUntil ?? 0;
        return aBackoff - bBackoff;
      });

    return rateLimited[0] ?? null;
  }

  private recordRateLimit(
    account: GoogleOAuthAccount,
    modelFamily: string,
    reason: RateLimitReason,
  ): void {
    const existing: RateLimitState = account.rateLimits[modelFamily] ?? {
      backoffUntil: 0,
      consecutiveHits: 0,
    };

    existing.consecutiveHits++;
    existing.lastReason = reason;

    let backoffMs: number;
    switch (reason) {
      case 'QUOTA_EXHAUSTED': {
        const idx = Math.min(existing.consecutiveHits - 1, QUOTA_EXHAUSTED_BACKOFFS.length - 1);
        backoffMs = QUOTA_EXHAUSTED_BACKOFFS[idx];
        break;
      }
      case 'RATE_LIMIT_EXCEEDED':
        backoffMs = RATE_LIMIT_EXCEEDED_BACKOFF;
        break;
      case 'MODEL_CAPACITY_EXHAUSTED':
        backoffMs = MODEL_CAPACITY_EXHAUSTED_BASE_BACKOFF + Math.random() * 15_000;
        break;
      case 'SERVER_ERROR':
        backoffMs = SERVER_ERROR_BACKOFF;
        break;
      default:
        backoffMs = RATE_LIMIT_EXCEEDED_BACKOFF;
    }

    existing.backoffUntil = Date.now() + backoffMs;
    account.rateLimits[modelFamily] = existing;

    log.warn(
      `[GoogleProvider] Rate limit recorded for ${account.email} (${modelFamily}): ` +
      `reason=${reason}, backoff=${Math.round(backoffMs / 1000)}s`,
    );
  }

  private parseRateLimitReason(status: number, body: string): RateLimitReason {
    const lower = body.toLowerCase();
    if (status === 529 || status === 503) return 'MODEL_CAPACITY_EXHAUSTED';
    if (status === 500) return 'SERVER_ERROR';
    if (lower.includes('capacity')) return 'MODEL_CAPACITY_EXHAUSTED';
    if (lower.includes('per minute')) return 'RATE_LIMIT_EXCEEDED';
    if (lower.includes('exhausted')) return 'QUOTA_EXHAUSTED';
    if (status === 429) return 'RATE_LIMIT_EXCEEDED';
    return 'UNKNOWN';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: Request Building
  // ═══════════════════════════════════════════════════════════════════════════

  private buildGeminiBody(request: ProviderRequest): Record<string, unknown> {
    const { contents, systemInstruction } = this.convertMessages(request.messages);
    const body: Record<string, unknown> = { contents };

    // System instruction
    if (systemInstruction) {
      body.systemInstruction = systemInstruction;
    }

    // Model name (required for Antigravity, optional for standard)
    if (this.useAntigravity) {
      const modelPath = request.model.startsWith('models/')
        ? request.model
        : `models/${request.model}`;
      body.model = modelPath;
    }

    // Tools
    if (request.tools && request.tools.length > 0) {
      body.tools = this.formatToolsForProvider(request.tools);

      // Claude models via Antigravity need VALIDATED mode for tool calling
      if (this.isClaudeModel(request.model)) {
        body.toolConfig = {
          functionCallingConfig: { mode: 'VALIDATED' },
        };
      }
    }

    if (request.enableWebSearch) {
      if (Array.isArray(body.tools)) {
        (body.tools as unknown[]).push({ googleSearch: {} });
      } else {
        body.tools = [{ googleSearch: {} }];
      }
    }

    // Generation config
    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;

    if (request.format === 'json') {
      generationConfig.responseMimeType = 'application/json';
    } else if (request.format && typeof request.format === 'object') {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseSchema = sanitizeGeminiSchema(request.format);
    }

    // Thinking config
    if (request.enableThinking) {
      const thinkingConfig: Record<string, unknown> = {};

      if (this.isClaudeModel(request.model)) {
        thinkingConfig.include_thoughts = true;
        if (request.thinkingBudget) thinkingConfig.thinking_budget = request.thinkingBudget;
      } else if (this.isGemini3Model(request.model)) {
        thinkingConfig.includeThoughts = true;
        thinkingConfig.thinkingLevel = request.thinkingBudget && request.thinkingBudget > 16384
          ? 'high'
          : request.thinkingBudget && request.thinkingBudget > 8192
            ? 'medium'
            : 'low';
      } else {
        // Gemini 2.5
        thinkingConfig.includeThoughts = true;
        if (request.thinkingBudget) thinkingConfig.thinkingBudget = request.thinkingBudget;
      }

      generationConfig.thinkingConfig = thinkingConfig;
    }

    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    return body;
  }

  private convertMessages(
    messages: import('./types').ProviderMessage[],
  ): { contents: unknown[]; systemInstruction?: unknown } {
    const contents: unknown[] = [];
    let systemInstruction: unknown = undefined;

    for (const msg of messages) {
      if (msg.role === 'system') {
        // Concatenate multiple system messages (base prompt + context + memory)
        if (systemInstruction && (systemInstruction as { parts: { text: string }[] }).parts) {
          const existing = (systemInstruction as { parts: { text: string }[] }).parts;
          existing.push({ text: msg.content });
        } else {
          systemInstruction = { parts: [{ text: msg.content }] };
        }
        continue;
      }

      if (msg.role === 'user') {
        const parts: unknown[] = [];
        if (msg.contentParts && msg.contentParts.length > 0) {
          for (const part of msg.contentParts) {
            if (part.type === 'text') {
              parts.push({ text: part.text });
            } else if (part.type === 'image') {
              parts.push({
                inlineData: {
                  mimeType: part.source.media_type,
                  data: part.source.data,
                },
              });
            } else if (part.type === 'document') {
              parts.push({
                inlineData: {
                  mimeType: part.source.media_type,
                  data: part.source.data,
                },
              });
            } else if (part.type === 'media') {
              if (part.source.type === 'file_uri') {
                parts.push({
                  fileData: {
                    mimeType: part.source.media_type,
                    fileUri: part.source.data,
                  },
                });
              } else {
                parts.push({
                  inlineData: {
                    mimeType: part.source.media_type,
                    data: part.source.data,
                  },
                });
              }
            }
          }
        } else {
          parts.push({ text: msg.content });
        }
        contents.push({ role: 'user', parts });
        continue;
      }

      if (msg.role === 'assistant') {
        const parts: unknown[] = [];
        if (msg.content) {
          parts.push({ text: msg.content });
        }
        // Append function calls if present
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            // The signature the model sent with this call goes back with it, unchanged.
            const thoughtSignature = this.signatures.recall(tc.id);
            parts.push({
              functionCall: { name: tc.name, args: tc.arguments },
              ...(thoughtSignature ? { thoughtSignature } : {}),
            });
          }
        }
        contents.push({ role: 'model', parts });
        continue;
      }

      if (msg.role === 'tool') {
        // Tool results in Gemini format — merge consecutive tool results into a single
        // user turn so parallel tool calls satisfy Gemini's strict alternating-roles rule (D-10).
        const newParts: unknown[] = [{
          functionResponse: {
            name: msg.toolName ?? 'unknown',
            response: { output: msg.content },
          },
        }];
        if (msg.contentParts && msg.contentParts.length > 0) {
          for (const part of msg.contentParts) {
            if (part.type === 'image' && part.source.data) {
              newParts.push({
                inlineData: {
                  mimeType: part.source.media_type,
                  data: part.source.data,
                },
              });
            }
          }
        }
        const prev = contents.length > 0
          ? (contents[contents.length - 1] as { role?: string; parts?: unknown[] })
          : undefined;
        const prevIsToolTurn = Boolean(
          prev &&
          prev.role === 'user' &&
          Array.isArray(prev.parts) &&
          prev.parts.some((p) => typeof p === 'object' && p !== null && 'functionResponse' in p),
        );
        if (prevIsToolTurn && prev && Array.isArray(prev.parts)) {
          prev.parts.push(...newParts);
        } else {
          contents.push({
            role: 'user',
            parts: newParts,
          });
        }
        continue;
      }
    }

    return { contents, systemInstruction };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: SSE Parsing
  // ═══════════════════════════════════════════════════════════════════════════

  private async *parseGeminiSSE(
    reader: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): AsyncGenerator<ProviderStreamChunk> {
    const decoder = new TextDecoder();
    let buffer = '';
    let usage: TokenUsage | undefined;
    const citations: CitationRef[] = [];
    const seenCitationUrls = new Set<string>();

    for await (const chunk of reader as AsyncIterable<Uint8Array>) {
      if (signal?.aborted) break;

      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const json = line.slice(5).trim();
        if (!json || json === '[DONE]') continue;

        let parsed: GeminiStreamChunk;
        try {
          parsed = JSON.parse(json) as GeminiStreamChunk;
        } catch (_e: unknown) {
          continue;
        }

        // Error response
        if (parsed.error) {
          yield {
            type: 'error',
            error: `Gemini error ${parsed.error.code}: ${parsed.error.message}`,
            statusCode: parsed.error.code,
          };
          continue;
        }

        // Usage metadata
        if (parsed.usageMetadata) {
          const cached = parsed.usageMetadata.cachedContentTokenCount;
          usage = {
            promptTokens: parsed.usageMetadata.promptTokenCount ?? 0,
            completionTokens: parsed.usageMetadata.candidatesTokenCount ?? 0,
            totalTokens: parsed.usageMetadata.totalTokenCount ?? 0,
            ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}),
          };
        }

        // Process candidates
        if (parsed.candidates) {
          for (const candidate of parsed.candidates) {
            // Collect grounded search citations if present
            if (candidate.groundingMetadata?.groundingChunks) {
              for (const gc of candidate.groundingMetadata.groundingChunks) {
                const uri = gc.web?.uri;
                if (uri && !seenCitationUrls.has(uri)) {
                  seenCitationUrls.add(uri);
                  citations.push({ title: gc.web?.title || uri, url: uri });
                }
              }
            }

            if (!candidate.content?.parts) continue;

            for (const part of candidate.content.parts) {
              // Thinking text
              if (part.thought && part.text) {
                yield { type: 'thinking', text: part.text };
                continue;
              }

              // Regular text
              if (part.text && !part.thought) {
                yield { type: 'text', text: part.text };
                continue;
              }

              // Function call
              if (part.functionCall) {
                const callId = crypto.randomUUID().slice(0, 8);
                this.signatures.remember(callId, part.thoughtSignature);
                yield {
                  type: 'tool_calls',
                  toolCalls: [{
                    id: callId,
                    name: part.functionCall.name,
                    arguments: part.functionCall.args,
                  }],
                };
                continue;
              }
            }

            // Finish reason
            if (candidate.finishReason && candidate.finishReason !== 'STOP') {
              // SAFETY, RECITATION, OTHER, MAX_TOKENS, etc.
              if (candidate.finishReason === 'MAX_TOKENS') {
                if (citations.length > 0) {
                  yield { type: 'citations', citations };
                }
                yield { type: 'done', doneReason: 'length', usage };
                return;
              }
              if (candidate.finishReason === 'SAFETY' || candidate.finishReason === 'RECITATION') {
                yield { type: 'error', error: `Response blocked: ${candidate.finishReason}`, isRateLimit: false };
                return;
              }
            }
          }
        }
      }
    }

    if (citations.length > 0) {
      yield { type: 'citations', citations };
    }

    // Final done event
    yield { type: 'done', doneReason: signal?.aborted ? 'abort' : 'stop', usage };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: Gemini Schema Translation
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Convert JSON Schema to Gemini-compatible schema format.
   * Gemini requires UPPERCASE types and rejects many JSON Schema fields.
   */
  private toGeminiSchema(schema: unknown): unknown {
    if (!schema || typeof schema !== 'object') {
      return { type: 'OBJECT', properties: {} };
    }

    const input = schema as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    const propertyNames = new Set<string>();

    // Collect property names first (for required field validation)
    if (input.properties && typeof input.properties === 'object') {
      for (const key of Object.keys(input.properties as Record<string, unknown>)) {
        propertyNames.add(key);
      }
    }

    for (const [key, value] of Object.entries(input)) {
      // Skip unsupported fields
      if (UNSUPPORTED_SCHEMA_FIELDS.has(key)) continue;

      if (key === 'type' && typeof value === 'string') {
        result[key] = value.toUpperCase();
      } else if (key === 'properties' && typeof value === 'object' && value !== null) {
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
          props[propName] = this.toGeminiSchema(propSchema);
        }
        result[key] = props;
      } else if (key === 'items' && typeof value === 'object') {
        result[key] = this.toGeminiSchema(value);
      } else if (key === 'required' && Array.isArray(value)) {
        // Only include required properties that actually exist
        const validRequired = value.filter(
          (prop): prop is string => typeof prop === 'string' && propertyNames.has(prop),
        );
        if (validRequired.length > 0) result[key] = validRequired;
      } else if (key === 'enum' && Array.isArray(value)) {
        result[key] = value;
      } else if (key === 'description' && typeof value === 'string') {
        result[key] = value;
      } else if (key === 'format' && typeof value === 'string') {
        result[key] = value;
      } else if (key === 'minimum' || key === 'maximum' || key === 'minItems' || key === 'maxItems') {
        result[key] = value;
      }
    }

    // Gemini requires ARRAY types to have items
    if (result.type === 'ARRAY' && !result.items) {
      result.items = { type: 'STRING' };
    }

    // Ensure OBJECT types have properties
    if (result.type === 'OBJECT' && !result.properties) {
      result.properties = {};
    }

    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: Model Classification
  // ═══════════════════════════════════════════════════════════════════════════

  private getModelFamily(model: string): string {
    const lower = model.toLowerCase();
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('gemini-3')) return 'gemini-3';
    if (lower.includes('gemini-2.5')) return 'gemini-2.5';
    return 'gemini';
  }

  private isClaudeModel(model: string): boolean {
    return model.toLowerCase().includes('claude');
  }

  private isGemini3Model(model: string): boolean {
    return model.toLowerCase().includes('gemini-3');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private: PKCE Helpers
  // ═══════════════════════════════════════════════════════════════════════════

  private generateCodeVerifier(): string {
    return crypto.randomBytes(32).toString('base64url');
  }

  private generateCodeChallenge(verifier: string): string {
    return crypto.createHash('sha256').update(verifier).digest('base64url');
  }
}

/**
 * Recursively strip JSON Schema fields rejected by Gemini's responseSchema validator
 * (`additionalProperties` and `$schema`).
 */
export function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeGeminiSchema(item));
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'additionalProperties' || key === '$schema') continue;
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeGeminiSchema(propSchema);
      }
      out[key] = props;
    } else {
      out[key] = sanitizeGeminiSchema(value);
    }
  }
  return out;
}
