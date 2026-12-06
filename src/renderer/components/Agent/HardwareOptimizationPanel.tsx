/**
 * HardwareOptimizationPanel.tsx
 *
 * Hardware optimization panel with:
 * - Real-time GPU monitoring (VRAM, utilization, temperature)
 * - Dual-provider status (Ollama + llama.cpp)
 * - Model routing visualization
 * - Persona-to-model mappings
 * - TurboQuant configuration
 */

import React, { useState, useEffect, useCallback } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type { GPUStatsData, ProviderHealthStatus, ProviderConfig, PersonaRoute } from '../../types/electron';
import { ProviderConfigPanel } from './ProviderConfigPanel';
import { PersonaEditorModal } from './PersonaEditorModal';

type GPUInfo = GPUStatsData;

// Merged type for display - partial ProviderConfig with runtime health data
interface ProviderDisplay {
  id: string;
  name: string;
  baseUrl: string;
  health?: {
    endpoint: string;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    timeoutMs?: number;
    modelPath?: string;
  };
  roles?: string[];
  priority?: number;
  maxVRAMMB?: number;
  enabled?: boolean;
  apiKey?: string;
  isOnline: boolean;
  loadedModels: string[];
}

// ─── Component ────────────────────────────────────────────────────────────────

export const HardwareOptimizationPanel: React.FC = () => {
  const { detectedGpuCount, agents } = useOrchestratorStore();

  // State
  const [gpuStats, setGpuStats] = useState<GPUInfo[]>([]);
  const [providers, setProviders] = useState<ProviderDisplay[]>([]);
  const [personaRoutes, setPersonaRoutes] = useState<PersonaRoute[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [autoRouteEnabled, setAutoRouteEnabled] = useState(true);
  const [preferHighPriority, setPreferHighPriority] = useState(true);

  // Settings section toggles
  const [showGpuSection, setShowGpuSection] = useState(true);
  const [showProvidersSection, setShowProvidersSection] = useState(true);
  const [showRoutingSection, setShowRoutingSection] = useState(true);
  const [showPersonaSection, setShowPersonaSection] = useState(false);
  const [showEditPersona, setShowEditPersona] = useState(false);

  // Fetch hardware stats
  const fetchStats = useCallback(async () => {
    try {
      // Get GPU stats
      const gpuData = await window.electronAPI.getGPUStats();
      setGpuStats(gpuData.gpus ?? []);

      // Get provider configs and health in parallel
      const [configs, healthList] = await Promise.all([
        window.electronAPI.providersList().catch(() => []),
        window.electronAPI.providersHealth().catch(() => []),
      ]);

      // Merge config with health data
      const merged: ProviderDisplay[] = (configs as ProviderConfig[]).map(cfg => {
        const health = (healthList as ProviderHealthStatus[]).find(h => h.providerId === cfg.id);
        return {
          id: cfg.id,
          name: cfg.name,
          baseUrl: cfg.baseUrl,
          isOnline: health?.isOnline ?? false,
          loadedModels: health?.loadedModels ?? [],
          roles: cfg.roles,
          priority: cfg.priority,
        };
      });

      setProviders(merged);

      // Get persona routes
      const routes = await window.electronAPI.getPersonaRoutes().catch(() => []);
      setPersonaRoutes(routes as PersonaRoute[]);

    } catch (err: unknown) {
      console.error('Failed to fetch hardware stats:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Initial fetch and polling
  useEffect(() => {
    void fetchStats();
    const interval = setInterval(() => void fetchStats(), 5000);
    return () => clearInterval(interval);
  }, [fetchStats]);

  // Calculate total VRAM usage
  const totalVRAM = gpuStats.reduce((sum, g) => sum + g.memTotalMB, 0);
  const usedVRAM = gpuStats.reduce((sum, g) => sum + g.memUsedMB, 0);
  const vramPercent = totalVRAM > 0 ? Math.round((usedVRAM / totalVRAM) * 100) : 0;

  // Format MB to GB
  const toGB = (mb: number) => (mb / 1024).toFixed(1);

  return (
    <div className="flex flex-col h-full bg-base text-text1 p-4 overflow-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-lg font-bold">Hardware Optimization</h2>
          <p className="text-xs text-subtext0">
            GPU monitoring, dual-provider routing, and model optimization
          </p>
        </div>
        <button
          onClick={() => void fetchStats()}
          className="text-xs px-3 py-1 rounded bg-surface1 hover:bg-surface2"
        >
          🔄 Refresh
        </button>
      </div>

      {/* GPU Section */}
      <div className="panel p-3 space-y-3 mb-3 bg-surface0 rounded">
        <button
          className="flex items-center justify-between w-full"
          onClick={() => setShowGpuSection(!showGpuSection)}
        >
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">
            GPU Status ({detectedGpuCount} detected)
          </h3>
          <span className="text-xs text-subtext0">{showGpuSection ? '▲' : '▼'}</span>
        </button>

        {showGpuSection && (
          <div className="space-y-2">
            {/* VRAM Overview */}
            <div className="bg-surface1 rounded p-2">
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-subtext0">Total VRAM Usage</span>
                <span className={`font-semibold ${vramPercent > 90 ? 'text-red' : vramPercent > 70 ? 'text-yellow' : 'text-green'}`}>
                  {toGB(usedVRAM)} / {toGB(totalVRAM)} GB ({vramPercent}%)
                </span>
              </div>
              <div className="h-2 bg-surface2 rounded overflow-hidden">
                <div
                  className={`h-full transition-all ${
                    vramPercent > 90 ? 'bg-red' : vramPercent > 70 ? 'bg-yellow' : 'bg-green'
                  }`}
                  style={{ width: `${vramPercent}%` }}
                />
              </div>
            </div>

            {/* Per-GPU Stats */}
            {gpuStats.map((gpu) => (
              <div key={gpu.index} className="bg-surface1 rounded p-2">
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="font-medium">{gpu.name}</span>
                  <span className="text-subtext0">GPU {gpu.index}</span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-[10px]">
                  <div>
                    <span className="text-subtext0">VRAM:</span>
                    <span className="ml-1">{toGB(gpu.memUsedMB)}/{toGB(gpu.memTotalMB)} GB</span>
                  </div>
                  <div>
                    <span className="text-subtext0">Util:</span>
                    <span className="ml-1">{gpu.utilizationPct}%</span>
                  </div>
                  <div>
                    <span className="text-subtext0">Temp:</span>
                    <span className={`ml-1 ${gpu.tempC > 80 ? 'text-red' : gpu.tempC > 65 ? 'text-yellow' : 'text-green'}`}>
                      {gpu.tempC}°C
                    </span>
                  </div>
                </div>
              </div>
            ))}

            {gpuStats.length === 0 && (
              <div className="text-xs text-subtext0 italic p-2">
                No NVIDIA GPUs detected. GPU monitoring requires nvidia-smi.
              </div>
            )}
          </div>
        )}
      </div>

      {/* Dual-Provider Section */}
      <div className="panel p-3 space-y-3 mb-3 bg-surface0 rounded">
        <button
          className="flex items-center justify-between w-full"
          onClick={() => setShowProvidersSection(!showProvidersSection)}
        >
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">
            Dual-Provider Status
          </h3>
          <span className="text-xs text-subtext0">{showProvidersSection ? '▲' : '▼'}</span>
        </button>

        {showProvidersSection && (
          <div className="space-y-2">
            {providers.map((provider) => (
              <div key={provider.id} className="bg-surface1 rounded p-2">
                <div className="flex items-center justify-between text-xs mb-1">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block w-2 h-2 rounded-full ${provider.isOnline ? 'bg-green' : 'bg-red'}`} />
                    <span className="font-medium">{provider.name}</span>
                    <span className="text-subtext0">{provider.baseUrl}</span>
                  </div>
                  <span className={`text-[10px] px-1.5 rounded ${
                    provider.id === 'ollama' ? 'bg-green/20 text-green' : 'bg-rose/20 text-rose'
                  }`}>
                    {provider.id === 'ollama' ? 'PRIMARY' : 'SECONDARY'}
                  </span>
                </div>
                <div className="text-[10px] text-subtext0">
                  {provider.isOnline ? (
                    <>
                      Loaded models: {provider.loadedModels.length > 0 ? provider.loadedModels.join(', ') : 'none'}
                    </>
                  ) : (
                    <span className="text-red">Offline — check server status</span>
                  )}
                </div>
              </div>
            ))}

            {providers.length === 0 && (
              <div className="text-xs text-subtext0 italic p-2">
                No providers detected. Start Ollama or llama.cpp to enable dual-provider routing.
              </div>
            )}
          </div>
        )}
      </div>

      {/* Routing Configuration */}
      <div className="panel p-3 space-y-3 mb-3 bg-surface0 rounded">
        <button
          className="flex items-center justify-between w-full"
          onClick={() => setShowRoutingSection(!showRoutingSection)}
        >
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">
            Routing Configuration
          </h3>
          <span className="text-xs text-subtext0">{showRoutingSection ? '▲' : '▼'}</span>
        </button>

        {showRoutingSection && (
          <div className="space-y-3">
            {/* Auto-Route Toggle */}
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-medium">Auto-Route by Role</div>
                <div className="text-[10px] text-subtext0">
                  Route to optimal provider based on agent role
                </div>
              </div>
              <button
                onClick={() => setAutoRouteEnabled(!autoRouteEnabled)}
                className={`w-10 h-5 rounded-full transition-colors ${
                  autoRouteEnabled ? 'bg-green' : 'bg-surface2'
                }`}
              >
                <div className={`w-4 h-4 rounded-full bg-white transform transition-transform ${
                  autoRouteEnabled ? 'translate-x-5' : 'translate-x-0.5'
                }`} />
              </button>
            </div>

            {/* Prefer High Priority Toggle */}
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-medium">Prefer High Priority</div>
                <div className="text-[10px] text-subtext0">
                  Route to higher-priority providers first
                </div>
              </div>
              <button
                onClick={() => setPreferHighPriority(!preferHighPriority)}
                className={`w-10 h-5 rounded-full transition-colors ${
                  preferHighPriority ? 'bg-green' : 'bg-surface2'
                }`}
              >
                <div className={`w-4 h-4 rounded-full bg-white transform transition-transform ${
                  preferHighPriority ? 'translate-x-5' : 'translate-x-0.5'
                }`} />
              </button>
            </div>

            {/* Role-Provider Mapping (dynamic) */}
            <div className="bg-surface1 rounded p-2">
              <div className="text-[10px] font-semibold text-subtext0 mb-2">Role → Provider Mapping</div>
              {providers.length > 0 ? (
                <div className="grid grid-cols-2 gap-1 text-[10px]">
                  {['coding', 'reasoning', 'security', 'quick', 'vision', 'orchestrator'].map(role => {
                    const provider = providers.find(p => p.roles?.includes(role));
                    return (
                      <div key={role} className="flex justify-between">
                        <span className="capitalize">{role}</span>
                        <span className={provider?.isOnline ? 'text-green' : 'text-rose'}>
                          {provider?.id ?? 'auto'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-xs text-subtext0 italic">No providers configured</div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Provider Configuration */}
      <div className="mt-4">
        <ProviderConfigPanel
          providers={providers as unknown as ProviderConfig[]}
          health={[]}
          personaRoutes={personaRoutes}
          onAddProvider={async (provider) => {
            await window.electronAPI.providersAdd(provider).catch(console.error);
            void fetchStats();
          }}
          onRemoveProvider={async (providerId) => {
            await window.electronAPI.providersRemove(providerId).catch(console.error);
            void fetchStats();
          }}
          // Must be the stable useCallback reference. ProviderConfigPanel re-runs its
          // refresh effect whenever this prop's identity changes; an inline arrow is a
          // new function on every render, so each refresh re-rendered this panel and
          // re-triggered the effect — an unbounded IPC/process-spawn loop that froze the app.
          onRefreshHealth={fetchStats}
        />
      </div>

      {/* Persona Routes */}
      <div className="panel p-3 space-y-3 bg-surface0 rounded mt-4">
        <button
          className="flex items-center justify-between w-full"
          onClick={() => setShowPersonaSection(!showPersonaSection)}
        >
          <h3 className="text-[10px] font-bold text-subtext0 uppercase tracking-widest">
            Persona Model Mappings ({personaRoutes.length})
          </h3>
          <span className="text-xs text-subtext0">{showPersonaSection ? '▲' : '▼'}</span>
        </button>

        {showPersonaSection && (
          <div className="space-y-1">
            {personaRoutes.map((route) => (
              <div key={route.personaId} className="bg-surface1 rounded px-2 py-1 flex items-center justify-between text-[10px]">
                <div className="flex items-center gap-2">
                  <span className="font-medium w-20 truncate">{route.personaName}</span>
                  <span className="text-subtext0">({route.role})</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`px-1 rounded ${route.providerId?.includes('ollama') ? 'bg-green/20 text-green' : 'bg-rose/20 text-rose'}`}>
                    {route.providerId}
                  </span>
                  <span className="font-mono truncate max-w-[150px]">{route.model}</span>
                </div>
              </div>
            ))}

            {personaRoutes.length === 0 && (
              <div className="text-xs text-subtext0 italic p-2">
                No persona mappings configured. Add mappings to customize model routing per agent.
              </div>
            )}

            {/* Add Mapping Button */}
            <button
              onClick={() => setShowEditPersona(true)}
              className="w-full text-xs p-2 bg-sky/20 text-sky hover:bg-sky/30 rounded mt-2"
            >
              + Add Persona Mapping
            </button>

            {/* Edit Persona Modal */}
            {showEditPersona && (
              <PersonaEditorModal
                agents={agents}
                onSave={async (mapping) => {
                  await window.electronAPI.personaAdd(mapping).catch(console.error);
                  setShowEditPersona(false);
                  void fetchStats();
                }}
                onClose={() => setShowEditPersona(false)}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default HardwareOptimizationPanel;
