import { create } from 'zustand';
import type {
  MojoDojoConnectionStatus,
  MojoDojoCalibrationData,
  MojoDojoBenchmarkResultData,
  MojoDojoProfileResultData,
  MojoDojoCompareResultData,
  MojoDojoEvaluateResultData,
  MojoDojoCalibrationStatusType,
  MojoDojoPhaseCalibrationData,
} from '../types/electron';

// ─── State Types ────────────────────────────────────────────────────────────

interface MojoDojoState {
  // Connection
  status: MojoDojoConnectionStatus | null;
  calibrations: Record<string, MojoDojoCalibrationData>;
  isLoading: boolean;
  error: string | null;

  // Calibration status (RC4-3)
  calibrationStatus: MojoDojoCalibrationStatusType;
  lastCalibrationTime: string | null;
  phaseCalibrations: MojoDojoPhaseCalibrationData[];
  isRecalibrating: boolean;

  // Results (last operation)
  lastBenchmark: MojoDojoBenchmarkResultData | null;
  lastProfile: MojoDojoProfileResultData | null;
  lastCompare: MojoDojoCompareResultData | null;
  lastEvaluate: MojoDojoEvaluateResultData | null;
  lastCalibration: MojoDojoCalibrationData | null;

  // Actions
  fetchStatus: () => Promise<void>;
  checkHealth: () => Promise<boolean>;
  runBenchmark: (model: string, suite: string, ollamaUrl?: string) => Promise<MojoDojoBenchmarkResultData | null>;
  runProfile: (model: string, ollamaUrl?: string) => Promise<MojoDojoProfileResultData | null>;
  runCompare: (models: string[], prompt: string, ollamaUrl?: string) => Promise<MojoDojoCompareResultData | null>;
  runEvaluate: (model: string, prompts: Array<{ prompt: string; expectedKeywords?: string[] }>, ollamaUrl?: string) => Promise<MojoDojoEvaluateResultData | null>;
  runCalibrate: (model: string, suite?: string, ollamaUrl?: string) => Promise<MojoDojoCalibrationData | null>;
  recalibrateNow: (model: string, suite?: string, ollamaUrl?: string) => Promise<boolean>;
  fetchCalibrationStatus: () => Promise<void>;
  clearError: () => void;
}

// ─── Store ──────────────────────────────────────────────────────────────────

export const useMojoDojoStore = create<MojoDojoState>()((set) => ({
  // Initial state
  status: null,
  calibrations: {},
  isLoading: false,
  error: null,
  calibrationStatus: 'none' as MojoDojoCalibrationStatusType,
  lastCalibrationTime: null,
  phaseCalibrations: [],
  isRecalibrating: false,
  lastBenchmark: null,
  lastProfile: null,
  lastCompare: null,
  lastEvaluate: null,
  lastCalibration: null,
  // Actions
  fetchStatus: async () => {
    try {
      const result = await window.electronAPI.mojoDojoStatus();
      if (result.success) {
        set({
          status: result.status ?? null,
          calibrations: result.calibrations ?? {},
          calibrationStatus: result.calibrationStatus ?? 'none',
          lastCalibrationTime: result.lastCalibrationTime ?? null,
          phaseCalibrations: result.phaseCalibrations ?? [],
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    }
  },

  checkHealth: async () => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoHealth();
      set({ isLoading: false });
      if (result.success) {
        set((state) => ({
          status: {
            isConnected: true,
            lastChecked: Date.now(),
            baseUrl: (result as { baseUrl?: string }).baseUrl || state.status?.baseUrl || '',
            serverVersion: result.version ?? state.status?.serverVersion ?? '',
            error: '',
          },
        }));
        return true;
      }
      const errMsg = result.error ?? 'Health check failed';
      set((state) => ({
        error: errMsg,
        status: state.status
          ? { ...state.status, isConnected: false, lastChecked: Date.now(), error: errMsg }
          : state.status,
      }));
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set((state) => ({
        isLoading: false,
        error: msg,
        status: state.status
          ? { ...state.status, isConnected: false, lastChecked: Date.now(), error: msg }
          : state.status,
      }));
      return false;
    }
  },

  runBenchmark: async (model, suite, ollamaUrl) => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoBenchmark(model, suite, ollamaUrl);
      set({ isLoading: false });
      if (result.success && result.result) {
        set({ lastBenchmark: result.result });
        return result.result;
      }
      set({ error: result.error ?? 'Benchmark failed' });
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isLoading: false, error: msg });
      return null;
    }
  },

  runProfile: async (model, ollamaUrl) => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoProfile(model, ollamaUrl);
      set({ isLoading: false });
      if (result.success && result.result) {
        set({ lastProfile: result.result });
        return result.result;
      }
      set({ error: result.error ?? 'Profile failed' });
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isLoading: false, error: msg });
      return null;
    }
  },

  runCompare: async (models, prompt, ollamaUrl) => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoCompare(models, prompt, ollamaUrl);
      set({ isLoading: false });
      if (result.success && result.result) {
        set({ lastCompare: result.result });
        return result.result;
      }
      set({ error: result.error ?? 'Compare failed' });
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isLoading: false, error: msg });
      return null;
    }
  },

  runEvaluate: async (model, prompts, ollamaUrl) => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoEvaluate(model, prompts, ollamaUrl);
      set({ isLoading: false });
      if (result.success && result.result) {
        set({ lastEvaluate: result.result });
        return result.result;
      }
      set({ error: result.error ?? 'Evaluate failed' });
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isLoading: false, error: msg });
      return null;
    }
  },

  runCalibrate: async (model, suite, ollamaUrl) => {
    try {
      set({ isLoading: true, error: null });
      const result = await window.electronAPI.mojoDojoCalibrate(model, suite, ollamaUrl);
      set({ isLoading: false });
      if (result.success && result.calibration) {
        set((state) => ({
          lastCalibration: result.calibration ?? null,
          calibrations: {
            ...state.calibrations,
            [model]: result.calibration as MojoDojoCalibrationData,
          },
        }));
        return result.calibration;
      }
      set({ error: result.error ?? 'Calibrate failed' });
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isLoading: false, error: msg });
      return null;
    }
  },

  clearError: () => set({ error: null }),

  recalibrateNow: async (model, suite, ollamaUrl) => {
    try {
      set({ isRecalibrating: true, error: null });
      const result = await window.electronAPI.mojoDojoRecalibrate(model, suite, ollamaUrl);
      set({ isRecalibrating: false });
      if (result.success) {
        set({
          calibrations: result.calibrations ?? {},
          phaseCalibrations: result.phaseCalibrations ?? [],
          calibrationStatus: result.calibrationStatus ?? 'fresh',
          lastCalibrationTime: result.lastCalibrationTime ?? null,
        });
        return true;
      }
      set({ error: result.error ?? 'Recalibration failed' });
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ isRecalibrating: false, error: msg });
      return false;
    }
  },

  fetchCalibrationStatus: async () => {
    try {
      const result = await window.electronAPI.mojoDojoCalibrationStatus();
      if (result.success) {
        set({
          calibrationStatus: result.calibrationStatus,
          lastCalibrationTime: result.lastCalibrationTime,
          phaseCalibrations: result.phaseCalibrations,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    }
  },
}));
