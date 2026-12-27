/**
 * Best-Fit Engine — Auto-detects hardware across multiple Ollama endpoints,
 * scans available models, and recommends optimal configurations for single
 * or dual-model mode based on actual VRAM constraints.
 *
 * Uses real Ollama API calls (/api/tags, /api/ps, /api/show) to gather
 * model metadata and compute fits against available GPU/RAM resources.
 */

import { fetchSavedOllama } from './providers/ollama-fetch';
import log from 'electron-log';
import { getGPUStats, getOllamaModels } from './gpu-monitor';
import type { GPUStats, OllamaModelLoad } from './gpu-monitor';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DeviceGPU {
  name: string;
  vramTotalMB: number;
  vramFreeMB: number;
}

export interface DeviceProfile {
  url: string;
  name: string;
  gpus: DeviceGPU[];
  ramTotalMB: number;
  ramFreeMB: number;
  availableModels: AvailableModel[];
  loadedModels: Array<{ name: string; sizeVram: number }>;
}

export interface AvailableModel {
  name: string;
  size: number;
  parameterSize: string;
  quantizationLevel: string;
}

export interface ModelFitResult {
  model: string;
  device: string;
  deviceUrl: string;
  fits: boolean;
  vramRequired: number;
  vramAvailable: number;
  headroomMB: number;
  optimalContextWindow: number;
  maxContextWindow: number;
}

export interface DualModelRecommendation {
  tier1: { model: string; device: string; url: string; contextWindow: number };
  tier2: { model: string; device: string; url: string; contextWindow: number };
  score: number;
  reasoning: string;
}

export interface BestFitResult {
  devices: DeviceProfile[];
  singleModelFits: ModelFitResult[];
  dualModelRecommendations: DualModelRecommendation[];
  timestamp: number;
}

// ─── Ollama API Response Types ──────────────────────────────────────────────

interface OllamaTagsResponse {
  models?: Array<{
    name: string;
    size: number;
    details?: {
      parameter_size?: string;
      quantization_level?: string;
      family?: string;
    };
  }>;
}

interface OllamaShowResponse {
  details?: {
    parameter_size?: string;
    quantization_level?: string;
    family?: string;
  };
  model_info?: Record<string, unknown>;
}

// ─── Constants ──────────────────────────────────────────────────────────────

/** Approximate bytes per parameter for common quantization levels */
const BYTES_PER_PARAM: Record<string, number> = {
  'F16': 2.0,
  'F32': 4.0,
  'Q8_0': 1.0,
  'Q6_K': 0.75,
  'Q5_K_M': 0.65,
  'Q5_K_S': 0.63,
  'Q5_1': 0.69,
  'Q5_0': 0.63,
  'Q4_K_M': 0.56,
  'Q4_K_S': 0.54,
  'Q4_1': 0.56,
  'Q4_0': 0.50,
  'Q3_K_M': 0.44,
  'Q3_K_S': 0.42,
  'Q3_K_L': 0.46,
  'Q2_K': 0.33,
  'IQ4_XS': 0.52,
  'IQ4_NL': 0.54,
  'IQ3_XXS': 0.38,
  'IQ2_XXS': 0.28,
};

/** Overhead for CUDA context, driver, OS buffers */
const VRAM_OVERHEAD_MB = 512;

/** Approximate KV cache cost per token (MB). Varies by arch, ~0.5 MB is conservative. */
const KV_CACHE_PER_TOKEN_MB = 0.5 / 1024; // ~0.000488 MB per token

/** Maximum context window we'll recommend */
const MAX_CONTEXT_WINDOW = 131072;

/** Default "optimal" context cap when VRAM allows much larger */
const DEFAULT_OPTIMAL_CONTEXT = 32768;

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Parse parameter count from strings like "8B", "70B", "1.5B", "3.2B".
 * Returns billions as a float.
 */
export function parseParamBillions(parameterSize: string): number {
  if (!parameterSize) return 0;
  const cleaned = parameterSize.toUpperCase().trim();
  const match = cleaned.match(/^([\d.]+)\s*([BMKT])?/);
  if (!match) return 0;

  const value = parseFloat(match[1]);
  if (isNaN(value)) return 0;

  const unit = match[2] || 'B';
  switch (unit) {
    case 'T': return value * 1000;
    case 'B': return value;
    case 'M': return value / 1000;
    case 'K': return value / 1000000;
    default: return value;
  }
}

