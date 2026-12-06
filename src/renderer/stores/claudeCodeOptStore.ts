// src/renderer/stores/claudeCodeOptStore.ts
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type OptimizationMode = 'vanilla' | 'passive' | 'hybrid-deep' | 'orchestrated';

export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions';

export interface ClaudeCodeOptConfig {
  mode: OptimizationMode;
  cpevEnabled: boolean;
  cpevClassifyModel: string;
  cpevVerifyModel: string;
  gstackEnabled: boolean;
  /** Only applied when mode === 'hybrid-deep'. */
  deepModeEnabled: boolean;
  ralphMaxIterations: number;
  /** Only applied in orchestrated mode. */
  taskSessionMode: 'independent' | 'chain';
  /** Permission mode — maps to --permission-mode / --dangerously-skip-permissions CLI flags */
  permissionMode: PermissionMode;
  /** Optional display name — passed as --name to the claude CLI */
  sessionName: string;
}

export interface SuggestionChip {
  id: string;
  tool: string;
  reason: string;
  autoFireAt?: number;
  autoFireDelayMs: number;
}

export interface TaskQueueItem {
  id: string;
  text: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  phase?: 'classify' | 'plan' | 'execute' | 'verify';
  attempts: number;
  sessionId: string | null;
}

export interface OrchProgress {
  taskId: string;
  phase: TaskQueueItem['phase'];
  status: TaskQueueItem['status'];
  sessionId?: string;
  message?: string;
}

export const DEFAULT_OPT_CONFIG: ClaudeCodeOptConfig = {
  mode: 'vanilla',
  cpevEnabled: false,
  cpevClassifyModel: 'claude-haiku-4-5-20251001',
  cpevVerifyModel: 'claude-haiku-4-5-20251001',
  gstackEnabled: false,
  deepModeEnabled: false,
  ralphMaxIterations: 3,
  taskSessionMode: 'independent',
  permissionMode: 'auto',
  sessionName: '',
};

interface ClaudeCodeOptState {
  config: ClaudeCodeOptConfig;
  chips: SuggestionChip[];
  taskQueue: TaskQueueItem[];
  orchRunning: boolean;

  setConfig: (patch: Partial<ClaudeCodeOptConfig>) => void;
  setMode: (mode: OptimizationMode) => void;
  addChip: (chip: Omit<SuggestionChip, 'id'>) => void;
  dismissChip: (id: string) => void;
  dismissAllChips: () => void;
  addTask: (text: string) => void;
  removeTask: (id: string) => void;
  updateTask: (id: string, patch: Partial<TaskQueueItem>) => void;
  clearTasks: () => void;
  setOrchRunning: (running: boolean) => void;
  applyOrchProgress: (progress: OrchProgress) => void;
}

export const useClaudeCodeOptStore = create<ClaudeCodeOptState>()(
  persist(
    (set) => ({
      config: { ...DEFAULT_OPT_CONFIG },
      chips: [],
      taskQueue: [],
      orchRunning: false,

      setConfig: (patch) =>
        set((s) => ({ config: { ...s.config, ...patch } })),

      setMode: (mode) =>
        set((s) => ({ config: { ...s.config, mode } })),

      addChip: (chip) =>
        set((s) => ({
          chips: [...s.chips.slice(-4), { ...chip, id: crypto.randomUUID() }],
        })),

      dismissChip: (id) =>
        set((s) => ({ chips: s.chips.filter((c) => c.id !== id) })),

      dismissAllChips: () => set({ chips: [] }),

      addTask: (text) =>
        set((s) => ({
          taskQueue: [
            ...s.taskQueue,
            { id: crypto.randomUUID(), text, status: 'pending', attempts: 0, sessionId: null },
          ],
        })),

      removeTask: (id) =>
        set((s) => ({ taskQueue: s.taskQueue.filter((t) => t.id !== id) })),

      updateTask: (id, patch) =>
        set((s) => ({
          taskQueue: s.taskQueue.map((t) => (t.id === id ? { ...t, ...patch } : t)),
        })),

      clearTasks: () => set({ taskQueue: [] }),

      setOrchRunning: (running) => set({ orchRunning: running }),

      applyOrchProgress: (progress) =>
        set((s) => ({
          taskQueue: s.taskQueue.map((t) =>
            t.id === progress.taskId
              ? {
                  ...t,
                  status: progress.status,
                  phase: progress.phase,
                  sessionId: progress.sessionId ?? t.sessionId,
                }
              : t
          ),
        })),
    }),
    {
      name: 'vibe-cc-opt-config',
      partialize: (s) => ({ config: s.config }),
    }
  )
);
