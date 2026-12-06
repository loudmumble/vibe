import React, { useState, useEffect } from 'react';
import type { SystemResourcesData, GPUStatsData, OllamaModelLoadData, GPUPoolEndpointStatus } from '../../types/electron';

function tempColor(tempC: number): string {
  if (tempC >= 80) return 'text-red';
  if (tempC >= 60) return 'text-yellow';
  return 'text-green';
}

function formatMB(mb: number): string {
  if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
  return mb + ' MB';
}

function pctWidth(used: number, total: number): string {
  if (total <= 0) return '0%';
  return Math.min(100, Math.round((used / total) * 100)) + '%';
}

function pctLabel(used: number, total: number): string {
  if (total <= 0) return '0%';
  return Math.round((used / total) * 100) + '%';
}

const UsageBar: React.FC<{ used: number; total: number; label: string; colorClass?: string }> = ({ used, total, label, colorClass }) => (
  <div className="flex flex-col gap-0.5">
    <div className="flex justify-between text-[10px]">
      <span className="text-subtext0">{label}</span>
      <span className="text-text">{formatMB(used)} / {formatMB(total)} ({pctLabel(used, total)})</span>
    </div>
    <div className="h-2 bg-surface0 rounded-full overflow-hidden">
      <div
        className={`h-full rounded-full transition-all duration-500 ${colorClass || 'bg-mauve'}`}
        style={{ width: pctWidth(used, total) }}
      />
    </div>
  </div>
);

const GPUCard: React.FC<{ gpu: GPUStatsData }> = ({ gpu }) => (
  <div className="bg-surface0 rounded-lg p-3 space-y-2">
    <div className="flex justify-between items-center">
      <span className="text-xs font-semibold text-text truncate" title={gpu.name}>
        GPU {gpu.index}: {gpu.name}
      </span>
      <span className={`text-xs font-mono ${tempColor(gpu.tempC)}`}>
        {gpu.tempC}&deg;C
      </span>
    </div>
    <UsageBar used={gpu.memUsedMB} total={gpu.memTotalMB} label="VRAM" colorClass="bg-mauve" />
    <div className="flex justify-between text-[10px]">
      <span className="text-subtext0">Utilization</span>
      <span className="text-text">{gpu.utilizationPct}%</span>
    </div>
    <div className="h-1.5 bg-surface1 rounded-full overflow-hidden">
      <div
        className="h-full bg-blue rounded-full transition-all duration-500"
        style={{ width: gpu.utilizationPct + '%' }}
      />
    </div>
  </div>
);

const OllamaModelRow: React.FC<{ model: OllamaModelLoadData }> = ({ model }) => {
  const vramMB = Math.round(model.sizeVRAM / 1024 / 1024);
  const totalMB = Math.round(model.sizeTotal / 1024 / 1024);
  return (
    <div className="flex items-center justify-between text-xs py-1 px-2 bg-surface0 rounded">
      <span className="text-text truncate font-mono" title={model.name}>{model.name}</span>
      <span className="text-subtext0 flex-shrink-0 ml-2">
        {formatMB(vramMB)} VRAM / {formatMB(totalMB)} total
      </span>
    </div>
  );
};

const PoolEndpointCard: React.FC<{ ep: GPUPoolEndpointStatus }> = ({ ep }) => {
  const vramGB = (ep.totalVramUsed / (1024 * 1024 * 1024)).toFixed(1);
  return (
    <div className={`bg-surface0 rounded-lg p-2.5 border ${ep.online ? 'border-green/30' : 'border-red/30'}`}>
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-1.5">
          <span className={`w-2 h-2 rounded-full ${ep.online ? 'bg-green' : 'bg-red'}`} />
          <span className="text-xs font-medium text-text">{ep.name}</span>
        </div>
        <span className="text-[9px] text-subtext0 font-mono">{ep.latencyMs > 0 ? ep.latencyMs + 'ms' : 'N/A'}</span>
      </div>
      <div className="text-[10px] text-subtext0 font-mono truncate mb-1">{ep.url}</div>
      {ep.online && (
        <div className="space-y-0.5">
          <div className="text-[10px] text-subtext0">VRAM: {vramGB} GB used · {ep.loadedModels.length} loaded · {ep.availableModels.length} available</div>
          {ep.loadedModels.map(m => (
            <div key={m.name} className="flex items-center gap-1 text-[9px]">
              <span className="text-green">●</span>
              <span className="text-text truncate">{m.name}</span>
              <span className="text-subtext0 ml-auto">{(m.sizeVram / (1024 * 1024 * 1024)).toFixed(1)}G</span>
            </div>
          ))}
        </div>
      )}
      {!ep.online && ep.consecutiveFailures > 0 && (
        <div className="text-[10px] text-red">{ep.consecutiveFailures} consecutive failures</div>
      )}
    </div>
  );
};

const ResourceMonitorPanel: React.FC = () => {
  const [resources, setResources] = useState<SystemResourcesData | null>(null);
  const [poolStatuses, setPoolStatuses] = useState<GPUPoolEndpointStatus[]>([]);
  const [poolOnline, setPoolOnline] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    const poll = async () => {
      try {
        const [data, poolData] = await Promise.all([
          window.electronAPI.getGPUStats(),
          window.electronAPI.orchestratorGPUPoolStatus().catch(() => ({ statuses: [], onlineCount: 0 })),
        ]);
        if (active) {
          setResources(data);
          setPoolStatuses(poolData.statuses || []);
          setPoolOnline(poolData.onlineCount || 0);
          setError(null);
        }
      } catch (err: unknown) {
        if (active) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
        }
      }
    };

    poll();
    const interval = setInterval(poll, 3000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  if (error) {
    return (
      <div className="flex items-center justify-center h-full text-subtext0 text-sm p-4">
        Resource monitor error: {error}
      </div>
    );
  }

  if (!resources) {
    return (
      <div className="flex items-center justify-center h-full text-subtext0 text-sm gap-2">
        <div className="w-4 h-4 border-2 border-subtext0 border-t-transparent rounded-full animate-spin" />
        Loading resources...
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto p-3 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold text-text">System Resources</h2>
        <span className="text-[9px] text-subtext0">
          {new Date(resources.timestamp).toLocaleTimeString()}
        </span>
      </div>

      {resources.gpus.length > 0 ? (
        resources.gpus.map(gpu => <GPUCard key={gpu.index} gpu={gpu} />)
      ) : (
        <div className="text-xs text-subtext0 bg-surface0 rounded-lg p-3">
          No NVIDIA GPUs detected (nvidia-smi unavailable)
        </div>
      )}

      <div className="bg-surface0 rounded-lg p-3">
        <UsageBar
          used={resources.ramUsedMB}
          total={resources.ramTotalMB}
          label="System RAM"
          colorClass="bg-green"
        />
      </div>

      {resources.ollamaModels.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-semibold text-subtext0">Loaded Ollama Models</h3>
          {resources.ollamaModels.map(m => (
            <OllamaModelRow key={m.name} model={m} />
          ))}
        </div>
      )}

      {resources.ollamaModels.length === 0 && (
        <div className="text-[10px] text-subtext0">
          No Ollama models currently loaded
        </div>
      )}

      {poolStatuses.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-subtext0">GPU Pool</h3>
            <span className="text-[9px] text-subtext0">{poolOnline}/{poolStatuses.length} online</span>
          </div>
          {poolStatuses.map(ep => (
            <PoolEndpointCard key={ep.url} ep={ep} />
          ))}
        </div>
      )}
    </div>
  );
};

export default ResourceMonitorPanel;
