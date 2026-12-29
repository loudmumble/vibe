/**
 * Model Manager — multi-provider model discovery and agent assignment.
 *
 * Delegates model discovery to the ProviderRegistry (which probes all enabled
 * providers). Handles the assignment algorithm: for each agent, pick the best
 * available model based on role preferences, supporting per-agent overrides
 * from any provider (hybrid mode).
 *
 * The original Ollama-only probing logic now lives in providers/ollama.ts.
 */

import log from 'electron-log';
import { createHash } from 'crypto';
import { createReadStream, promises as fsp } from 'fs';
import { basename } from 'path';
import { Readable } from 'stream';
import type { AgentId, ModelAssignment, ExecutionPhase, ModelTier, TierRoutingConfig, PhaseCalibration, RoutingCalibrationData, CalibrationStatus } from './types';
import type { ProviderModelInfo, ProviderId } from './providers/types';
import { resolveLocalEndpointKey } from './providers/local-endpoint-utils';
import { ProviderRegistry } from './providers/registry';
import { getCustomAgentDefinitions } from './custom-personas';
import type { MojoDojoBridge } from './mojodojo-bridge';
import { CALIBRATION_STALE_THRESHOLD_MS } from './types';

// ─── Defaults ───────────────────────────────────────────────────────────────

// ─── Model role for assignment ──────────────────────────────────────────────

export type ModelRole = 'coding' | 'reasoning' | 'security' | 'quick' | 'vision';

// ─── Complexity assessment for adaptive routing ─────────────────────────────

export interface ComplexityAssessment {
  level: 'simple' | 'moderate' | 'complex';
  score: number; // 0-1
  reason: string;
  suggestedModelRole: ModelRole;
}

// ─── Preference tables ──────────────────────────────────────────────────────

/**
 * Ordered preference lists for local (Ollama) model assignment.
 * First available fuzzy match wins.
 * Tuned for: qwen3-coder, devstral, magistral, qwen3.5, llama-scout
 */
const ROLE_PREFERENCES: Record<ModelRole, string[]> = {
  coding: [
    'qwen4-35b-a3b',
    'qwen4',
    'qwen3-coder',
    'devstral',
    'devstral-small',
    'deepseek-coder-v2',
    'codellama',
    'starcoder2',
    'qwen3.5:35b',
    'qwen3.5:14b',
    'qwen3.5:9b',
    'phi-4',
    'gemma2',
    'mistral',
  ],
  reasoning: [
    'qwen4-35b-a3b',    // 35B MoE (3B active) + 1M ctx, hybrid thinking, native vision + MTP
    'qwen4',
    'qwen3-coder',      // 30B MoE — fits 24GB GPU with KV cache, supports tools + thinking
    'qwen3.5:14b',
    'qwen3.5:9b',
    'devstral',
    'magistral',         // 24B dense — fills entire 24GB GPU, no room for KV cache at high ctx
    'qwen3.5:35b',
    'qwen3:14b',
    'llama-scout',
    'llama3.3',
    'llama3.1',
    'mixtral',
    'phi-4',
    'gemma2',
    'deepseek-r1',
  ],
  security: [
    'qwen4-35b-a3b',
    'qwen4',
    'devstral',
    'qwen3-coder',
    'qwen3.5:35b',
    'magistral',
    'deepseek-coder-v2',
    'codellama',
    'llama3.3',
    'qwen3.5:14b',
    'qwen3.5:9b',
    'mistral',
  ],
  quick: [
    'qwen3.5:9b',
    'qwen3.5:7b',
    'devstral-small',
    'qwen3-coder',
    'phi-4',
    'gemma2:2b',
    'llama3.2:3b',
    'qwen3.5:14b',
    'qwen3.5:35b',
    'mistral',
  ],
  vision: [
    'qwen4-35b-a3b',
    'qwen4',
    'llava',
    'llava-phi3',
    'moondream',
    'bakllava',
    'llava-llama3',
    'minicpm-v',
    'llava:34b',
    'gemma2:vision',
    'internvl2',
    'cogvlm2',
  ],
};

/** Map agent IDs to their preferred local model role */
const AGENT_ROLE_MAP: Record<string, ModelRole> = {
  // Core agents
  build:      'coding',
  plan:       'reasoning',
  security:   'security',
  explore:    'quick',
  compaction: 'reasoning',  // MUST match primary agent (sisyphus) role to avoid Ollama VRAM model-swap
  title:      'quick',
  // OMO persona agents — local-first, cloud fallback via AGENT_CLOUD_DEFAULTS
  sisyphus:   'reasoning',
  atlas:      'reasoning',
  prometheus: 'reasoning',
  oracle:     'reasoning',
  metis:      'quick',
  momus:      'quick',
  junior:     'coding',
  librarian:  'quick',
  looker:     'vision',
  tutor:      'coding',
  manus:      'reasoning',
  coder:      'coding',
  daedalus:   'reasoning',
  verifier:   'reasoning',
};

/**
 * Cloud provider fallbacks for agents that have no local model available.
 * Priority chain: local (Ollama) → Anthropic → Google → any available.
 * Only used when role-based local matching finds nothing.
 */
/** Agent IDs requiring cloud-tier (opus) intelligence — bypass local model defaults. */
const OPUS_TIER_AGENTS: ReadonlySet<string> = new Set(['sisyphus', 'atlas', 'oracle', 'prometheus', 'daedalus']);