/**
 * Get bytes per parameter for a quantization level.
 * Falls back to Q4_K_M (0.56) if not recognized.
 */
export function bytesPerParam(quantLevel: string): number {
  if (!quantLevel) return 0.56;
  const normalized = quantLevel.toUpperCase().replace(/[^A-Z0-9_]/g, '');

  // Direct match
  if (BYTES_PER_PARAM[normalized] !== undefined) return BYTES_PER_PARAM[normalized];

  // Partial match: try removing trailing chars
  for (const [key, val] of Object.entries(BYTES_PER_PARAM)) {
    if (normalized.startsWith(key) || normalized.includes(key)) return val;
  }

  // Infer from bit count in the name
  if (normalized.includes('8')) return 1.0;
  if (normalized.includes('6')) return 0.75;
  if (normalized.includes('5')) return 0.63;
  if (normalized.includes('4')) return 0.5;
  if (normalized.includes('3')) return 0.42;
  if (normalized.includes('2')) return 0.33;

  return 0.56; // default Q4_K_M-like
}

/**
 * Estimate VRAM required for a model in MB.
 * Formula: paramBillions × bytesPerParam × 1.2 (overhead) × 1024 (GB→MB)
 */
export function estimateVramMB(paramBillions: number, quantLevel: string): number {
  const bpp = bytesPerParam(quantLevel);
  return paramBillions * bpp * 1.2 * 1024;
}

/**
 * Calculate the maximum context window that fits in the remaining VRAM.
 */
export function optimizeContextWindow(vramFreeMB: number, modelSizeMB: number): { optimal: number; max: number } {
  const remainingMB = vramFreeMB - modelSizeMB - VRAM_OVERHEAD_MB;
  if (remainingMB <= 0) return { optimal: 2048, max: 2048 };

  const maxTokens = (remainingMB / KV_CACHE_PER_TOKEN_MB);
  const clampedMax = clampToPowerOf2(Math.min(maxTokens, MAX_CONTEXT_WINDOW));
  const optimal = Math.min(clampedMax, DEFAULT_OPTIMAL_CONTEXT);

  return { optimal: Math.max(optimal, 2048), max: Math.max(clampedMax, 2048) };
}

/**
 * Clamp a number down to the nearest power of 2.
 */
function clampToPowerOf2(n: number): number {
  if (n <= 0) return 2048;
  const exp = Math.floor(Math.log2(n));
  return Math.pow(2, exp);
}

/**
 * Determine if an endpoint URL refers to the local machine.
 */
function isLocalEndpoint(url: string): boolean {
  return /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(url);
}

/**
 * Friendly device name from URL.
 */
function deviceNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    if (isLocalEndpoint(url)) return 'Local (' + u.port + ')';
    return u.hostname + ':' + u.port;
  } catch (_e: unknown) {
    return url;
  }
}

// ─── BestFitEngine ──────────────────────────────────────────────────────────

export class BestFitEngine {
  private readonly fetchTimeout = 5000;

  /**
   * Main entry: scan endpoints, profile devices, compute fits, recommend configs.
   * @param endpoints — array of URLs or objects { url, vramOverrideMB? }
   */
  async analyze(endpoints: (string | { url: string; vramOverrideMB?: number })[]): Promise<BestFitResult> {
    const configs = endpoints.map(e => typeof e === 'string' ? { url: e } : e);
    log.info('[BestFit] Analyzing ' + configs.length + ' endpoint(s): ' + configs.map(c => c.url).join(', '));

    // 1. Profile each endpoint in parallel
    const devices = await Promise.all(
      configs.map(c => this.profileDevice(c.url, c.vramOverrideMB)),
    );

    // Filter out failed endpoints
    const validDevices = devices.filter(d => d.availableModels.length > 0 || d.gpus.length > 0);

    // 2. Compute single-model fits
    const singleModelFits = this.computeSingleModelFits(validDevices);

    // 3. Compute dual-model recommendations
    const dualModelRecommendations = this.computeDualModelRecommendations(validDevices, singleModelFits);

    log.info(
      '[BestFit] Analysis complete: ' + validDevices.length + ' devices, ' +
      singleModelFits.length + ' fits, ' + dualModelRecommendations.length + ' dual recommendations',
    );

    return {
      devices: validDevices,
      singleModelFits,
      dualModelRecommendations,
      timestamp: Date.now(),
    };
  }

  // ── Device Profiling ────────────────────────────────────────────────────

