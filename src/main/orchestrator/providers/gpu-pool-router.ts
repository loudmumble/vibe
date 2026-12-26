import { fetchSavedOllama } from './ollama-fetch';
import log from 'electron-log';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface GPUPoolEndpoint {
  name: string;
  url: string;
  enabled: boolean;
}

export interface LoadedModel {
  name: string;
  sizeVram: number;
  digest: string;
}

export interface EndpointStatus {
  endpoint: GPUPoolEndpoint;
  online: boolean;
  loadedModels: LoadedModel[];
  totalVramUsed: number;
  availableModels: string[];
  latencyMs: number;
  lastChecked: number;
  consecutiveFailures: number;
}

// ─── Routing Strategy ───────────────────────────────────────────────────────

interface ScoredEndpoint {
  url: string;
  status: EndpointStatus;
  score: number;
  reason: string;
}

// ─── GPUPoolRouter ──────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 8000;
const POLL_TIMEOUT_MS = 4000;
const MAX_CONSECUTIVE_FAILURES = 5;

export class GPUPoolRouter {
  private endpoints: GPUPoolEndpoint[] = [];
  private statusCache: Map<string, EndpointStatus> = new Map();
  private pollInterval: ReturnType<typeof setInterval> | null = null;

  // Sticky routing: remember which endpoint served a model successfully
  private stickyRoutes: Map<string, string> = new Map();

  configure(endpoints: GPUPoolEndpoint[]): void {
    this.endpoints = endpoints.filter(e => e.enabled);
    this.statusCache.clear();
    this.stickyRoutes.clear();
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.endpoints.length > 0) {
      this.pollAll();
      this.pollInterval = setInterval(() => this.pollAll(), POLL_INTERVAL_MS);
    }
  }

  dispose(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    this.statusCache.clear();
    this.stickyRoutes.clear();
  }

  // ── Routing ─────────────────────────────────────────────────────────────

  async resolveEndpoint(modelName: string): Promise<string | null> {
    if (this.endpoints.length === 0) return null;

    const baseModel = modelName.split(':')[0];

    // 1. Sticky route: if this model was successfully served by an endpoint before, reuse it
    const stickyUrl = this.stickyRoutes.get(baseModel);
    if (stickyUrl) {
      const status = this.statusCache.get(stickyUrl);
      if (status?.online) {
        log.debug('[GPUPool] Sticky route: ' + status.endpoint.name + ' for ' + baseModel);
        return stickyUrl;
      }
      this.stickyRoutes.delete(baseModel);
    }

    // 2. Score all endpoints and pick the best
    const scored = this.scoreEndpoints(baseModel);
    if (scored.length === 0) return null;

    const best = scored[0];
    log.info('[GPUPool] Routed ' + modelName + ' → ' + best.status.endpoint.name + ' (score=' + best.score.toFixed(1) + ', ' + best.reason + ')');
    return best.url;
  }

  recordSuccess(modelName: string, endpointUrl: string): void {
    this.stickyRoutes.set(modelName.split(':')[0], endpointUrl);
  }

  recordFailure(endpointUrl: string): void {
    const status = this.statusCache.get(endpointUrl);
    if (status) {
      status.consecutiveFailures++;
      if (status.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        status.online = false;
        log.warn('[GPUPool] Endpoint ' + status.endpoint.name + ' marked offline after ' + MAX_CONSECUTIVE_FAILURES + ' consecutive failures');
      }
    }
    // Clear sticky routes pointing to this endpoint
    for (const [model, url] of this.stickyRoutes) {
      if (url === endpointUrl) this.stickyRoutes.delete(model);
    }
  }

  // ── Scoring ─────────────────────────────────────────────────────────────

  private scoreEndpoints(baseModel: string): ScoredEndpoint[] {
    const scored: ScoredEndpoint[] = [];

    for (const [url, status] of this.statusCache) {
      if (!status.online) continue;

      let score = 0;
      let reason = '';

      // Warm VRAM bonus: model already loaded = huge advantage (avoids load latency)
      const isWarm = status.loadedModels.some(m => m.name.split(':')[0] === baseModel);
      if (isWarm) {
        score += 100;
        reason = 'warm';
      }

      // Model available on this endpoint (even if not loaded)
      const isAvailable = status.availableModels.some(m => m.startsWith(baseModel));
      if (isAvailable) {
        score += 20;
        reason = reason ? reason + '+available' : 'available';
      }

      // Lower VRAM usage = more room for this model
      const vramGB = status.totalVramUsed / (1024 * 1024 * 1024);
      score += Math.max(0, 30 - vramGB * 2);

      // Lower latency = faster response
      if (status.latencyMs > 0 && status.latencyMs < 1000) {
        score += Math.max(0, 15 - status.latencyMs / 100);
      }

      // Penalize endpoints with recent failures
      score -= status.consecutiveFailures * 10;

      if (!reason) reason = 'fallback';

      scored.push({ url, status, score, reason });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  // ── Status ──────────────────────────────────────────────────────────────

  getStatuses(): EndpointStatus[] {
    return Array.from(this.statusCache.values());
  }

  getOnlineCount(): number {
    let count = 0;
    for (const status of this.statusCache.values()) {
      if (status.online) count++;
    }
    return count;
  }

  // ── Polling ─────────────────────────────────────────────────────────────

  private async pollAll(): Promise<void> {
    await Promise.allSettled(this.endpoints.map(ep => this.pollEndpoint(ep)));
  }

  private async pollEndpoint(ep: GPUPoolEndpoint): Promise<void> {
    const url = ep.url.replace(/\/+$/, '');
    const start = Date.now();

    try {
      // Poll /api/ps for loaded models + /api/tags for available models in parallel
      const [psRes, tagsRes] = await Promise.allSettled([
        fetchSavedOllama(url + '/api/ps', { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) }),
        fetchSavedOllama(url + '/api/tags', { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) }),
      ]);

      const latencyMs = Date.now() - start;

      let loadedModels: LoadedModel[] = [];
      if (psRes.status === 'fulfilled' && psRes.value.ok) {
        const data = await psRes.value.json() as { models?: Array<{ name: string; size_vram: number; digest: string }> };
        loadedModels = (data.models || []).map(m => ({
          name: m.name,
          sizeVram: m.size_vram || 0,
          digest: m.digest || '',
        }));
      }

      let availableModels: string[] = [];
      if (tagsRes.status === 'fulfilled' && tagsRes.value.ok) {
        const data = await tagsRes.value.json() as { models?: Array<{ name: string }> };
        availableModels = (data.models || []).map(m => m.name);
      }

      const prev = this.statusCache.get(url);
      this.statusCache.set(url, {
        endpoint: ep,
        online: true,
        loadedModels,
        availableModels,
        totalVramUsed: loadedModels.reduce((sum, m) => sum + m.sizeVram, 0),
        latencyMs,
        lastChecked: Date.now(),
        consecutiveFailures: 0,
      });

      // Log recovery
      if (prev && !prev.online) {
        log.info('[GPUPool] Endpoint ' + ep.name + ' recovered (latency: ' + latencyMs + 'ms)');
      }
    } catch (_e: unknown) {
      const prev = this.statusCache.get(url);
      this.statusCache.set(url, {
        endpoint: ep,
        online: false,
        loadedModels: [],
        availableModels: [],
        totalVramUsed: 0,
        latencyMs: -1,
        lastChecked: Date.now(),
        consecutiveFailures: (prev?.consecutiveFailures ?? 0) + 1,
      });
    }
  }
}
