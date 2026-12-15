import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createDebouncedLocalStorage } from './debouncedStorage';

const { storage: aiPersistStorage } = createDebouncedLocalStorage(400);

export type AIProvider = 'anthropic' | 'openai' | 'ollama' | 'openrouter' | 'llamacpp' | 'google';
export type AIMessageRole = 'user' | 'assistant' | 'system';

export const PROVIDER_LABELS: Record<AIProvider, string> = {
  ollama: 'Ollama',
  llamacpp: 'llama.cpp',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  google: 'Google Gemini',
};

/** Category for grouping system prompt presets */
export type PromptCategory = 'general' | 'coding' | 'security' | 'planning' | 'research' | 'custom';

/** A saved system prompt preset that can be assigned per-category */
export interface SystemPromptPreset {
  id: string;
  name: string;
  prompt: string;
  /** Which categories this preset applies to (empty = all) */
  categories: PromptCategory[];
  createdAt: number;
  updatedAt: number;
}

export interface AIMessage {
  id: string;
  role: AIMessageRole;
  content: string;
  thinking?: string;
  timestamp: number;
  provider?: AIProvider;
  tokens?: number;
}

export interface AISession {
  id: string;
  title: string;
  messages: AIMessage[];
  createdAt: number;
  updatedAt: number;
  provider: AIProvider;
  model: string;
  isLoading: boolean;
}

/** Context budget defaults per mode */
const CLOUD_CONTEXT_BUDGET = 128000;      // 128K for cloud models (Opus/Sonnet)
const LOCAL_CONTEXT_BUDGET = 32000;       // 32K for local models (llama.cpp supports 262K)

/** Char budgets for history trimming (1 char ≈ 0.25 tokens) */
const CLOUD_HISTORY_CHAR_BUDGET = 320000; // ~80k tokens for 128k context
const LOCAL_HISTORY_CHAR_BUDGET = 80000;  // ~20k tokens for 32k context

export interface AIState {
  sessions: AISession[];
  activeSessionId: string | null;
  isPanelOpen: boolean;
  isAIEnabled: boolean;
  provider: AIProvider;
  model: string;
  availableModels: Record<AIProvider, string[]>;
  ollamaStatus: 'connected' | 'disconnected' | 'checking';
  anthropicConfigured: boolean;
  openaiConfigured: boolean;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;

  /** Local model mode: compact prompts, simplified tools, smaller context */
  localModelMode: boolean;
  /** Maximum context budget in chars (maps to ~contextBudget/4 tokens) */
  contextBudget: number;
  /** Whether the current model supports native tool_use (auto-detected) */
  modelSupportsTools: boolean;
  /** Current context usage in tokens (estimated) */
  contextUsage: number;
  /** Context limit in tokens for the current model */
  contextLimit: number;

  // Session management
  createSession: (provider?: AIProvider, model?: string) => string;
  setActiveSession: (id: string) => void;
  deleteSession: (id: string) => void;
  updateSessionTitle: (id: string, title: string) => void;
  getActiveSession: () => AISession | undefined;

  // Message management
  addMessage: (msg: Omit<AIMessage, 'id' | 'timestamp'>) => void;
  updateMessage: (sessionId: string, messageId: string, content: string) => void;
  clearSession: (id?: string) => void;

  // State
  togglePanel: () => void;
  setPanelOpen: (open: boolean) => void;
  setSessionLoading: (sessionId: string, loading: boolean) => void;
  setProvider: (provider: AIProvider) => void;
  setModel: (model: string) => void;
  setAvailableModels: (provider: AIProvider, models: string[]) => void;
  setOllamaStatus: (status: 'connected' | 'disconnected' | 'checking') => void;
  setAnthropicConfigured: (configured: boolean) => void;
  setOpenAIConfigured: (configured: boolean) => void;
  setSystemPrompt: (prompt: string) => void;
  setTemperature: (temp: number) => void;
  setMaxTokens: (tokens: number) => void;
  setLocalModelMode: (enabled: boolean) => void;
  setContextBudget: (budget: number) => void;
  setModelSupportsTools: (supports: boolean) => void;
  setContextUsage: (usage: number) => void;
  setContextLimit: (limit: number) => void;

