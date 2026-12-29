import React, { useEffect, useMemo, useState } from 'react';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type {
  LocalEndpointConfig,
  LocalEndpointInfo,
  LocalEndpointProtocol,
  LocalEndpointTestResult,
} from '../../types/electron';

interface EditableEndpoint {
  id: string;
  name: string;
  protocol: LocalEndpointProtocol;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  clearApiKey: boolean;
  enabled: boolean;
  contextSize: number;
  isNew?: boolean;
  /** Tracks which URL was last auto-detected so URL edits trigger fresh detection on save. */
  detectedForUrl?: string;
  detectedBackendLabel?: string;
}

function slugifyName(name: string, index: number, existingIds: Set<string>): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '')
    .slice(0, 44) || `device-${index + 1}`;
  if (!existingIds.has(base)) return base;
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function toEditableList(infos: LocalEndpointInfo[] | undefined): EditableEndpoint[] {
  return (infos ?? []).map((ep) => ({
    id: ep.id,
    name: ep.name,
    protocol: ep.protocol,
    baseUrl: ep.baseUrl,
    apiKey: '',
    hasApiKey: ep.hasApiKey,
    clearApiKey: false,
    enabled: ep.enabled,
    contextSize: ep.contextSize ?? 32768,
    isNew: false,
    detectedForUrl: ep.baseUrl,
    detectedBackendLabel: ep.protocol === 'ollama' ? 'Ollama' : 'llama.cpp / OpenAI-compat',
  }));
}

