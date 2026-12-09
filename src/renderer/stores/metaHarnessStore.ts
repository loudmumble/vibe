import { logger } from '../utils/logger';
const log = logger.child('MetaHarnessStore');
import { create } from 'zustand';

// ─── Types ──────────────────────────────────────────────────────────────────

type MetaHarnessRunStatus = 'configuring' | 'running' | 'converged' | 'completed' | 'cancelled' | 'error';
type MetaHarnessPhase = 'initializing' | 'evaluating_baseline' | 'proposing' | 'generating' | 'evaluating_candidates' | 'selecting' | 'converged' | 'idle';
type AgentId = string;

interface MetaHarnessProgress {
  runId: string;
  status: MetaHarnessRunStatus;
  currentIteration: number;
  maxIterations: number;
  phase: MetaHarnessPhase;
  currentVariant?: string;
  currentTask?: string;
  completedEvals: number;
  totalEvals: number;
  bestScore: number;
  scoreHistory: number[];
}

interface MetaHarnessRun {
  id: string;
  agentId: AgentId;
  status: MetaHarnessRunStatus;
  startedAt: string;
  completedAt?: string;
  config: Record<string, unknown>;
  iterations: Record<string, unknown>[];
  currentIteration: number;
  bestVariantId: string;
  bestScore: number;
  scoreHistory: number[];
  convergenceReason?: string;
  error?: string;
}

interface HarnessVariant {
  id: string;
  parentId: string | null;
  agentId: AgentId;
  generation: number;
  systemPrompt: string;
  temperature: number;
  topP: number;
  maxIterations: number;
  thinkingBudget: number;
  maxTokens: number;
  tools: string[];
  mutations: Record<string, unknown>[];
  mutationRationale: string;
}

interface VariantDiff {
  promptChanged: boolean;
  temperatureChanged: boolean;
  toolsAdded: string[];
  toolsRemoved: string[];
  mutations: Record<string, unknown>[];
  rationale: string;
  variantA: HarnessVariant;
  variantB: HarnessVariant;
}

// ─── State Interface ────────────────────────────────────────────────────────

interface MetaHarnessState {
  // State
  isRunning: boolean;
  progress: MetaHarnessProgress | null;
  activeRun: MetaHarnessRun | null;
  history: MetaHarnessRun[];
  selectedRunId: string | null;
  selectedVariants: HarnessVariant[];
  variantDiff: VariantDiff | null;
  error: string | null;

  // Config form state
  targetAgentId: AgentId;
  maxIterations: number;
  candidatesPerIteration: number;
  convergenceEpsilon: number;
  convergencePatience: number;
  evaluationTimeoutMs: number;

  // Actions
  startRun: () => Promise<void>;
  abortRun: () => Promise<void>;
  resetMetaHarness: () => Promise<void>;
  loadHistory: () => Promise<void>;
  loadRun: (runId: string) => Promise<void>;
  deleteRun: (runId: string) => Promise<void>;
  loadVariants: (runId: string) => Promise<void>;
  loadDiff: (variantAId: string, variantBId: string) => Promise<void>;
  applyVariant: (variantId: string, runId: string) => Promise<void>;
  revertVariant: (agentId: string) => Promise<void>;
  handleProgress: (progress: MetaHarnessProgress) => void;
  setTargetAgent: (agentId: AgentId) => void;
  setMaxIterations: (n: number) => void;
  setCandidatesPerIteration: (n: number) => void;
  setConvergenceEpsilon: (n: number) => void;
  setConvergencePatience: (n: number) => void;
  setEvaluationTimeout: (n: number) => void;
  setSelectedRunId: (id: string | null) => void;
  clearError: () => void;
}

// ─── Initial State ──────────────────────────────────────────────────────────

const initialState = {
  isRunning: false,
  progress: null as MetaHarnessProgress | null,
  activeRun: null as MetaHarnessRun | null,
  history: [] as MetaHarnessRun[],
  selectedRunId: null as string | null,
  selectedVariants: [] as HarnessVariant[],
  variantDiff: null as VariantDiff | null,
  error: null as string | null,

  // Config form defaults
  targetAgentId: 'build' as AgentId,
  maxIterations: 20,
  candidatesPerIteration: 3,
  convergenceEpsilon: 0.02,
  convergencePatience: 3,
  evaluationTimeoutMs: 120000,
};

// ─── Store ──────────────────────────────────────────────────────────────────

