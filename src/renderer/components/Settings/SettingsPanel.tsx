import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { VibeIcon } from '../VibeIcon';
import { APP_VERSION } from '../../version';
import type { MobileServerConfig } from '../../../main/mobile-server-config';
import NumberInput from '../common/NumberInput';
import { useEditorStore, type UserSnippet } from '../../stores/editorStore';
import { useAIStore, type PromptCategory } from '../../stores/aiStore';
import { useGameStore, calculateLevel } from '../../stores/gameStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import type { BestFitDeviceProfile, BestFitModelFitResult, BestFitDualRecommendation } from '../../types/electron';
import type { ProviderId } from '../../types/electron';
import ToolDetector from '../Tools/ToolDetector';
import TerminalSettingsPanel from './TerminalSettingsPanel';
import { AccountsSettingsPanel } from './AccountsSettingsPanel';
import { PermissionsSettingsPanel } from './PermissionsSettingsPanel';
import { McpSettingsPanel } from './McpSettingsPanel';
import { RemoteSshPanel } from './RemoteSshPanel';
import { ComfyUISettingsSection, type ComfyUISettingsHandle } from './ComfyUISettingsSection';
import { GoalWorkflowSettingsSection } from './GoalWorkflowSettingsSection';
import { LocalEndpointsSettingsSection } from './LocalEndpointsSettingsSection';
import {
  LEGACY_TAB_TO_CATEGORY,
  SETTINGS_CATEGORIES,
  filterSettingsSearch,
  resolveSettingsRoute,
  type LegacySettingsTab,
  type SettingsCategoryId,
} from './settingsNavigation';
import {
  CATPPUCCIN_THEMES,
  PRESET_ACCENT_COLORS,
  sanitizeAccentColor,
  type VibeThemeId,
} from '../../utils/theme';
import { COLAB_NOTEBOOK_URL, parseColabConnectString } from '../../utils/colabConnect';
import {
  formatLlamaCliArgs,
  getEngramPlePath,
  hasQwen4EngramOffload,
  parseLlamaCliArgs,
  setEngramPlePath,
  toggleQwen4EngramOffload,
} from '../../utils/llamaCliArgs';

const ModelsPanel = React.lazy(() => import('../Agent/ModelsPanel'));

/** Compact inline form to add a user snippet. */
const SnippetAdder: React.FC<{ onAdd: (s: Omit<UserSnippet, 'id'>) => void }> = ({ onAdd }) => {
  const [prefix, setPrefix] = useState('');
  const [label, setLabel] = useState('');
  const [body, setBody] = useState('');
  const [language, setLanguage] = useState('');
  const submit = () => {
    if (!prefix.trim() || !body.trim()) return;
    onAdd({ prefix: prefix.trim(), label: label.trim() || prefix.trim(), body, language: language.trim() || undefined });
    setPrefix(''); setLabel(''); setBody(''); setLanguage('');
  };
  return (
    <div className="space-y-1.5 border-t border-surface1 pt-2">
      <div className="flex gap-1.5">
        <input value={prefix} onChange={e => setPrefix(e.target.value)} placeholder="prefix" className="input text-xs py-0.5 flex-1" />
        <input value={label} onChange={e => setLabel(e.target.value)} placeholder="label (optional)" className="input text-xs py-0.5 flex-1" />
        <input value={language} onChange={e => setLanguage(e.target.value)} placeholder="lang (optional)" className="input text-xs py-0.5 w-24" />
      </div>
      <textarea value={body} onChange={e => setBody(e.target.value)} placeholder="snippet body (Monaco placeholders like $1 supported)" className="input text-xs py-1 w-full font-mono" rows={2} />
      <button onClick={submit} disabled={!prefix.trim() || !body.trim()} className="text-xs bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 px-2 py-0.5 rounded">Add snippet</button>
    </div>
  );
};

// ─── Provider Config Local State ─────────────────────────────────────────────

interface ProviderLocalState {
  enabled: boolean;
  apiKey: string;
  hasApiKey: boolean;
  clearApiKey: boolean;
  baseUrl: string;
  googleUseAntigravity: boolean;
  geminiApiKey: string;
  mode?: 'binary' | 'server';
  binaryPath?: string;
  argsText?: string;
  contextSize?: number;
  modelsDir?: string;
  flashAttention?: boolean;
}

const DEFAULT_PROVIDER_STATE: Record<ProviderId, ProviderLocalState> = {
  ollama: { enabled: true, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: 'http://localhost:11434', googleUseAntigravity: false, geminiApiKey: '' },
  anthropic: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: '', googleUseAntigravity: false, geminiApiKey: '' },
  openai: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: '', googleUseAntigravity: false, geminiApiKey: '' },
  google: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: '', googleUseAntigravity: true, geminiApiKey: '' },
  openrouter: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: '', googleUseAntigravity: false, geminiApiKey: '' },
  llamacpp: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: 'http://localhost:11435', googleUseAntigravity: false, geminiApiKey: '', mode: 'server', argsText: '', contextSize: 32768, modelsDir: '', flashAttention: true },
  local_endpoint: { enabled: false, apiKey: '', hasApiKey: false, clearApiKey: false, baseUrl: '', googleUseAntigravity: false, geminiApiKey: '' },
};

const PROVIDER_IDS: ProviderId[] = ['ollama', 'anthropic', 'openai', 'google', 'openrouter', 'llamacpp'];

const PROVIDER_ICONS: Record<ProviderId, string> = {
  ollama: '\u{1F4BB}',
  anthropic: '\u{1F9E0}',
  openai: '\u{2728}',
  google: '\u{1F310}',
  openrouter: '\u{1F504}',
  llamacpp: '\u{1F4BB}',
  local_endpoint: '\u{1F5A5}\u{FE0F}',
};