  private async profileDevice(url: string, vramOverrideMB?: number): Promise<DeviceProfile> {
    const cleanUrl = url.replace(/\/+$/, '');
    const deviceName = deviceNameFromUrl(cleanUrl);

    const profile: DeviceProfile = {
      url: cleanUrl,
      name: deviceName,
      gpus: [],
      ramTotalMB: 0,
      ramFreeMB: 0,
      availableModels: [],
      loadedModels: [],
    };

    // Fetch /api/tags and /api/ps in parallel
    const [tagsResult, psResult, gpuResult] = await Promise.allSettled([
      this.fetchTags(cleanUrl),
      this.fetchPs(cleanUrl),
      isLocalEndpoint(cleanUrl) ? getGPUStats() : Promise.resolve([]),
    ]);

    // Parse available models from /api/tags
    if (tagsResult.status === 'fulfilled' && tagsResult.value) {
      profile.availableModels = tagsResult.value;
    }

    // Parse loaded models from /api/ps
    if (psResult.status === 'fulfilled' && psResult.value) {
      profile.loadedModels = psResult.value.map(m => ({
        name: m.name,
        sizeVram: m.sizeVRAM,
      }));
    }

    // GPU stats from nvidia-smi (local only) or infer from /api/ps VRAM usage
    if (gpuResult.status === 'fulfilled' && gpuResult.value.length > 0) {
      profile.gpus = gpuResult.value.map((g: GPUStats) => ({
        name: g.name,
        vramTotalMB: g.memTotalMB,
        vramFreeMB: g.memTotalMB - g.memUsedMB,
      }));
    } else if (vramOverrideMB && vramOverrideMB > 0) {
      // User-specified VRAM for remote endpoint
      profile.gpus = [{
        name: 'Remote GPU (user-specified)',
        vramTotalMB: vramOverrideMB,
        vramFreeMB: vramOverrideMB, // Assume fully available for fitting
      }];
      log.info('[BestFit] Using user-specified VRAM: ' + vramOverrideMB + ' MB for ' + deviceName);
    } else if (profile.loadedModels.length > 0) {
      // Infer from loaded models — use size_vram to estimate total (assume ~50% used)
      const totalVramUsedBytes = profile.loadedModels.reduce((sum, m) => sum + m.sizeVram, 0);
      const usedMB = Math.round(totalVramUsedBytes / (1024 * 1024));
      const inferredTotalMB = Math.max(usedMB * 2, 8192); // At least 8GB, assume loaded models use ~50%
      profile.gpus = [{
        name: 'Remote GPU (inferred from loaded models)',
        vramTotalMB: inferredTotalMB,
        vramFreeMB: Math.max(inferredTotalMB - usedMB, 4096),
      }];
    } else if (!isLocalEndpoint(cleanUrl) && profile.availableModels.length > 0) {
      // Remote endpoint with models but no GPU info — default to 24GB (common GPU)
      // This is better than 0 which makes everything "DOES NOT FIT"
      log.warn('[BestFit] No GPU info for remote ' + deviceName + ', defaulting to 24GB VRAM');
      profile.gpus = [{
        name: 'Remote GPU (default 24GB — set VRAM in settings for accuracy)',
        vramTotalMB: 24576, // 24 GB
        vramFreeMB: 24576,
      }];
    }

    // RAM info (local only)
    if (isLocalEndpoint(cleanUrl)) {
      try {
        const os = await import('os');
        profile.ramTotalMB = Math.round(os.totalmem() / 1024 / 1024);
        profile.ramFreeMB = Math.round(os.freemem() / 1024 / 1024);
      } catch (_e: unknown) { void _e; }
    }

    log.info(
      '[BestFit] Profiled ' + deviceName + ': ' +
      profile.gpus.length + ' GPU(s), ' +
      (profile.gpus[0]?.vramTotalMB ?? 0) + ' MB VRAM, ' +
      profile.availableModels.length + ' models, ' +
      profile.loadedModels.length + ' loaded',
    );

    return profile;
  }

