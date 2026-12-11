import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

const STORAGE_KEY = 'vibe_setup_complete_v1';

type SetupStep = 'connect' | 'models' | 'done';

interface FirstRunSetupProps {
  onComplete?: () => void;
}

export const FirstRunSetup: React.FC<FirstRunSetupProps> = ({ onComplete }) => {
  const [step, setStep] = useState<SetupStep>('connect');
  const [ollamaUrl, setOllamaUrl] = useState('http://localhost:11434');
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [dismissed, setDismissed] = useState(false);

  const {
    defaultModel,
    setDefaultProvider,
    initialize,
  } = useOrchestratorStore();

  // Don't show if already completed setup or model is already set
  const alreadySetup = typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === 'true';
  if (alreadySetup || dismissed || defaultModel) return null;

  const handleConnect = async () => {
    setConnecting(true);
    setConnectError('');
    const normalizedUrl = ollamaUrl.trim().replace(/\/+$/, '') || 'http://localhost:11434';
    try {
      let rawModels: string[] = [];
      if (typeof window.electronAPI?.checkOllama === 'function') {
        const check = await window.electronAPI.checkOllama(normalizedUrl);
        if (!check.running) {
          throw new Error(check.error || 'Ollama server is not reachable');
        }
        rawModels = check.models ?? [];
      } else {
        const res = await fetch(`${normalizedUrl}/api/tags`, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { models?: Array<{ name: string }> };
        rawModels = (data.models ?? []).map(m => m.name);
      }

      const modelNames = rawModels.filter(n => !n.includes('embed'));
      setDiscoveredModels(modelNames);
      if (modelNames.length > 0) {
        // Pre-select a good default: prefer qwen3.5, qwen3-coder, or first model
        const preferred = modelNames.find(m => m.includes('qwen3.5')) ??
                          modelNames.find(m => m.includes('qwen3-coder')) ??
                          modelNames.find(m => m.includes('devstral')) ??
                          modelNames[0];
        setSelectedModel(preferred);
      }

      // Merge Ollama URL into existing provider settings so llamacpp config and saved API keys are preserved
      let existing: Record<string, unknown> = {};
      try {
        const existingRes = await window.electronAPI.orchestratorProviderSettings('get');
        if (existingRes?.success && existingRes.settings && typeof existingRes.settings === 'object') {
          existing = existingRes.settings as unknown as Record<string, unknown>;
        }
      } catch {
        // Fallback to empty object if existing settings cannot be read
      }
      const existingProviders =
        existing.providers && typeof existing.providers === 'object'
          ? (existing.providers as Record<string, Record<string, unknown>>)
          : {};

      await window.electronAPI.orchestratorProviderSettings('save', {
        ...existing,
        providers: {
          ...existingProviders,
          ollama: {
            ...(existingProviders.ollama ?? {}),
            id: 'ollama',
            enabled: true,
            baseUrl: normalizedUrl,
          },
        },
        defaultProvider: 'ollama',
        defaultModel: typeof existing.defaultModel === 'string' ? existing.defaultModel : '',
        localModelMode: existing.localModelMode ?? true,
        maxContextBudget: existing.maxContextBudget ?? 32000,
      });
      setStep('models');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setConnectError(`Could not connect to ${normalizedUrl}: ${msg}`);
    } finally {
      setConnecting(false);
    }
  };

  const handleFinish = async () => {
    if (selectedModel) {
      await setDefaultProvider('ollama', selectedModel);
    }
    localStorage.setItem(STORAGE_KEY, 'true');
    // Re-initialize to pick up the new settings
    await initialize();
    setDismissed(true);
    onComplete?.();
  };

  const handleSkip = () => {
    localStorage.setItem(STORAGE_KEY, 'true');
    setDismissed(true);
    onComplete?.();
  };

  return createPortal(
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 backdrop-blur-sm">
      <div className="bg-mantle border border-surface1 rounded-2xl shadow-2xl w-[440px] max-w-[90vw] overflow-hidden">

        {/* Header */}
        <div className="px-6 py-4 border-b border-surface0 bg-crust flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-text">Welcome to Vibe</h2>
            <p className="text-xs text-subtext0 mt-0.5">
              {step === 'connect' ? 'Step 1: Connect to Ollama' : 'Step 2: Choose your model'}
            </p>
          </div>
          <button
            onClick={handleSkip}
            className="text-overlay0 hover:text-text text-sm px-2"
            title="Skip setup"
          >
            Skip
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">

          {step === 'connect' && (
            <>
              <div>
                <label className="text-xs text-subtext0 block mb-1.5 font-semibold">Ollama Server URL</label>
                <input
                  type="text"
                  value={ollamaUrl}
                  onChange={e => setOllamaUrl(e.target.value)}
                  placeholder="http://localhost:11434"
                  className="w-full bg-surface0 border border-surface1 rounded-lg px-3 py-2 text-sm text-text outline-none focus:border-mauve transition-colors"
                  autoFocus
                  onKeyDown={e => e.key === 'Enter' && handleConnect()}
                />
                <p className="text-[10px] text-overlay0 mt-1">
                  Default: http://localhost:11434 — change if Ollama runs on another machine.
                </p>
              </div>

              {connectError && (
                <div className="bg-red/10 border border-red/30 rounded-lg px-3 py-2 text-xs text-red">
                  {connectError}
                </div>
              )}

              <button
                onClick={handleConnect}
                disabled={connecting}
                className="w-full bg-mauve hover:bg-mauve/90 text-base font-semibold rounded-lg px-4 py-2.5 text-sm transition-colors disabled:opacity-50"
              >
                {connecting ? 'Connecting...' : 'Connect & Discover Models'}
              </button>
            </>
          )}

          {step === 'models' && (
            <>
              <div>
                <label className="text-xs text-subtext0 block mb-1.5 font-semibold">
                  Found {discoveredModels.length} model{discoveredModels.length !== 1 ? 's' : ''} — pick your default
                </label>
                <select
                  value={selectedModel}
                  onChange={e => setSelectedModel(e.target.value)}
                  className="w-full bg-surface0 border border-surface1 rounded-lg px-3 py-2 text-sm text-text outline-none focus:border-mauve transition-colors"
                >
                  {discoveredModels.map(m => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
                <p className="text-[10px] text-overlay0 mt-1">
                  All agents will use this model. You can change per-agent models later in Settings → Models.
                </p>
              </div>

              <div className="flex gap-2">
                <button
                  onClick={() => setStep('connect')}
                  className="px-4 py-2 text-xs text-subtext0 hover:text-text rounded-lg border border-surface1 hover:border-surface2 transition-colors"
                >
                  Back
                </button>
                <button
                  onClick={handleFinish}
                  className="flex-1 bg-mauve hover:bg-mauve/90 text-base font-semibold rounded-lg px-4 py-2.5 text-sm transition-colors"
                >
                  Start Using Vibe
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