const SettingsPanel: React.FC = () => {
  const [activeTab, setActiveTab] = useState<LegacySettingsTab>('provider');
  const [searchQuery, setSearchQuery] = useState('');
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const [savingProviderId, setSavingProviderId] = useState<ProviderId | null>(null);
  const [providerCardStatus, setProviderCardStatus] = useState<Partial<Record<ProviderId, { ok: boolean; text: string }>>>({});
  const localEndpointsAnchorRef = useRef<HTMLDivElement | null>(null);
  const [apiKeys, setApiKeys] = useState({ ollamaUrl: '', ghidraHome: '' });
  const [isSaving, setIsSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState('');
  const [saveError, setSaveError] = useState('');
  const [providerState, setProviderState] = useState<Record<ProviderId, ProviderLocalState>>({ ...DEFAULT_PROVIDER_STATE });
  const [googleAuthState, setGoogleAuthState] = useState('');
  const [googleAuthCode, setGoogleAuthCode] = useState('');
  const [googleAuthLoading, setGoogleAuthLoading] = useState(false);

  // Support deep-linking from anywhere in the app using either a new 6-category ID
  // or any legacy tab ID (e.g. 'models', 'permissions', 'security').
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: string }>).detail;
      if (detail?.tab) {
        const route = resolveSettingsRoute(detail.tab);
        setActiveTab(route.subTab);
        setSearchQuery('');
      }
    };
    window.addEventListener('vibe:open-settings', handler);
    return () => window.removeEventListener('vibe:open-settings', handler);
  }, []);

  const [ollamaRefOpen, setOllamaRefOpen] = useState(false);
  const [llamacppRefOpen, setLlamacppRefOpen] = useState(false);
  const [flashAttention, setFlashAttention] = useState(true);
  const [gpuRestarting, setGpuRestarting] = useState(false);
  const [gpuRestartMsg, setGpuRestartMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [colabConnectInput, setColabConnectInput] = useState('');
  const [colabConnecting, setColabConnecting] = useState(false);
  const [pendingColabConfirm, setPendingColabConfirm] = useState<{
    url: string;
    apiKey: string;
    contextSize: number;
    model?: string;
  } | null>(null);
  const [colabStatus, setColabStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const comfySettingsRef = useRef<ComfyUISettingsHandle | null>(null);

  // System prompt preset editing state
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [presetName, setPresetName] = useState('');
  const [presetPrompt, setPresetPrompt] = useState('');
  const [presetCategories, setPresetCategories] = useState<PromptCategory[]>([]);

  const {
    stickyScroll, indentGuides, renderWhitespace, autoSaveMode, userSnippets, formatOnSave, lspServersEnabled,
    setStickyScroll, setIndentGuides, setRenderWhitespace, setAutoSaveMode, setFormatOnSave, setLspServersEnabled,
    addSnippet, removeSnippet,
    fontSize, tabSize, wordWrap, minimap, lineNumbers, autocompleteEnabled,
    aiActionsEnabled, lspCompletionsEnabled,
    themeId, accentColor, fontFamily, uiZoom,
    setFontSize, setTabSize, setWordWrap, setMinimap, setLineNumbers,
    setAutocompleteEnabled, setAiActionsEnabled, setLspCompletionsEnabled,
    setThemeId, setAccentColor, setFontFamily, setUiZoom,
  } = useEditorStore(
    useShallow((s) => ({
      stickyScroll: s.stickyScroll,
      indentGuides: s.indentGuides,
      renderWhitespace: s.renderWhitespace,
      autoSaveMode: s.autoSaveMode,
      userSnippets: s.userSnippets,
      formatOnSave: s.formatOnSave,
      lspServersEnabled: s.lspServersEnabled,
      setStickyScroll: s.setStickyScroll,
      setIndentGuides: s.setIndentGuides,
      setRenderWhitespace: s.setRenderWhitespace,
      setAutoSaveMode: s.setAutoSaveMode,
      setFormatOnSave: s.setFormatOnSave,
      setLspServersEnabled: s.setLspServersEnabled,
      addSnippet: s.addSnippet,
      removeSnippet: s.removeSnippet,
      fontSize: s.fontSize,
      tabSize: s.tabSize,
      wordWrap: s.wordWrap,
      minimap: s.minimap,
      lineNumbers: s.lineNumbers,
      autocompleteEnabled: s.autocompleteEnabled,
      aiActionsEnabled: s.aiActionsEnabled,
      lspCompletionsEnabled: s.lspCompletionsEnabled,
      themeId: s.themeId,
      accentColor: s.accentColor,
      fontFamily: s.fontFamily,
      uiZoom: s.uiZoom,
      setFontSize: s.setFontSize,
      setTabSize: s.setTabSize,
      setWordWrap: s.setWordWrap,
      setMinimap: s.setMinimap,
      setLineNumbers: s.setLineNumbers,
      setAutocompleteEnabled: s.setAutocompleteEnabled,
      setAiActionsEnabled: s.setAiActionsEnabled,
      setLspCompletionsEnabled: s.setLspCompletionsEnabled,
      setThemeId: s.setThemeId,
      setAccentColor: s.setAccentColor,
      setFontFamily: s.setFontFamily,
      setUiZoom: s.setUiZoom,
    })),
  );
  const {
    setOllamaStatus, setAvailableModels,
    systemPrompt, setSystemPrompt,
    systemPromptPresets, activePresetId, categoryPromptMap,
    addPreset, updatePreset, deletePreset, setActivePreset,
    setCategoryPrompt,
  } = useAIStore(
    useShallow((s) => ({
      setOllamaStatus: s.setOllamaStatus,
      setAvailableModels: s.setAvailableModels,
      systemPrompt: s.systemPrompt,
      setSystemPrompt: s.setSystemPrompt,
      systemPromptPresets: s.systemPromptPresets,
      activePresetId: s.activePresetId,
      categoryPromptMap: s.categoryPromptMap,
      addPreset: s.addPreset,
      updatePreset: s.updatePreset,
      deletePreset: s.deletePreset,
      setActivePreset: s.setActivePreset,
      setCategoryPrompt: s.setCategoryPrompt,
    })),
  );
  const stats = useGameStore((s) => s.stats);
  const { level, progress } = calculateLevel(stats.xp);

  const {
    providers,
    googleAccounts,
    loadProviders,
    loadProviderModels,
    refreshModels,
    startGoogleAuth,
    completeGoogleAuth,
    removeGoogleAccount,
    loadGoogleAccounts,
    ollamaParallelSlots,
    setOllamaParallelSlots,
    kvCacheType: storeKvCacheType,
    setKvCacheType: setStoreKvCacheType,
    ollamaMaxLoadedModels,
    setOllamaMaxLoadedModels,
    detectedGpuCount,
  } = useOrchestratorStore(
    useShallow((s) => ({
      providers: s.providers,
      googleAccounts: s.googleAccounts,
      loadProviders: s.loadProviders,
      loadProviderModels: s.loadProviderModels,
      refreshModels: s.refreshModels,
      startGoogleAuth: s.startGoogleAuth,
      completeGoogleAuth: s.completeGoogleAuth,
      removeGoogleAccount: s.removeGoogleAccount,
      loadGoogleAccounts: s.loadGoogleAccounts,
      ollamaParallelSlots: s.ollamaParallelSlots,
      setOllamaParallelSlots: s.setOllamaParallelSlots,
      kvCacheType: s.kvCacheType,
      setKvCacheType: s.setKvCacheType,
      ollamaMaxLoadedModels: s.ollamaMaxLoadedModels,
      setOllamaMaxLoadedModels: s.setOllamaMaxLoadedModels,
      detectedGpuCount: s.detectedGpuCount,
    })),
  );

  // Initialize provider state from loaded providers
  useEffect(() => {
    const init = async () => {
      await loadProviders();
      await loadProviderModels();
      await loadGoogleAccounts();
    };
    init();
  }, [loadProviders, loadProviderModels, loadGoogleAccounts]);

  // Sync provider info into local state (never inject fake "(configured)" text
  // into password inputs — keep apiKey/geminiApiKey empty and track hasApiKey).
  useEffect(() => {
    if (providers.length === 0) return;
    setProviderState((prev) => {
      const next = { ...prev };
      for (const p of providers) {
        const pid = p.id as ProviderId;
        if (next[pid]) {
          const update: Partial<ProviderLocalState> = {
            enabled: p.enabled,
            baseUrl: p.baseUrl ?? next[pid].baseUrl,
            hasApiKey: Boolean(p.hasApiKey),
            apiKey: '',
            geminiApiKey: '',
            clearApiKey: false,
            googleUseAntigravity: p.googleUseAntigravity ?? next[pid].googleUseAntigravity,
          };
          if (pid === 'llamacpp') {
            if (p.llamacppMode !== undefined) update.mode = p.llamacppMode;
            if (p.llamacppBinaryPath !== undefined) update.binaryPath = p.llamacppBinaryPath;
            if (p.llamacppContextSize !== undefined) update.contextSize = p.llamacppContextSize;
            if (p.llamacppModelsDir !== undefined) update.modelsDir = p.llamacppModelsDir;
            if (p.llamacppArgs !== undefined) update.argsText = formatLlamaCliArgs(p.llamacppArgs);
          }
          next[pid] = { ...next[pid], ...update };
        }
      }
      return next;
    });
  }, [providers]);

  useEffect(() => {
    window.electronAPI.getConfig().then(r => {
      if (r.success) {
        setApiKeys({
          ollamaUrl:  r.config?.ollamaUrl  || '',
          ghidraHome: r.config?.ghidraHome || '',
        });
      }
    });
  }, []);

  const handleRequestColabConnect = () => {
    const parsed = parseColabConnectString(colabConnectInput);
    if (!parsed.ok) {
      setPendingColabConfirm(null);
      setColabStatus({ ok: false, text: parsed.error });
      return;
    }
    setColabStatus(null);
    setPendingColabConfirm(parsed.config);
  };

  const handleConfirmColabConnect = async () => {
    if (!pendingColabConfirm) return;
    const { url, apiKey, contextSize, model } = pendingColabConfirm;
    setColabConnecting(true);
    setColabStatus(null);
    try {
      const res = await window.electronAPI.orchestratorConfigureProvider('llamacpp', {
        enabled: true,
        baseUrl: url,
        apiKey,
        skipEmbeddingSync: true,
        llamacpp: {
          mode: 'server',
          baseUrl: url,
          contextSize,
        },
      });
      if (!res?.success) {
        setColabStatus({ ok: false, text: res?.error || 'Failed to configure Colab llama.cpp backend' });
        return;
      }
      if (res.superseded) {
        // Reload only authoritative llamacpp fields without clobbering unrelated drafts
        // and without invoking refreshModels() from a superseded update.
        try {
          const provRes = await window.electronAPI.orchestratorProviders();
          const liveLlama = provRes?.providers?.find((p) => p.id === 'llamacpp');
          if (liveLlama) {
            setProviderState((prev) => ({
              ...prev,
              llamacpp: {
                ...prev.llamacpp,
                enabled: liveLlama.enabled,
                mode: liveLlama.llamacppMode ?? prev.llamacpp.mode,
                baseUrl: liveLlama.baseUrl ?? prev.llamacpp.baseUrl,
                hasApiKey: Boolean(liveLlama.hasApiKey),
                apiKey: '',
                clearApiKey: false,
                contextSize: liveLlama.llamacppContextSize ?? prev.llamacpp.contextSize,
                modelsDir: liveLlama.llamacppModelsDir ?? prev.llamacpp.modelsDir,
                binaryPath: liveLlama.llamacppBinaryPath ?? prev.llamacpp.binaryPath,
                argsText: liveLlama.llamacppArgs !== undefined ? formatLlamaCliArgs(liveLlama.llamacppArgs) : prev.llamacpp.argsText,
              },
            }));
          }
        } catch {
          // best-effort authoritative sync
        }
        setPendingColabConfirm(null);
        setColabStatus({ ok: false, text: 'Another llama.cpp update superseded this connection; reloaded active endpoint.' });
        return;
      }
      setProviderState((prev) => ({
        ...prev,
        llamacpp: {
          ...prev.llamacpp,
          enabled: true,
          mode: 'server',
          baseUrl: res.baseUrl || url,
          apiKey: '',
          hasApiKey: true,
          clearApiKey: false,
          contextSize,
        },
      }));
      await loadProviderModels();
      if (res.authError) {
        setColabStatus({ ok: false, text: `Saved endpoint, but authentication failed: ${res.authError}` });
        return;
      }
      if (res.discoveryError) {
        setColabStatus({ ok: false, text: `Saved endpoint, but model discovery failed: ${res.discoveryError}` });
        return;
      }
      const count = res.modelCount ?? 0;
      if (count === 0) {
        setColabStatus({
          ok: false,
          text: 'Saved endpoint, but no models were discovered (verify Cell 3 is running and the key is current).',
        });
        return;
      }
      setPendingColabConfirm(null);
      setColabConnectInput('');
      const modelNote = model ? ` (${model})` : '';
      const hostLabel = (() => { try { return new URL(res.baseUrl || url).host; } catch { return url; } })();
      setColabStatus({
        ok: true,
        text: `Connected to ${hostLabel}${modelNote} · ${count} model${count === 1 ? '' : 's'} · ${Math.round(contextSize / 1024)}K ctx (embeddings kept local)`,
      });
    } catch (err) {
      setColabStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setColabConnecting(false);
    }
  };

  const buildProviderUpdate = (
    pid: ProviderId,
  ): { ok: true; update: Record<string, unknown> } | { ok: false; error: string } => {
    const local = providerState[pid];
    const update: Record<string, unknown> = { enabled: local.enabled };

    if (pid === 'ollama') {
      update.baseUrl = local.baseUrl;
      if (local.apiKey.trim()) update.apiKey = local.apiKey.trim();
      else if (local.clearApiKey) update.apiKey = '';
    } else if (pid === 'llamacpp') {
      const typedKey = local.apiKey.trim();
      const llamacppApiKey: string | undefined = typedKey
        ? typedKey
        : local.clearApiKey
          ? ''
          : undefined;
      const effectiveMode = local.mode === 'binary' ? 'binary' : 'server';

      if (llamacppApiKey !== undefined) update.apiKey = llamacppApiKey;
      if (local.enabled) {
        const parsedArgs = parseLlamaCliArgs(effectiveMode === 'binary' ? local.argsText || '' : '');
        if (!parsedArgs.ok) {
          return { ok: false, error: `llama.cpp: ${parsedArgs.error}` };
        }
        update.llamacpp = {
          mode: effectiveMode,
          ...(effectiveMode === 'server'
            ? { baseUrl: local.baseUrl }
            : { binaryPath: local.binaryPath, args: parsedArgs.args }),
          contextSize: local.contextSize || 32768,
          modelsDir: local.modelsDir,
          flashAttention: local.flashAttention ?? true,
        };
      }
    } else if (pid === 'google') {
      const typedGemini = local.geminiApiKey.trim();
      const googlePatch: Record<string, unknown> = {
        useAntigravity: local.googleUseAntigravity,
      };
      if (typedGemini) {
        googlePatch.geminiApiKey = typedGemini;
      } else if (local.clearApiKey) {
        googlePatch.geminiApiKey = '';
      }
      update.google = googlePatch;
    } else {
      const typedKey = local.apiKey.trim();
      if (typedKey) {
        update.apiKey = typedKey;
      } else if (local.clearApiKey) {
        update.apiKey = '';
      }
    }

    return { ok: true, update };
  };

  const saveSingleProvider = async (pid: ProviderId) => {
    setSavingProviderId(pid);
    setProviderCardStatus((prev) => ({ ...prev, [pid]: undefined }));
    try {
      const built = buildProviderUpdate(pid);
      if (!built.ok) {
        setProviderCardStatus((prev) => ({ ...prev, [pid]: { ok: false, text: built.error } }));
        return;
      }
      const res = await window.electronAPI.orchestratorConfigureProvider(pid, built.update);
      if (res && res.success === false && res.error) {
        setProviderCardStatus((prev) => ({ ...prev, [pid]: { ok: false, text: res.error! } }));
        return;
      }
      await loadProviders();
      await loadProviderModels();
      if (pid === 'ollama') {
        const ollamaUrlToCheck = providerState.ollama.baseUrl || apiKeys.ollamaUrl || undefined;
        const check = await window.electronAPI.checkOllama(ollamaUrlToCheck);
        if (check.running) { setOllamaStatus('connected'); setAvailableModels('ollama', check.models ?? []); }
        else setOllamaStatus('disconnected');
      }
      if (res?.authError || res?.discoveryError) {
        setProviderCardStatus((prev) => ({
          ...prev,
          [pid]: { ok: false, text: res.authError || res.discoveryError || 'Discovery failed' },
        }));
        return;
      }
      const count = res?.modelCount ?? 0;
      setProviderCardStatus((prev) => ({
        ...prev,
        [pid]: {
          ok: true,
          text: providerState[pid].enabled
            ? `Saved · ${count} model${count === 1 ? '' : 's'}`
            : 'Disabled & saved',
        },
      }));
    } catch (err: unknown) {
      setProviderCardStatus((prev) => ({
        ...prev,
        [pid]: { ok: false, text: err instanceof Error ? err.message : 'Save failed' },
      }));
    } finally {
      setSavingProviderId(null);
    }
  };

  const applyQuickSetupPreset = (preset: 'llamacpp' | 'dual_device' | 'ollama' | 'cloud') => {
    setActiveTab('provider');
    if (preset === 'llamacpp') {
      setProviderState((prev) => ({
        ...prev,
        llamacpp: {
          ...prev.llamacpp,
          enabled: true,
          mode: 'server',
          baseUrl: prev.llamacpp.baseUrl || 'http://localhost:11435',
        },
      }));
      setPresetNotice('Enabled llama.cpp (server mode). Verify your server URL/API key and click Save.');
    } else if (preset === 'dual_device') {
      setProviderState((prev) => ({
        ...prev,
        llamacpp: {
          ...prev.llamacpp,
          enabled: true,
          mode: 'server',
          baseUrl: prev.llamacpp.baseUrl || 'http://localhost:11435',
        },
      }));
      setPresetNotice('Dual-Device Local: configure your primary server above and add Device 2+ in Local Endpoints below, then assign tiers in Models & Routing.');
      setTimeout(() => {
        localEndpointsAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    } else if (preset === 'ollama') {
      setProviderState((prev) => ({
        ...prev,
        ollama: {
          ...prev.ollama,
          enabled: true,
          baseUrl: prev.ollama.baseUrl || 'http://localhost:11434',
        },
      }));
      setPresetNotice('Enabled local Ollama. Verify the endpoint URL and click Save.');
    } else if (preset === 'cloud') {
      setProviderState((prev) => ({
        ...prev,
        anthropic: { ...prev.anthropic, enabled: true },
        openai: { ...prev.openai, enabled: true },
      }));
      setPresetNotice('Enabled Anthropic & OpenAI cards. Enter your API key(s) and click Save.');
    }
  };

  const saveConfig = async () => {
    setIsSaving(true);
    setSaveError('');
    setSaveMsg('');
    const errors: string[] = [];

    try {
      // Save provider configs via orchestrator IPC directly (refresh once after loop
      // so mid-loop loadProviders() never overwrites unsaved local providerState).
      for (const pid of PROVIDER_IDS) {
        const built = buildProviderUpdate(pid);
        if (!built.ok) {
          errors.push(built.error);
          continue;
        }
        const res = await window.electronAPI.orchestratorConfigureProvider(pid, built.update);
        if (res && res.success === false && res.error) {
          errors.push(`${pid}: ${res.error}`);
        } else if (res?.authError || res?.discoveryError) {
          errors.push(`${pid}: ${res.authError || res.discoveryError}`);
        }
      }

      // Save ghidraHome (always pass value so clearing it persists)
      await window.electronAPI.saveConfig({ ghidraHome: apiKeys.ghidraHome.trim() });

      // Persist any pending ComfyUI / Media Studio draft edits before panel closes/switches
      if (comfySettingsRef.current) {
        const mediaSave = await comfySettingsRef.current.savePending();
        if (!mediaSave.success && mediaSave.error) {
          errors.push(`comfyui: ${mediaSave.error}`);
        }
      }

      // Re-check Ollama
      const ollamaUrlToCheck = providerState.ollama.baseUrl || apiKeys.ollamaUrl || undefined;
      const check = await window.electronAPI.checkOllama(ollamaUrlToCheck);
      if (check.running) { setOllamaStatus('connected'); setAvailableModels('ollama', check.models ?? []); }
      else setOllamaStatus('disconnected');

      // Refresh providers and models once after all saves settle
      await loadProviders();
      await loadProviderModels();

      if (errors.length > 0) {
        setSaveError(errors.join(' · '));
      } else {
        setSaveMsg('Saved!');
        setTimeout(() => setSaveMsg(''), 2000);
      }
    } catch (err: unknown) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save configuration');
    } finally {
      setIsSaving(false);
    }
  };

  const handleGoogleAuthStart = useCallback(async () => {
    setGoogleAuthLoading(true);
    try {
      const result = await startGoogleAuth();
      if (result?.state) {
        setGoogleAuthState(result.state);
      }
    } finally {
      setGoogleAuthLoading(false);
    }
  }, [startGoogleAuth]);

  const handleGoogleAuthComplete = useCallback(async () => {
    if (!googleAuthCode || !googleAuthState) return;
    setGoogleAuthLoading(true);
    try {
      await completeGoogleAuth(googleAuthCode, googleAuthState);
      setGoogleAuthCode('');
      setGoogleAuthState('');
      await loadGoogleAccounts();
      await loadProviders();
    } finally {
      setGoogleAuthLoading(false);
    }
  }, [googleAuthCode, googleAuthState, completeGoogleAuth, loadGoogleAccounts, loadProviders]);

  const updateProviderField = (pid: ProviderId, field: keyof ProviderLocalState, value: string | boolean | number | undefined) => {
    setProviderState((prev) => ({
      ...prev,
      [pid]: { ...prev[pid], [field]: value },
    }));
  };

  // ── Mobile bridge config (Settings → Mobile) ────────────────────────────────
  const [mobileCfg, setMobileCfg] = useState<MobileServerConfig | null>(null);
  const [mobileApiPort, setMobileApiPort] = useState('3101');
  const [mobileWsPort, setMobileWsPort] = useState('3100');
  const [mobileStatus, setMobileStatus] = useState<{ running: boolean; host: string; apiPort: number; wsPort: number; hasToken: boolean } | null>(null);
  const [mobileLanUrls, setMobileLanUrls] = useState<string[]>([]);
  const [mobileBusy, setMobileBusy] = useState(false);

  useEffect(() => {
    window.electronAPI.mobileGetConfig().then((r) => {
      if (r.success) {
        setMobileCfg(r.config ?? null);
        if (r.config) {
          setMobileApiPort(String(r.config.apiPort));
          setMobileWsPort(String(r.config.wsPort));
        }
        setMobileStatus(r.status ?? null);
        setMobileLanUrls(r.lanUrls ?? []);
      }
    }).catch(() => { /* ignore */ });
  }, []);

  const applyMobile = async (partial: Partial<MobileServerConfig>) => {
    setMobileBusy(true);
    try {
      const r = await window.electronAPI.mobileSetConfig(partial);
      if (r.success) {
        setMobileCfg(r.config ?? null);
        if (r.config) {
          setMobileApiPort(String(r.config.apiPort));
          setMobileWsPort(String(r.config.wsPort));
        }
        setMobileStatus(r.status ?? null);
        setMobileLanUrls(r.lanUrls ?? []);
      }
    } finally { setMobileBusy(false); }
  };

  const activeCategoryId: SettingsCategoryId = LEGACY_TAB_TO_CATEGORY[activeTab] ?? 'ai';
  const activeCategory =
    SETTINGS_CATEGORIES.find((c) => c.id === activeCategoryId) ?? SETTINGS_CATEGORIES[0];
  const searchResults = filterSettingsSearch(searchQuery);
  const configuredProviderCount = providers.filter((p) => p.isConfigured).length;
  const activeLocalEndpointCount =
    providers.find((p) => p.id === 'local_endpoint')?.localEndpoints?.filter((e) => e.enabled).length ?? 0;

  return (
    <div className="h-full flex flex-col bg-mantle">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-surface0 flex-shrink-0">
        <span>{'\u2699\uFE0F'}</span>
        <span className="font-semibold text-sm">Settings</span>
        <span className="text-[11px] text-subtext0 hidden sm:inline">
          · {activeCategory.label}
        </span>
        {saveMsg && <span className="text-green text-xs ml-auto">{saveMsg}</span>}
        {saveError && <span className="text-red text-xs ml-auto" role="alert">{saveError}</span>}
      </div>

      <div className="flex-1 flex min-h-0">
        {/* ── Searchable 6-Category Left Rail ─────────────────────────── */}
        <aside
          aria-label="Settings categories"
          className="w-44 sm:w-52 shrink-0 border-r border-surface0 bg-crust/40 flex flex-col p-2 gap-2 overflow-y-auto"
        >
          <div className="relative">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search settings…"
              aria-label="Search settings"
              className="input text-xs py-1 pl-2 pr-6 w-full bg-surface0/70"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear settings search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] text-subtext0 hover:text-text"
              >
                ✕
              </button>
            )}
          </div>

          {searchQuery.trim() ? (
            <div className="space-y-1">
              {searchResults.length === 0 ? (
                <p className="text-[11px] text-subtext0 px-2 py-2">
                  No matching settings.
                </p>
              ) : (
                searchResults.map((res) => (
                  <button
                    key={res.section.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(res.section.id);
                      setSearchQuery('');
                    }}
                    className={`w-full text-left px-2 py-1.5 rounded text-xs transition-colors ${
                      activeTab === res.section.id
                        ? 'bg-mauve/20 text-mauve border border-mauve/30'
                        : 'hover:bg-surface0 text-text'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-medium truncate">
                      <span>{res.section.icon}</span>
                      <span className="truncate">{res.section.label}</span>
                    </div>
                    <div className="text-[10px] text-subtext0 truncate pl-5">
                      {res.categoryLabel}
                    </div>
                  </button>
                ))
              )}
            </div>
          ) : (
            <nav className="space-y-1">
              {SETTINGS_CATEGORIES.map((cat) => {
                const isActive = cat.id === activeCategoryId;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setActiveTab(cat.sections[0].id)}
                    className={`w-full text-left px-2 py-1.5 rounded transition-colors ${
                      isActive
                        ? 'bg-mauve/20 text-mauve border border-mauve/35'
                        : 'text-subtext1 hover:bg-surface0/80 hover:text-text border border-transparent'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-xs font-medium flex items-center gap-1.5 truncate">
                        <span>{cat.icon}</span>
                        <span className="truncate">{cat.label}</span>
                      </span>
                      {cat.id === 'ai' && configuredProviderCount > 0 && (
                        <span
                          className="text-[10px] px-1 rounded bg-green/15 text-green shrink-0"
                          title={`${configuredProviderCount} configured provider(s)`}
                        >
                          {configuredProviderCount}
                        </span>
                      )}
                      {cat.id === 'integrations' && mobileStatus?.running && (
                        <span
                          className="w-2 h-2 rounded-full bg-green shrink-0"
                          title="Mobile companion server running"
                        />
                      )}
                    </div>
                    <div className="text-[10px] text-subtext0 truncate pl-5 mt-0.5">
                      {cat.subtitle}
                    </div>
                  </button>
                );
              })}
            </nav>
          )}
        </aside>

        {/* ── Right Content Pane ──────────────────────────────────────── */}
        <div className="flex-1 flex flex-col min-w-0">
          {activeCategory.sections.length > 1 && (
            <div className="flex items-center gap-1 px-3 py-1.5 border-b border-surface0 bg-base/40 flex-shrink-0">
              {activeCategory.sections.map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => setActiveTab(sec.id)}
                  className={
                    'tab-button whitespace-nowrap text-xs ' +
                    (activeTab === sec.id ? 'tab-button-active' : 'tab-button-inactive')
                  }
                >
                  {sec.icon} {sec.label}
                </button>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3 space-y-4">

        {activeTab === 'provider' && <>
          {/* ── Quick Setup Presets ────────────────────────────────────── */}
          <div className="panel p-2.5 space-y-2 border-mauve/25">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] font-semibold text-subtext0 uppercase tracking-wider">
                ⚡ Quick Setup
              </span>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => applyQuickSetupPreset('llamacpp')}
                  className="btn-secondary text-[11px] px-2 py-0.5"
                >
                  💻 Local llama-server
                </button>
                <button
                  type="button"
                  onClick={() => applyQuickSetupPreset('dual_device')}
                  className="btn-secondary text-[11px] px-2 py-0.5"
                >
                  🖥️ Dual-Device Local
                  {activeLocalEndpointCount > 0 ? ` (${activeLocalEndpointCount})` : ''}
                </button>
                <button
                  type="button"
                  onClick={() => applyQuickSetupPreset('ollama')}
                  className="btn-secondary text-[11px] px-2 py-0.5"
                >
                  🦙 Local Ollama
                </button>
                <button
                  type="button"
                  onClick={() => applyQuickSetupPreset('cloud')}
                  className="btn-secondary text-[11px] px-2 py-0.5"
                >
                  ☁️ Cloud (Claude / OpenAI)
                </button>
              </div>
            </div>
            {presetNotice && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-mauve bg-mauve/10 border border-mauve/25 rounded px-2 py-1">
                <span>{presetNotice}</span>
                <button
                  type="button"
                  onClick={() => setPresetNotice(null)}
                  className="text-subtext0 hover:text-text shrink-0"
                  aria-label="Dismiss preset notice"
                >
                  ✕
                </button>
              </div>
            )}
          </div>

          {/* ── Providers Section ──────────────────────────────────────── */}
          <div className="panel p-3 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-mauve">Providers</h3>
              <button
                onClick={() => refreshModels()}
                className="btn-secondary text-xs px-2 py-0.5"
              >
                {'\u{1F504}'} Refresh Models
              </button>
            </div>
            <p className="text-[10px] text-subtext0">
              Configure API keys and endpoints. Model selection and dual-model routing live in{' '}
              <button
                type="button"
                onClick={() => setActiveTab('models')}
                className="text-mauve hover:underline"
              >
                🎛️ Models &amp; Routing
              </button>.
            </p>

            {/* Provider cards */}
            {PROVIDER_IDS.map((pid) => {
              const info = providers.find((p) => p.id === pid);
              const local = providerState[pid];
              const isConfigured = info?.isConfigured ?? false;
              const modelCount = info?.modelCount ?? 0;
              const cardStatus = providerCardStatus[pid];
              const isCardSaving = savingProviderId === pid;

              return (
                <div key={pid} className="bg-surface0 rounded p-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm">{PROVIDER_ICONS[pid]}</span>
                      <span className="text-xs font-medium text-text truncate">
                        {info?.displayName ?? pid}
                      </span>
                      <span className={'w-2 h-2 rounded-full shrink-0 ' + (isConfigured ? 'bg-green' : 'bg-overlay0')} />
                      {modelCount > 0 && (
                        <span className="text-xs text-subtext0 bg-mantle rounded px-1 shrink-0">
                          {modelCount + ' models'}
                        </span>
                      )}
                      {cardStatus && (
                        <span
                          className={`text-[10px] truncate ${cardStatus.ok ? 'text-green' : 'text-red'}`}
                          title={cardStatus.text}
                        >
                          {cardStatus.ok ? '✓ ' : '✕ '}
                          {cardStatus.text}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isCardSaving || isSaving}
                        onClick={() => void saveSingleProvider(pid)}
                        className="btn-secondary text-[11px] px-2 py-0.5 disabled:opacity-40"
                        title="Save and refresh models for this provider"
                      >
                        {isCardSaving ? 'Saving…' : 'Save'}
                      </button>
                      <label className="flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={local.enabled}
                          onChange={(e) => updateProviderField(pid, 'enabled', e.target.checked)}
                        />
                      </label>
                    </div>
                  </div>

                  {local.enabled && (
                    <div className="space-y-1.5 pl-6">
                      {/* Ollama: URL field */}
                      {pid === 'ollama' && (
                        <label className="block">
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-subtext0">Endpoint URL</span>
                            <span className="text-[10px] text-mauve cursor-help flex items-center gap-1" title="For remote instances, set OLLAMA_HOST=0.0.0.0 on the host.">
                              <span>❓</span> Help
                            </span>
                          </div>
                          <input
                            value={local.baseUrl}
                            onChange={(e) => updateProviderField(pid, 'baseUrl', e.target.value)}
                            placeholder="127.0.0.1:11434"
                            spellCheck={false}
                            className="input text-xs w-full mt-0.5 font-mono"
                          />
                          <p className="text-[10px] text-surface2 mt-1 italic">
                            IP, host:port, domain or full URL (127.0.0.1:11434, 0.0.0.0:11434, https://ollama.example.com).
                            No scheme means http, no port means 11434. Empty = default.
                          </p>
                        </label>
                      )}

                      {/* API key providers */}
                      {(pid === 'ollama' || pid === 'anthropic' || pid === 'openai' || pid === 'openrouter') && (
                        <label className="block">
                          <div className="flex items-center justify-between">
                            <span className="text-xs text-subtext0">API Key</span>
                            {local.hasApiKey && !local.clearApiKey && !local.apiKey && (
                              <span className="flex items-center gap-2 text-[10px]">
                                <span className="text-green">● Configured</span>
                                <button
                                  type="button"
                                  onClick={() => updateProviderField(pid, 'clearApiKey', true)}
                                  className="text-red hover:underline"
                                >
                                  Clear
                                </button>
                              </span>
                            )}
                            {local.clearApiKey && (
                              <span className="flex items-center gap-2 text-[10px]">
                                <span className="text-yellow">Will clear on save</span>
                                <button
                                  type="button"
                                  onClick={() => updateProviderField(pid, 'clearApiKey', false)}
                                  className="text-blue hover:underline"
                                >
                                  Undo
                                </button>
                              </span>
                            )}
                          </div>
                          <input
                            type="password"
                            value={local.apiKey}
                            onChange={(e) => {
                              updateProviderField(pid, 'apiKey', e.target.value);
                              if (e.target.value && local.clearApiKey) updateProviderField(pid, 'clearApiKey', false);
                            }}
                            placeholder={
                              local.hasApiKey && !local.clearApiKey
                                ? 'Configured — enter new key to replace'
                                : pid === 'ollama' ? 'Optional bearer key'
                                : pid === 'anthropic'
                                  ? 'sk-ant-...'
                                  : pid === 'openai'
                                    ? 'sk-...'
                                    : 'sk-or-...'
                            }
                            autoComplete="off"
                            className="input text-xs w-full mt-0.5"
                          />
                          <p className="text-[10px] text-surface2 mt-1 italic">
                            {pid === 'anthropic' && 'Get your key at console.anthropic.com/settings/keys'}
                            {pid === 'openai' && 'Get your key at platform.openai.com/api-keys'}
                            {pid === 'openrouter' && 'Get your key at openrouter.ai/keys'}
                          </p>
                        </label>
                      )}

                      {/* Google: Antigravity OAuth + Gemini API key */}
                      {pid === 'google' && (
                        <div className="space-y-2">
                          <label className="flex items-center justify-between cursor-pointer">
                            <span className="text-xs text-subtext0">Use Antigravity (free)</span>
                            <input
                              type="checkbox"
                              checked={local.googleUseAntigravity}
                              onChange={(e) => updateProviderField(pid, 'googleUseAntigravity', e.target.checked)}
                            />
                          </label>

                          {local.googleUseAntigravity ? (
                            <div className="space-y-1.5">
                              {/* Google accounts list */}
                              {googleAccounts.length > 0 && (
                                <div className="space-y-1">
                                  {googleAccounts.map((acct) => (
                                    <div key={acct.email} className="flex items-center justify-between bg-mantle rounded px-2 py-1">
                                      <div className="flex items-center gap-1">
                                        <span className={'w-1.5 h-1.5 rounded-full ' + (acct.healthy ? 'bg-green' : 'bg-red')} />
                                        <span className="text-xs text-text">{acct.email}</span>
                                      </div>
                                      <button
                                        onClick={() => removeGoogleAccount(acct.email)}
                                        className="text-xs text-red hover:text-red/80"
                                      >
                                        {'\u2715'}
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}

                              {/* OAuth login button */}
                              <button
                                onClick={handleGoogleAuthStart}
                                disabled={googleAuthLoading}
                                className="btn-secondary text-xs w-full"
                              >
                                {googleAuthLoading ? '\u23F3 Opening browser...' : '\u{1F310} Login with Google'}
                              </button>

                              {/* OAuth callback code input */}
                              {googleAuthState && (
                                <div className="flex items-center gap-1">
                                  <input
                                    value={googleAuthCode}
                                    onChange={(e) => setGoogleAuthCode(e.target.value)}
                                    placeholder="Paste OAuth code here..."
                                    className="input text-xs flex-1"
                                  />
                                  <button
                                    onClick={handleGoogleAuthComplete}
                                    disabled={!googleAuthCode || googleAuthLoading}
                                    className="btn-primary text-xs px-2 py-1"
                                  >
                                    {'\u2713'}
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            <label className="block">
                              <div className="flex items-center justify-between">
                                <span className="text-xs text-subtext0">Gemini API Key</span>
                                {local.hasApiKey && !local.clearApiKey && !local.geminiApiKey && (
                                  <span className="flex items-center gap-2 text-[10px]">
                                    <span className="text-green">● Configured</span>
                                    <button
                                      type="button"
                                      onClick={() => updateProviderField(pid, 'clearApiKey', true)}
                                      className="text-red hover:underline"
                                    >
                                      Clear
                                    </button>
                                  </span>
                                )}
                                {local.clearApiKey && (
                                  <span className="flex items-center gap-2 text-[10px]">
                                    <span className="text-yellow">Will clear on save</span>
                                    <button
                                      type="button"
                                      onClick={() => updateProviderField(pid, 'clearApiKey', false)}
                                      className="text-blue hover:underline"
                                    >
                                      Undo
                                    </button>
                                  </span>
                                )}
                              </div>
                              <input
                                type="password"
                                value={local.geminiApiKey}
                                onChange={(e) => {
                                  updateProviderField(pid, 'geminiApiKey', e.target.value);
                                  if (e.target.value && local.clearApiKey) updateProviderField(pid, 'clearApiKey', false);
                                }}
                                placeholder={
                                  local.hasApiKey && !local.clearApiKey
                                    ? 'Configured — enter new key to replace'
                                    : 'AIza...'
                                }
                                autoComplete="off"
                                className="input text-xs w-full mt-0.5"
                              />
                            </label>
                          )}
                        </div>
                      )}

                      {pid === 'llamacpp' && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-3">
                            <label className="flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="radio"
                                name="llamacpp-mode"
                                checked={local.mode === 'binary'}
                                onChange={() => {
                                  updateProviderField(pid, 'mode', 'binary');
                                }}
                                className="accent-blue"
                              />
                              <span className="text-xs text-text">Binary</span>
                            </label>
                            <label className="flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="radio"
                                name="llamacpp-mode"
                                checked={local.mode !== 'binary'}
                                onChange={() => {
                                  updateProviderField(pid, 'mode', 'server');
                                }}
                                className="accent-blue"
                              />
                              <span className="text-xs text-text">Server</span>
                            </label>
                          </div>

                          {local.mode !== 'binary' ? (
                            <>
                              <label className="block">
                                <span className="text-xs text-subtext0">Server URL</span>
                                <input
                                  value={local.baseUrl || ''}
                                  onChange={(e) => updateProviderField(pid, 'baseUrl', e.target.value)}
                                  placeholder="http://localhost:11435"
                                  className="input text-xs w-full mt-0.5"
                                />
                                <p className="text-[10px] text-surface2 mt-1 italic">
                                  Remote llama.cpp server (e.g., http://localhost:11435)
                                </p>
                              </label>
                              <label className="block">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs text-subtext0">API Key</span>
                                  {local.hasApiKey && !local.clearApiKey && !local.apiKey && (
                                    <span className="flex items-center gap-2 text-[10px]">
                                      <span className="text-green">● Configured</span>
                                      <button
                                        type="button"
                                        onClick={() => updateProviderField(pid, 'clearApiKey', true)}
                                        className="text-red hover:underline"
                                      >
                                        Clear
                                      </button>
                                    </span>
                                  )}
                                  {local.clearApiKey && (
                                    <span className="flex items-center gap-2 text-[10px]">
                                      <span className="text-yellow">Will clear on save</span>
                                      <button
                                        type="button"
                                        onClick={() => updateProviderField(pid, 'clearApiKey', false)}
                                        className="text-blue hover:underline"
                                      >
                                        Undo
                                      </button>
                                    </span>
                                  )}
                                </div>
                                <input
                                  type="password"
                                  value={local.apiKey}
                                  onChange={(e) => {
                                    updateProviderField(pid, 'apiKey', e.target.value);
                                    if (e.target.value && local.clearApiKey) updateProviderField(pid, 'clearApiKey', false);
                                  }}
                                  placeholder={
                                    local.hasApiKey && !local.clearApiKey
                                      ? 'Configured — enter new key to replace'
                                      : 'Only if the server was started with --api-key'
                                  }
                                  autoComplete="off"
                                  className="input text-xs w-full mt-0.5"
                                />
                                <p className="text-[10px] text-surface2 mt-1 italic">
                                  Sent as a Bearer token on every request. Leave empty for an open server.
                                </p>
                              </label>

                              <div className="mt-2 p-2.5 rounded border border-surface1 bg-mantle/60 space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                  <div>
                                    <div className="text-xs font-medium text-text">
                                      ☁ Google Colab GPU Backend <span className="text-[10px] text-subtext0 font-normal">(AI Ultra / Pro+)</span>
                                    </div>
                                    <p className="text-[10px] text-subtext0 mt-0.5">
                                      Launch a large open-weight model on a Colab L4/A100/H100 GPU, then paste Cell 3&apos;s connect string.
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void window.electronAPI.openExternal(COLAB_NOTEBOOK_URL);
                                    }}
                                    className="px-2.5 py-1 text-[11px] rounded bg-blue/20 text-blue hover:bg-blue/30 shrink-0 font-medium"
                                  >
                                    ☁ Open Colab Notebook ↗
                                  </button>
                                </div>
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="password"
                                    value={colabConnectInput}
                                    onChange={(e) => {
                                      setColabConnectInput(e.target.value);
                                      if (pendingColabConfirm) setPendingColabConfirm(null);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' && colabConnectInput.trim() && !colabConnecting) {
                                        e.preventDefault();
                                        handleRequestColabConnect();
                                      }
                                    }}
                                    placeholder="vibe-colab://connect?url=https://...&key=..."
                                    autoComplete="off"
                                    className="input text-xs flex-1"
                                  />
                                  <button
                                    type="button"
                                    onClick={handleRequestColabConnect}
                                    disabled={colabConnecting || !colabConnectInput.trim()}
                                    className="px-2.5 py-1 text-xs rounded bg-green/20 text-green hover:bg-green/30 disabled:opacity-40 font-medium shrink-0"
                                  >
                                    {colabConnecting ? 'Connecting…' : 'Review'}
                                  </button>
                                </div>
                                {pendingColabConfirm && (
                                  <div className="p-2 rounded border border-yellow/40 bg-yellow/10 space-y-1.5">
                                    <p className="text-[11px] text-text">
                                      Replace active <span className="font-mono">llama.cpp</span> endpoint with{' '}
                                      <span className="font-mono text-yellow break-all">{pendingColabConfirm.url}</span>
                                      {pendingColabConfirm.model ? ` (${pendingColabConfirm.model})` : ''} ·{' '}
                                      {Math.round(pendingColabConfirm.contextSize / 1024)}K ctx?
                                    </p>
                                    <p className="text-[10px] text-subtext0">
                                      Confirm this URL belongs to your Colab notebook session. Future llama.cpp inference requests will be sent to this host (embeddings remain local).
                                    </p>
                                    <div className="flex items-center gap-2">
                                      <button
                                        type="button"
                                        disabled={colabConnecting}
                                        onClick={() => void handleConfirmColabConnect()}
                                        className="px-2.5 py-1 text-[11px] rounded bg-green/25 text-green hover:bg-green/35 disabled:opacity-40 font-medium"
                                      >
                                        {colabConnecting ? 'Connecting…' : 'Confirm & Switch'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={colabConnecting}
                                        onClick={() => setPendingColabConfirm(null)}
                                        className="px-2 py-1 text-[11px] rounded bg-surface1 text-subtext0 hover:text-text"
                                      >
                                        Cancel
                                      </button>
                                    </div>
                                  </div>
                                )}
                                {colabStatus && (
                                  <p className={`text-[11px] ${colabStatus.ok ? 'text-green' : 'text-red'}`}>
                                    {colabStatus.text}
                                  </p>
                                )}
                              </div>
                            </>
                          ) : (
                            <>
                              <label className="block">
                                <span className="text-xs text-subtext0">Binary Path</span>
                                <input
                                  value={local.binaryPath || ''}
                                  onChange={(e) => updateProviderField(pid, 'binaryPath', e.target.value)}
                                  placeholder="/usr/local/bin/llama-cli"
                                  className="input text-xs w-full mt-0.5"
                                />
                                <p className="text-[10px] text-surface2 mt-1 italic">
                                  Path to llama.cpp binary (e.g., /usr/local/bin/llama-cli)
                                </p>
                              </label>

                              <label className="block">
                                <span className="text-xs text-subtext0">Models Directory</span>
                                <input
                                  value={local.modelsDir || ''}
                                  onChange={(e) => updateProviderField(pid, 'modelsDir', e.target.value)}
                                  placeholder="/path/to/models"
                                  className="input text-xs w-full mt-0.5"
                                />
                                <p className="text-[10px] text-surface2 mt-1 italic">
                                  Custom directory to scan for GGUF model files
                                </p>
                              </label>

                              {(() => {
                                const parsed = parseLlamaCliArgs(local.argsText || '');
                                const engramOn = parsed.ok && hasQwen4EngramOffload(parsed.args);
                                const plePath = parsed.ok ? getEngramPlePath(parsed.args) : '';
                                return (
                                  <div className="p-2.5 rounded border border-surface1 bg-mantle/50 space-y-2">
                                    <div className="flex items-center justify-between gap-2">
                                      <label className="flex items-center gap-2 cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={engramOn}
                                          disabled={!parsed.ok}
                                          onChange={(e) => {
                                            if (!parsed.ok) return;
                                            const nextArgs = toggleQwen4EngramOffload(parsed.args, e.target.checked);
                                            updateProviderField(pid, 'argsText', formatLlamaCliArgs(nextArgs));
                                          }}
                                          className="accent-blue"
                                        />
                                        <span className="text-xs font-medium text-text">
                                          Qwen4 Engram SSD Offload
                                        </span>
                                      </label>
                                      <span className="text-[10px] text-subtext0 font-mono">
                                        mmap + lazy + CPU embd
                                      </span>
                                    </div>
                                    <p className="text-[10px] text-surface2 italic">
                                      Adds <span className="font-mono text-subtext0">--load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU</span> so Qwen4&apos;s n-gram table streams from SSD (~30% less RAM/VRAM).
                                    </p>

                                    <label className="block">
                                      <span className="text-xs text-subtext0">Engram Table (<span className="font-mono">--ple</span> GGUF, optional)</span>
                                      <input
                                        value={plePath}
                                        disabled={!parsed.ok}
                                        onChange={(e) => {
                                          if (!parsed.ok) return;
                                          const nextArgs = setEngramPlePath(parsed.args, e.target.value);
                                          updateProviderField(pid, 'argsText', formatLlamaCliArgs(nextArgs));
                                        }}
                                        onBlur={(e) => {
                                          if (!parsed.ok) return;
                                          const trimmed = e.target.value.trim();
                                          if (trimmed !== e.target.value) {
                                            const nextArgs = setEngramPlePath(parsed.args, trimmed);
                                            updateProviderField(pid, 'argsText', formatLlamaCliArgs(nextArgs));
                                          }
                                        }}
                                        placeholder="/path/to/Qwen4-engram-Q8_0.gguf"
                                        className="input text-xs w-full mt-0.5 font-mono"
                                      />
                                      <p className="text-[10px] text-surface2 mt-1 italic">
                                        Optional mix-and-match Engram table (IQ4_NL, Q5_1, Q8_0, BF16) passed via <span className="font-mono">--ple</span>.
                                      </p>
                                    </label>

                                    <label className="block">
                                      <span className="text-xs text-subtext0">Extra CLI Arguments</span>
                                      <input
                                        value={local.argsText || ''}
                                        onChange={(e) => updateProviderField(pid, 'argsText', e.target.value)}
                                        placeholder="-ngl 99 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --ple /path/to/engram.gguf"
                                        className="input text-xs w-full mt-0.5 font-mono"
                                      />
                                      {!parsed.ok ? (
                                        <p className="text-[10px] text-red mt-1">{parsed.error}</p>
                                      ) : (
                                        <p className="text-[10px] text-surface2 mt-1 italic">
                                          Passed verbatim as argv tokens to <span className="font-mono">llama-cli</span> (supports quotes for paths with spaces).
                                        </p>
                                      )}
                                    </label>
                                  </div>
                                );
                              })()}
                            </>
                          )}

                          <label className="flex items-center gap-2">
                            <input type="checkbox" checked={true} disabled className="accent-green" />
                            <span className="text-xs text-text">Flash Attention (default: on)</span>
                          </label>

                          <label className="block">
                            <span className="text-xs text-subtext0">Context Size</span>
                            <NumberInput
                              value={local.contextSize || 32768}
                              defaultValue={32768}
                              onChange={(n) => updateProviderField(pid, 'contextSize', n)}
                              placeholder="32768"
                              className="input text-xs w-full mt-0.5"
                            />
                            <p className="text-[10px] text-surface2 mt-1 italic">
                              Maximum context window size in tokens
                            </p>
                          </label>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* ── Named Multi-Device Local Endpoints ──────────────────────────── */}
          <div ref={localEndpointsAnchorRef}>
            <LocalEndpointsSettingsSection />
          </div>

          {/* ── Ollama Server Reference ─────────────────────────────────────── */}
          {providerState.ollama.enabled && (
            <div className="panel p-3 space-y-3">
              <button
                className="flex items-center justify-between w-full"
                onClick={() => setOllamaRefOpen(!ollamaRefOpen)}
              >
                <h3 className="text-xs font-semibold text-subtext0 uppercase tracking-widest">Ollama Server Reference</h3>
                <span className="text-xs text-subtext0">{ollamaRefOpen ? '▲' : '▼'}</span>
              </button>

              {ollamaRefOpen && (
                <div className="space-y-4">
                  <p className="text-[10px] text-yellow/80">
                    ⚠ These are environment variables for restarting your Ollama server — not live settings.
                    Vibe cannot change these remotely. Copy the command and restart Ollama with it.
                  </p>

                  <div className="grid grid-cols-2 gap-4">
                    {/* Parallel Inference */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        Parallel Inference
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Controls concurrent requests per model.
                      </p>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-subtext0">Slots</span>
                        <NumberInput
                          value={ollamaParallelSlots}
                          onChange={val => { if (val >= 1 && val <= 16) setOllamaParallelSlots(val); }}
                          className="input text-xs py-0.5 w-12 text-center"
                          min={1} max={16}
                        />
                      </div>
                      <div className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(`OLLAMA_NUM_PARALLEL=${ollamaParallelSlots} ollama serve`)}
                      >
                        <p className="text-[10px] font-mono text-text">OLLAMA_NUM_PARALLEL={ollamaParallelSlots} ollama serve</p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy</p>
                      </div>
                    </div>

                    {/* KV Cache */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        KV Cache Quantization
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Requires Flash Attention for quantized types.
                      </p>
                      <select
                        value={storeKvCacheType || 'f16'}
                        onChange={e => setStoreKvCacheType(e.target.value)}
                        className="input text-xs py-0.5 w-full"
                      >
                        <option value="f16">f16 — default</option>
                        <option value="q8_0">q8_0 — ~50% savings</option>
                        <option value="q4_0">q4_0 — ~75% savings</option>
                      </select>
                      {storeKvCacheType !== 'f16' && (
                        <>
                          <label className="flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={flashAttention}
                              onChange={e => setFlashAttention(e.target.checked)}
                              className="accent-green"
                            />
                            <span className="text-[10px] text-text">Flash Attention (required)</span>
                          </label>
                          <div className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                            onClick={() => navigator.clipboard.writeText(
                              `OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=${storeKvCacheType} ollama serve`
                            )}
                          >
                            <p className="text-[10px] font-mono text-text">
                              OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE={storeKvCacheType} ollama serve
                            </p>
                            <p className="text-[10px] text-subtext0 mt-0.5">click to copy — or use button below</p>
                          </div>
                          <button
                            onClick={async () => {
                              setGpuRestarting(true);
                              setGpuRestartMsg(null);
                              try {
                                const result = await window.electronAPI.ollamaRestartWithConfig({
                                  kvCacheType: storeKvCacheType || 'f16',
                                  flashAttention,
                                  parallelSlots: ollamaParallelSlots || 1,
                                  maxLoadedModels: ollamaMaxLoadedModels || 1,
                                });
                                if (result.success) {
                                  const applied = Object.entries(result.envApplied || {})
                                    .map(([k, v]) => `${k}=${v}`)
                                    .join(', ');
                                  setGpuRestartMsg({ ok: true, text: 'Ollama restarted' + (applied ? ` with ${applied}` : '') });
                                } else {
                                  setGpuRestartMsg({ ok: false, text: result.error || 'Unknown error' });
                                }
                              } catch (err: unknown) {
                                setGpuRestartMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
                              } finally {
                                setGpuRestarting(false);
                              }
                            }}
                            disabled={gpuRestarting}
                            className="btn-primary text-xs w-full"
                          >
                            {gpuRestarting ? 'Restarting...' : 'Apply & Restart Ollama'}
                          </button>
                        </>
                      )}
                      {gpuRestartMsg && (
                        <p className={`text-[10px] ${gpuRestartMsg.ok ? 'text-green' : 'text-red'}`}>
                          {gpuRestartMsg.text}
                        </p>
                      )}
                    </div>
                  </div>

                  {detectedGpuCount > 0 && (
                    <p className="text-[10px] text-green">
                      Detected: {detectedGpuCount} GPU{detectedGpuCount > 1 ? 's' : ''}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ── llama.cpp Server Reference ───────────────────────────────────── */}
          {providerState.llamacpp.enabled && (
            <div className="panel p-3 space-y-3">
              <button
                className="flex items-center justify-between w-full"
                onClick={() => setLlamacppRefOpen(!llamacppRefOpen)}
              >
                <h3 className="text-xs font-semibold text-subtext0 uppercase tracking-widest">llama.cpp Server Reference</h3>
                <span className="text-xs text-subtext0">{llamacppRefOpen ? '▲' : '▼'}</span>
              </button>

              {llamacppRefOpen && (
                <div className="space-y-4">
                  <p className="text-[10px] text-yellow/80">
                    ⚠ Reference commands for starting a llama.cpp server. Vibe uses the URL configured above — copy the command and run it on your server.
                  </p>

                  <div className="grid grid-cols-1 gap-4">
                    {/* Qwen4-35B-A3B (Unsloth Q8_0) */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-mauve uppercase tracking-wide border-b border-surface1 pb-1">
                        Qwen4-35B-A3B (Unsloth Q8_0 · MTP + Engram Offload + Vision)
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Requires mainline <span className="font-mono text-text">llama.cpp</span> (PR #33626 / b12973+). Keeps the 20B Engram table on SSD/RAM (<span className="font-mono text-text">-ot per_layer_token_embd=CPU</span>), enables built-in MTP 1.3× decoding, and loads <span className="font-mono text-text">--mmproj</span> vision automatically via <span className="font-mono text-text">-hf</span>.
                      </p>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(
                          `llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL --jinja -c ${providerState.llamacpp.contextSize || 131072} --host 0.0.0.0 --port 11435 -ngl 99 --flash-attn on --spec-type draft-mtp --spec-draft-n-max 2 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0`
                        )}
                      >
                        <p className="text-[10px] font-mono text-text break-all">
                          llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:UD-Q8_K_XL --jinja -c {providerState.llamacpp.contextSize || 131072} --host 0.0.0.0 --port 11435 -ngl 99 --flash-attn on --spec-type draft-mtp --spec-draft-n-max 2 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy (Thinking ON · Q8_0 / UD-Q8_K_XL · ~41 GB RAM+VRAM)</p>
                      </div>
                    </div>

                    {/* Server Mode */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        Server Mode (Recommended)
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Run <span className="font-mono text-text bg-surface0 px-1 rounded">llama-server</span> for HTTP API access (OpenAI-compatible).
                      </p>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(
                          `llama-server -m /path/to/model.gguf -c ${providerState.llamacpp.contextSize || 32768} --host 0.0.0.0 --port 11435 -ngl 99 --flash-attn`
                        )}
                      >
                        <p className="text-[10px] font-mono text-text break-all">
                          llama-server -m /path/to/model.gguf -c {providerState.llamacpp.contextSize || 32768} --host 0.0.0.0 --port 11435 -ngl 99 --flash-attn
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy</p>
                      </div>
                      <div className="text-[10px] text-subtext0 space-y-0.5">
                        <p><span className="text-text font-mono">-c</span> — context window (tokens)</p>
                        <p><span className="text-text font-mono">-ngl 99</span> — offload all layers to GPU</p>
                        <p><span className="text-text font-mono">--flash-attn</span> — Flash Attention (reduces VRAM)</p>
                        <p><span className="text-text font-mono">--host 0.0.0.0</span> — listen on all interfaces (remote access)</p>
                      </div>
                    </div>

                    {/* KV Cache Quantization */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        KV Cache Quantization (saves VRAM)
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Quantize the KV cache to reduce VRAM usage. Requires Flash Attention.
                      </p>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(
                          `llama-server -m /path/to/model.gguf -c ${providerState.llamacpp.contextSize || 32768} --host 0.0.0.0 --port 11435 -ngl 99 --flash-attn --cache-type-k q8_0 --cache-type-v q8_0`
                        )}
                      >
                        <p className="text-[10px] font-mono text-text break-all">
                          {'... --flash-attn --cache-type-k q8_0 --cache-type-v q8_0'}
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy full command</p>
                      </div>
                      <div className="text-[10px] text-subtext0 space-y-0.5">
                        <p><span className="text-text font-mono">q8_0</span> — ~50% VRAM savings</p>
                        <p><span className="text-text font-mono">q4_0</span> — ~75% VRAM savings</p>
                      </div>
                    </div>

                    {/* Binary Mode */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        Binary Mode (Direct subprocess)
                      </div>
                      <p className="text-[10px] text-subtext0">
                        Runs <span className="font-mono text-text bg-surface0 px-1 rounded">llama-cli</span> as a subprocess with any Extra CLI Arguments (including Qwen4 Engram SSD offload &amp; <span className="font-mono text-text bg-surface0 px-1 rounded">--ple</span>).
                      </p>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(
                          `llama-cli -m /path/to/model.gguf -c ${providerState.llamacpp.contextSize || 32768} --flash-attn --json --log-disable ${providerState.llamacpp.argsText?.trim() || '-ngl 99 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU'}`
                        )}
                      >
                        <p className="text-[10px] font-mono text-text break-all">
                          llama-cli -m /path/to/model.gguf -c {providerState.llamacpp.contextSize || 32768} --flash-attn --json --log-disable {providerState.llamacpp.argsText?.trim() || '-ngl 99 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU'}
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy (used by vibe internally)</p>
                      </div>
                    </div>

                    {/* Health Check */}
                    <div className="space-y-2">
                      <div className="text-[10px] font-semibold text-subtext0 uppercase tracking-wide border-b border-surface1 pb-1">
                        Health Check
                      </div>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(`curl ${providerState.llamacpp.baseUrl || 'http://localhost:11435'}/health`)}
                      >
                        <p className="text-[10px] font-mono text-text">
                          curl {providerState.llamacpp.baseUrl || 'http://localhost:11435'}/health
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">click to copy</p>
                      </div>
                      <div
                        className="bg-surface0 rounded p-1.5 cursor-pointer hover:bg-surface1 transition-colors"
                        onClick={() => navigator.clipboard.writeText(`curl ${providerState.llamacpp.baseUrl || 'http://localhost:11435'}/v1/models`)}
                      >
                        <p className="text-[10px] font-mono text-text">
                          curl {providerState.llamacpp.baseUrl || 'http://localhost:11435'}/v1/models
                        </p>
                        <p className="text-[10px] text-subtext0 mt-0.5">list available models — click to copy</p>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
          <ComfyUISettingsSection ref={comfySettingsRef} />
        </>}

        {activeTab === 'models' && (
          <React.Suspense fallback={<div className="text-center text-subtext0 text-xs py-8">Loading...</div>}>
            <ModelsPanel />
          </React.Suspense>
        )}

        {activeTab === 'prompts' && <>
          {/* ── Goal Workflow & Geometric Reasoner Gate ────────────────── */}
          <GoalWorkflowSettingsSection />

          {/* ── System Prompt Presets ──────────────────────────────────── */}
          <div className="panel p-3 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-blue">System Prompts</h3>
              <button
                onClick={() => {
                  setEditingPresetId('__new__');
                  setPresetName('');
                  setPresetPrompt('');
                  setPresetCategories([]);
                }}
                className="btn-secondary text-xs px-2 py-0.5"
              >
                + New Preset
              </button>
            </div>

            {/* Active / default prompt */}
            <div className="space-y-1">
              <span className="text-xs text-subtext0 block">Active System Prompt</span>
              <select
                value={activePresetId ?? '__default__'}
                onChange={(e) => setActivePreset(e.target.value === '__default__' ? null : e.target.value)}
                className="input text-xs w-full"
              >
                <option value="__default__">Default (built-in)</option>
                {systemPromptPresets.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>

            {/* Current prompt textarea (edits either active preset or default) */}
            <div className="space-y-1">
              <span className="text-xs text-subtext0 block">
                {activePresetId ? 'Editing: ' + (systemPromptPresets.find(p => p.id === activePresetId)?.name ?? 'Preset') : 'Default Prompt'}
              </span>
              <textarea
                value={systemPrompt}
                onChange={(e) => {
                  setSystemPrompt(e.target.value);
                  if (activePresetId) {
                    updatePreset(activePresetId, { prompt: e.target.value });
                  }
                }}
                rows={6}
                className="input text-xs w-full font-mono resize-y"
              />
            </div>

            {/* Per-category prompt assignment */}
            <div className="space-y-1.5">
              <span className="text-xs text-subtext0 block">Category Overrides</span>
              <p className="text-[10px] text-surface2">Assign different system prompts to different agent categories. Unset categories use the active prompt above.</p>
              {(['coding', 'security', 'planning', 'research'] as PromptCategory[]).map((cat) => (
                <div key={cat} className="flex items-center gap-2">
                  <span className="text-xs text-text capitalize w-16">{cat}</span>
                  <select
                    value={categoryPromptMap[cat] ?? '__inherit__'}
                    onChange={(e) => setCategoryPrompt(cat, e.target.value === '__inherit__' ? null : e.target.value)}
                    className="input text-xs py-0.5 flex-1"
                  >
                    <option value="__inherit__">— Use active prompt</option>
                    {systemPromptPresets.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>

            {/* Preset list */}
            {systemPromptPresets.length > 0 && (
              <div className="space-y-1">
                <span className="text-xs text-subtext0 block">Saved Presets</span>
                {systemPromptPresets.map((p) => (
                  <div key={p.id} className="flex items-center justify-between bg-surface0 rounded px-2 py-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-text truncate">{p.name}</span>
                      {p.categories.length > 0 && (
                        <span className="text-[10px] text-subtext0">
                          ({p.categories.join(', ')})
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <button
                        onClick={() => {
                          setEditingPresetId(p.id);
                          setPresetName(p.name);
                          setPresetPrompt(p.prompt);
                          setPresetCategories(p.categories);
                        }}
                        className="text-[10px] text-subtext0 hover:text-text"
                      >
                        {'\u270E'}
                      </button>
                      <button
                        onClick={() => deletePreset(p.id)}
                        className="text-[10px] text-red hover:text-red/80"
                      >
                        {'\u2715'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Preset editor modal */}
            {editingPresetId && (
              <div className="bg-mantle border border-surface1 rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-text">
                    {editingPresetId === '__new__' ? 'Create New Preset' : 'Edit Preset'}
                  </span>
                  <button onClick={() => setEditingPresetId(null)} className="text-xs text-subtext0 hover:text-text">{'\u2715'}</button>
                </div>
                <input
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="Preset name..."
                  className="input text-xs w-full"
                />
                <textarea
                  value={presetPrompt}
                  onChange={(e) => setPresetPrompt(e.target.value)}
                  placeholder="System prompt text..."
                  rows={8}
                  className="input text-xs w-full font-mono resize-y"
                />
                <div className="space-y-1">
                  <span className="text-[10px] text-subtext0">Categories (optional)</span>
                  <div className="flex flex-wrap gap-1.5">
                    {(['general', 'coding', 'security', 'planning', 'research'] as PromptCategory[]).map((cat) => (
                      <button
                        key={cat}
                        onClick={() => {
                          setPresetCategories((prev) =>
                            prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
                          );
                        }}
                        className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors ${
                          presetCategories.includes(cat)
                            ? 'bg-mauve/20 border-mauve/40 text-mauve'
                            : 'bg-surface0 border-surface1 text-subtext0 hover:text-text'
                        }`}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <button
                    onClick={() => {
                      if (!presetName.trim() || !presetPrompt.trim()) return;
                      if (editingPresetId === '__new__') {
                        addPreset(presetName.trim(), presetPrompt.trim(), presetCategories);
                      } else {
                        updatePreset(editingPresetId, {
                          name: presetName.trim(),
                          prompt: presetPrompt.trim(),
                          categories: presetCategories,
                        });
                      }
                      setEditingPresetId(null);
                    }}
                    disabled={!presetName.trim() || !presetPrompt.trim()}
                    className="btn-primary text-xs px-3 py-1 flex-1"
                  >
                    {editingPresetId === '__new__' ? 'Create' : 'Save'}
                  </button>
                  <button
                    onClick={() => setEditingPresetId(null)}
                    className="btn-secondary text-xs px-3 py-1"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>

        </>}


        {activeTab === 'editor' && <>
          <div className="panel p-3 space-y-3">
            <h3 className="text-sm font-semibold text-mauve">Appearance &amp; Theme</h3>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Theme Palette</span>
              <select
                value={themeId}
                onChange={e => setThemeId(e.target.value as VibeThemeId)}
                className="input text-xs py-0.5"
              >
                <option value="mocha">{CATPPUCCIN_THEMES.mocha.label}</option>
                <option value="macchiato">{CATPPUCCIN_THEMES.macchiato.label}</option>
                <option value="frappe">{CATPPUCCIN_THEMES.frappe.label}</option>
                <option value="latte">{CATPPUCCIN_THEMES.latte.label}</option>
                <option value="system">System (Auto Light/Dark)</option>
              </select>
            </label>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs text-subtext0">Accent Color</span>
                <div className="flex items-center gap-1.5">
                  {PRESET_ACCENT_COLORS.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      title={preset.label}
                      onClick={() => setAccentColor(preset.hex)}
                      className={`w-4 h-4 rounded-full border transition-transform ${
                        accentColor.toUpperCase() === preset.hex.toUpperCase()
                          ? 'border-white scale-110'
                          : 'border-surface1 hover:scale-105'
                      }`}
                      style={{ backgroundColor: preset.hex }}
                    />
                  ))}
                  <input
                    type="text"
                    value={accentColor}
                    onChange={(e) => setAccentColor(sanitizeAccentColor(e.target.value))}
                    className="input text-[10px] font-mono py-0.5 px-1.5 w-20"
                    title="6-digit hex color (e.g. #00CED1)"
                  />
                </div>
              </div>
            </div>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Editor Font Family</span>
              <select
                value={fontFamily}
                onChange={e => setFontFamily(e.target.value)}
                className="input text-xs py-0.5 max-w-[200px]"
              >
                <option value="JetBrains Mono, Fira Code, monospace">JetBrains Mono</option>
                <option value="Fira Code, JetBrains Mono, monospace">Fira Code</option>
                <option value="Cascadia Code, Consolas, monospace">Cascadia Code</option>
                <option value="Iosevka, monospace">Iosevka</option>
                <option value="monospace">System Monospace</option>
              </select>
            </label>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">UI Zoom ({uiZoom}%)</span>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={80}
                  max={130}
                  step={5}
                  value={uiZoom}
                  onChange={e => setUiZoom(parseInt(e.target.value, 10))}
                  className="w-28"
                />
                {uiZoom !== 100 && (
                  <button
                    type="button"
                    onClick={() => setUiZoom(100)}
                    className="text-[10px] text-blue hover:underline"
                  >
                    Reset
                  </button>
                )}
              </div>
            </label>
          </div>

          <div className="panel p-3 space-y-3">
            <h3 className="text-sm font-semibold text-blue">Editor Options</h3>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Font Size</span>
              <NumberInput value={fontSize} onChange={setFontSize}
                className="input text-xs py-0.5 w-20" min={8} max={32} />
            </label>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Tab Size</span>
              <select value={tabSize} onChange={e => setTabSize(parseInt(e.target.value))} className="input text-xs py-0.5">
                <option value={2}>2 spaces</option>
                <option value={4}>4 spaces</option>
                <option value={8}>8 spaces</option>
              </select>
            </label>
            {[
              { label: 'Word Wrap',     val: wordWrap,     fn: setWordWrap },
              { label: 'Minimap',       val: minimap,      fn: setMinimap },
              { label: 'Line Numbers',  val: lineNumbers,  fn: setLineNumbers },
              { label: 'Sticky Scroll', val: stickyScroll, fn: setStickyScroll },
              { label: 'Indent Guides', val: indentGuides, fn: setIndentGuides },
              { label: 'Format on Save', val: formatOnSave, fn: setFormatOnSave },
            ].map(s => (
              <label key={s.label} className="flex items-center justify-between cursor-pointer">
                <span className="text-xs text-subtext0">{s.label}</span>
                <input type="checkbox" checked={s.val} onChange={e => s.fn(e.target.checked)} />
              </label>
            ))}
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Render Whitespace</span>
              <select value={renderWhitespace} onChange={e => setRenderWhitespace(e.target.value as 'none' | 'boundary' | 'all')} className="input text-xs py-0.5">
                <option value="none">None</option>
                <option value="boundary">Boundary</option>
                <option value="all">All</option>
              </select>
            </label>
            <label className="flex items-center justify-between">
              <span className="text-xs text-subtext0">Auto Save</span>
              <select value={autoSaveMode} onChange={e => setAutoSaveMode(e.target.value as 'off' | 'afterDelay' | 'onFocusChange')} className="input text-xs py-0.5">
                <option value="off">Off</option>
                <option value="afterDelay">After Delay</option>
                <option value="onFocusChange">On Focus Change</option>
              </select>
            </label>
          </div>

          {/* ── User Snippets ─────────────────────────────────────── */}
          <div className="panel p-3 space-y-2">
            <h3 className="text-sm font-semibold text-green">Snippets</h3>
            <p className="text-xs text-subtext0">Custom snippets appear in autocomplete (type the prefix). Optional language scopes to one Monaco language id.</p>
            {userSnippets.length === 0 && <p className="text-[10px] text-subtext0 italic">No snippets yet.</p>}
            {userSnippets.map(s => (
              <div key={s.id} className="flex items-center gap-2 text-xs bg-surface0/40 rounded px-2 py-1">
                <span className="font-mono text-mauve">{s.prefix}</span>
                <span className="text-subtext0 truncate flex-1">{s.label}{s.language ? ` · ${s.language}` : ''}</span>
                <button onClick={() => removeSnippet(s.id)} className="text-red hover:text-red/70 flex-shrink-0">×</button>
              </div>
            ))}
            <SnippetAdder onAdd={addSnippet} />
          </div>

          {/* ── Language Servers (LSP) ─────────────────────────────── */}
          <div className="panel p-3 space-y-2">
            <h3 className="text-sm font-semibold text-blue">Language Servers (LSP)</h3>
            <p className="text-xs text-subtext0">
              When enabled, the editor spawns real language servers for completion, hover, go-to-definition,
              rename, and diagnostics. Requires the server installed on PATH
              (typescript-language-server, pyright, gopls, rust-analyzer, clangd). Falls back to the built-in
              heuristics when a server isn't available.
            </p>
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-xs text-text">Enable Language Servers</span>
              <input type="checkbox" checked={lspServersEnabled} onChange={e => setLspServersEnabled(e.target.checked)} />
            </label>
          </div>

          {/* ── AI Autocomplete ───────────────────────────────────── */}
          <div className="panel p-3 space-y-3">
            <h3 className="text-sm font-semibold text-mauve">AI Autocomplete</h3>
            <p className="text-xs text-subtext0">
              When enabled, the editor suggests AI-generated completions as you type.
              Requires an active AI provider. Disabled by default to conserve resources.
            </p>
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <span className="text-xs text-text">Enable AI Autocomplete</span>
                {autocompleteEnabled && (
                  <span className="ml-2 text-[10px] text-green font-mono">• active</span>
                )}
              </div>
              <input
                type="checkbox"
                checked={autocompleteEnabled}
                onChange={e => setAutocompleteEnabled(e.target.checked)}
              />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-xs text-text">Enable AI Context Menu Actions</span>
              <input
                type="checkbox"
                checked={aiActionsEnabled}
                onChange={e => setAiActionsEnabled(e.target.checked)}
              />
            </label>
            <label className="flex items-center justify-between cursor-pointer">
              <span className="text-xs text-text">Enable Advanced LSP (Ghost Text)</span>
              <input
                type="checkbox"
                checked={lspCompletionsEnabled}
                onChange={e => setLspCompletionsEnabled(e.target.checked)}
              />
            </label>
          </div>
        </>}

        {activeTab === 'terminal' && (
          <TerminalSettingsPanel />
        )}

        {activeTab === 'accounts' && (
          <AccountsSettingsPanel />
        )}

        {activeTab === 'permissions' && (
          <PermissionsSettingsPanel />
        )}
        {activeTab === 'mcp' && (
          <McpSettingsPanel />
        )}
        {activeTab === 'remote' && (
          <RemoteSshPanel />
        )}

        {activeTab === 'security' && <>
          <div className="panel p-3 space-y-3">
            <h3 className="text-sm font-semibold text-blue">Security Tools</h3>
            <label className="block">
              <span className="text-xs text-subtext0">Ghidra Home (for decompiler)</span>
              <input value={apiKeys.ghidraHome} onChange={e => setApiKeys(k => ({...k, ghidraHome: e.target.value}))}
                placeholder="/opt/ghidra" className="input text-sm w-full mt-1" />
            </label>
            <div className="text-xs text-subtext0 space-y-1 mb-2">
              <p>Optional external tool paths (detected automatically if in $PATH):</p>
              <p className="text-overlay0">{'•'} ROPgadget: pip3 install ropgadget</p>
              <p className="text-overlay0">{'•'} pwntools: pip3 install pwntools</p>
              <p className="text-overlay0">{'•'} nmap: sudo apt install nmap</p>
              <p className="text-overlay0">{'•'} checksec: pip3 install checksec.py</p>
              <p className="text-overlay0">{'•'} sqlmap: pip3 install sqlmap</p>
            </div>
            <div className="border-t border-surface1 -mx-3 px-0 mt-2">
              <ToolDetector />
            </div>
          </div>
        </>}

        {activeTab === 'game' && <>
          <div className="panel p-3">
            <div className="flex items-center gap-3 mb-3">
              <div>
                <p className="text-lg font-bold text-mauve">{'Level ' + level}</p>
                <p className="text-xs text-subtext0">{stats.xp.toLocaleString() + ' XP total'}</p>
              </div>
              <div className="flex-1">
                <div className="w-full h-3 bg-surface0 rounded-full overflow-hidden">
                  <div className="h-full bg-gradient-to-r from-mauve to-pink transition-all duration-500" style={{ width: progress + '%' }} />
                </div>
              </div>
            </div>
            <div className="text-xs text-subtext0 space-y-1">
              <p>{'AI interactions: ' + stats.actionsCount.aiInteractions}</p>
              <p>{'Binaries analyzed: ' + stats.actionsCount.binariesAnalyzed}</p>
              <p>{'Exploits built: ' + stats.actionsCount.exploitsBuilt}</p>
              <p>{'Terminal commands: ' + stats.actionsCount.terminalCommands}</p>
              <p>{'Streak: ' + stats.streak + ' days \u{1F525}'}</p>
            </div>
          </div>
          <div className="panel p-3">
            <h3 className="text-sm font-semibold mb-3">{'Achievements (' + stats.achievements.filter(a=>a.unlocked).length + '/' + stats.achievements.length + ')'}</h3>
            <div className="grid grid-cols-3 gap-2">
              {stats.achievements.map(a => (
                <div key={a.id} className={'panel p-2 text-center transition-opacity ' + (a.unlocked ? '' : 'opacity-40')}>
                  <div className="text-2xl mb-1">{a.icon}</div>
                  <div className="text-xs font-medium text-text">{a.name}</div>
                  <div className="text-xs text-subtext0 leading-tight mt-0.5">{a.description}</div>
                </div>
              ))}
            </div>
          </div>
        </>}

        {activeTab === 'mobile' && (
          <div className="panel p-4 space-y-4 text-sm">
            <div>
              <h2 className="text-base font-bold text-mauve mb-1">Vibe Mobile</h2>
              <p className="text-xs text-subtext0">Connect the Vibe Mobile app to this desktop. Everything is configured here -- no terminal or launch flags needed.</p>
            </div>
            {!mobileCfg ? <p className="text-xs text-subtext0">Loading...</p> : (<>
              <label className="flex items-center justify-between gap-3">
                <span><span className="font-medium text-text">Enable mobile bridge</span><br /><span className="text-xs text-subtext0">Runs the local API the mobile app connects to.</span></span>
                <input type="checkbox" checked={mobileCfg.enabled} disabled={mobileBusy} onChange={(e) => applyMobile({ enabled: e.target.checked })} />
              </label>
              <label className="flex items-center justify-between gap-3">
                <span><span className="font-medium text-text">Expose on local network (LAN)</span><br /><span className="text-xs text-subtext0">Required for your phone to reach it. Off = localhost only.</span></span>
                <input type="checkbox" checked={mobileCfg.exposeLan} disabled={mobileBusy || !mobileCfg.enabled} onChange={(e) => applyMobile({ exposeLan: e.target.checked })} />
              </label>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="font-medium text-text">Access token</span>
                  <button className="btn-secondary text-xs px-2 py-0.5" disabled={mobileBusy} onClick={async () => { const r = await window.electronAPI.mobileGenerateToken(); if (r.success && r.token) applyMobile({ token: r.token }); }}>Generate</button>
                </div>
                <input type="text" readOnly value={mobileCfg.token || '(none -- auto-generated when LAN is enabled)'} onFocus={(e) => e.currentTarget.select()} className="w-full bg-surface0 text-text text-xs font-mono rounded p-2 border border-surface1" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs"><span className="text-subtext0">API port</span><input type="number" value={mobileApiPort} disabled={mobileBusy} onChange={(e) => setMobileApiPort(e.target.value)} onBlur={() => { const p = parseInt(mobileApiPort, 10) || 3101; if (p !== mobileCfg.apiPort) void applyMobile({ apiPort: p }); }} className="w-full bg-surface0 text-text rounded p-1.5 border border-surface1 mt-0.5" /></label>
                <label className="text-xs"><span className="text-subtext0">WS port</span><input type="number" value={mobileWsPort} disabled={mobileBusy} onChange={(e) => setMobileWsPort(e.target.value)} onBlur={() => { const p = parseInt(mobileWsPort, 10) || 3100; if (p !== mobileCfg.wsPort) void applyMobile({ wsPort: p }); }} className="w-full bg-surface0 text-text rounded p-1.5 border border-surface1 mt-0.5" /></label>
              </div>
              <div className="rounded border border-surface1 bg-surface0/40 p-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className={'w-2 h-2 rounded-full ' + (mobileStatus?.running ? 'bg-green' : 'bg-overlay0')} />
                  <span className="text-text">{mobileStatus?.running ? `Running on ${mobileStatus.host}:${mobileStatus.apiPort}` : 'Stopped'}</span>
                </div>
                {mobileCfg.enabled && mobileCfg.exposeLan && mobileLanUrls.length > 0 && (
                  <div className="mt-2">
                    <p className="text-subtext0 mb-1">On your phone (Vibe Mobile {'>'} Connection), enter:</p>
                    {mobileLanUrls.map((u) => <p key={u} className="font-mono text-mauve">{u}</p>)}
                    <p className="text-subtext0 mt-1">...with the access token above.</p>
                  </div>
                )}
                {mobileCfg.enabled && !mobileCfg.exposeLan && <p className="text-subtext0 mt-1">Localhost only -- turn on "Expose on LAN" for your phone to connect.</p>}
              </div>
              <p className="text-xs text-overlay0">Fleet / agent remote-control is planned for v1.2.0.</p>
            </>)}
          </div>
        )}

        {activeTab === 'about' && (
          <div className="panel p-4 text-center space-y-3">
            <div className="flex justify-center"><VibeIcon size={64} glow /></div>
            <h2 className="text-xl font-bold text-mauve">Vibe</h2>
            <p className="text-sm text-subtext0">v{APP_VERSION} {'\u2014'} Local-first AI coding IDE &amp; security workbench</p>
            <div className="text-xs text-subtext0 space-y-1 text-left">
              <p className="font-semibold text-text">Features:</p>
              <p>{'\u2022'} Multi-agent orchestrator (Pi engine) {'\u2014'} persistent memory, tool approval, context compaction</p>
              <p>{'\u2022'} AI providers: Claude, OpenAI, OpenRouter, Ollama, llama.cpp (local-first)</p>
              <p>{'\u2022'} Monaco editor {'\u2014'} AI completions, Ctrl+K edit, real LSP, in-editor git</p>
              <p>{'\u2022'} Binary analysis (Ghidra/objdump) with AI narration</p>
              <p>{'\u2022'} Exploitation toolkit: ROP, format string, shellcode, heap viewer</p>
              <p>{'\u2022'} CTF challenges, Tutor (155 lessons), gamification &amp; skill tree</p>
              <p>{'\u2022'} VibeMux terminal multiplexer; knowledge graph (Graphify); benchmarks</p>
              <p>{'\u2022'} Real PTY terminals (xterm.js); command palette (Ctrl+Shift+P)</p>
              <p>{'\u2022'} Sanitized GitLab{'\u2192'}GitHub publish with a credential-enforced push gate</p>
              <p className="font-semibold text-text pt-1">Recent (v{APP_VERSION}):</p>
              <p>{'\u2022'} Orchestrator sub-agent isolation + remaining-context output cap</p>
              <p>{'\u2022'} Skill Tree category %, Tutor transcript persistence, ArchMentor build surfacing</p>
              <p>{'\u2022'} Titlebar parent-sections + custom theme-fit navbar icons</p>
            </div>
            <p className="text-xs text-overlay0">Built with Electron + React + Monaco + xterm.js</p>
            <button
              onClick={() => { localStorage.removeItem('vibe_walkthrough_v1'); window.location.reload(); }}
              className="btn-secondary text-xs px-3 py-1.5 mt-2"
              title="Replay the first-run walkthrough tour"
            >
              {'\u{1F3AC}'} Replay Walkthrough
            </button>
          </div>
        )}
          </div>

          <div className="p-3 border-t border-surface0 flex-shrink-0">
            <button onClick={saveConfig} disabled={isSaving} className="btn-primary text-sm w-full">
              {isSaving ? '\u23F3 Saving...' : '\u{1F4BE} Save All Settings'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SettingsPanel;
