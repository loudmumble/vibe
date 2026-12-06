/**
 * PersonaEditorModal.tsx
 *
 * Modal for editing persona-to-model mappings.
 * Allows configuring which provider/model each agent persona should use.
 */

import React, { useState, useEffect } from 'react';
import type { PersonaMapping, ProviderConfig } from '../../types/electron';

interface PersonaEditorModalProps {
  agents: Array<{ id: string; name?: string }>;
  existing?: PersonaMapping;
  onSave: (mapping: PersonaMapping) => void;
  onClose: () => void;
}

const ROLES = [
  { value: 'coding', label: 'Coding' },
  { value: 'reasoning', label: 'Reasoning' },
  { value: 'security', label: 'Security' },
  { value: 'quick', label: 'Quick' },
  { value: 'vision', label: 'Vision' },
  { value: 'orchestrator', label: 'Orchestrator' },
];

export const PersonaEditorModal: React.FC<PersonaEditorModalProps> = ({
  agents,
  existing,
  onSave,
  onClose,
}) => {
  const [personaId, setPersonaId] = useState(existing?.personaId ?? '');
  const [providerId, setProviderId] = useState(existing?.providerId ?? '');
  const [model, setModel] = useState(existing?.model ?? '');
  const [role, setRole] = useState(existing?.role ?? 'coding');
  const [providers, setProviders] = useState<ProviderConfig[]>([]);

  // Load providers on mount
  useEffect(() => {
    window.electronAPI.providersList().then(r => setProviders(r.providers as unknown as ProviderConfig[] ?? [])).catch(() => []);
  }, []);

  const handleSave = () => {
    if (!personaId || !providerId || !model) return;
    onSave({ personaId, providerId, model, role });
  };

  const selectedProvider = providers.find(p => p.id === providerId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="bg-base border border-surface2 rounded-lg w-[500px] max-w-[90vw] p-4 shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold">Edit Persona Mapping</h3>
          <button onClick={onClose} className="text-xs text-subtext0 hover:text-text">✕</button>
        </div>

        {/* Form */}
        <div className="space-y-3">
          {/* Agent Selector */}
          <div>
            <label className="text-xs text-subtext0">Agent / Persona</label>
            <select
              value={personaId}
              onChange={(e) => setPersonaId(e.target.value)}
              className="w-full mt-1 px-2 py-1.5 bg-surface1 border border-surface2 rounded text-xs"
            >
              <option value="">Select agent...</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{a.name ?? a.id}</option>
              ))}
            </select>
          </div>

          {/* Provider Selector */}
          <div>
            <label className="text-xs text-subtext0">Provider</label>
            <select
              value={providerId}
              onChange={(e) => { setProviderId(e.target.value); setModel(''); }}
              className="w-full mt-1 px-2 py-1.5 bg-surface1 border border-surface2 rounded text-xs"
            >
              <option value="">Select provider...</option>
              {providers.filter(p => p.enabled).map((p) => (
                <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
              ))}
            </select>
          </div>

          {/* Model Input */}
          <div>
            <label className="text-xs text-subtext0">Model</label>
            <input
              type="text"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="Enter model name..."
              className="w-full mt-1 px-2 py-1.5 bg-surface1 border border-surface2 rounded text-xs font-mono"
            />
          </div>

          {/* Role Selector */}
          <div>
            <label className="text-xs text-subtext0">Role Override (optional)</label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="w-full mt-1 px-2 py-1.5 bg-surface1 border border-surface2 rounded text-xs"
            >
              {ROLES.map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </select>
          </div>
        </div>

        {/* Actions */}
        <div className="flex justify-end gap-2 mt-4">
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs bg-surface1 hover:bg-surface2 rounded"
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={!personaId || !providerId || !model}
            className="px-3 py-1.5 text-xs bg-mauve/80 text-crust rounded disabled:opacity-50"
          >
            Save Mapping
          </button>
        </div>
      </div>
    </div>
  );
};

export default PersonaEditorModal;
