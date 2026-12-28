/**
 * Parallel Session Slots IPC Handlers.
 *
 * Registers `sessions:*` channels on Electron's `ipcMain` for multi-slot
 * parallel agent execution backed by `SessionSlotManager` and the
 * `LocalInferenceScheduler` GPU permit queue.
 */

import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow, IpcMain } from 'electron';
import log from 'electron-log';
import type { AgentId } from '../types';
import type { ToolRegistry } from '../tool-registry';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';
import type { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import type { MemoryStore } from '../memory-store';
import { SessionManager } from '../session-manager';
import { PiAgentLoop } from '../pi/pi-agent-loop';
import { LegacyAgentLoop } from '../pi/legacy-agent-loop';
import { MythosAgentLoop } from '../mythos/mythos-agent-loop';
import { localInferenceScheduler } from '../local-inference-scheduler';
import { permissionStore } from '../permission-store';
import {
  sessionSlotManager,
  type CreateSlotOptions,
  type SessionSlotEvent,
} from '../session-slot-manager';
import { backgroundActivityRegistry } from '../background-activity';
import { expandSlashCommand } from '../slash-expander';

let builtinSlotWorkflowRegistry: PromptTemplateRegistry | null = null;

/**
 * Expand only workspace-independent built-in `/plan` in parallel slots.
 * Parallel slots run in independently chosen workspaces without foreground
 * `/land` authorization or `/icm.run` stage gating, so they must not consult
 * the foreground workspace's template/skill registries or dispatch gated workflows.
 */
export function expandSlotPlanCommand(prompt: string): { expanded: string; enforcePlanMode: boolean } {
  if (!builtinSlotWorkflowRegistry) {
    builtinSlotWorkflowRegistry = new PromptTemplateRegistry();
    builtinSlotWorkflowRegistry.loadWorkflowTemplates();
  }
  const slashResult = expandSlashCommand(prompt, builtinSlotWorkflowRegistry, null);
  if (slashResult.matched && slashResult.enforcePlanMode) {
    return { expanded: slashResult.expanded, enforcePlanMode: true };
  }
  return { expanded: prompt, enforcePlanMode: false };
}

export interface ParallelSessionsIpcDeps {
  ipcMain: IpcMain;
  getWindow: () => BrowserWindow | null;
  getToolRegistry: () => ToolRegistry | null;
  getModelManager: () => ModelManager | null;
  getProviderRegistry: () => ProviderRegistry | null;
  getSkillRegistry: () => SkillRegistry | null;
  getTemplateRegistry: () => PromptTemplateRegistry | null;
  getMemoryStore: () => MemoryStore | null;
  getDefaultCwd: () => string;
  getAutoApprove: () => boolean;
}

export interface PromptSlotOptions {
  agentId?: string;
  planMode?: boolean;
  autoAudit?: boolean;
}

export function registerParallelSessionsIpc(deps: ParallelSessionsIpcDeps): void {
  const {
    ipcMain,
    getWindow,
    getToolRegistry,
    getModelManager,
    getProviderRegistry,
    getSkillRegistry,
    getTemplateRegistry,
    getMemoryStore,
    getDefaultCwd,
    getAutoApprove,
  } = deps;

  /** Per-slot isolated SessionManager instances, cleaned up on `sessions:close-slot`. */
  const slotSessions = new Map<string, SessionManager>();

  const forwardSlotEvent = (slotId: string, ev: SessionSlotEvent): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('orchestrator:slot-stream', { slotId, ...ev });
    }
  };

  ipcMain.handle('sessions:list-slots', async () => {
    try {
      return {
        success: true,
        slots: sessionSlotManager.listSlots(),
        gpu: localInferenceScheduler.getStatus(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle(
    'sessions:create-slot',
    async (_event, opts?: Partial<CreateSlotOptions>) => {
      try {
        const cwd =
          typeof opts?.cwd === 'string' && opts.cwd.trim().length > 0
            ? opts.cwd.trim()
            : getDefaultCwd();
        const slot = await sessionSlotManager.createSlot({
          ...opts,
          cwd,
          agentId: opts?.agentId || 'sisyphus',
          engine: opts?.engine || 'pi',
        });
        return {
          success: true,
          slot,
          slots: sessionSlotManager.listSlots(),
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn('[sessions:create-slot] Failed:', msg);
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle(
    'sessions:prompt-slot',
    async (
      _event,
      slotId: string,
      prompt: string,
      options?: PromptSlotOptions,
    ) => {
      const window = getWindow();
      const toolRegistry = getToolRegistry();
      const modelManager = getModelManager();
      const providerRegistry = getProviderRegistry();
      const skillRegistry = getSkillRegistry();
      const templateRegistry = getTemplateRegistry();

      if (
        !window ||
        !toolRegistry ||
        !modelManager ||
        !providerRegistry ||
        !skillRegistry ||
        !templateRegistry
      ) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      if (typeof slotId !== 'string' || slotId.trim().length === 0) {
        return { success: false, error: 'Invalid slotId' };
      }
      if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        return { success: false, error: 'Prompt must be a non-empty string' };
      }

      try {
        const { requestId, done } = sessionSlotManager.runSlot(
          slotId,
          prompt,
          async ({ slot, requestId: runRequestId, signal, emit }) => {
            let slotSession = slotSessions.get(slot.slotId);
            if (!slotSession) {
              const sessionsDir = path.join(os.homedir(), '.vibe', 'sessions');
              slotSession = SessionManager.create(slot.cwd, sessionsDir);
              slotSessions.set(slot.slotId, slotSession);
            }

            const memoryStore = getMemoryStore();
            const engineKey = (slot.engine || 'pi').trim().toLowerCase();
            const loop =
              engineKey === 'mythos'
                ? new MythosAgentLoop({
                    window,
                    toolRegistry,
                    sessionManager: slotSession,
                    modelManager,
                    providerRegistry,
                    skillRegistry,
                    templateRegistry,
                    cwd: slot.cwd,
                    memoryStore: memoryStore ?? undefined,
                    parallelSlotId: slot.slotId,
                    onEvent: (ev) => emit(ev as unknown as SessionSlotEvent),
                  })
                : engineKey === 'legacy'
                  ? new LegacyAgentLoop({
                      window,
                      toolRegistry,
                      sessionManager: slotSession,
                      modelManager,
                      providerRegistry,
                      skillRegistry,
                      templateRegistry,
                      cwd: slot.cwd,
                      memoryStore: memoryStore ?? undefined,
                      parallelSlotId: slot.slotId,
                      onEvent: (ev) => emit(ev as unknown as SessionSlotEvent),
                    })
                  : new PiAgentLoop({
                      window,
                      toolRegistry,
                      sessionManager: slotSession,
                      modelManager,
                      providerRegistry,
                      skillRegistry,
                      templateRegistry,
                      cwd: slot.cwd,
                      memoryStore: memoryStore ?? undefined,
                      parallelSlotId: slot.slotId,
                      onEvent: (ev) => emit(ev as unknown as SessionSlotEvent),
                    });

            const resolvedAgentId = (
              options?.agentId && options.agentId.trim().length > 0
                ? options.agentId.trim()
                : slot.agentId && slot.agentId !== 'default'
                  ? slot.agentId
                  : 'sisyphus'
            ) as AgentId;

            permissionStore.beginRun();
            const unregisterBg = backgroundActivityRegistry.register({
              id: `parallel-slot:${slotId}:${runRequestId}`,
              kind: 'parallel-session',
              label: `Parallel Slot (${resolvedAgentId})`,
              detail: prompt.replace(/\s+/g, ' ').trim().slice(0, 60),
              cancel: () => {
                sessionSlotManager.abortSlot(slotId);
              },
            });
            try {
              const slotPlan = expandSlotPlanCommand(prompt);
              await loop.run({
                requestId: runRequestId,
                agentId: resolvedAgentId,
                userMessage: slotPlan.expanded,
                signal,
                approvalMode: getAutoApprove()
                  ? 'autoApproveAll'
                  : 'destructiveReqConfirm',
                approvalFollowsToggle: true,
                planMode: (options?.planMode ?? false) || slotPlan.enforcePlanMode,
                autoAudit: options?.autoAudit ?? false,
              });
            } finally {
              unregisterBg();
              permissionStore.endRun();
            }
          },
          (ev) => forwardSlotEvent(slotId, ev),
        );

        void done.catch((err: unknown) => {
          log.warn(
            `[sessions:prompt-slot] Slot ${slotId} run error:`,
            err instanceof Error ? err.message : String(err),
          );
        });

        return {
          success: true,
          requestId,
          slot: sessionSlotManager.getSlot(slotId),
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn('[sessions:prompt-slot] Failed:', msg);
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle('sessions:abort-slot', async (_event, slotId: string) => {
    try {
      const aborted = sessionSlotManager.abortSlot(slotId);
      return {
        success: true,
        aborted,
        slots: sessionSlotManager.listSlots(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('sessions:slot-diff', async (_event, slotId: string) => {
    try {
      return await sessionSlotManager.getSlotDiff(slotId);
    } catch (err: unknown) {
      return {
        success: false,
        diff: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('sessions:apply-slot-diff', async (_event, slotId: string) => {
    try {
      return await sessionSlotManager.applySlotDiff(slotId);
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  ipcMain.handle('sessions:close-slot', async (_event, slotId: string) => {
    try {
      const closed = await sessionSlotManager.closeSlot(slotId);
      slotSessions.delete(slotId);
      return {
        success: true,
        closed,
        slots: sessionSlotManager.listSlots(),
      };
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}
