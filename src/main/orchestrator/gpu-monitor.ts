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

export async function getGPUStats(): Promise<GPUStats[]> {
  return new Promise((resolve) => {
    execFile('nvidia-smi', [
      '--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu',
      '--format=csv,noheader,nounits'
    ], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        log.debug('[GPUMonitor] nvidia-smi unavailable: ' + (err.message || ''));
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
      resolve(stats);
    });
  });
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

export async function getSystemResources(ollamaUrl: string): Promise<SystemResources> {
  const [gpus, ollamaModels] = await Promise.all([
    getGPUStats(),
    getOllamaModels(ollamaUrl),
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
