/**
 * ProviderConfigPanel.tsx
 *
 * UI for configuring the multi-provider routing system.
 * Users can add/remove providers, set their health endpoints,
 * assign roles, set priorities, and configure model preferences.
 */

import React, { useState, useEffect, useCallback } from 'react';
import NumberInput from '../common/NumberInput';
import type { ProviderConfig, ProviderHealthStatus, PersonaRoute } from '../../types/electron';

interface ProviderConfigPanelProps {
  providers: Array<{
    id: string;
    name: string;
    baseUrl: string;
    health?: { endpoint: string; method?: 'GET' | 'POST'; headers?: Record<string, string>; timeoutMs?: number; modelPath?: string };
    roles: string[];
    priority: number;
    maxVRAMMB: number;
    enabled: boolean;
    apiKey?: string;
  }>;
  health: ProviderHealthStatus[];
  personaRoutes: PersonaRoute[];
  onAddProvider: (provider: ProviderConfig) => Promise<void>;
  onRemoveProvider: (providerId: string) => Promise<void>;
  onRefreshHealth: () => Promise<void>;
}

const DEFAULT_HEALTH_ENDPOINTS: Record<string, { endpoint: string; modelPath: string }> = {
  ollama: { endpoint: '/api/ps', modelPath: 'models[*].name' },
  llamacpp: { endpoint: '/v1/models', modelPath: 'data[*].id' },
  vllm: { endpoint: '/health', modelPath: '' },
  tgi: { endpoint: '/health', modelPath: '' },
  openai: { endpoint: '/models', modelPath: 'data[*].id' },
  anthropic: { endpoint: '/v1/models', modelPath: 'data[*].id' },
};

const ALL_ROLES = ['coding', 'reasoning', 'security', 'quick', 'vision', 'orchestrator'];