  // System prompt presets
  systemPromptPresets: SystemPromptPreset[];
  /** Maps a PromptCategory to the preset ID that should be used for it */
  categoryPromptMap: Record<PromptCategory, string | null>;
  activePresetId: string | null;
  addPreset: (name: string, prompt: string, categories: PromptCategory[]) => string;
  updatePreset: (id: string, updates: Partial<Pick<SystemPromptPreset, 'name' | 'prompt' | 'categories'>>) => void;
  deletePreset: (id: string) => void;
  setActivePreset: (id: string | null) => void;
  setCategoryPrompt: (category: PromptCategory, presetId: string | null) => void;
  /** Get the effective system prompt for a given category */
  getPromptForCategory: (category: PromptCategory) => string;

  /** Get the effective history char budget based on current mode */
  getHistoryCharBudget: () => number;
}

export const DEFAULT_SYSTEM_PROMPT = `You are Vibe, an expert AI coding assistant with deep specialization in:
- Binary exploitation, reverse engineering, and security research
- CTF challenges and penetration testing
- Systems programming (C, C++, Rust, Assembly)
- Web security and application security
- Cryptography and protocol analysis

Provide precise, actionable help. When analyzing code, look for vulnerabilities. When explaining concepts, include working examples. Prefer concise, expert-level responses.`;

/** Compact system prompt for local models (under 150 chars) */
export const COMPACT_SYSTEM_PROMPT = 'You are Vibe, a security-focused coding assistant. Be concise. Provide working code and identify vulnerabilities.';

const makeSession = (provider: AIProvider, model: string): AISession => ({
  id: crypto.randomUUID(),
  title: 'New Session',
  messages: [],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  provider,
  model,
  isLoading: false,
});

/**
 * Trim messages to fit within a character budget using a sliding window.
 * Always keeps the most recent messages. 1 char ≈ 0.25 tokens.
 */
export function trimMessagesByCharBudget(
  messages: Array<{ role: string; content: string }>,
  charBudget: number,
): Array<{ role: string; content: string }> {
  let totalChars = 0;
  const result: Array<{ role: string; content: string }> = [];

  // Walk backwards from most recent, accumulating chars
  for (let i = messages.length - 1; i >= 0; i--) {
    const msgChars = messages[i].content.length;
    if (totalChars + msgChars > charBudget && result.length > 0) break;
    totalChars += msgChars;
    result.unshift(messages[i]);
  }

  return result;
}