  private async fetchTags(baseUrl: string): Promise<AvailableModel[]> {
    try {
      const res = await fetchSavedOllama(baseUrl + '/api/tags', {
        signal: AbortSignal.timeout(this.fetchTimeout),
      });
      if (!res.ok) return [];

      const data = await res.json() as OllamaTagsResponse;
      if (!data.models) return [];

      // Get detailed info for each model to extract params and quantization (bounded concurrency)
      const models: AvailableModel[] = [];
      const SHOW_CONCURRENCY = 4;
      for (let i = 0; i < data.models.length; i += SHOW_CONCURRENCY) {
        const batch = data.models.slice(i, i + SHOW_CONCURRENCY);
        const resolved = await Promise.all(
          batch.map(async (m) => {
            const parameterSize = m.details?.parameter_size ?? '';
            const quantizationLevel = m.details?.quantization_level ?? '';
            if (!parameterSize || !quantizationLevel) {
              const showInfo = await this.fetchShow(baseUrl, m.name);
              return {
                name: m.name,
                size: m.size,
                parameterSize: showInfo.parameterSize || parameterSize,
                quantizationLevel: showInfo.quantizationLevel || quantizationLevel,
              };
            }
            return {
              name: m.name,
              size: m.size,
              parameterSize,
              quantizationLevel,
            };
          }),
        );
        models.push(...resolved);
      }

      return models;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.debug('[BestFit] Failed to fetch tags from ' + baseUrl + ': ' + msg);
      return [];
    }
  }