export const LocalEndpointsSettingsSection: React.FC = () => {
  const providers = useOrchestratorStore((s) => s.providers);
  const loadProviders = useOrchestratorStore((s) => s.loadProviders);
  const refreshModels = useOrchestratorStore((s) => s.refreshModels);

  const localEndpointProvider = useMemo(
    () => providers.find((p) => p.id === 'local_endpoint'),
    [providers],
  );

  const [endpoints, setEndpoints] = useState<EditableEndpoint[]>(() =>
    toEditableList(localEndpointProvider?.localEndpoints),
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, LocalEndpointTestResult>>({});

  // Sync from store whenever provider data updates and there are no unsaved edits.
  useEffect(() => {
    if (!dirty) {
      setEndpoints(toEditableList(localEndpointProvider?.localEndpoints));
    }
  }, [localEndpointProvider?.localEndpoints, dirty]);

  const handleAddEndpoint = () => {
    const existingIds = new Set(endpoints.map((e) => e.id));
    const idx = endpoints.length;
    const defaultName = `Device ${idx + 2}`;
    const id = slugifyName(defaultName, idx, existingIds);
    setEndpoints((prev) => [
      ...prev,
      {
        id,
        name: defaultName,
        protocol: 'llamacpp',
        baseUrl: 'http://192.168.1.50:9931',
        apiKey: '',
        hasApiKey: false,
        clearApiKey: false,
        enabled: true,
        contextSize: 32768,
        isNew: true,
      },
    ]);
    setDirty(true);
    setSaveMessage(null);
  };

  const handleUpdate = <K extends keyof EditableEndpoint>(
    index: number,
    field: K,
    value: EditableEndpoint[K],
  ) => {
    setEndpoints((prev) => {
      const next = [...prev];
      const current = { ...next[index], [field]: value };
      if (field === 'name' && current.isNew) {
        const otherIds = new Set(prev.filter((_, i) => i !== index).map((e) => e.id));
        current.id = slugifyName(String(value), index, otherIds);
      }
      if (field === 'baseUrl') {
        current.detectedForUrl = undefined;
        current.detectedBackendLabel = undefined;
      }
      if (field === 'apiKey' && String(value) && current.clearApiKey) {
        current.clearApiKey = false;
      }
      next[index] = current;
      return next;
    });
    setDirty(true);
    setSaveMessage(null);
  };

  const handleRemove = (index: number) => {
    const removed = endpoints[index];
    setEndpoints((prev) => prev.filter((_, i) => i !== index));
    if (removed) {
      setTestResults((prev) => {
        const copy = { ...prev };
        delete copy[removed.id];
        return copy;
      });
    }
    setDirty(true);
    setSaveMessage(null);
  };

  const buildPayloadEntry = (
    ep: EditableEndpoint,
    protocolOverride?: LocalEndpointProtocol,
  ): LocalEndpointConfig => {
    let apiKey: string | undefined;
    if (ep.clearApiKey) {
      apiKey = '';
    } else if (ep.apiKey.trim()) {
      apiKey = ep.apiKey.trim();
    } else if (ep.hasApiKey) {
      apiKey = undefined;
    } else {
      apiKey = '';
    }
    return {
      id: ep.id,
      name: ep.name.trim() || ep.id,
      protocol: protocolOverride ?? ep.protocol,
      baseUrl: ep.baseUrl.trim(),
      ...(apiKey !== undefined ? { apiKey } : {}),
      enabled: ep.enabled,
      contextSize: ep.contextSize > 0 ? ep.contextSize : 32768,
    };
  };

  const handleTest = async (index: number, ep: EditableEndpoint) => {
    setTestingId(ep.id);
    try {
      const res = await window.electronAPI.orchestratorTestLocalEndpoint(
        buildPayloadEntry(ep),
      );
      setTestResults((prev) => ({ ...prev, [ep.id]: res }));
      if (res.online && res.detectedProtocol) {
        setEndpoints((prev) =>
          prev.map((item, idx) =>
            idx === index
              ? {
                  ...item,
                  protocol: res.detectedProtocol!,
                  detectedForUrl: item.baseUrl.trim(),
                  detectedBackendLabel: res.detectedBackendLabel,
                }
              : item,
          ),
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResults((prev) => ({
        ...prev,
        [ep.id]: { success: false, online: false, error: msg },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveMessage(null);
    try {
      // Auto-detect backend protocol for any enabled endpoint whose URL is new or changed.
      const resolvedEndpoints: LocalEndpointConfig[] = await Promise.all(
        endpoints.map(async (ep) => {
          const trimmedUrl = ep.baseUrl.trim();
          let resolvedProtocol = ep.protocol;
          if (ep.enabled && trimmedUrl && ep.detectedForUrl !== trimmedUrl) {
            try {
              const probe = await window.electronAPI.orchestratorTestLocalEndpoint(
                buildPayloadEntry(ep),
              );
              setTestResults((prev) => ({ ...prev, [ep.id]: probe }));
              if (probe.detectedProtocol) {
                resolvedProtocol = probe.detectedProtocol;
              }
            } catch {
              // Offline fallback protocol will be inferred server-side from URL
            }
          }
          return buildPayloadEntry(ep, resolvedProtocol);
        }),
      );

      const anyEnabled = resolvedEndpoints.some((e) => e.enabled);
      const res = await window.electronAPI.orchestratorConfigureProvider('local_endpoint', {
        enabled: anyEnabled,
        localEndpoints: resolvedEndpoints,
      });
      if (!res.success) {
        setSaveMessage({ ok: false, text: res.error || 'Failed to save local endpoints.' });
        return;
      }
      setDirty(false);
      await loadProviders();
      await refreshModels();
      const count = res.modelCount ?? 0;
      setSaveMessage({
        ok: true,
        text: anyEnabled
          ? `Saved ${resolvedEndpoints.length} endpoint${resolvedEndpoints.length === 1 ? '' : 's'} (${count} model${count === 1 ? '' : 's'} discovered).`
          : 'Saved local endpoints.',
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setSaveMessage({ ok: false, text: msg });
    } finally {
      setSaving(false);
    }
  };

  const activeCount = endpoints.filter((e) => e.enabled).length;

  return (
    <div className="panel p-3 space-y-2.5" data-testid="local-endpoints-section">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-subtext0 uppercase tracking-widest flex items-center gap-1.5">
            <span>🖥️</span>
            <span>Additional Local Endpoints (Dual-Model &amp; Parallel Fleet)</span>
            {activeCount > 0 && (
              <span className="text-[10px] font-normal normal-case tracking-normal bg-green/15 text-green px-1.5 py-0.5 rounded">
                {activeCount} active
              </span>
            )}
          </h3>
          <p className="text-[10px] text-subtext0 mt-0.5">
            Add secondary GPUs or LAN servers by URL — Vibe{' '}
            <span className="text-text font-medium">automatically detects</span>{' '}
            <span className="font-mono">llama.cpp</span>, <span className="font-mono">Ollama</span>, or OpenAI-compatible backends so dual-model tiers and parallel auditors run concurrently.
          </p>
        </div>
        <button
          type="button"
          onClick={handleAddEndpoint}
          className="btn-secondary text-xs px-2 py-1 shrink-0"
        >
          + Add Endpoint
        </button>
      </div>

      {endpoints.length === 0 ? (
        <div className="rounded border border-dashed border-surface1 bg-surface0/30 p-3 text-center space-y-1">
          <p className="text-xs text-subtext0">No additional local endpoints configured yet.</p>
          <p className="text-[10px] text-overlay1">
            Paste any local or LAN URL here (or directly in <span className="text-text">Models &amp; Parallel Auditors → Dual Model</span>) — backend type is detected automatically.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {endpoints.map((ep, idx) => {
            const test = testResults[ep.id];
            const isTesting = testingId === ep.id;
            const backendBadge =
              test?.detectedBackendLabel ||
              ep.detectedBackendLabel ||
              (ep.detectedForUrl ? (ep.protocol === 'ollama' ? 'Ollama' : 'llama.cpp') : 'Auto-detect');
            return (
              <div
                key={ep.id + '-' + idx}
                className={`rounded border p-2.5 space-y-2 ${
                  ep.enabled
                    ? 'border-surface1 bg-surface0/60'
                    : 'border-surface0 bg-mantle/50 opacity-75'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={ep.enabled}
                      onChange={(e) => handleUpdate(idx, 'enabled', e.target.checked)}
                      aria-label={`Enable ${ep.name || ep.id}`}
                      className="accent-mauve"
                    />
                    <input
                      value={ep.name}
                      onChange={(e) => handleUpdate(idx, 'name', e.target.value)}
                      placeholder="Endpoint label (e.g. Mac Studio M4)"
                      aria-label="Endpoint name"
                      className="input text-xs py-0.5 flex-1 min-w-[120px] font-medium"
                    />
                    <span
                      className="text-[10px] font-mono text-mauve bg-mauve/10 border border-mauve/25 px-1.5 py-0.5 rounded shrink-0"
                      title="Backend is automatically recognized when testing or saving"
                    >
                      {backendBadge}
                    </span>
                    <span
                      className="text-[10px] font-mono text-overlay1 bg-mantle px-1.5 py-0.5 rounded shrink-0"
                      title="Endpoint slug used in qualified model IDs (ep:<id>/<model>)"
                    >
                      {ep.id}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={isTesting || !ep.baseUrl.trim()}
                      onClick={() => void handleTest(idx, ep)}
                      className="btn-secondary text-[11px] px-2 py-0.5 disabled:opacity-40"
                    >
                      {isTesting ? 'Detecting…' : 'Detect & Test'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemove(idx)}
                      className="text-[11px] px-1.5 py-0.5 rounded text-red hover:bg-red/15"
                      title="Remove endpoint"
                      aria-label={`Remove ${ep.name || ep.id}`}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pl-5">
                  <label className="block sm:col-span-2">
                    <span className="text-[10px] text-subtext0 block mb-0.5">
                      Endpoint URL <span className="text-overlay1">(backend auto-detected)</span>
                    </span>
                    <input
                      value={ep.baseUrl}
                      onChange={(e) => handleUpdate(idx, 'baseUrl', e.target.value)}
                      placeholder="http://192.168.1.50:9931 or http://192.168.1.50:11434"
                      spellCheck={false}
                      className="input text-xs py-0.5 w-full font-mono"
                    />
                  </label>

                  <label className="block">
                    <span className="text-[10px] text-subtext0 block mb-0.5">Context Size</span>
                    <input
                      type="number"
                      min={1024}
                      step={1024}
                      value={ep.contextSize}
                      onChange={(e) =>
                        handleUpdate(idx, 'contextSize', Number(e.target.value) || 32768)
                      }
                      className="input text-xs py-0.5 w-full font-mono"
                    />
                  </label>

                  <label className="block sm:col-span-3">
                    <div className="flex items-center justify-between mb-0.5">
                      <span className="text-[10px] text-subtext0">API Key (optional)</span>
                      {ep.hasApiKey && !ep.clearApiKey && !ep.apiKey && (
                        <span className="flex items-center gap-1.5 text-[10px]">
                          <span className="text-green">● Configured</span>
                          <button
                            type="button"
                            onClick={() => handleUpdate(idx, 'clearApiKey', true)}
                            className="text-red hover:underline"
                          >
                            Clear
                          </button>
                        </span>
                      )}
                      {ep.clearApiKey && (
                        <span className="flex items-center gap-1.5 text-[10px]">
                          <span className="text-yellow">Will clear on save</span>
                          <button
                            type="button"
                            onClick={() => handleUpdate(idx, 'clearApiKey', false)}
                            className="text-blue hover:underline"
                          >
                            Undo
                          </button>
                        </span>
                      )}
                    </div>
                    <input
                      type="password"
                      value={ep.apiKey}
                      onChange={(e) => handleUpdate(idx, 'apiKey', e.target.value)}
                      placeholder={
                        ep.hasApiKey && !ep.clearApiKey
                          ? 'Configured — enter new key to replace'
                          : 'Optional bearer token'
                      }
                      className="input text-xs py-0.5 w-full font-mono"
                    />
                  </label>
                </div>

                {test && (
                  <div
                    className={`ml-5 text-[11px] px-2 py-1 rounded ${
                      test.online
                        ? 'bg-green/10 text-green border border-green/25'
                        : 'bg-red/10 text-red border border-red/25'
                    }`}
                  >
                    {test.online ? (
                      <span>
                        ● Online ({test.detectedBackendLabel || 'Detected'}) · {test.latencyMs ?? 0}ms ·{' '}
                        {(test.models?.length ?? 0)} model{(test.models?.length ?? 0) === 1 ? '' : 's'}
                        {test.models && test.models.length > 0
                          ? ` (${test.models.slice(0, 3).map((m) => m.displayName.replace(/^[^·]+·\s*/, '')).join(', ')}${test.models.length > 3 ? '…' : ''})`
                          : ''}
                      </span>
                    ) : (
                      <span>✕ {test.error || 'Endpoint unreachable'}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(dirty || saveMessage) && (
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-surface1">
          <div className="text-[11px] min-w-0 truncate">
            {saveMessage ? (
              <span className={saveMessage.ok ? 'text-green' : 'text-red'}>
                {saveMessage.text}
              </span>
            ) : (
              <span className="text-yellow">Unsaved endpoint changes</span>
            )}
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="btn-primary text-xs px-3 py-1 shrink-0 disabled:opacity-40"
          >
            {saving ? 'Saving…' : 'Save Local Endpoints'}
          </button>
        </div>
      )}
    </div>
  );
};
