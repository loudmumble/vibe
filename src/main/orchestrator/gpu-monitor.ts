import { fetchSavedOllama } from './providers/ollama-fetch';
import { execFile } from 'child_process';
import log from 'electron-log';

export interface GPUStats {
  index: number;
  name: string;
  memUsedMB: number;
  memTotalMB: number;
  utilizationPct: number;
  tempC: number;
}

export interface OllamaModelLoad {
  name: string;
  sizeVRAM: number;
  sizeTotal: number;
}

export interface SystemResources {
  gpus: GPUStats[];
  ollamaModels: OllamaModelLoad[];
  ramUsedMB: number;
  ramTotalMB: number;
  timestamp: number;
}

const GPU_STATS_TTL_MS = 2_000;
const NVIDIA_SMI_MISSING_TTL_MS = 5 * 60_000;

let gpuStatsCache: { stats: GPUStats[]; expiresAt: number } | null = null;
let gpuStatsInFlight: Promise<GPUStats[]> | null = null;

export function clearGpuMonitorCache(): void {
  gpuStatsCache = null;
  gpuStatsInFlight = null;
}

export async function getGPUStats(): Promise<GPUStats[]> {
  const now = Date.now();
  if (gpuStatsCache && now < gpuStatsCache.expiresAt) {
    return gpuStatsCache.stats.map((g) => ({ ...g }));
  }
  if (gpuStatsInFlight) {
    const shared = await gpuStatsInFlight;
    return shared.map((g) => ({ ...g }));
  }

  const probe = new Promise<GPUStats[]>((resolve) => {
    execFile('nvidia-smi', [
      '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu',
      '--format=csv,noheader,nounits',
    ], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        log.debug('[GPUMonitor] nvidia-smi unavailable: ' + (err.message || ''));
        const code = (err as NodeJS.ErrnoException).code;
        const ttl = code === 'ENOENT' ? NVIDIA_SMI_MISSING_TTL_MS : GPU_STATS_TTL_MS;
        gpuStatsCache = { stats: [], expiresAt: Date.now() + ttl };
        resolve([]);
        return;
      }
      const stats = stdout.trim().split('\n').filter(l => l.trim()).map(line => {
        const parts = line.split(',').map(s => s.trim());
        return {
          index: parseInt(parts[0]) || 0,
          name: parts[1] || 'Unknown',
          memUsedMB: parseInt(parts[2]) || 0,
          memTotalMB: parseInt(parts[3]) || 0,
          utilizationPct: parseInt(parts[4]) || 0,
          tempC: parseInt(parts[5]) || 0,
        };
      });
      gpuStatsCache = { stats, expiresAt: Date.now() + GPU_STATS_TTL_MS };
      resolve(stats);
    });
  });

  gpuStatsInFlight = probe;
  try {
    const result = await probe;
    return result.map((g) => ({ ...g }));
  } finally {
    if (gpuStatsInFlight === probe) {
      gpuStatsInFlight = null;
    }
  }
}

export async function getOllamaModels(baseUrl: string): Promise<OllamaModelLoad[]> {
  try {
    const res = await fetchSavedOllama(baseUrl + '/api/ps', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = await res.json() as { models?: Array<{ name: string; size_vram: number; size: number }> };
    return (data.models || []).map(m => ({
      name: m.name,
      sizeVRAM: m.size_vram || 0,
      sizeTotal: m.size || 0,
    }));
  } catch (_e: unknown) {
    return [];
  }
}

export async function getSystemResources(ollamaUrl: string | null): Promise<SystemResources> {
  const [gpus, ollamaModels] = await Promise.all([
    getGPUStats(),
    ollamaUrl ? getOllamaModels(ollamaUrl) : Promise.resolve([]),
  ]);

  let ramTotalMB = 0;
  let ramUsedMB = 0;
  try {
    const os = await import('os');
    ramTotalMB = Math.round(os.totalmem() / 1024 / 1024);
    ramUsedMB = Math.round((os.totalmem() - os.freemem()) / 1024 / 1024);
  } catch (_e: unknown) { void _e; }

  return { gpus, ollamaModels, ramUsedMB, ramTotalMB, timestamp: Date.now() };
}
