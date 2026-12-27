/**
 * multi-provider-router.ts
 *
 * Provider-agnostic routing engine that:
 * - Accepts ANY number of user-configured providers
 * - Routes requests based on role → provider mapping defined by the user
 * - Uses provider-specific health check endpoints (configurable per provider)
 * - Applies calibration scores when available, falls back to user preferences
 * - Persists provider configs and persona mappings to disk
 *
 * No hardcoded providers - users define their own:
 * - Ollama (:11434), llama.cpp (:11435), OpenAI, Anthropic, vLLM, TGI, etc.
 */

import log from 'electron-log';
import * as fs from 'fs';
import * as path from 'path';
import type { AgentId } from './types';
import {
  DEFAULT_OLLAMA_URL,
  normalizeLlamaCppUrl,
  normalizeOllamaEndpoint,
  resolveLlamaCppServer,
  type ProviderId,
} from './providers/types';
import { credentialTransportError } from './providers/endpoint-validation';
import { loadProviderSettings } from './settings-persistence';
import { providerFailover } from './provider-failover';
import { getGPUStats, type GPUStats } from './gpu-monitor';

// ─── Types ────────────────────────────────────────────────────────────────────

export type ModelRole = 'coding' | 'reasoning' | 'security' | 'quick' | 'vision' | 'orchestrator' | string;

/**
 * Health check configuration for a provider.
 * Different providers expose health/status on different endpoints.
 */
export interface ProviderHealthConfig {
  /** Endpoint path (e.g., '/api/ps' for Ollama, '/slots' for llama.cpp, '/health' for vLLM) */
  endpoint: string;
  /** HTTP method (default: 'GET') */
  method?: 'GET' | 'POST';
  /** Headers to include in health check request */
  headers?: Record<string, string>;
  /** Timeout in ms (default: 3000) */
  timeoutMs?: number;
  /** JSONPath-like selector to extract loaded models from response */
  modelPath?: string; // e.g., 'models[*].name', 'slots[*].model'
}

/**
 * A user-configured provider entry.
 * Fully customizable - no hardcoded provider types.
 */
export interface ProviderConfig {
  /** Unique identifier for this provider (e.g., 'ollama-fast', 'llamacpp-main', 'openai') */
  id: string;
  /** Display name shown in UI */
  name: string;
  /** Base URL (e.g., 'http://localhost:11434', 'https://api.openai.com/v1') */
  baseUrl: string;
  /** Health check configuration */
  health: ProviderHealthConfig;
  /** Which roles this provider handles (empty = any role) */
  roles: ModelRole[];
  /** Priority for role-based routing (higher = preferred for matching roles, default: 0) */
  priority: number;
  /** Max VRAM this provider can use in MB (0 = unlimited/don't track) */
  maxVRAMMB: number;
  /** Whether this provider is currently enabled */
  enabled: boolean;
  /** Optional API key for remote providers (stored encrypted in production) */
  apiKey?: string;
}

/**
 * Multi-provider configuration - user defines their own providers.
 */
export interface MultiProviderConfig {
  /** All configured providers */
  providers: ProviderConfig[];
  /** Enable automatic routing based on role and health */
  autoRoute: boolean;
  /** Prefer higher-priority providers when multiple are available for a role */
  preferHighPriority: boolean;
  /** Config file path for persistence */
  configPath?: string;
}

/**
 * Persona-to-model mapping (per-agent override).
 */
export interface PersonaModelMapping {
  personaId: AgentId;
  providerId: string;
  model: string;
  /** Optional role override */
  role?: ModelRole;
}

/**
 * Health status for a provider (runtime state).
 */
export interface ProviderHealth {
  providerId: string;
  baseUrl: string;
  isOnline: boolean;
  availableVRAMMB: number;
  loadedModels: string[];
  lastChecked: number;
  error?: string;
}

/**
 * Routing decision result.
 */
export interface RoutingDecision {
  providerId: string;
  baseUrl: string;
  model: string;
  reason: string;
  role: ModelRole;
  providerName: string;
}

/**
 * Calibration model entry (from MojoDojo benchmarks).
 */
export interface CalibrationModel {
  model: string;
  score: number;
  role: string;
  providerId: string;
}

// ─── Default Configuration ────────────────────────────────────────────────────

/**
 * Sensible defaults that users can override completely.
 * These serve as starting points, not requirements.
 */
