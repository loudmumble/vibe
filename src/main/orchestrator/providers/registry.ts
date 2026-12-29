/**
 * Provider Registry — manages all AI provider instances and aggregates models.
 *
 * Handles:
 * - Provider lifecycle (create, configure, dispose)
 * - Model listing across all enabled providers
 * - Provider lookup by ID
 * - Per-agent model override resolution
 * - Config persistence helpers
 */

import log from 'electron-log';
import type {
  ProviderId,
  AIProvider,
  ProviderConfig,
  ProviderModelInfo,
  ProviderSettings,
  AgentModelOverride,
  KvCacheType,
} from './types';
import { ALL_PROVIDER_IDS, DEFAULT_OLLAMA_URL } from './types';
import { setRuntimeSecretValues, setSecretRedactionEnabled } from '../secret-redactor';
import { providerFailover } from '../provider-failover';
import { OllamaProvider } from './ollama';
import { AnthropicProvider } from './anthropic';
import { OpenAIProvider } from './openai';
import { GoogleProvider } from './google';
import { OpenRouterProvider } from './openrouter';
import { LlamaCppProvider } from './llamacpp';
import { LocalEndpointsProvider } from './local-endpoints';
import { GPUPoolRouter } from './gpu-pool-router';

// ─── Default Settings ───────────────────────────────────────────────────────

export function createDefaultProviderSettings(): ProviderSettings {
  return {
    providers: {
      ollama: { id: 'ollama', enabled: true, baseUrl: DEFAULT_OLLAMA_URL },
      anthropic: { id: 'anthropic', enabled: false },
      openai: { id: 'openai', enabled: false },
      google: {
        id: 'google',
        enabled: false,
        google: {
          accounts: [],
          endpointStyle: 'antigravity',
          useAntigravity: true,
        },
      },
      openrouter: { id: 'openrouter', enabled: false },
      llamacpp: {
        id: 'llamacpp',
        enabled: false,
        baseUrl: 'http://localhost:11435',
        llamacpp: {
          mode: 'server',
          baseUrl: 'http://localhost:11435',
          binaryPath: '',
          args: [],
          contextSize: 32768,
        },
      },
      local_endpoint: {
        id: 'local_endpoint',
        enabled: false,
        localEndpoints: [],
      },
    },
    agentModelOverrides: {},
    agentThinkingOverrides: {},
    defaultProvider: 'llamacpp',
    defaultModel: '',
    defaultReasoningEffort: 'medium',
    ollamaParallelSlots: 1,
    maxContextBudget: 32000,
    localModelMode: true,
    gpuPool: {
      enabled: false,
      endpoints: [],
    },
    kvCacheType: 'f16' as KvCacheType,
    dualModelEnabled: false,
    ralphLoopEnabled: false,
    ultraworkEnabled: false,
    gstackEnabled: false,
    useFullSystemPrompt: false,
    mythosLoopCount: 5,
    autoApprove: false,
    pathJailOverride: false,
    secretRedactionEnabled: true,
    fallbackProviders: [],
    idleCompactAfterSeconds: 0,
    maxIterOverride: undefined,
    maxIterOverrideVersion: 2,
  };
}

// ─── ProviderRegistry ───────────────────────────────────────────────────────

export class ProviderRegistry {
  private providers: Map<ProviderId, AIProvider> = new Map();
  private cachedModels: Map<ProviderId, ProviderModelInfo[]> = new Map();
  private providerGeneration: Map<ProviderId, number> = new Map();
  private settings: ProviderSettings;
  private gpuPoolRouter: GPUPoolRouter | null = null;
  private settingsReconciled: boolean = false;
  private activeKeyIndex = new Map<ProviderId, number>();
  private lastCatalogRefreshAt = new Map<ProviderId, number>();

