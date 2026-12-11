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
        set(s => {
          const baseState: AutoResearchState = s.engineState ?? {
            status: 'running',
            config: s.configForm as AutoResearchConfig,
            baselineMetric: p.baselineMetric ?? null,
            bestMetric: p.bestMetric ?? null,
            iteration: p.iteration ?? 0,
            experiments: [],
            startedAt: Date.now(),
            stoppedAt: null,
            lastError: null,
          };
          const nextStatus = p.phase === 'done'
            ? 'stopped'
            : p.phase === 'error'
              ? 'error'
              : 'running';
          return {
            progress: p,
            progressLog: [...s.progressLog.slice(-199), `[${p.phase}] ${p.message}`],
            engineState: {
              ...baseState,
              iteration: p.iteration,
              bestMetric: p.bestMetric,
              baselineMetric: p.baselineMetric,
              status: nextStatus,
              stoppedAt: nextStatus === 'running' ? null : Date.now(),
              lastError: p.phase === 'error' ? p.message : baseState.lastError,
              experiments: p.currentExperiment
                ? [...(baseState.experiments ?? []).filter(e => e.id !== p.currentExperiment!.id), p.currentExperiment]
                : (baseState.experiments ?? []),
            },
          };
        });
      },

      resetSession: () => set({ engineState: null, progress: null, progressLog: [] }),

      start: async () => {
        const { configForm, resetSession } = get();
        resetSession();
        try {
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
          } else {
            const errMsg = result?.error || 'Failed to start AutoResearch';
            set((s) => ({
              engineState: {
                status: 'error',
                config: configForm as AutoResearchConfig,
                baselineMetric: null,
                bestMetric: null,
                iteration: 0,
                experiments: [],
                startedAt: Date.now(),
                stoppedAt: Date.now(),
                lastError: errMsg,
              },
              progressLog: [...s.progressLog.slice(-199), `[error] ${errMsg}`],
            }));
          }
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          set((s) => ({
            engineState: {
              status: 'error',
              config: configForm as AutoResearchConfig,
              baselineMetric: null,
              bestMetric: null,
              iteration: 0,
              experiments: [],
              startedAt: Date.now(),
              stoppedAt: Date.now(),
              lastError: errMsg,
            },
            progressLog: [...s.progressLog.slice(-199), `[error] ${errMsg}`],
          }));
        }
      },

      stop: async () => {
        try {
          const result = await window.electronAPI.autoresearchStop();
          if (result && result.success === false && result.error) {
            set((s) => ({
              progressLog: [...s.progressLog.slice(-199), `[error] ${result.error}`],
            }));
          }
          set((s) => s.engineState ? {
            engineState: { ...s.engineState, status: 'stopped', stoppedAt: Date.now() },
          } : {});
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          set((s) => ({
            progressLog: [...s.progressLog.slice(-199), `[error] ${errMsg}`],
          }));
        }
      },

      loadHistory: async () => {
        try {
          const r = await window.electronAPI.autoresearchHistory();
          return ((r as unknown as { experiments?: Experiment[] })?.experiments) ?? [];
        } catch {
          return [];
        }
      },

      readProgramMd: async (workspacePath) => {
        try {
          const r = await window.electronAPI.autoresearchReadProgramMd(workspacePath);
          return (r?.content as string) ?? '';
        } catch {
          return '';
        }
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