export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434',
    health: {
      endpoint: '/api/ps',
      modelPath: 'models[*].name',
    },
    roles: ['quick', 'vision'],
    priority: 10,
    maxVRAMMB: 8192,
    enabled: true,
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp Server',
    baseUrl: 'http://localhost:11435',
    health: {
      // /v1/models exists on every llama-server and names the loaded model;
      // /slots is off unless the server is started with --slots.
      endpoint: '/v1/models',
      modelPath: 'data[*].id',
    },
    roles: ['coding', 'reasoning', 'security', 'orchestrator'],
    priority: 20,
    maxVRAMMB: 24576,
    enabled: true,
  },
];

export const DEFAULT_CONFIG: MultiProviderConfig = {
  providers: DEFAULT_PROVIDERS,
  autoRoute: true,
  preferHighPriority: true,
};

/**
 * Role → model name preferences (user-overridable).
 */
export const DEFAULT_ROLE_MODEL_PREFERENCES: Record<string, string[]> = {
  coding: ['qwen3-coder', 'codellama', 'devstral', 'deepseek-coder'],
  reasoning: ['qwen3.5-35b', 'deepseek-r1', 'magistral', 'qwen3.6-35b'],
  security: ['devstral', 'qwen3-coder', 'deepseek-coder', 'codellama'],
  quick: ['qwen3.5-9b', 'qwen3.5-7b', 'phi-4', 'gemma2-9b'],
  vision: ['llava', 'moondream', 'qwen-vl'],
  orchestrator: ['qwen3.5-35b', 'qwen3-coder', 'magistral'],
};

// ─── Persistence ──────────────────────────────────────────────────────────────

export interface RouterPersistence {
  config: MultiProviderConfig;
  personaMappings: PersonaModelMapping[];
  savedAt: string;
}

function getConfigPath(): string {
  // SA_LLM_PROVIDERS = an optional platform-global provider registry path. When set,
  // vibe reads/writes it natively so multiple tools can share one provider config.
  // Falls back to the vibe-local file when unset (no break).
  const global = process.env.SA_LLM_PROVIDERS;
  if (global) return global;
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '/tmp';
  return path.join(home, '.vibe', 'provider-routing.json');
}

// ─── MultiProviderRouter ──────────────────────────────────────────────────────

export class MultiProviderRouter {
  private config: MultiProviderConfig;
  private health: Map<string, ProviderHealth> = new Map();
  private personaMappings: Map<AgentId, PersonaModelMapping> = new Map();
  private healthCheckInterval: ReturnType<typeof setInterval> | null = null;
  private calibrationBridge: any | null = null;
  private rolePreferences: Record<string, string[]> = {};

  constructor(config?: Partial<MultiProviderConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.rolePreferences = { ...DEFAULT_ROLE_MODEL_PREFERENCES };

    // Adopt the platform-global registry (SA_LLM_PROVIDERS) when no explicit path was passed,
    // so vibe shares the fleet-wide provider config out of the box.
    if (!this.config.configPath && process.env.SA_LLM_PROVIDERS) {
      this.config.configPath = getConfigPath();
    }

    // Load persisted config if path exists
    if (this.config.configPath) {
      this.loadConfig();
    }

    log.info('[MultiProviderRouter] Initialized with ' + this.config.providers.length + ' providers: ' +
      this.config.providers.map(p => p.id).join(', '));
  }

  // ── Calibration Integration ─────────────────────────────────────────────

  setCalibrationBridge(bridge: any): void {
    this.calibrationBridge = bridge;
    log.info('[MultiProviderRouter] Calibration bridge connected');
  }

  getRankedModels(role: string, providerFilter?: string): CalibrationModel[] {
    if (!this.calibrationBridge) return [];

    try {
      const ranked = this.calibrationBridge.getRankedModelsForRole(role);
      return ranked.map((r: { model: string; score: number }): CalibrationModel => ({
        model: r.model,
        score: r.score,
        role,
        providerId: providerFilter ?? 'unknown',
      }));
    } catch (err: unknown) {
      log.debug('[MultiProviderRouter] Calibration query failed:', err);
      return [];
    }
  }

  hasCalibration(model: string): boolean {
    if (!this.calibrationBridge) return false;
    try { 
      return !!this.calibrationBridge.getCalibration(model);
    } catch (err) { 
      log.debug(`[MultiProviderRouter] Calibration check error: ${err}`); 
      return false; 
    }
  }