  /** Change the live credential without changing the saved pool or clearing cooldowns. */
  selectProviderKey(provider: AIProvider, index: number, config: ProviderConfig): void {
    if (this.providers.get(provider.id) !== provider) {
      provider.configure(config);
      return;
    }
    const current = this.settings.providers[provider.id];
    const primary = (current.google?.geminiApiKey ?? current.apiKey)?.trim();
    if ((this.activeKeyIndex.get(provider.id) ?? (primary ? 0 : -1)) === index) return;
    this.activeKeyIndex.set(provider.id, index);
    provider.configure(config);
    // Rotation changes the live credential, not the saved configuration. Keep
    // callers awaiting an in-flight discovery attached to the replacement, but
    // retain an already-populated catalog stale-while-revalidate so turns do
    // not lose model metadata or block TTFT on redundant discovery storms.
    const previous = this.discovery.get(provider.id);
    this.discovery.delete(provider.id);
    if (previous?.generation === this.getProviderGeneration(provider.id)) {
      this.cachedModels.delete(provider.id);
      previous.replace(this.discover(provider, previous.generation));
    } else if (this.cachedModels.has(provider.id)) {
      const cached = this.cachedModels.get(provider.id);
      const lastRefresh = this.lastCatalogRefreshAt.get(provider.id) ?? 0;
      if (!cached || cached.length === 0 || Date.now() - lastRefresh >= 60_000) {
        void this.refreshProviderModels(provider.id);
      }
    }
  }

  private discovery = new Map<ProviderId, {
    generation: number;
    pending: Promise<ProviderModelInfo[]>;
    replace: (next: Promise<ProviderModelInfo[]>) => void;
  }>();

  private discover(provider: AIProvider, generation: number): Promise<ProviderModelInfo[]> {
    const current = this.discovery.get(provider.id);
    if (current?.generation === generation) return current.pending;
    let replace!: (next: ProviderModelInfo[] | Promise<ProviderModelInfo[]>) => void;
    let fail!: (error: unknown) => void;
    const pending = new Promise<ProviderModelInfo[]>((resolve, reject) => {
      replace = resolve;
      fail = reject;
    });
    const entry = { generation, pending, replace };
    this.discovery.set(provider.id, entry);
    // Check identity and publish synchronously. A replaced request must never
    // populate the cache, even if its response was already queued.
    const run = async () => {
      try {
        const models = await provider.listModels();
        if (this.discovery.get(provider.id) === entry && this.getProviderGeneration(provider.id) === generation) {
          this.cachedModels.set(provider.id, models);
          this.lastCatalogRefreshAt.set(provider.id, Date.now());
          this.reconcileStaleLocalModels(provider.id);
        }
        replace(models);
      } catch (err) {
        fail(err);
      } finally {
        if (this.discovery.get(provider.id) === entry) this.discovery.delete(provider.id);
      }
    };
    void run();
    return pending;
  }

  private bumpGeneration(providerId: ProviderId): number {
    const next = (this.providerGeneration.get(providerId) ?? 0) + 1;
    this.providerGeneration.set(providerId, next);
    return next;
  }

  getProviderGeneration(providerId: ProviderId): number {
    return this.providerGeneration.get(providerId) ?? 0;
  }

  constructor(settings?: ProviderSettings) {
    this.settings = settings ?? createDefaultProviderSettings();
    this.initializeProviders();
    this.applyGPUPoolSettings(this.settings);
    this.syncSecretRedactor(this.settings);
  }

  private syncSecretRedactor(settings: ProviderSettings): void {
    setSecretRedactionEnabled(settings.secretRedactionEnabled !== false);
    const secrets: string[] = [];
    if (settings.providers) {
      for (const conf of Object.values(settings.providers)) {
        if (!conf) continue;
        if (typeof conf.apiKey === 'string' && conf.apiKey.trim()) secrets.push(conf.apiKey.trim());
        if (Array.isArray(conf.apiKeys)) {
          for (const k of conf.apiKeys) {
            if (typeof k === 'string' && k.trim()) secrets.push(k.trim());
          }
        }
        if (conf.google?.geminiApiKey) secrets.push(conf.google.geminiApiKey);
        if (Array.isArray(conf.google?.accounts)) {
          for (const acct of conf.google.accounts) {
            if (acct?.refreshToken) secrets.push(acct.refreshToken);
            if (acct?.accessToken) secrets.push(acct.accessToken);
          }
        }
        if (Array.isArray(conf.localEndpoints)) {
          for (const ep of conf.localEndpoints) {
            if (typeof ep?.apiKey === 'string' && ep.apiKey.trim()) {
              secrets.push(ep.apiKey.trim());
            }
          }
        }
      }
    }
    setRuntimeSecretValues(secrets);
  }