const AGENT_CLOUD_DEFAULTS: Partial<Record<string, { provider: ProviderId; model: string }>> = {
  // Heavy orchestrators → Claude Opus 4
  sisyphus:   { provider: 'anthropic', model: 'claude-opus-4-20250514' },
  atlas:      { provider: 'anthropic', model: 'claude-opus-4-20250514' },
  oracle:     { provider: 'anthropic', model: 'claude-opus-4-20250514' },
  prometheus: { provider: 'anthropic', model: 'claude-opus-4-20250514' },
  daedalus:   { provider: 'anthropic', model: 'claude-opus-4-20250514' },
  // Medium subagents → Claude Sonnet 4
  metis:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  momus:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  junior:     { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  build:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  plan:       { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  security:   { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  // Fast agents → Claude 3.5 Haiku
  librarian:  { provider: 'anthropic', model: 'claude-haiku-35-20241022' },
  explore:    { provider: 'anthropic', model: 'claude-haiku-35-20241022' },
  compaction: { provider: 'anthropic', model: 'claude-haiku-35-20241022' },
  title:      { provider: 'anthropic', model: 'claude-haiku-35-20241022' },
  // Vision → Claude Sonnet (supports vision; no Gemini per anti-sabotage rule)
  looker:     { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  tutor:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  manus:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  coder:      { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
  verifier:   { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
};

// ─── ModelManager ───────────────────────────────────────────────────────────

/**
 * User-defined custom model entries. Users can add models by name (Ollama model name)
 * or by path (absolute path to a GGUF file). Path-based models are created in Ollama
 * via a Modelfile, name-based models are added directly to the available models list.
 */
export interface CustomModelEntry {
  name: string;       // Display name / Ollama model name
  path?: string;      // Optional: absolute path to GGUF file
  role?: ModelRole;   // Optional: preferred role assignment
}

/**
 * Create an Ollama model from a local GGUF file.
 *
 * Ollama removed the `modelfile` field from /api/create (0.5.5+). The current
 * flow is: hash the file, upload it as a blob if the server doesn't already
 * have it, then create the model with `files: { <filename>: "sha256:<hex>" }`.
 * This also works against a remote endpoint, which a `FROM /local/path`
 * Modelfile never did.
 */
async function createOllamaModelFromGguf(ollamaUrl: string, modelName: string, filePath: string): Promise<void> {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);

  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Uint8Array);
  const digest = 'sha256:' + hash.digest('hex');
  const blobUrl = `${ollamaUrl}/api/blobs/${digest}`;

  const head = await fetch(blobUrl, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
  if (head.status !== 200) {
    log.info(`[ModelManager] Uploading ${basename(filePath)} (${(stat.size / 1024 ** 3).toFixed(1)} GiB) to ${ollamaUrl}`);
    const uploadInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stat.size) },
      body: Readable.toWeb(createReadStream(filePath)),
      // Required by Node's fetch when the body is a stream.
      duplex: 'half',
    };
    const upload = await fetch(blobUrl, uploadInit as unknown as Parameters<typeof fetch>[1]);
    if (!upload.ok) {
      throw new Error(`blob upload failed (HTTP ${upload.status}): ${await upload.text()}`);
    }
  }

  const res = await fetch(`${ollamaUrl}/api/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelName, files: { [basename(filePath)]: digest }, stream: false }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Ollama create failed (HTTP ${res.status}): ${text}`);
  // With stream:false Ollama can still answer 200 with an error body.
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (parsed.error) throw new Error(`Ollama create failed: ${parsed.error}`);
  } catch (parseErr: unknown) {
    if (parseErr instanceof Error && parseErr.message.startsWith('Ollama create failed')) throw parseErr;
  }
}

export class ModelManager {
  private registry: ProviderRegistry;
  private assignments: Map<string, ModelAssignment> = new Map();
  private calibrationData: RoutingCalibrationData | null = null;
  private bridge: MojoDojoBridge | null = null;
  private calibratingModels: Set<string> = new Set();
  private tierModelOverrides: { tier1?: { provider: ProviderId; model: string }; tier2?: { provider: ProviderId; model: string } } = {};
  private customModels: CustomModelEntry[] = [];
  /** Detected GPU count from nvidia-smi. 0 = no NVIDIA GPU / detection failed. */
  private detectedGpuCount = 0;

  constructor(registry: ProviderRegistry) {
    this.registry = registry;
  }

  /**
   * Detect the number of GPUs via nvidia-smi. Called once during initialization.
   * On multi-GPU systems (count > 1), single-GPU consolidation and phase routing
   * guards are relaxed so tier routing can use different models concurrently.
   */
  async detectGpus(): Promise<number> {
    try {
      const { getGPUStats } = await import('./gpu-monitor');
      const stats = await getGPUStats();
      this.detectedGpuCount = stats.length;
      log.info('[ModelManager] Detected ' + this.detectedGpuCount + ' GPU(s)');
    } catch (_err: unknown) {
      this.detectedGpuCount = 0;
      log.warn('[ModelManager] GPU detection failed — assuming single GPU');
    }
    return this.detectedGpuCount;
  }

  /** Returns detected GPU count. 0 means detection failed or no NVIDIA GPUs. */
  getGpuCount(): number {
    return this.detectedGpuCount;
  }

  /** Returns true if multi-GPU was detected (2+ GPUs). */
  isMultiGpu(): boolean {
    return this.detectedGpuCount > 1;
  }

  /**
   * Add a user-defined custom model. If `path` is provided, creates an Ollama
   * Modelfile-based model from the GGUF file. Otherwise treats it as a named
   * Ollama model that the user has pulled separately.
   */
  async addCustomModel(entry: CustomModelEntry): Promise<{ success: boolean; error?: string }> {
    const existing = this.customModels.find((m) => m.name === entry.name);
    if (existing) {
      return { success: false, error: `Model "${entry.name}" already exists in custom models` };
    }

    if (entry.path) {
      // Create Ollama model from GGUF file path via Modelfile
      const ollamaProvider = this.registry.getProvider('ollama');
      if (!ollamaProvider) {
        return { success: false, error: 'Ollama provider not available' };
      }
      try {
        const ollamaUrl = (ollamaProvider as { baseUrl?: string }).baseUrl ?? 'http://localhost:11434';
        await createOllamaModelFromGguf(ollamaUrl, entry.name, entry.path);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: `Failed to create model from path: ${msg}` };
      }
    }

    this.customModels.push(entry);

    // If a role is specified, inject it into preferences
    if (entry.role) {
      const prefs = ROLE_PREFERENCES[entry.role];
      if (prefs && !prefs.includes(entry.name)) {
        prefs.unshift(entry.name); // highest priority
      }
    }

    log.info(`[ModelManager] Custom model added: ${entry.name}` + (entry.path ? ` (from ${entry.path})` : ''));
    return { success: true };
  }

  removeCustomModel(name: string): void {
    this.customModels = this.customModels.filter((m) => m.name !== name);
    // Clean from role preferences
    for (const role of Object.keys(ROLE_PREFERENCES) as ModelRole[]) {
      const idx = ROLE_PREFERENCES[role].indexOf(name);
      if (idx !== -1) ROLE_PREFERENCES[role].splice(idx, 1);
    }
    log.info(`[ModelManager] Custom model removed: ${name}`);
  }

  getCustomModels(): CustomModelEntry[] {
    return [...this.customModels];
  }

  setTierModelOverrides(
    tier1Model: string | null,
    tier2Model: string | null,
    tier1Provider?: ProviderId | null,
    tier2Provider?: ProviderId | null,
  ): void {
    const allModels = this.registry.getAllModels();
    if (tier1Model) {
      const m = tier1Provider
        ? allModels.find((x) => x.id === tier1Model && x.provider === tier1Provider)
        : allModels.find((x) => x.id === tier1Model);
      if (m) {
        this.tierModelOverrides.tier1 = { provider: m.provider, model: m.id };
      } else if (tier1Provider) {
        // Persist explicit provider/model override even if endpoint catalog hasn't finished probing yet.
        this.tierModelOverrides.tier1 = { provider: tier1Provider, model: tier1Model };
      }
    } else {
      delete this.tierModelOverrides.tier1;
    }
    if (tier2Model) {
      const m = tier2Provider
        ? allModels.find((x) => x.id === tier2Model && x.provider === tier2Provider)
        : allModels.find((x) => x.id === tier2Model);
      if (m) {
        this.tierModelOverrides.tier2 = { provider: m.provider, model: m.id };
      } else if (tier2Provider) {
        this.tierModelOverrides.tier2 = { provider: tier2Provider, model: tier2Model };
      }
    } else {
      delete this.tierModelOverrides.tier2;
    }
    log.info(
      '[ModelManager] Tier overrides set: tier1=' +
        (this.tierModelOverrides.tier1 ? `${this.tierModelOverrides.tier1.provider}/${this.tierModelOverrides.tier1.model}` : 'auto') +
        ' tier2=' +
        (this.tierModelOverrides.tier2 ? `${this.tierModelOverrides.tier2.provider}/${this.tierModelOverrides.tier2.model}` : 'auto'),
    );
  }

  getTierModelOverrides(): {
    tier1Model: string;
    tier2Model: string;
    tier1Provider?: ProviderId;
    tier2Provider?: ProviderId;
  } {
    return {
      tier1Model: this.tierModelOverrides.tier1?.model ?? '',
      tier2Model: this.tierModelOverrides.tier2?.model ?? '',
      ...(this.tierModelOverrides.tier1?.provider ? { tier1Provider: this.tierModelOverrides.tier1.provider } : {}),
      ...(this.tierModelOverrides.tier2?.provider ? { tier2Provider: this.tierModelOverrides.tier2.provider } : {}),
    };
  }

  // ── Calibration Integration (RC4-3) ──────────────────────────────────────

  /**
   * Connect the MojoDojo bridge and load any saved calibration data.
   * Called during orchestrator initialization.
   */
  connectBridge(bridge: MojoDojoBridge): void {
    this.bridge = bridge;
    this.loadCalibrationFromBridge();
  }

  /**
   * Load calibration data from the bridge into the model manager.
   */
  private loadCalibrationFromBridge(): void {
    if (!this.bridge) return;
    const data = this.bridge.getRoutingCalibrationData();
    if (data) {
      this.calibrationData = data;
      log.info(
        '[ModelManager] Loaded calibration: ' + data.phaseCalibrations.length +
        ' phase recommendations, ' + Object.keys(data.modelScores).length + ' model scores',
      );
    } else {
      log.info('[ModelManager] No calibration data available — using ROLE_PREFERENCES');
    }
  }

  /**
   * Trigger a recalibration cycle. Called when new benchmark results arrive.
   * Deduplicates concurrent calls for the same model.
   */
  async recalibrate(
    model: string,
    suite: 'standard' | 'code' | 'reasoning' | 'pentest' = 'standard',
    ollamaUrl?: string,
  ): Promise<void> {
    if (!this.bridge) {
      log.warn('[ModelManager] Cannot recalibrate — no bridge connected');
      return;
    }

    // Deduplicate concurrent calibration for the same model
    if (this.calibratingModels.has(model)) {
      log.info('[ModelManager] Calibration already in progress for "' + model + '" — skipping');
      return;
    }

    this.calibratingModels.add(model);
    try {
      await this.bridge.calibrateFromBenchmark(model, suite, ollamaUrl);
      this.bridge.buildPhaseCalibrations();
      this.loadCalibrationFromBridge();
      log.info('[ModelManager] Recalibration complete for "' + model + '"');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[ModelManager] Recalibration failed for "' + model + '":', msg);
    } finally {
      this.calibratingModels.delete(model);
    }
  }

  /**
   * Check if calibration data is stale (>24h old).
   */
  isCalibrationStale(): boolean {
    if (!this.calibrationData) return false;
    const ts = new Date(this.calibrationData.timestamp).getTime();
    return Date.now() - ts > CALIBRATION_STALE_THRESHOLD_MS;
  }

  /**
   * Get the calibration status for UI/IPC.
   */
  getCalibrationStatus(): CalibrationStatus {
    if (!this.calibrationData) return 'none';
    if (this.isCalibrationStale()) return 'stale';
    return 'fresh';
  }

  /**
   * Get the current calibration data (or null).
   */
  getCalibrationData(): RoutingCalibrationData | null {
    return this.calibrationData;
  }

  /**
   * Get the calibrated model recommendation for a phase.
   * Returns null if no calibration data, or if data is stale.
   * This is a SOFT recommendation — caller falls through if the model isn't available.
   */
  getCalibratedModelForPhase(phase: ExecutionPhase): PhaseCalibration | null {
    if (!this.calibrationData) return null;
    if (this.isCalibrationStale()) {
      log.debug('[ModelManager] Calibration data is stale — ignoring for phase "' + phase + '"');
      return null;
    }
    const pc = this.calibrationData.phaseCalibrations.find((p) => p.phase === phase);
    return pc ?? null;
  }

  // ── Discovery (delegates to ProviderRegistry) ─────────────────────────

  async refresh(): Promise<void> {
    await this.registry.refreshAllModels();
    log.info(
      '[ModelManager] Refreshed — ' + this.registry.getAllModels().length +
      ' models across ' + this.registry.getEnabledProviderIds().length + ' providers',
    );
    this.assignModelsToAgents();
  }

  getModels(): ProviderModelInfo[] {
    return this.registry.getAllModels();
  }

  getModel(name: string): ProviderModelInfo | undefined {
    return this.registry.findModel(name);
  }

  /** A2: Check if a model supports vision/multimodal input based on family and capabilities. */
  supportsVision(modelName: string): boolean {
    const model = this.getModel(modelName);
    if (!model) return false;
    if (model.supportsVision !== undefined) return model.supportsVision;
    const name = modelName.toLowerCase();
    return name.includes('vision') || name.includes('vl') ||
           name.includes('llava') || name.includes('bakllava') ||
           name.includes('moondream') || name.includes('minicpm-v') ||
           name.includes('internvl') || name.includes('cogvlm') ||
           name.includes('gemma3') || model.family === 'gemini' ||
           model.family === 'claude' || name.includes('gpt-4');
  }

  getRegistry(): ProviderRegistry {
    return this.registry;
  }

  // ── Assignment ────────────────────────────────────────────────────────

  /**
   * Assign models to agents. Priority chain for each agent:
   * 1. Per-agent override (user explicitly configured)
   * 2. Role-based local preference matching (Ollama — local-first)
   * 3. Cloud default fallback (Anthropic → Google)
   * 4. Last resort: first available model from any enabled provider
   */
  assignModelsToAgents(): ModelAssignment[] {
    this.assignments.clear();

    const agentIds: AgentId[] = [
      // Core agents
      'build', 'plan', 'security', 'explore', 'compaction', 'title',
      // OMO persona agents
      'sisyphus', 'atlas', 'prometheus', 'metis', 'momus',
      'oracle', 'junior', 'librarian', 'looker',
      'tutor', 'manus', 'coder',
      // Meta-harness + verification agents
      'daedalus', 'verifier',
    ];
    const customIds = getCustomAgentDefinitions().map(a => a.id);
    const allAgentIds: AgentId[] = [...agentIds, ...customIds as AgentId[]];

    // Pre-compute: if the user has set a default Ollama model, use it for all
    // agents without per-agent overrides. This prevents role-based fuzzy matching
    // from assigning different tags of the same family (qwen3.5:latest vs qwen3.5:9b)
    // which causes VRAM model swaps on single-GPU setups.
    const globalSettings = this.registry.getSettings();
    const ollamaModels = this.registry.getProviderModels('ollama');
    const llamacppModels = this.registry.getProviderModels('llamacpp');
    const rawDefaultOllama = (globalSettings.defaultProvider === 'ollama' && globalSettings.defaultModel)
      ? globalSettings.defaultModel
      : null;
    const userDefaultOllama = rawDefaultOllama && (ollamaModels.length === 0 || this.registry.findProviderModel('ollama', rawDefaultOllama))
      ? rawDefaultOllama
      : null;
    const rawDefaultLlamaCpp = (globalSettings.defaultProvider === 'llamacpp' && globalSettings.defaultModel)
      ? globalSettings.defaultModel
      : null;
    const userDefaultLlamaCpp = rawDefaultLlamaCpp && (llamacppModels.length === 0 || this.registry.findProviderModel('llamacpp', rawDefaultLlamaCpp))
      ? rawDefaultLlamaCpp
      : null;
    const llamacppConfigured = this.registry.getProvider('llamacpp')?.isConfigured() ?? false;
    const ollamaConfigured = this.registry.getProvider('ollama')?.isConfigured() ?? false;
    log.debug(`[ModelManager] Assignment checks: llamacppConfigured=${llamacppConfigured}, ollamaConfigured=${ollamaConfigured}, defaultProvider=${globalSettings.defaultProvider}`);
    // Use first cached model, or 'default' placeholder when provider is configured but cache is empty.
    // Server-mode providers (llama.cpp /api/chat, Ollama /api/chat) accept any model name —
    // they respond with whatever model is loaded. The placeholder ensures the provider
    // actually gets called instead of silently skipping all agent assignments.
    // When a provider is configured but the model cache is empty (startup race:
    // assignModelsToAgents runs eagerly before async refresh populates the cache),
    // use 'default' as a placeholder model name. Server-mode providers (llama.cpp
    // /v1/chat/completions, Ollama /api/chat) accept ANY model name — they respond
    // with whatever model is loaded. The placeholder ensures the provider actually
    // gets called instead of silently skipping all agent assignments.
    const llamacppFallback = llamacppConfigured
      ? (this.registry.getProviderModels('llamacpp')[0]?.id ?? 'default')
      : null;
    const ollamaFallback = ollamaConfigured
      ? (this.registry.getProviderModels('ollama')[0]?.id ?? 'default')
      : null;

    for (const agentId of allAgentIds) {
      // 1. Check per-agent override via registry (only applies when user explicitly set one)
      const hasOverride = this.registry.getAgentModelOverride(agentId);
      if (hasOverride) {
        const resolved = this.registry.resolveAgentModel(agentId);
        if (resolved) {
          const assignment: ModelAssignment = {
            agentId,
            provider: resolved.provider,
            modelName: resolved.model,
            reason: 'Per-agent override',
          };
          this.assignments.set(agentId, assignment);
          continue;
        }
        // Override set but provider unconfigured — fall through
      }

      // 2. User's default Ollama model — use for agents that work well on local models.
      // Agents whose cloud default is Opus-tier (orchestrators/architects) should NOT be
      // forced onto a small local model — they need cloud-tier intelligence. Fall through
      // to cloud defaults for those agents when an Anthropic provider is configured.
      if (userDefaultOllama || userDefaultLlamaCpp || ollamaFallback || llamacppFallback) {
        const cloudDefault = AGENT_CLOUD_DEFAULTS[agentId];
        const isCloudTierAgent = cloudDefault && OPUS_TIER_AGENTS.has(agentId);
        const anthropicProvider = this.registry.getProvider('anthropic');
        const anthropicConfigured = anthropicProvider?.isConfigured() ?? false;

        if (isCloudTierAgent && anthropicConfigured) {
          log.debug(
            '[ModelManager] Skipping local models for "' + agentId +
            '" — requires cloud-tier model (opus). Jumping to cloud defaults.',
          );
          const cloudAssignment: ModelAssignment = {
            agentId,
            provider: cloudDefault.provider,
            modelName: cloudDefault.model,
            reason: 'Cloud default — opus-tier agent requires cloud intelligence',
          };
          this.assignments.set(agentId, cloudAssignment);
          continue;
        } else {
          // Resolve provider based on user preference or availability.
          // Priority: explicit default provider → explicit default model → fallback availability.
          let provider: ProviderId = 'ollama';
          // Respect user's explicit defaultProvider setting FIRST
          if (globalSettings.defaultProvider === 'llamacpp' && llamacppConfigured) {
            provider = 'llamacpp';
          } else if (!ollamaConfigured && llamacppConfigured) {
            // No Ollama available, fall back to llama.cpp
            provider = 'llamacpp';
          }

          const model = (provider === 'ollama')
            ? (userDefaultOllama || ollamaFallback)
            : (userDefaultLlamaCpp || llamacppFallback);

          if (!model) {
            log.warn(`[ModelManager] No model found for agent "${agentId}" on provider "${provider}"`);
            continue;
          }
          const assignment: ModelAssignment = {
            agentId,
            provider,
            modelName: model,
            reason: (userDefaultOllama || userDefaultLlamaCpp) ? 'User default model' : 'Local fallback model',
          };
          log.info(`[ModelManager] Assigned agent "${agentId}" to provider "${provider}" with model "${model}" (reason: ${assignment.reason})`);
          this.assignments.set(agentId, assignment);
          continue;
        }
      }

      // 3. Role-based preference matching (only if no default set)
      const role = AGENT_ROLE_MAP[agentId] ?? 'coding';
      const bestModel = this.getBestModelForRole(role);
      if (bestModel) {
        const assignment: ModelAssignment = {
          agentId,
          provider: bestModel.provider,
          modelName: bestModel.id,
          reason: 'Best local model for "' + role + '" role',
        };
        this.assignments.set(agentId, assignment);
        continue;
      }

      // 4. Cloud default fallback (Anthropic → Google → any)
      const cloudDefault = AGENT_CLOUD_DEFAULTS[agentId];
      if (cloudDefault) {
        const cloudProvider = this.registry.getProvider(cloudDefault.provider);
        if (cloudProvider?.isConfigured()) {
          const assignment: ModelAssignment = {
            agentId,
            provider: cloudDefault.provider,
            modelName: cloudDefault.model,
            reason: 'Cloud fallback — no local model for "' + role + '" role',
          };
          this.assignments.set(agentId, assignment);
          continue;
        }
      }

      // 4. Last resort: any available model from any enabled provider
      const allModels = this.registry.getAllModels();
      if (allModels.length > 0) {
        const fallback = allModels[0];
        const assignment: ModelAssignment = {
          agentId,
          provider: fallback.provider,
          modelName: fallback.id,
          reason: 'Last-resort fallback — no preferred model available',
        };
        this.assignments.set(agentId, assignment);
      } else {
        log.warn('[ModelManager] No model available for agent "' + agentId + '"');
      }
    }

    // Single-GPU consolidation: if multiple different Ollama models are assigned
    // across agents, collapse them all to the user's selected default model.
    // On a single GPU, loading any different model evicts the current one —
    // costing 1-3 minutes per swap. On multi-GPU systems, skip consolidation
    // so tier routing can use different models on different GPUs concurrently.
    if (this.detectedGpuCount > 1) {
      log.info('[ModelManager] Multi-GPU detected (' + this.detectedGpuCount + ' GPUs) — skipping single-GPU consolidation');
    }
    const localAssignments = Array.from(this.assignments.values()).filter(
      (a) => a.provider === 'ollama' || a.provider === 'llamacpp',
    );
    if (localAssignments.length > 0 && this.detectedGpuCount <= 1) {
      const uniqueLocalModels = new Set(localAssignments.map((a) => a.modelName));
      if (uniqueLocalModels.size > 1) {
        const settings = this.registry.getSettings();
        let targetModel: string | null = null;

        // Priority 1: user's explicitly selected default model
        if (settings.defaultModel && (settings.defaultProvider === 'ollama' || settings.defaultProvider === 'llamacpp')) {
          targetModel = settings.defaultModel;
        }

        // Priority 2: whatever the primary orchestrator agent got assigned
        if (!targetModel) {
          const primaryAssignment = this.assignments.get('sisyphus') ?? this.assignments.get('atlas');
          if (primaryAssignment && (primaryAssignment.provider === 'ollama' || primaryAssignment.provider === 'llamacpp')) {
            targetModel = primaryAssignment.modelName;
          }
        }

        if (targetModel) {
          let consolidated = 0;
          for (const assignment of localAssignments) {
            if (assignment.modelName !== targetModel) {
              assignment.modelName = targetModel;
              assignment.reason = 'Consolidated to default model (single-GPU — avoids VRAM swap)';
              this.assignments.set(assignment.agentId, assignment);
              consolidated++;
            }
          }
          if (consolidated > 0) {
            log.info(
              '[ModelManager] Single-GPU consolidation: reassigned ' + consolidated +
              ' agent(s) to user-selected default "' + targetModel +
              '" to prevent VRAM eviction cycles',
            );
          }
        }
      }
    }

    const result = Array.from(this.assignments.values());
    log.info(
      '[ModelManager] Assigned: ' +
      result.map((a) => a.agentId + ' -> ' + a.provider + '/' + a.modelName).join(', '),
    );
    return result;
  }

  getAssignment(agentId: string): ModelAssignment | undefined {
    return this.assignments.get(agentId);
  }

  getAssignments(): ModelAssignment[] {
    return Array.from(this.assignments.values());
  }

  /**
   * Find the best available model for a given role by walking the preference
   * list and returning the first match found across all providers.
   * Uses fuzzy matching for Ollama model names.
   */
  getBestModelForRole(role: ModelRole): ProviderModelInfo | undefined {
    // RC4-3: Check calibration data first (soft influence)
    if (this.calibrationData && !this.isCalibrationStale()) {
      const calibratedModel = this.getCalibratedModelForRole(role);
      if (calibratedModel) {
        return calibratedModel;
      }
    }

    // Fall back to static ROLE_PREFERENCES
    const prefs = ROLE_PREFERENCES[role];
    if (!prefs) return undefined;

    const allModels = this.registry.getAllModels();
    const settings = this.registry.getSettings();
    const defaultProvider = settings.defaultProvider;

    for (const preferred of prefs) {
      // 1. Try exact match on default provider first
      if (defaultProvider) {
        const defaultMatch = allModels.find((m) => m.provider === defaultProvider && m.id === preferred);
        if (defaultMatch) return defaultMatch;
      }

      // 2. Exact match across all providers
      const exact = allModels.find((m) => m.id === preferred);
      if (exact) return exact;

      // 3. Fuzzy match
      const preferredBase = preferred.split(':')[0];
      const preferredTag = preferred.split(':')[1];
      const fuzzyMatches = allModels.filter((m) => m.id.split(':')[0] === preferredBase);
      
      // If we have fuzzy matches, prioritize the one from the default provider
      if (defaultProvider) {
        const defaultFuzzy = fuzzyMatches.find(m => m.provider === defaultProvider);
        if (defaultFuzzy && !preferredTag) return defaultFuzzy;
      }

      if (fuzzyMatches.length === 1 && !preferredTag) return fuzzyMatches[0];
      if (fuzzyMatches.length > 1 || (fuzzyMatches.length === 1 && preferredTag)) {
        if (preferredTag) {
          const tagMatch = fuzzyMatches.find((m) => m.id.split(':')[1] === preferredTag);
          if (tagMatch) return tagMatch;
        }
        const parseParamSize = (m: ProviderModelInfo): number => {
          const raw = m.metadata?.parameterSize ?? '';
          const match = raw.match(/^([\d.]+)/);
          return match ? parseFloat(match[1]) : Infinity;
        };
        const sorted = [...fuzzyMatches].sort((a, b) => parseParamSize(a) - parseParamSize(b));
        return sorted[0];
      }
    }

    return undefined;
  }

  /**
   * Check calibration data for the best model for a role.
   * Returns the ProviderModelInfo if the calibrated model is available, undefined otherwise.
   */
  private getCalibratedModelForRole(role: ModelRole): ProviderModelInfo | undefined {
    if (!this.calibrationData) return undefined;

    // Find models scored for this role, sorted best-first
    const scoredModels = Object.entries(this.calibrationData.modelScores)
      .filter(([, info]) => info.suggestedRole === role)
      .sort(([, a], [, b]) => b.overallScore - a.overallScore);

    const allModels = this.registry.getAllModels();

    for (const [modelName] of scoredModels) {
      // Exact match
      const exact = allModels.find((m) => m.id === modelName);
      if (exact) {
        log.debug('[ModelManager] Calibration recommends "' + modelName + '" for role "' + role + '"');
        return exact;
      }

      // Fuzzy: base name match — only when calibration name has no explicit tag
      if (!modelName.includes(':')) {
        const fuzzy = allModels.find((m) => {
          const baseName = m.id.split(':')[0];
          return baseName === modelName;
        });
        if (fuzzy) {
          log.debug('[ModelManager] Calibration recommends "' + fuzzy.id + '" (fuzzy match for "' + modelName + '") for role "' + role + '"');
          return fuzzy;
        }
      }
    }

    // Calibrated model not available — log and fall through
    if (scoredModels.length > 0) {
      log.debug('[ModelManager] Calibrated models for role "' + role + '" not available: ' + scoredModels.map(([n]) => n).join(', '));
    }

    return undefined;
  }
  // ── Adaptive model routing (T9) ───────────────────────────────────────

  /**
   * Assess message complexity using heuristics only (no LLM call).
   * Returns a score 0-1, a complexity level, and a suggested model role.
   */
  assessComplexity(message: string, conversationLength: number): ComplexityAssessment {
    let score = 0;
    const reasons: string[] = [];

    // Message length
    const len = message.length;
    if (len < 100) {
      score += 0.1;
      reasons.push('short message');
    } else if (len <= 500) {
      score += 0.3;
      reasons.push('medium message');
    } else if (len <= 1500) {
      score += 0.5;
      reasons.push('long message');
    } else {
      score += 0.7;
      reasons.push('very long message');
    }

    // Code blocks present
    if (/```[\s\S]*?```/.test(message)) {
      score += 0.15;
      reasons.push('contains code blocks');
    }

    // Multiple file paths mentioned
    const filePathPattern = /(?:[\/\\][\w.-]+){2,}|[\w.-]+\.[a-zA-Z]{1,4}/g;
    const filePathMatches = message.match(filePathPattern);
    if (filePathMatches && filePathMatches.length >= 2) {
      score += 0.1;
      reasons.push('multiple file paths');
    }

    // Architecture keywords
    if (/\b(refactor|redesign|migrate|architect)\b/i.test(message)) {
      score += 0.15;
      reasons.push('architecture keywords');
    }

    // Simple keywords
    if (/\b(fix typo|rename|add comment)\b/i.test(message)) {
      score -= 0.2;
      reasons.push('simple task keywords');
    }

    // Ongoing complex task indicator
    if (conversationLength > 10) {
      score += 0.1;
      reasons.push('long conversation');
    }

    // Clamp to 0-1
    score = Math.max(0, Math.min(1, score));

    // Map score to level
    let level: ComplexityAssessment['level'];
    if (score < 0.3) {
      level = 'simple';
    } else if (score <= 0.6) {
      level = 'moderate';
    } else {
      level = 'complex';
    }

    // Map level to model role
    const roleMap: Record<ComplexityAssessment['level'], ModelRole> = {
      simple: 'quick',
      moderate: 'coding',
      complex: 'reasoning',
    };

    return {
      level,
      score: Math.round(score * 100) / 100,
      reason: reasons.join('; '),
      suggestedModelRole: roleMap[level],
    };
  }

  /**
   * Adaptive model selection based on message complexity.
   * Priority: per-agent override → complexity-based role → current assignment → any model.
   */
  getAdaptiveModel(
    agentId: AgentId,
    message: string,
    conversationLength: number,
  ): { provider: ProviderId; model: string; assessment: ComplexityAssessment } {
    const assessment = this.assessComplexity(message, conversationLength);

    // Per-agent override always wins
    const hasOverride = this.registry.getAgentModelOverride(agentId);
    if (hasOverride) {
      const resolved = this.registry.resolveAgentModel(agentId);
      if (resolved) {
        log.info(
          '[ModelManager] Adaptive routing: override for "' + agentId +
          '" — using ' + resolved.provider + '/' + resolved.model,
        );
        return { provider: resolved.provider, model: resolved.model, assessment };
      }
    }

    // Use suggested role from complexity assessment
    const bestModel = this.getBestModelForRole(assessment.suggestedModelRole);
    if (bestModel) {
      log.info(
        '[ModelManager] Adaptive routing: "' + agentId + '" complexity=' + assessment.level +
        ' (score=' + assessment.score + ') → role="' + assessment.suggestedModelRole +
        '" → ' + bestModel.provider + '/' + bestModel.id,
      );
      return { provider: bestModel.provider, model: bestModel.id, assessment };
    }

    // Fall back to current assignment
    const current = this.getAssignment(agentId);
    if (current) {
      log.info(
        '[ModelManager] Adaptive routing: no model for role "' +
        assessment.suggestedModelRole + '" — using current assignment',
      );
      return {
        provider: current.provider as ProviderId,
        model: current.modelName,
        assessment,
      };
    }

    // Last resort: first available model from any provider
    const allModels = this.registry.getAllModels();
    if (allModels.length > 0) {
      log.info('[ModelManager] Adaptive routing: last-resort fallback to ' + allModels[0].provider + '/' + allModels[0].id);
      return { provider: allModels[0].provider, model: allModels[0].id, assessment };
    }

    throw new Error('No models available for adaptive routing of agent "' + agentId + '"');
  }

  // ── Two-Tier Phase-Aware Model Resolution (R4) ────────────────────────────

  /** Default tier routing: plan=heavy, build=light, review=light, revise=heavy */
  static readonly DEFAULT_PHASE_MAP: Record<ExecutionPhase, ModelTier> = {
    plan: 1,
    build: 2,
    review: 2,
    revise: 1,
  };

  /**
   * Detect the current execution phase from iteration context.
   * - iteration 0, no tool results yet → plan
   * - has pending tool calls → build
   * - last tool was diagnostics/test/build → review
   * - review found errors → revise
   */
  detectPhase(
    iteration: number,
    lastToolNames: string[],
    lastToolHadErrors: boolean,
  ): ExecutionPhase {
    // First iteration with no prior tool results = planning
    if (iteration === 0) return 'plan';

    // If last tool execution included diagnostics/test/build commands, we're in review
    const reviewTools = ['bash'];
    const lastWasReview = lastToolNames.some(t => reviewTools.includes(t));

    if (lastWasReview && lastToolHadErrors) return 'revise';
    if (lastWasReview) return 'review';

    // Default: we're building (executing tool calls)
    return 'build';
  }

  /**
   * Resolve the model for a given tier. Tier 1 = reasoning (heavy), Tier 2 = quick (light).
   * Returns provider + model, or null if no model available for that tier.
   */
  resolveModelForTier(
    tier: ModelTier,
    agentId: string,
    phase?: ExecutionPhase,
  ): { provider: ProviderId; model: string } | null {
    const tierOverride = tier === 1 ? this.tierModelOverrides.tier1 : this.tierModelOverrides.tier2;
    if (tierOverride) {
      return { provider: tierOverride.provider, model: tierOverride.model };
    }

    // RC4-3: Check calibration recommendation for this phase first
    if (phase) {
      const phaseRec = this.getCalibratedModelForPhase(phase);
      if (phaseRec) {
        // Try to find this model in available models
        const allModels = this.registry.getAllModels();
        const calibratedModel = allModels.find((m) => m.id === phaseRec.recommendedModel);
        if (calibratedModel) {
          log.debug(
            '[ModelManager] Calibration recommends "' + phaseRec.recommendedModel +
            '" for phase="' + phase + '" (score=' + phaseRec.score + ')',
          );
          return { provider: calibratedModel.provider, model: calibratedModel.id };
        }

        // Try fuzzy match — only when recommended model has no explicit tag
        const fuzzy = !phaseRec.recommendedModel.includes(':')
          ? allModels.find((m) => m.id.split(':')[0] === phaseRec.recommendedModel)
          : undefined;
        if (fuzzy) {
          log.debug(
            '[ModelManager] Calibration recommends "' + fuzzy.id +
            '" (fuzzy for "' + phaseRec.recommendedModel + '") for phase="' + phase + '"',
          );
          return { provider: fuzzy.provider, model: fuzzy.id };
        }

        // Calibrated model not available — fall through to tier-based resolution
        log.debug(
          '[ModelManager] Calibrated model "' + phaseRec.recommendedModel +
          '" for phase "' + phase + '" not available — using tier-based fallback',
        );
      }
    }

    const role: ModelRole = tier === 1 ? 'reasoning' : 'quick';
    const bestModel = this.getBestModelForRole(role);

    if (bestModel) {
      return { provider: bestModel.provider, model: bestModel.id };
    }

    // Cloud fallback for the tier
    const cloudDefault = AGENT_CLOUD_DEFAULTS[agentId];
    if (cloudDefault) {
      const cloudProvider = this.registry.getProvider(cloudDefault.provider);
      if (cloudProvider?.isConfigured()) {
        return { provider: cloudDefault.provider, model: cloudDefault.model };
      }
    }

    // Fall back to current assignment (no tier-switching possible)
    const current = this.getAssignment(agentId);
    if (current) {
      return { provider: current.provider as ProviderId, model: current.modelName };
    }

    return null;
  }

  /**
   * Get the model to use for a specific phase, given an agent's tier routing config.
   * Handles escalation: if revise count exceeds threshold, escalate to Tier 1.
   */
  getPhaseModel(
    agentId: string,
    tierConfig: TierRoutingConfig,
    phase: ExecutionPhase,
    consecutiveReviseCount: number,
  ): { provider: ProviderId; model: string; tier: ModelTier; escalated: boolean } | null {
    let tier = tierConfig.phaseMap[phase];
    let escalated = false;

    // Escalation: if we've been revising too many times, force Tier 1
    if (phase === 'revise' && consecutiveReviseCount >= tierConfig.escalationThreshold && tier === 2) {
      log.info(
        '[ModelManager] Tier escalation: agent "' + agentId + '" revise count (' +
        consecutiveReviseCount + ') >= threshold (' + tierConfig.escalationThreshold +
        ') — upgrading to Tier 1',
      );
      tier = 1;
      escalated = true;
    }

    const resolved = this.resolveModelForTier(tier, agentId, phase);
    if (!resolved) return null;

    // Single-GPU guard: if tier routing would switch to a DIFFERENT local model on the SAME
    // local endpoint/GPU, fall back to the agent's primary model to avoid a full VRAM eviction
    // cycle (1-3 minutes per swap).
    // Allowed when:
    //  - Multi-GPU detected (detectedGpuCount > 1), OR
    //  - Single-GPU parallel mode is enabled, OR
    //  - Primary and Tier 2 reside on DIFFERENT local device endpoints (e.g. primary localhost:9931
    //    vs second device 192.168.1.50:9931 or second local port 127.0.0.1:9932) — zero VRAM swap!
    const settings = this.registry.getSettings();
    const isLocalProvider =
      resolved.provider === 'ollama' ||
      resolved.provider === 'llamacpp' ||
      resolved.provider === 'local_endpoint';
    if (isLocalProvider && tier === 2 && this.detectedGpuCount <= 1 && !settings.singleGpuParallelEnabled) {
      const primaryAssignment = this.getAssignment(agentId);
      const primaryIsLocal =
        primaryAssignment &&
        (primaryAssignment.provider === 'ollama' ||
          primaryAssignment.provider === 'llamacpp' ||
          primaryAssignment.provider === 'local_endpoint');
      if (primaryIsLocal) {
        const primaryBucket = resolveLocalEndpointKey(
          primaryAssignment.provider,
          primaryAssignment.modelName,
          settings,
        );
        const resolvedBucket = resolveLocalEndpointKey(
          resolved.provider,
          resolved.model,
          settings,
        );
        // Compare FULL model names only when both live on the same endpoint bucket.
        if (primaryBucket === resolvedBucket && primaryAssignment.modelName !== resolved.model) {
          log.info(
            '[ModelManager] Single-GPU guard: tier 2 resolved to "' + resolved.model +
            '" on same endpoint (' + resolvedBucket + ') as primary "' + primaryAssignment.modelName +
            '" — staying on primary to avoid VRAM model swap',
          );
          return {
            provider: primaryAssignment.provider as ProviderId,
            model: primaryAssignment.modelName,
            tier,
            escalated,
          };
        }
      }
    }

    log.info(
      '[ModelManager] Phase routing: agent="' + agentId + '" phase=' + phase +
      ' tier=' + tier + (escalated ? ' (escalated)' : '') +
      ' → ' + resolved.provider + '/' + resolved.model,
    );

    return { ...resolved, tier, escalated };
  }
}