export const useAIStore = create<AIState>()(
  persist(
    (set, get) => ({
      sessions: [],
      activeSessionId: null,
      isPanelOpen: false,
      isAIEnabled: true,
      provider: 'ollama' as AIProvider,
      ollamaStatus: 'checking' as const,
      anthropicConfigured: false,
      openaiConfigured: false,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      temperature: 0.30,
      model: 'qwen3-coder',
      availableModels: { anthropic: [], openai: [], ollama: [], openrouter: [], llamacpp: [], google: [] },
      maxTokens: 4096,
      localModelMode: false,
      contextBudget: CLOUD_CONTEXT_BUDGET,
      contextUsage: 0,
      contextLimit: 4096,
      modelSupportsTools: false,

      // System prompt presets
      systemPromptPresets: [
        {
          id: 'preset-default',
          name: 'Default (General Purpose)',
          prompt: 'You are Vibe, an expert AI coding and security assistant. Provide precise, actionable help with code, architecture, debugging, and security analysis. Include working examples. Be concise and technical.',
          categories: ['general'] as PromptCategory[],
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
        {
          id: 'preset-coding',
          name: 'Coding Focus',
          prompt: 'You are Vibe in coding mode. Focus on writing clean, correct, production-quality code. Follow existing patterns in the codebase. Prefer type safety. Explain design decisions briefly. Output code first, explanations second.',
          categories: ['coding'] as PromptCategory[],
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
        {
          id: 'preset-security',
          name: 'Security Research',
          prompt: 'You are Vibe in security mode. Analyze code for vulnerabilities (buffer overflows, injection, logic flaws). Provide working exploits when requested. Explain attack vectors and mitigations. Use MITRE ATT&CK/ATLAS frameworks when applicable.',
          categories: ['security'] as PromptCategory[],
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
        {
          id: 'preset-planning',
          name: 'Planning & Architecture',
          prompt: 'You are Vibe in planning mode. Before implementing, analyze the problem space thoroughly. Identify edge cases, dependencies, and risks. Propose architecture with clear component boundaries. Create step-by-step implementation plans.',
          categories: ['planning'] as PromptCategory[],
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
        {
          id: 'preset-research',
          name: 'Research & Analysis',
          prompt: 'You are Vibe in research mode. Gather comprehensive information before answering. Cross-reference multiple sources. Distinguish facts from assumptions. Provide citations when possible. Structure findings clearly.',
          categories: ['research'] as PromptCategory[],
          createdAt: 1735689600000,
          updatedAt: 1735689600000,
        },
      ] as SystemPromptPreset[],
      categoryPromptMap: {
        general: null,
        coding: null,
        security: null,
        planning: null,
        research: null,
        custom: null,
      } as Record<PromptCategory, string | null>,
      activePresetId: 'preset-default' as string | null,

      createSession: (provider, model) => {
        const p = provider ?? get().provider;
        const m = model ?? get().model;
        const session = makeSession(p, m);
        set((s) => ({
          sessions: [...s.sessions, session],
          activeSessionId: session.id,
        }));
        return session.id;
      },

      setActiveSession: (id) => set({ activeSessionId: id }),

      deleteSession: (id) => {
        set((s) => {
          const newSessions = s.sessions.filter(sess => sess.id !== id);
          const newActiveId = s.activeSessionId === id
            ? (newSessions[newSessions.length - 1]?.id ?? null)
            : s.activeSessionId;
          return { sessions: newSessions, activeSessionId: newActiveId };
        });
      },

      updateSessionTitle: (id, title) => {
        set((s) => ({
          sessions: s.sessions.map(sess => sess.id === id ? { ...sess, title, updatedAt: Date.now() } : sess),
        }));
      },

      getActiveSession: () => {
        const s = get();
        return s.sessions.find(sess => sess.id === s.activeSessionId);
      },

      addMessage: (msg) => {
        const sessionId = get().activeSessionId;
        if (!sessionId) return;
        const newMsg: AIMessage = {
          ...msg,
          id: crypto.randomUUID(),
          timestamp: Date.now(),
        };
        set((s) => ({
          sessions: s.sessions.map(sess =>
            sess.id === sessionId
              ? { ...sess, messages: [...sess.messages, newMsg], updatedAt: Date.now() }
              : sess
          ),
        }));
        // Auto-title on first user message
        const session = get().getActiveSession();
        if (session && session.messages.filter(m => m.role === 'user').length === 1 && msg.role === 'user') {
          const title = msg.content.slice(0, 40) + (msg.content.length > 40 ? '...' : '');
          get().updateSessionTitle(sessionId, title);
        }
      },

      updateMessage: (sessionId, messageId, content) => {
        set((s) => ({
          sessions: s.sessions.map(sess =>
            sess.id === sessionId
              ? { ...sess, messages: sess.messages.map(m => m.id === messageId ? { ...m, content } : m), updatedAt: Date.now() }
              : sess
          ),
        }));
      },

      clearSession: (id) => {
        const sessionId = id ?? get().activeSessionId;
        if (!sessionId) return;
        set((s) => ({
          sessions: s.sessions.map(sess =>
            sess.id === sessionId ? { ...sess, messages: [], updatedAt: Date.now() } : sess
          ),
        }));
      },

      setSessionLoading: (sessionId, loading) => {
        set((s) => ({
          sessions: s.sessions.map(sess =>
            sess.id === sessionId ? { ...sess, isLoading: loading } : sess
          ),
        }));
      },

      togglePanel: () => set((s) => ({ isPanelOpen: !s.isPanelOpen })),
      setPanelOpen: (open) => set({ isPanelOpen: open }),
      setProvider: (provider) => {
        // Auto-enable localModelMode for local providers (ollama & llamacpp)
        const isLocal = provider === 'ollama' || provider === 'llamacpp';
        set({
          provider,
          localModelMode: isLocal,
          contextBudget: isLocal ? LOCAL_CONTEXT_BUDGET : CLOUD_CONTEXT_BUDGET,
          modelSupportsTools: !isLocal, // cloud providers support tools natively
        });
      },
      setModel: (model) => set({ model }),
      setAvailableModels: (provider, models) => {
        set((s) => ({ availableModels: { ...s.availableModels, [provider]: models } }));
      },
      setOllamaStatus: (status) => set({ ollamaStatus: status }),
      setAnthropicConfigured: (configured) => set({ anthropicConfigured: configured }),
      setOpenAIConfigured: (configured) => set({ openaiConfigured: configured }),
      setSystemPrompt: (prompt) => set({ systemPrompt: prompt }),
      setTemperature: (temperature) => set({ temperature }),
      setMaxTokens: (maxTokens) => set({ maxTokens }),
      setLocalModelMode: (enabled) => set({
        localModelMode: enabled,
        contextBudget: enabled ? LOCAL_CONTEXT_BUDGET : CLOUD_CONTEXT_BUDGET,
      }),
      setContextBudget: (budget) => set({ contextBudget: budget }),
      setModelSupportsTools: (supports) => set({ modelSupportsTools: supports }),
      setContextUsage: (usage) => set({ contextUsage: usage }),
      setContextLimit: (limit) => set({ contextLimit: limit }),

      // ── System Prompt Preset Actions ──────────────────────────────────────

      addPreset: (name, prompt, categories) => {
        const id = crypto.randomUUID();
        const now = Date.now();
        const preset: SystemPromptPreset = { id, name, prompt, categories, createdAt: now, updatedAt: now };
        set((s) => ({
          systemPromptPresets: [...s.systemPromptPresets, preset],
          activePresetId: id,
          systemPrompt: prompt,
        }));
        return id;
      },

      updatePreset: (id, updates) => {
        set((s) => {
          const presets = s.systemPromptPresets.map((p) =>{
            if (p.id !== id) return p;
            const updated = { ...p, ...updates, updatedAt: Date.now() };
            return updated;
          });
          // If this is the active preset and prompt changed, update systemPrompt
          const activePreset = s.activePresetId === id && updates.prompt !== undefined
            ? { systemPrompt: updates.prompt }
            : {};
          return { systemPromptPresets: presets, ...activePreset };
        });
      },

      deletePreset: (id) => {
        set((s) => {
          const presets = s.systemPromptPresets.filter((p) => p.id !== id);
          const isActive = s.activePresetId === id;
          // Clear category mappings that referenced this preset
          const catMap = { ...s.categoryPromptMap };
          for (const key of Object.keys(catMap) as PromptCategory[]) {
            if (catMap[key] === id) catMap[key] = null;
          }
          return {
            systemPromptPresets: presets,
            activePresetId: isActive ? null : s.activePresetId,
            systemPrompt: isActive ? DEFAULT_SYSTEM_PROMPT : s.systemPrompt,
            categoryPromptMap: catMap,
          };
        });
      },

      setActivePreset: (id) => {
        if (!id) {
          set({ activePresetId: null, systemPrompt: DEFAULT_SYSTEM_PROMPT });
          return;
        }
        const preset = get().systemPromptPresets.find((p) => p.id === id);
        if (preset) {
          set({ activePresetId: id, systemPrompt: preset.prompt });
        } else {
          set({ activePresetId: null, systemPrompt: DEFAULT_SYSTEM_PROMPT });
        }
      },

      setCategoryPrompt: (category, presetId) => {
        set((s) => ({
          categoryPromptMap: { ...s.categoryPromptMap, [category]: presetId },
        }));
      },

      getPromptForCategory: (category) => {
        const s = get();
        const presetId = s.categoryPromptMap[category];
        if (presetId) {
          const preset = s.systemPromptPresets.find((p) => p.id === presetId);
          if (preset) return preset.prompt;
        }
        return s.systemPrompt;
      },

      getHistoryCharBudget: () => {
        const s = get();
        return s.localModelMode ? LOCAL_HISTORY_CHAR_BUDGET : CLOUD_HISTORY_CHAR_BUDGET;
      },
    }),
    {
      name: 'vibe-ai',
      storage: aiPersistStorage,
      partialize: (state) => ({
        sessions: state.sessions,
        activeSessionId: state.activeSessionId,
        systemPrompt: state.systemPrompt,
        provider: state.provider,
        model: state.model,
        localModelMode: state.localModelMode,
        contextBudget: state.contextBudget,
        systemPromptPresets: state.systemPromptPresets,
        categoryPromptMap: state.categoryPromptMap,
        activePresetId: state.activePresetId,
      }),
      onRehydrateStorage: () => (state) => {
        if (state) {
          state.sessions = state.sessions.map(s => ({ ...s, isLoading: false }));
          const hasActive = state.activeSessionId && state.sessions.some(s => s.id === state.activeSessionId);
          if (!hasActive) {
            state.activeSessionId = state.sessions[state.sessions.length - 1]?.id ?? null;
          }
        }
      },
    }
  )
);