  private initializeProviders(): void {
    this.providers.set('ollama', new OllamaProvider());
    this.providers.set('anthropic', new AnthropicProvider());
    this.providers.set('openai', new OpenAIProvider());
    this.providers.set('google', new GoogleProvider());
    this.providers.set('openrouter', new OpenRouterProvider());
    this.providers.set('llamacpp', new LlamaCppProvider());
    this.providers.set('local_endpoint', new LocalEndpointsProvider());

    for (const providerId of ALL_PROVIDER_IDS) {
      const config = this.settings.providers[providerId];
      if (config) {
        const provider = this.providers.get(providerId);
        if (provider) {
          provider.configure(config);
        }
      }
    }

    log.info(
      '[ProviderRegistry] Initialized: ' +
      (this.getEnabledProviderIds().join(', ') || '(none enabled)'),
    );
  }

  configureProvider(providerId: ProviderId, config: ProviderConfig): void {
    this.activeKeyIndex.delete(providerId);
    this.lastCatalogRefreshAt.delete(providerId);
    this.bumpGeneration(providerId);
    this.settings.providers[providerId] = config;
    const provider = this.providers.get(providerId);
    if (provider) {
      provider.configure(config);
      this.cachedModels.delete(providerId);
    }
    providerFailover.clearProviderHealth(providerId);
    this.syncSecretRedactor(this.settings);
  }

  updateSettings(settings: ProviderSettings): void {
    this.settings = settings;
    log.info(`[ProviderRegistry] Settings updated. Enabled providers: ${this.getEnabledProviderIds().join(', ') || 'none'}. Default provider: ${settings.defaultProvider}`);
    this.cachedModels.clear();
    this.activeKeyIndex.clear();
    this.lastCatalogRefreshAt.clear();
    providerFailover.clearProviderHealth();
    for (const providerId of ALL_PROVIDER_IDS) {
      this.bumpGeneration(providerId);
      const config = settings.providers[providerId];
      if (config) {
        const provider = this.providers.get(providerId);
        if (provider) provider.configure(config);
      }
    }
    this.applyGPUPoolSettings(settings);
    this.syncSecretRedactor(settings);
  }

  dispose(): void {
    for (const provider of this.providers.values()) {
      provider.dispose();
    }
    if (this.gpuPoolRouter) {
      this.gpuPoolRouter.dispose();
      this.gpuPoolRouter = null;
    }
  }

  getProvider(id: ProviderId): AIProvider | undefined {
    return this.providers.get(id);
  }

  getEnabledProviderIds(): ProviderId[] {
    return ALL_PROVIDER_IDS.filter((id) => {
      const provider = this.providers.get(id);
      return provider?.isConfigured() ?? false;
    });
  }

  isProviderConfigured(id: ProviderId): boolean {
    return this.providers.get(id)?.isConfigured() ?? false;
  }

  /**
   * Reconcile stale local-server model IDs (e.g. llama-server restarted with a
   * new model, or an Ollama model removed) against the live list reported by
   * the provider. Only runs when `models.length > 0` so an offline server never
   * clobbers saved settings.
   */
  private reconcileStaleLocalModels(providerId: ProviderId): boolean {
    if (providerId !== 'llamacpp' && providerId !== 'ollama') return false;
    const models = this.cachedModels.get(providerId) ?? [];
    if (models.length === 0) return false;

    let changed = false;
    const replacementId = models[0].id;

    if (
      this.settings.defaultProvider === providerId &&
      (!this.settings.defaultModel || !this.findProviderModel(providerId, this.settings.defaultModel))
    ) {
      const prev = this.settings.defaultModel || '(empty)';
      this.settings.defaultModel = replacementId;
      changed = true;
      log.info(
        `[ProviderRegistry] Reconciled stale ${providerId} defaultModel: ${prev} -> ${replacementId}`,
      );
    }

    for (const [agentId, override] of Object.entries(this.settings.agentModelOverrides)) {
      if (override.provider === providerId && !this.findProviderModel(providerId, override.model)) {
        if (this.settings.defaultProvider === providerId) {
          delete this.settings.agentModelOverrides[agentId];
          log.info(
            `[ProviderRegistry] Removed stale ${providerId} override for "${agentId}" (${override.model} no longer loaded)`,
          );
        } else {
          this.settings.agentModelOverrides[agentId] = {
            provider: providerId,
            model: replacementId,
          };
          log.info(
            `[ProviderRegistry] Updated stale ${providerId} override for "${agentId}": ${override.model} -> ${replacementId}`,
          );
        }
        changed = true;
      }
    }

    if (changed) {
      this.settingsReconciled = true;
    }
    return changed;
  }