  getCalibrationScore(model: string): number | null {
    if (!this.calibrationBridge) return null;
    try {
      const cal = this.calibrationBridge.getCalibration(model);
      return cal?.overallScore ?? null;
    } catch (err) { log.debug(`[MultiProviderRouter] Calibration error: ${err}`); return null; }
  }

  // ── Provider Management ─────────────────────────────────────────────────

  /**
   * Add a new provider to the configuration.
   */
  addProvider(provider: ProviderConfig): void {
    const existing = this.config.providers.findIndex(p => p.id === provider.id);
    if (existing >= 0) {
      this.config.providers[existing] = provider;
      log.info('[MultiProviderRouter] Updated provider: ' + provider.id);
    } else {
      this.config.providers.push(provider);
      log.info('[MultiProviderRouter] Added provider: ' + provider.id);
    }
    this.saveConfig();
  }

  /**
   * Remove a provider by ID.
   */
  removeProvider(providerId: string): void {
    this.config.providers = this.config.providers.filter(p => p.id !== providerId);
    this.health.delete(providerId);
    this.saveConfig();
    log.info('[MultiProviderRouter] Removed provider: ' + providerId);
  }

  /**
   * Get all configured providers.
   */
  getProviders(): ProviderConfig[] {
    return [...this.config.providers];
  }

  /**
   * Get a specific provider by ID.
   */
  getProvider(providerId: string): ProviderConfig | undefined {
    return this.config.providers.find(p => p.id === providerId);
  }

  /**
   * Enable or disable a provider.
   */
  setProviderEnabled(providerId: string, enabled: boolean): void {
    const provider = this.config.providers.find(p => p.id === providerId);
    if (provider) {
      provider.enabled = enabled;
      this.saveConfig();
      log.info('[MultiProviderRouter] Provider ' + providerId + ' ' + (enabled ? 'enabled' : 'disabled'));
    }
  }

  // ── Configuration ──────────────────────────────────────────────────────

  updateConfig(config: Partial<MultiProviderConfig>): void {
    this.config = { ...this.config, ...config };
    this.saveConfig();
    log.info('[MultiProviderRouter] Config updated');
  }

  getConfig(): MultiProviderConfig {
    return JSON.parse(JSON.stringify(this.config)); // Deep clone
  }

  /**
   * Set role → model preferences (overrides defaults).
   */
  setRolePreferences(role: string, models: string[]): void {
    this.rolePreferences[role] = models;
    this.saveConfig();
  }

  /**
   * Get role → model preferences.
   */
  getRolePreferences(): Record<string, string[]> {
    return { ...this.rolePreferences };
  }

  // ── Persona Mappings ───────────────────────────────────────────────────

  setPersonaMapping(personaId: AgentId, mapping: PersonaModelMapping): void {
    this.personaMappings.set(personaId, mapping);
    this.saveConfig();
    log.info('[MultiProviderRouter] Persona mapping: ' + personaId + ' → ' + mapping.providerId + '/' + mapping.model);
  }

  getPersonaMapping(personaId: AgentId): PersonaModelMapping | undefined {
    return this.personaMappings.get(personaId);
  }

  removePersonaMapping(personaId: AgentId): void {
    this.personaMappings.delete(personaId);
    this.saveConfig();
  }

  getAllPersonaMappings(): PersonaModelMapping[] {
    return Array.from(this.personaMappings.entries()).map(([personaId, m]) => ({ ...m, personaId }));
  }

  // ── Health Monitoring ──────────────────────────────────────────────────

