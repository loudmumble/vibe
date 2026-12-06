import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  AutoResearchConfig,
  AutoResearchProgress,
  AutoResearchState,
  Experiment,
} from '../../main/orchestrator/autoresearch-types';

export const DEFAULT_CONFIG: Omit<AutoResearchConfig, 'workspacePath' | 'programMd'> = {
  targetFiles: ['train.py'],
  evalCommand: 'python train.py',
  metricName: 'val_bpb',
  metricDirection: 'lower',
  maxIterations: 0,
  timeLimitPerEvalMs: 5 * 60 * 1000,
  agentId: 'build',
};

interface AutoResearchStore {
  // Persisted config form state
  configForm: Partial<AutoResearchConfig>;
  setConfigForm: (partial: Partial<AutoResearchConfig>) => void;

  // Live state from engine (not persisted)
  engineState: AutoResearchState | null;
  progress: AutoResearchProgress | null;
  progressLog: string[];

  setEngineState: (s: AutoResearchState) => void;
  handleProgress: (p: AutoResearchProgress) => void;
  resetSession: () => void;

  // Actions
  start: () => Promise<void>;
  stop: () => Promise<void>;
  loadHistory: () => Promise<Experiment[]>;
  readProgramMd: (workspacePath: string) => Promise<string>;
  writeProgramMd: (workspacePath: string, content: string) => Promise<void>;
}

export const useAutoResearchStore = create<AutoResearchStore>()(
  persist(
    (set, get) => ({
      configForm: { ...DEFAULT_CONFIG },
      setConfigForm: (partial) =>
        set(s => ({ configForm: { ...s.configForm, ...partial } })),

      engineState: null,
      progress: null,
      progressLog: [],

      setEngineState: (s) => set({ engineState: s }),

      handleProgress: (p) => {
        set(s => ({
          progress: p,
          progressLog: [...s.progressLog.slice(-199), `[${p.phase}] ${p.message}`],
          engineState: s.engineState
            ? {
                ...s.engineState,
                iteration: p.iteration,
                bestMetric: p.bestMetric,
                baselineMetric: p.baselineMetric,
                status: p.phase === 'done' || p.phase === 'error'
                  ? (p.phase === 'error' ? 'error' : 'stopped')
                  : 'running',
                experiments: p.currentExperiment
                  ? [...(s.engineState?.experiments ?? []).filter(e => e.id !== p.currentExperiment!.id), p.currentExperiment]
                  : (s.engineState?.experiments ?? []),
              }
            : null,
        }));
      },

      resetSession: () => set({ engineState: null, progress: null, progressLog: [] }),

      start: async () => {
        const { configForm, resetSession } = get();
        resetSession();
        const result = await window.electronAPI.autoresearchStart(configForm as Record<string, unknown>);
        if (result?.success) {
          set({
            engineState: {
              status: 'running',
              config: configForm as AutoResearchConfig,
              baselineMetric: null,
              bestMetric: null,
              iteration: 0,
              experiments: [],
              startedAt: Date.now(),
              stoppedAt: null,
              lastError: null,
            },
          });
        }
      },

      stop: async () => {
        await window.electronAPI.autoresearchStop();
      },

      loadHistory: async () => {
        const r = await window.electronAPI.autoresearchHistory();
        return ((r as unknown as { experiments?: Experiment[] })?.experiments) ?? [];
      },

      readProgramMd: async (workspacePath) => {
        const r = await window.electronAPI.autoresearchReadProgramMd(workspacePath);
        return (r?.content as string) ?? '';
      },

      writeProgramMd: async (workspacePath, content) => {
        await window.electronAPI.autoresearchWriteProgramMd(workspacePath, content);
      },
    }),
    {
      name: 'autoresearch-config',
      partialize: (s) => ({ configForm: s.configForm }),
    },
  ),
);