  consumeSettingsReconciled(): boolean {
    const val = this.settingsReconciled;
    this.settingsReconciled = false;
    return val;
  }

  async refreshAllModels(): Promise<ProviderModelInfo[]> {
    const allModels: ProviderModelInfo[] = [];

    const tasks = this.getEnabledProviderIds().map(async (providerId) => {
      const provider = this.providers.get(providerId);
      if (!provider) return;
      const gen = this.getProviderGeneration(providerId);
      try {
        const models = await this.discover(provider, gen);
        if (this.getProviderGeneration(providerId) !== gen) {
          log.info(`[ProviderRegistry] Discarding stale refreshAllModels result for ${providerId} (superseded)`);
          return;
        }
        allModels.push(...models);
        log.info('[ProviderRegistry] ' + providerId + ': ' + models.length + ' models');
      } catch (err: unknown) {
        if (this.getProviderGeneration(providerId) !== gen) return;
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[ProviderRegistry] ' + providerId + ' model refresh failed: ' + msg);
        this.cachedModels.set(providerId, []);
      }
    });

    await Promise.allSettled(tasks);
    log.info('[ProviderRegistry] Total models: ' + allModels.length);
    return allModels;
  }

  async refreshProviderModels(providerId: ProviderId): Promise<ProviderModelInfo[]> {
    const provider = this.providers.get(providerId);
    if (!provider || !provider.isConfigured()) {
      this.cachedModels.set(providerId, []);
      return [];
    }
    const gen = this.getProviderGeneration(providerId);
    try {
      const models = await this.discover(provider, gen);
      if (this.getProviderGeneration(providerId) !== gen) {
        log.info(`[ProviderRegistry] Discarding stale refreshProviderModels result for ${providerId} (superseded)`);
        return this.cachedModels.get(providerId) ?? [];
      }
      return models;
    } catch (err: unknown) {
      if (this.getProviderGeneration(providerId) !== gen) {
        return this.cachedModels.get(providerId) ?? [];
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[ProviderRegistry] ' + providerId + ' refresh failed: ' + msg);
      return [];
    }
  }

  getAllModels(): ProviderModelInfo[] {
    const all: ProviderModelInfo[] = [];
    for (const models of this.cachedModels.values()) {
      all.push(...models);
    }
    return all;
  }

  getProviderModels(providerId: ProviderId): ProviderModelInfo[] {
    return this.cachedModels.get(providerId) ?? [];
  }

  findModel(modelId: string): ProviderModelInfo | undefined {
    // Exact match first (includes tag)
    for (const models of this.cachedModels.values()) {
      const found = models.find((m) => m.id === modelId);
      if (found) return found;
    }
    // Base-name fallback: "qwen3.5" matches "qwen3.5:latest" and vice versa.
    // Ollama /api/tags returns names with :tag but user configs often omit it.
    // When the request HAS a tag (e.g. "qwen3.5:9b"), only fall back to the
    // base name if the exact tag wasn't found — don't silently swap to :latest.
    const hasTag = modelId.includes(':');
    const reqBase = modelId.split(':')[0];
    if (!hasTag) {
      for (const models of this.cachedModels.values()) {
        const found = models.find((m) => m.id.split(':')[0] === reqBase);
        if (found) return found;
      }
    }
    // Placeholder resolution: 'default' is the assignment fallback used before the model
    // cache is populated (see ModelManager assignment). Resolve it to the configured
    // default provider's model (or a single-model llama.cpp server) so we recover the
    // real context window instead of falling back to a hardcoded default.
    if (modelId === 'default') {
      const defModels = this.cachedModels.get(this.settings.defaultProvider) ?? [];
      if (defModels.length > 0) return defModels[0];
      const llamacppModels = this.cachedModels.get('llamacpp') ?? [];
      if (llamacppModels.length === 1) return llamacppModels[0];
      const ollamaModels = this.cachedModels.get('ollama') ?? [];
      if (ollamaModels.length === 1) return ollamaModels[0];
    }
    // Single-model llama-server swap: if the server was restarted with a new model
    // while an agent assignment still references the old model ID, resolve to the
    // server's currently loaded single model.
    if (this.settings.defaultProvider === 'llamacpp') {
      const llamacppModels = this.cachedModels.get('llamacpp') ?? [];
      if (llamacppModels.length === 1) return llamacppModels[0];
    }
    return undefined;
  }

  findProviderModel(
    providerId: ProviderId,
    modelId: string,
  ): ProviderModelInfo | undefined {
    const models = this.cachedModels.get(providerId) ?? [];
    const exact = models.find((m) => m.id === modelId);
    if (exact) return exact;
    // Only fall back to base-name when the request has no tag
    if (!modelId.includes(':')) {
      return models.find((m) => m.id.split(':')[0] === modelId.split(':')[0]);
    }
    return undefined;
  }

  setAgentModelOverride(agentId: string, override: AgentModelOverride): void {
    this.settings.agentModelOverrides[agentId] = override;
  }

  removeAgentModelOverride(agentId: string): void {
    delete this.settings.agentModelOverrides[agentId];
  }

  getAgentModelOverride(agentId: string): AgentModelOverride | null {
    return this.settings.agentModelOverrides[agentId] ?? null;
  }

  getAllAgentModelOverrides(): Record<string, AgentModelOverride> {
    return { ...this.settings.agentModelOverrides };
  }

  resolveAgentModel(
    agentId: string,
  ): { provider: ProviderId; model: string } | null {
    const override = this.settings.agentModelOverrides[agentId];
    if (override) {
      const provider = this.providers.get(override.provider);
      if (provider?.isConfigured()) {
        const isLocal = override.provider === 'llamacpp' || override.provider === 'ollama';
        const cached = isLocal ? (this.cachedModels.get(override.provider) ?? []) : [];
        if (isLocal && cached.length > 0 && !this.findProviderModel(override.provider, override.model)) {
          if (this.settings.defaultProvider !== override.provider) {
            return { provider: override.provider, model: cached[0].id };
          }
          // Same provider as defaultProvider: fall through to defaultModel resolution
        } else {
          return { provider: override.provider, model: override.model };
        }
      } else {
        log.warn(
          '[ProviderRegistry] Override for "' + agentId + '" points to unconfigured ' +
          'provider "' + override.provider + '" — falling back',
        );
      }
    }

    if (this.settings.defaultModel && this.settings.defaultProvider) {
      const provider = this.providers.get(this.settings.defaultProvider);
      if (provider?.isConfigured()) {
        const isLocal = this.settings.defaultProvider === 'llamacpp' || this.settings.defaultProvider === 'ollama';
        const cached = isLocal ? (this.cachedModels.get(this.settings.defaultProvider) ?? []) : [];
        const model = (isLocal && cached.length > 0 && !this.findProviderModel(this.settings.defaultProvider, this.settings.defaultModel))
          ? cached[0].id
          : this.settings.defaultModel;
        return {
          provider: this.settings.defaultProvider,
          model,
        };
      }
    }

    for (const providerId of this.getEnabledProviderIds()) {
      const models = this.cachedModels.get(providerId);
      if (models && models.length > 0) {
        return { provider: providerId, model: models[0].id };
      }
    }

    return null;
  }

  getSettings(): ProviderSettings {
    return this.settings;
  }

  getProviderConfig(id: ProviderId): ProviderConfig {
    return this.settings.providers[id];
  }

  setDefaultProvider(providerId: ProviderId): void {
    this.settings.defaultProvider = providerId;
  }

  setDefaultModel(model: string): void {
    this.settings.defaultModel = model;
  }

  getGoogleProvider(): GoogleProvider {
    return this.providers.get('google') as GoogleProvider;
  }

  getGPUPoolRouter(): GPUPoolRouter | null {
    return this.gpuPoolRouter;
  }

  applyGPUPoolSettings(settings: ProviderSettings): void {
    if (settings.gpuPool?.enabled && settings.gpuPool.endpoints.length > 0) {
      if (!this.gpuPoolRouter) {
        this.gpuPoolRouter = new GPUPoolRouter();
      }
      this.gpuPoolRouter.configure(settings.gpuPool.endpoints);
      const ollamaProvider = this.providers.get('ollama') as OllamaProvider | undefined;
      if (ollamaProvider) {
        ollamaProvider.setPoolRouter(this.gpuPoolRouter);
      }
    } else if (this.gpuPoolRouter) {
      this.gpuPoolRouter.dispose();
      this.gpuPoolRouter = null;
    }
  }
}