export const useMetaHarnessStore = create<MetaHarnessState>()((set, get) => ({
  ...initialState,

  // ── Run Actions ─────────────────────────────────────────────────────────

  startRun: async () => {
    try {
      const { targetAgentId, maxIterations, candidatesPerIteration, convergenceEpsilon, convergencePatience, evaluationTimeoutMs } = get();
      const result = await window.electronAPI.metaHarnessStart({
        targetAgentId,
        maxIterations,
        candidatesPerIteration,
        convergenceEpsilon,
        convergencePatience,
        evaluationTimeoutMs,
        taskSuiteId: 'builtin',
      });
      if (result.success) {
        const runId = (result as { runId?: string }).runId;
        set({
          isRunning: true,
          progress: null,
          error: null,
          activeRun: runId
            ? {
                id: runId,
                agentId: targetAgentId,
                status: 'running',
                startedAt: new Date().toISOString(),
                config: {
                  targetAgentId,
                  maxIterations,
                  candidatesPerIteration,
                  convergenceEpsilon,
                  convergencePatience,
                  evaluationTimeoutMs,
                },
                iterations: [],
                currentIteration: 0,
                bestVariantId: '',
                bestScore: 0,
                scoreHistory: [],
              }
            : null,
        });
      } else {
        set({ error: result.error ?? 'Failed to start meta-harness run' });
      }
    } catch (err: unknown) {
      log.error('Failed to start meta-harness run:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  abortRun: async () => {
    try {
      await window.electronAPI.metaHarnessAbort();
      set({ isRunning: false });
    } catch (err: unknown) {
      log.error('Failed to abort meta-harness run:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  // ── History & Run Loading ───────────────────────────────────────────────

  resetMetaHarness: async () => {
    try {
      const result = await window.electronAPI.metaHarnessReset();
      if (result.success) {
        set({
          isRunning: false,
          progress: null,
          activeRun: null,
          history: [],
          selectedRunId: null,
          selectedVariants: [],
          variantDiff: null,
          error: null,
        });
      } else {
        set({ error: result.error ?? 'Failed to reset' });
      }
    } catch (err: unknown) {
      log.error('Failed to reset meta-harness:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  loadHistory: async () => {
    try {
      const result = await window.electronAPI.metaHarnessHistory();
      if (result.success) {
        set({ history: (result.runs as unknown as MetaHarnessRun[]) ?? [] });
      }
    } catch (err: unknown) {
      log.error('Failed to load meta-harness history:', err);
    }
  },

  loadRun: async (runId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessRun(runId);
      if (result.success) {
        set({ activeRun: (result.run as MetaHarnessRun | undefined) ?? null });
      }
    } catch (err: unknown) {
      log.error('Failed to load meta-harness run:', err);
    }
  },

  deleteRun: async (runId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessDelete(runId);
      if (result.success) {
        set({ history: get().history.filter((r) => r.id !== runId) });
        if (get().selectedRunId === runId) {
          set({ selectedRunId: null, activeRun: null, selectedVariants: [], variantDiff: null });
        }
      }
    } catch (err: unknown) {
      log.error('Failed to delete meta-harness run:', err);
    }
  },

  // ── Variant Actions ─────────────────────────────────────────────────────

  loadVariants: async (runId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessVariants(runId);
      if (result.success) {
        set({ selectedVariants: (result.variants as unknown as HarnessVariant[]) ?? [] });
      }
    } catch (err: unknown) {
      log.error('Failed to load meta-harness variants:', err);
    }
  },

  loadDiff: async (variantAId: string, variantBId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessDiff(variantAId, variantBId);
      if (result.success) {
        set({ variantDiff: (result.diff as VariantDiff | undefined) ?? null });
      }
    } catch (err: unknown) {
      log.error('Failed to load meta-harness diff:', err);
    }
  },

  applyVariant: async (variantId: string, runId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessApply(variantId, runId);
      if (!result.success) {
        set({ error: result.error ?? 'Failed to apply variant' });
      }
    } catch (err: unknown) {
      log.error('Failed to apply meta-harness variant:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  revertVariant: async (agentId: string) => {
    try {
      const result = await window.electronAPI.metaHarnessRevert(agentId);
      if (!result.success) {
        set({ error: result.error ?? 'Failed to revert variant' });
      }
    } catch (err: unknown) {
      log.error('Failed to revert meta-harness variant:', err);
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  // ── Progress Handler ────────────────────────────────────────────────────

  handleProgress: (progress: MetaHarnessProgress) => {
    const terminal = progress.status === 'completed' || progress.status === 'converged' || progress.status === 'cancelled' || progress.status === 'error';
    set({ progress });

    if (terminal) {
      set({ isRunning: false });
      // Reload history to pick up the finished run
      void get().loadHistory();
    } else {
      set({ isRunning: true });
    }

    // Keep activeRun in sync — create a live record if startRun did not receive runId upfront
    const active = get().activeRun;
    if (active && active.id === progress.runId) {
      set({
        activeRun: {
          ...active,
          status: progress.status,
          currentIteration: progress.currentIteration,
          bestScore: progress.bestScore,
          scoreHistory: progress.scoreHistory,
          completedAt: terminal ? new Date().toISOString() : active.completedAt,
        },
      });
    } else if (!active && progress.runId) {
      set({
        activeRun: {
          id: progress.runId,
          agentId: get().targetAgentId,
          status: progress.status,
          startedAt: new Date().toISOString(),
          completedAt: terminal ? new Date().toISOString() : undefined,
          config: {},
          iterations: [],
          currentIteration: progress.currentIteration,
          bestVariantId: progress.currentVariant ?? '',
          bestScore: progress.bestScore,
          scoreHistory: progress.scoreHistory,
        },
      });
    }
  },

  // ── Config Setters ──────────────────────────────────────────────────────

  setTargetAgent: (agentId: AgentId) => set({ targetAgentId: agentId }),
  setMaxIterations: (n: number) => set({ maxIterations: n }),
  setCandidatesPerIteration: (n: number) => set({ candidatesPerIteration: n }),
  setConvergenceEpsilon: (n: number) => set({ convergenceEpsilon: n }),
  setConvergencePatience: (n: number) => set({ convergencePatience: n }),
  setEvaluationTimeout: (n: number) => set({ evaluationTimeoutMs: n }),
  setSelectedRunId: (id: string | null) => set({ selectedRunId: id }),
  clearError: () => set({ error: null }),
}));