export const ProviderConfigPanel: React.FC<ProviderConfigPanelProps> = ({
  providers,
  health,
  personaRoutes,
  onAddProvider,
  onRemoveProvider,
  onRefreshHealth,
}) => {
  const [showAddForm, setShowAddForm] = useState(false);
  const [newProvider, setNewProvider] = useState<Partial<ProviderConfig>>({
    id: '',
    name: '',
    baseUrl: 'http://localhost:11434',
    roles: [],
    priority: 10,
    maxVRAMMB: 0,
    enabled: true,
    health: { endpoint: '/api/ps', modelPath: 'models[*].name' },
  });
  const [selectedTemplate, setSelectedTemplate] = useState<string>('');

  // Refresh health on mount and periodically
  useEffect(() => {
    void onRefreshHealth();
    const interval = setInterval(() => void onRefreshHealth(), 30000);
    return () => clearInterval(interval);
  }, [onRefreshHealth]);

  const handleTemplateSelect = useCallback((template: string) => {
    setSelectedTemplate(template);
    const defaults = DEFAULT_HEALTH_ENDPOINTS[template];
    if (defaults) {
      setNewProvider(prev => ({
        ...prev,
        health: { endpoint: defaults.endpoint, modelPath: defaults.modelPath },
      }));
    }
  }, []);

  const handleAddProvider = useCallback(async () => {
    if (!newProvider.id || !newProvider.name || !newProvider.baseUrl) return;

    await onAddProvider(newProvider as ProviderConfig);
    setNewProvider({
      id: '',
      name: '',
      baseUrl: 'http://localhost:11434',
      roles: [],
      priority: 10,
      maxVRAMMB: 0,
      enabled: true,
      health: { endpoint: '/api/ps', modelPath: 'models[*].name' },
    });
    setShowAddForm(false);
    setSelectedTemplate('');
  }, [newProvider, onAddProvider]);

  const toggleRole = useCallback((role: string) => {
    setNewProvider(prev => {
      const roles = prev.roles ?? [];
      const hasRole = roles.includes(role);
      return {
        ...prev,
        roles: hasRole ? roles.filter(r => r !== role) : [...roles, role],
      };
    });
  }, []);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-bold">Configured Providers ({providers.length})</h3>
        <div className="flex gap-2">
          <button
            onClick={() => void onRefreshHealth()}
            className="text-xs px-2 py-1 bg-surface2 hover:bg-surface1 rounded"
          >
            Refresh
          </button>
          <button
            onClick={() => setShowAddForm(!showAddForm)}
            className="text-xs px-2 py-1 bg-sky/30 text-sky hover:bg-sky/40 rounded"
          >
            {showAddForm ? 'Cancel' : '+ Add Provider'}
          </button>
        </div>
      </div>

      {/* Add Provider Form */}
      {showAddForm && (
        <div className="bg-surface1 rounded-lg p-3 space-y-3 border border-surface2">
          <div className="text-xs font-semibold text-subtext0">New Provider Configuration</div>

          {/* Template Selection */}
          <div>
            <label className="text-[10px] text-subtext0">Quick Template (optional)</label>
            <select
              value={selectedTemplate}
              onChange={(e) => handleTemplateSelect(e.target.value)}
              className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs"
            >
              <option value="">Custom...</option>
              <option value="ollama">Ollama</option>
              <option value="llamacpp">llama.cpp Server</option>
              <option value="vllm">vLLM</option>
              <option value="tgi">TGI (HuggingFace)</option>
              <option value="openai">OpenAI Compatible</option>
              <option value="anthropic">Anthropic Compatible</option>
            </select>
          </div>

          {/* Provider ID & Name */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-subtext0">Provider ID</label>
              <input
                type="text"
                value={newProvider.id ?? ''}
                onChange={(e) => setNewProvider(prev => ({ ...prev, id: e.target.value }))}
                placeholder="e.g., ollama-fast"
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs"
              />
            </div>
            <div>
              <label className="text-[10px] text-subtext0">Display Name</label>
              <input
                type="text"
                value={newProvider.name ?? ''}
                onChange={(e) => setNewProvider(prev => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Ollama (Quick)"
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs"
              />
            </div>
          </div>

          {/* Base URL */}
          <div>
            <label className="text-[10px] text-subtext0">Base URL</label>
            <input
              type="text"
              value={newProvider.baseUrl ?? ''}
              onChange={(e) => setNewProvider(prev => ({ ...prev, baseUrl: e.target.value }))}
              placeholder="http://localhost:11434"
              className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs font-mono"
            />
          </div>

          {/* Health Check Config */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-subtext0">Health Endpoint</label>
              <input
                type="text"
                value={newProvider.health?.endpoint ?? ''}
                onChange={(e) => setNewProvider(prev => ({
                  ...prev,
                  health: { ...prev.health!, endpoint: e.target.value },
                }))}
                placeholder="/api/ps"
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs font-mono"
              />
            </div>
            <div>
              <label className="text-[10px] text-subtext0">Model Path</label>
              <input
                type="text"
                value={newProvider.health?.modelPath ?? ''}
                onChange={(e) => setNewProvider(prev => ({
                  ...prev,
                  health: { ...prev.health!, modelPath: e.target.value },
                }))}
                placeholder="models[*].name"
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs font-mono"
              />
            </div>
          </div>

          {/* Priority & VRAM */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] text-subtext0">Priority (higher = preferred)</label>
              <NumberInput
                value={newProvider.priority ?? 10}
                defaultValue={10}
                onChange={(n) => setNewProvider(prev => ({ ...prev, priority: n }))}
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs"
              />
            </div>
            <div>
              <label className="text-[10px] text-subtext0">Max VRAM (MB, 0=unlimited)</label>
              <NumberInput
                value={newProvider.maxVRAMMB ?? 0}
                defaultValue={0}
                min={0}
                onChange={(n) => setNewProvider(prev => ({ ...prev, maxVRAMMB: n }))}
                className="w-full mt-1 px-2 py-1.5 bg-surface0 border border-surface2 rounded text-xs"
              />
            </div>
          </div>

          {/* Roles */}
          <div>
            <label className="text-[10px] text-subtext0">Assigned Roles (empty = any role)</label>
            <div className="flex flex-wrap gap-1 mt-1">
              {ALL_ROLES.map(role => (
                <button
                  key={role}
                  onClick={() => toggleRole(role)}
                  className={`text-[10px] px-2 py-0.5 rounded ${
                    newProvider.roles?.includes(role)
                      ? 'bg-sky text-crust'
                      : 'bg-surface2 text-subtext0 hover:text-text'
                  }`}
                >
                  {role}
                </button>
              ))}
            </div>
          </div>

          {/* Add Button */}
          <button
            onClick={() => void handleAddProvider()}
            disabled={!newProvider.id || !newProvider.name || !newProvider.baseUrl}
            className="w-full py-1.5 bg-mauve/80 text-crust text-xs rounded disabled:opacity-50"
          >
            Add Provider
          </button>
        </div>
      )}

      {/* Provider List */}
      <div className="space-y-2">
        {providers.map(provider => {
          const healthInfo = health.find(h => h.providerId === provider.id);
          return (
            <div key={provider.id} className="bg-surface1 rounded p-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${healthInfo?.isOnline ? 'bg-green' : 'bg-red'}`} />
                  <span className="text-xs font-medium">{provider.name}</span>
                  <span className="text-[10px] text-subtext0">({provider.id})</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-subtext0 font-mono">{provider.baseUrl}</span>
                  <span className="text-[10px] px-1 rounded bg-surface2">P:{provider.priority}</span>
                  <button
                    onClick={() => void onRemoveProvider(provider.id)}
                    className="text-[10px] text-red hover:text-red/80"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-3 mt-1 text-[10px] text-subtext0">
                <span>Roles: {provider.roles.length > 0 ? provider.roles.join(', ') : 'any'}</span>
                {healthInfo && (
                  <span>Models: {healthInfo.loadedModels.length > 0 ? healthInfo.loadedModels.join(', ') : 'none loaded'}</span>
                )}
                {provider.maxVRAMMB > 0 && (
                  <span>VRAM: {provider.maxVRAMMB}MB max</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Persona Routes */}
      {personaRoutes.length > 0 && (
        <div className="mt-4">
          <div className="text-xs font-semibold text-subtext0 mb-2">Persona → Provider Mappings ({personaRoutes.length})</div>
          <div className="space-y-1">
            {personaRoutes.map(route => (
              <div key={route.personaId} className="bg-surface1 rounded px-2 py-1 flex items-center justify-between text-[10px]">
                <span className="font-medium">{route.personaName}</span>
                <span className="text-subtext0">
                  {route.providerId}/{route.model} {route.role && `(${route.role})`}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default ProviderConfigPanel;