  private async fetchShow(baseUrl: string, modelName: string): Promise<{ parameterSize: string; quantizationLevel: string }> {
    try {
      const res = await fetchSavedOllama(baseUrl + '/api/show', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName, name: modelName }),
        signal: AbortSignal.timeout(this.fetchTimeout),
      });
      if (!res.ok) return { parameterSize: '', quantizationLevel: '' };

      const data = await res.json() as OllamaShowResponse;
      return {
        parameterSize: data.details?.parameter_size ?? '',
        quantizationLevel: data.details?.quantization_level ?? '',
      };
    } catch (_e: unknown) {
      return { parameterSize: '', quantizationLevel: '' };
    }
  }

  private async fetchPs(baseUrl: string): Promise<OllamaModelLoad[]> {
    return getOllamaModels(baseUrl);
  }

  // ── Single-Model Fitting ──────────────────────────────────────────────

  private computeSingleModelFits(devices: DeviceProfile[]): ModelFitResult[] {
    const fits: ModelFitResult[] = [];

    for (const device of devices) {
      const totalVramMB = device.gpus.reduce((sum, g) => sum + g.vramTotalMB, 0);

      // Use total VRAM for fit calculations (model would be loaded fresh, evicting existing)
      const effectiveVramMB = totalVramMB > 0 ? totalVramMB : device.ramTotalMB;

      for (const model of device.availableModels) {
        const paramB = parseParamBillions(model.parameterSize);
        const vramNeeded = paramB > 0
          ? estimateVramMB(paramB, model.quantizationLevel)
          : Math.round(model.size / (1024 * 1024)); // fallback to file size

        const doesFit = vramNeeded <= (effectiveVramMB - VRAM_OVERHEAD_MB);
        const headroom = effectiveVramMB - VRAM_OVERHEAD_MB - vramNeeded;

        const { optimal, max } = optimizeContextWindow(effectiveVramMB, vramNeeded);

        fits.push({
          model: model.name,
          device: device.name,
          deviceUrl: device.url,
          fits: doesFit,
          vramRequired: Math.round(vramNeeded),
          vramAvailable: Math.round(effectiveVramMB),
          headroomMB: Math.round(headroom),
          optimalContextWindow: optimal,
          maxContextWindow: max,
        });
      }
    }

    // Sort: fits=true first, then by (context_window × model_params) descending
    fits.sort((a, b) => {
      if (a.fits !== b.fits) return a.fits ? -1 : 1;
      const aScore = a.optimalContextWindow * (a.vramRequired / 1024);
      const bScore = b.optimalContextWindow * (b.vramRequired / 1024);
      return bScore - aScore;
    });

    return fits;
  }

  // ── Dual-Model Recommendations ────────────────────────────────────────

  private computeDualModelRecommendations(
    devices: DeviceProfile[],
    singleFits: ModelFitResult[],
  ): DualModelRecommendation[] {
    const fittingModels = singleFits.filter(f => f.fits);
    if (fittingModels.length < 2) return [];

    const recommendations: DualModelRecommendation[] = [];

    // Group fits by device
    const fitsByDevice = new Map<string, ModelFitResult[]>();
    for (const fit of fittingModels) {
      const existing = fitsByDevice.get(fit.deviceUrl) ?? [];
      existing.push(fit);
      fitsByDevice.set(fit.deviceUrl, existing);
    }

    // Strategy A: Different devices — T1 on strongest, T2 on second
    const deviceUrls = Array.from(fitsByDevice.keys());
    for (let i = 0; i < deviceUrls.length; i++) {
      for (let j = 0; j < deviceUrls.length; j++) {
        if (i === j) continue;

        const d1Fits = fitsByDevice.get(deviceUrls[i]);
        const d2Fits = fitsByDevice.get(deviceUrls[j]);
        if (!d1Fits?.length || !d2Fits?.length) continue;

        // T1: largest model on device i
        const t1 = d1Fits[0]; // already sorted by size (biggest first via headroom)
        // T2: smallest fitting model on device j (fastest for subagent work)
        const t2 = d2Fits[d2Fits.length - 1];

        const t1ParamB = this.getParamBillionsForFit(t1, devices);
        const t2ParamB = this.getParamBillionsForFit(t2, devices);

        // Score: emphasize T1 quality and T2 speed (smaller = faster)
        const score = (t1ParamB * 10) + ((1 / Math.max(t2ParamB, 0.5)) * 20);

        recommendations.push({
          tier1: {
            model: t1.model,
            device: t1.device,
            url: t1.deviceUrl,
            contextWindow: t1.optimalContextWindow,
          },
          tier2: {
            model: t2.model,
            device: t2.device,
            url: t2.deviceUrl,
            contextWindow: t2.optimalContextWindow,
          },
          score,
          reasoning: 'Cross-device: T1 "' + t1.model + '" on ' + t1.device +
            ', T2 "' + t2.model + '" on ' + t2.device + ' (no VRAM contention)',
        });
      }
    }

    // Strategy B: Same device — both models must fit simultaneously
    for (const [deviceUrl, deviceFits] of fitsByDevice) {
      if (deviceFits.length < 2) continue;

      const device = devices.find(d => d.url === deviceUrl);
      if (!device) continue;

      const totalVramMB = device.gpus.reduce((sum, g) => sum + g.vramTotalMB, 0);

      for (let i = 0; i < Math.min(deviceFits.length, 5); i++) {
        for (let j = i + 1; j < Math.min(deviceFits.length, 8); j++) {
          const t1 = deviceFits[i];
          const t2 = deviceFits[j];

          // Check: both models fit simultaneously
          const combinedVram = t1.vramRequired + t2.vramRequired + VRAM_OVERHEAD_MB;
          if (combinedVram > totalVramMB) continue;

          // Recalculate context windows with shared VRAM
          const t1Remaining = totalVramMB - t1.vramRequired - t2.vramRequired - VRAM_OVERHEAD_MB;
          const t1Context = clampToPowerOf2(Math.min(
            (t1Remaining * 0.6 / KV_CACHE_PER_TOKEN_MB), // T1 gets 60% of remaining
            DEFAULT_OPTIMAL_CONTEXT,
          ));
          const t2Context = clampToPowerOf2(Math.min(
            (t1Remaining * 0.4 / KV_CACHE_PER_TOKEN_MB), // T2 gets 40%
            DEFAULT_OPTIMAL_CONTEXT,
          ));

          const t1ParamB = this.getParamBillionsForFit(t1, devices);
          const t2ParamB = this.getParamBillionsForFit(t2, devices);

          const score = (t1ParamB * 8) + ((1 / Math.max(t2ParamB, 0.5)) * 15);

          recommendations.push({
            tier1: {
              model: t1.model,
              device: t1.device,
              url: t1.deviceUrl,
              contextWindow: Math.max(t1Context, 2048),
            },
            tier2: {
              model: t2.model,
              device: t2.device,
              url: t2.deviceUrl,
              contextWindow: Math.max(t2Context, 2048),
            },
            score,
            reasoning: 'Same device (' + t1.device + '): T1 "' + t1.model +
              '" + T2 "' + t2.model + '" fit in ' + totalVramMB +
              ' MB VRAM (using ' + combinedVram + ' MB)',
          });
        }
      }
    }

    // Sort by score descending
    recommendations.sort((a, b) => b.score - a.score);

    // Return top 10 recommendations
    return recommendations.slice(0, 10);
  }

  private getParamBillionsForFit(fit: ModelFitResult, devices: DeviceProfile[]): number {
    for (const d of devices) {
      if (d.url !== fit.deviceUrl) continue;
      const model = d.availableModels.find(m => m.name === fit.model);
      if (model) return parseParamBillions(model.parameterSize);
    }
    // Estimate from VRAM required (assume Q4_K_M)
    return fit.vramRequired / (0.56 * 1.2 * 1024);
  }
}