  /**
   * Check health of a single provider using its configured health endpoint.
   */
  async checkProviderHealth(provider: ProviderConfig): Promise<ProviderHealth> {
    const health: ProviderHealth = {
      providerId: provider.id,
      baseUrl: provider.baseUrl,
      isOnline: false,
      availableVRAMMB: 0,
      loadedModels: [],
      lastChecked: Date.now(),
    };

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), provider.health.timeoutMs ?? 3000);

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...provider.health.headers,
      };
      const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
      let apiKey = provider.apiKey?.trim() || '';
      if (!apiKey && !hasAuthHeader) {
        try {
          const saved = loadProviderSettings().providers;
          const llamaSaved = resolveLlamaCppServer(saved.llamacpp);
          const normLlamaTarget = normalizeLlamaCppUrl(provider.baseUrl);
          if (normLlamaTarget && normLlamaTarget === llamaSaved.baseUrl) {
            const picked = providerFailover.pickHealthyKey('llamacpp', saved.llamacpp);
            apiKey = picked.apiKey || llamaSaved.apiKey;
          } else {
            const ollamaBase = normalizeOllamaEndpoint(saved.ollama?.baseUrl ?? DEFAULT_OLLAMA_URL);
            const normOllamaTarget = normalizeOllamaEndpoint(provider.baseUrl);
            if (ollamaBase && normOllamaTarget === ollamaBase && !credentialTransportError(ollamaBase)) {
              const picked = providerFailover.pickHealthyKey('ollama', saved.ollama);
              apiKey = picked.apiKey || '';
            }
          }
        } catch {
          // Ignore settings lookup errors during passive health probe
        }
      }
      if (apiKey && !hasAuthHeader) {
        headers['Authorization'] = 'Bearer ' + apiKey;
      }

      const method = provider.health.method ?? 'GET';
      const sendsAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
      const res = await fetch(provider.baseUrl + provider.health.endpoint, {
        method,
        headers,
        ...(sendsAuth ? { redirect: 'error' as const } : {}),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (res.ok) {
        health.isOnline = true;
        const data = await res.json();

        // Extract loaded models using configured path (simplified JSONPath)
        const modelPath = provider.health.modelPath;
        if (modelPath) {
          health.loadedModels = this.extractModelsFromResponse(data, modelPath);
        }
      } else {
        health.error = 'HTTP ' + res.status;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      health.error = msg;
      log.debug('[MultiProviderRouter] Health check failed for ' + provider.id + ': ' + msg);
    }

    // Track VRAM usage (global across all providers since they share GPUs)
    try {
      const gpuStats = await getGPUStats();
      const totalUsed = gpuStats.reduce((sum: number, g: GPUStats) => sum + g.memUsedMB, 0);
      const totalVRAM = gpuStats.reduce((sum: number, g: GPUStats) => sum + g.memTotalMB, 0);
      health.availableVRAMMB = Math.max(0, totalVRAM - totalUsed);
    } catch (err) {
      log.debug(`[MultiProviderRouter] GPU stats error: ${err}`);
      health.availableVRAMMB = 0;
    }

    this.health.set(provider.id, health);
    return health;
  }

  /**
   * Extract model names from response using simplified path notation.
   * Supports: 'models[*].name', 'slots[*].model', 'data[*].id', 'name' (direct)
   */
  private extractModelsFromResponse(data: unknown, modelPath: string): string[] {
    try {
      // Handle direct field: 'name' → data.name
      if (!modelPath.includes('[')) {
        const val = (data as Record<string, unknown>)?.[modelPath];
        return typeof val === 'string' ? [val] : [];
      }

      // Handle array notation: 'models[*].name' → data.models.map(m => m.name)
      const match = modelPath.match(/^(\w+)\[\*\]\.(\w+)$/);
      if (match) {
        const [, arrayField, valueField] = match;
        const arr = (data as Record<string, unknown>)?.[arrayField];
        if (Array.isArray(arr)) {
          return arr
            .map(item => (item as Record<string, unknown>)?.[valueField])
            .filter((v): v is string => typeof v === 'string');
        }
      }

      // Handle nested: 'slots[*].model' or 'models[*].name'
      const nestedMatch = modelPath.match(/^(\w+)\[\*\]\.(\w+)$/);
      if (nestedMatch) {
        const [, arrField, valField] = nestedMatch;
        const arr = (data as Record<string, unknown>)?.[arrField];
        if (Array.isArray(arr)) {
          return arr
            .map(item => (item as Record<string, unknown>)?.[valField])
            .filter((v): v is string => typeof v === 'string');
        }
      }

      return [];
    } catch (err) {
      log.debug(`[MultiProviderRouter] GPU stats error: ${err}`);
      return [];
    }
  }

  /**
   * Check health of all enabled providers.
   */
  async checkAllProviders(): Promise<ProviderHealth[]> {
    const enabled = this.config.providers.filter(p => p.enabled);
    const results = await Promise.all(
      enabled.map(p => this.checkProviderHealth(p))
    );
    return results;
  }

  getProviderHealth(providerId: string): ProviderHealth | undefined {
    return this.health.get(providerId);
  }

  getAllHealth(): ProviderHealth[] {
    return Array.from(this.health.values());
  }

  startHealthMonitoring(intervalMs = 30000): void {
    this.stopHealthMonitoring();
    void this.checkAllProviders(); // Initial check
    this.healthCheckInterval = setInterval(() => {
      void this.checkAllProviders();
    }, intervalMs);
    log.info('[MultiProviderRouter] Health monitoring started');
  }

  stopHealthMonitoring(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  // ── Agent → Role Mapping ───────────────────────────────────────────────

  /**
   * Default agent-to-role mapping. Users can override via setRoleForAgent().
   */
  private agentRoleMap: Record<string, string> = {
    'sisyphus': 'orchestrator',
    'atlas': 'orchestrator',
    'prometheus': 'reasoning',
    'build': 'coding',
    'coder': 'coding',
    'plan': 'reasoning',
    'security': 'security',
    'exploit': 'security',
    'junior': 'quick',
    'explore': 'quick',
    'librarian': 'quick',
    'looker': 'quick',
    'compaction': 'quick',
    'title': 'quick',
    'metis': 'reasoning',
    'momus': 'reasoning',
    'oracle': 'reasoning',
    'manus': 'reasoning',
    'tutor': 'coding',
  };

  /**
   * Get role for an agent.
   */
  getRoleForAgent(agentId: string, taskComplexity?: 'simple' | 'moderate' | 'complex'): string {
    const mapped = this.agentRoleMap[agentId];
    if (mapped) return mapped;

    if (taskComplexity === 'complex') return 'reasoning';
    if (taskComplexity === 'simple') return 'quick';
    return 'coding';
  }

  /**
   * Override the role for a specific agent.
   */
  setRoleForAgent(agentId: string, role: string): void {
    this.agentRoleMap[agentId] = role;
    this.saveConfig();
  }

  /**
   * Get all agent-to-role mappings.
   */
  getAgentRoleMap(): Record<string, string> {
    return { ...this.agentRoleMap };
  }

  // ── Routing Logic ──────────────────────────────────────────────────────

  /**
   * Route a request to the optimal provider.
   * Provider selection is based on:
   * 1. Explicit persona mapping (if exists)
   * 2. Role → provider matching (providers that handle this role)
   * 3. Provider priority (higher = preferred)
   * 4. Health status (online providers preferred)
   * 5. VRAM availability (more available = preferred)
   * 6. Model selection via calibration scores or user preferences
   */
  async routeRequest(
    agentId: AgentId,
    availableModels: Array<{ id: string; providerId: string }>,
    taskComplexity?: 'simple' | 'moderate' | 'complex',
  ): Promise<RoutingDecision> {
    const role = this.getRoleForAgent(agentId, taskComplexity);

    // ── Check for explicit persona mapping ──────────────────────────────
    const personaMapping = this.personaMappings.get(agentId);
    if (personaMapping) {
      const provider = this.config.providers.find(p => p.id === personaMapping.providerId);
      if (provider) {
        return {
          providerId: provider.id,
          baseUrl: provider.baseUrl,
          model: personaMapping.model,
          reason: 'explicit persona mapping for ' + agentId,
          role,
          providerName: provider.name,
        };
      }
    }

    // ── Filter to enabled providers that handle this role ───────────────
    const eligibleProviders = this.config.providers
      .filter(p => p.enabled)
      .filter(p => p.roles.length === 0 || p.roles.includes(role));

    if (eligibleProviders.length === 0) {
      // Fallback to any enabled provider
      const anyProvider = this.config.providers.find(p => p.enabled);
      if (!anyProvider) {
        throw new Error('[MultiProviderRouter] No enabled providers available');
      }

      const models = availableModels.filter(m => m.providerId === anyProvider.id);
      return {
        providerId: anyProvider.id,
        baseUrl: anyProvider.baseUrl,
        model: models[0]?.id ?? 'unknown',
        reason: 'no role-specific providers, using first available',
        role,
        providerName: anyProvider.name,
      };
    }

    // ── Check health of eligible providers ──────────────────────────────
    const healthResults = await Promise.all(
      eligibleProviders.map(async (p) => ({
        provider: p,
        health: await this.checkProviderHealth(p),
      }))
    );

    // ── Score and rank providers ─────────────────────────────────────────
    const scored = healthResults.map(({ provider, health }) => {
      let score = provider.priority * 10; // Base score from priority

      // Bonus for being online
      if (health.isOnline) score += 100;

      // Bonus for VRAM availability
      if (provider.maxVRAMMB > 0 && health.availableVRAMMB > 0) {
        score += Math.min(health.availableVRAMMB / provider.maxVRAMMB * 50, 50);
      }

      // Bonus for having loaded models (faster startup)
      if (health.loadedModels.length > 0) score += 20;

      // Penalty for errors
      if (health.error) score -= 50;

      return { provider, health, score };
    });

    // Sort by score (highest first)
    scored.sort((a, b) => b.score - a.score);
    const winner = scored[0];

    // ── Model Selection ──────────────────────────────────────────────────
    const providerModels = availableModels.filter(m => m.providerId === winner.provider.id);
    let selectedModel = providerModels[0]?.id ?? 'unknown';
    let selectionReason = 'default';

    // Step 1: Calibration data (empirical scores)
    const calibratedModels = this.getRankedModels(role, winner.provider.id);
    if (calibratedModels.length > 0) {
      for (const cal of calibratedModels) {
        const match = providerModels.find(m =>
          m.id === cal.model || m.id.includes(cal.model)
        );
        if (match) {
          selectedModel = match.id;
          selectionReason = 'calibration (score=' + cal.score + ')';
          break;
        }
      }
    }

    // Step 2: User-defined role preferences
    if (selectionReason === 'default') {
      const prefs = this.rolePreferences[role];
      if (prefs) {
        for (const pref of prefs) {
          const match = providerModels.find(m => m.id.toLowerCase().includes(pref.toLowerCase()));
          if (match) {
            selectedModel = match.id;
            selectionReason = 'user preference';
            break;
          }
        }
      }
    }

    // Step 3: Already loaded model (faster startup)
    for (const loaded of winner.health.loadedModels) {
      const match = providerModels.find(m => m.id === loaded || loaded.includes(m.id));
      if (match) {
        selectedModel = match.id;
        selectionReason = 'already loaded';
        break;
      }
    }

    log.info('[MultiProviderRouter] Routing ' + agentId + ' (role=' + role + ') → ' +
      winner.provider.id + '/' + selectedModel + ': ' + selectionReason);

    return {
      providerId: winner.provider.id,
      baseUrl: winner.provider.baseUrl,
      model: selectedModel,
      reason: selectionReason,
      role,
      providerName: winner.provider.name,
    };
  }

  // ── Persistence ────────────────────────────────────────────────────────

  saveConfig(): void {
    const configPath = this.config.configPath ?? getConfigPath();
    const data: RouterPersistence = {
      config: this.config,
      personaMappings: this.getAllPersonaMappings(),
      savedAt: new Date().toISOString(),
    };

    try {
      const dir = path.dirname(configPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf-8');
      log.info('[MultiProviderRouter] Config saved to ' + configPath);
    } catch (err: unknown) {
      log.error('[MultiProviderRouter] Failed to save config:', err);
    }
  }

  loadConfig(): void {
    const configPath = this.config.configPath ?? getConfigPath();
    try {
      if (!fs.existsSync(configPath)) return;

      const raw = fs.readFileSync(configPath, 'utf-8');
      const data = JSON.parse(raw) as RouterPersistence;

      if (data.config) {
        this.config = { ...DEFAULT_CONFIG, ...data.config };
      }
      if (data.personaMappings) {
        for (const mapping of data.personaMappings) {
          this.personaMappings.set(mapping.personaId, mapping);
        }
      }
      log.info('[MultiProviderRouter] Config loaded from ' + configPath);
    } catch (err: unknown) {
      log.error('[MultiProviderRouter] Failed to load config:', err);
    }
  }

  exportConfig(): RouterPersistence {
    return {
      config: this.config,
      personaMappings: this.getAllPersonaMappings(),
      savedAt: new Date().toISOString(),
    };
  }

  importConfig(data: RouterPersistence): void {
    if (data.config) {
      this.config = { ...DEFAULT_CONFIG, ...data.config };
    }
    if (data.personaMappings) {
      for (const mapping of data.personaMappings) {
        this.personaMappings.set(mapping.personaId, mapping);
      }
    }
    this.saveConfig();
    log.info('[MultiProviderRouter] Config imported');
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _router: MultiProviderRouter | null = null;

export function getMultiProviderRouter(): MultiProviderRouter {
  if (!_router) {
    _router = new MultiProviderRouter();
  }
  return _router;
}

export function resetMultiProviderRouter(): void {
  if (_router) {
    _router.stopHealthMonitoring();
    _router = null;
  }
}

// ── Backward Compatibility ────────────────────────────────────────────────────

/**
 * @deprecated Use MultiProviderRouter instead
 */
export const DualProviderRouter = MultiProviderRouter;
export const getDualProviderRouter = getMultiProviderRouter;
export const resetDualProviderRouter = resetMultiProviderRouter;
