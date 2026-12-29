/**
 * Cross-Model Auto-Auditor IPC Handlers.
 *
 * Extracted from `src/main/orchestrator/ipc.ts` (Track V1-C).
 * Registers `auditor:*` channels on Electron's `ipcMain`.
 */

import type { IpcMain } from 'electron';
import log from 'electron-log';
import type { AgentId, ProviderId, ProviderSettings } from '../types';
import type { ProviderRegistry } from '../providers/registry';
import type { ModelManager } from '../model-manager';
import { saveProviderSettings } from '../settings-persistence';
import type { AutoAuditorConfig } from '../auditor-types';
import {
  extractBranchOrPrDiff,
  formatAuditSarif,
  normalizeAutoAuditorConfig,
  runAuditRemediationLoop,
  type AuditReport,
} from '../auto-auditor';
import { runVerifyGate } from '../verify-gate';
import { loadProjectRules } from '../project-rules';
import {
  isLocalInferenceProvider,
  localInferenceScheduler,
} from '../local-inference-scheduler';
import { resolveLocalEndpointKey } from '../providers/local-endpoints';

export interface AuditorIpcDeps {
  ipcMain: IpcMain;
  getProviderRegistry: () => ProviderRegistry | null;
  getModelManager: () => ModelManager | null;
  getActiveAgent: () => AgentId;
  getDefaultCwd: () => string;
}

export function registerAuditorIpc(deps: AuditorIpcDeps): void {
  const {
    ipcMain,
    getProviderRegistry,
    getModelManager,
    getActiveAgent,
    getDefaultCwd,
  } = deps;

  // ── Cross-Model Auto-Auditor IPC Handlers ───────────────────────────────

  ipcMain.handle('auditor:get-config', async () => {
    try {
      const providerRegistry = getProviderRegistry();
      const raw = (
        providerRegistry?.getSettings() as
          | (ProviderSettings & { autoAuditorConfig?: Partial<AutoAuditorConfig> })
          | undefined
      )?.autoAuditorConfig;
      return { success: true, config: normalizeAutoAuditorConfig(raw) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('auditor:set-config', async (_event, patch: Partial<AutoAuditorConfig>) => {
    const providerRegistry = getProviderRegistry();
    if (!providerRegistry) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    try {
      const settings = providerRegistry.getSettings() as ProviderSettings & {
        autoAuditorConfig?: AutoAuditorConfig;
      };
      const merged = normalizeAutoAuditorConfig({
        ...settings.autoAuditorConfig,
        ...(patch && typeof patch === 'object' ? patch : {}),
      });
      settings.autoAuditorConfig = merged;
      saveProviderSettings(settings);
      return { success: true, config: merged };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle(
    'auditor:run-now',
    async (_event, cwdOrOptions?: string | { cwd?: string; baseRef?: string; prNumber?: number }) => {
      const providerRegistry = getProviderRegistry();
      const modelManager = getModelManager();
      if (!providerRegistry || !modelManager) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      try {
        const opts =
          typeof cwdOrOptions === 'string'
            ? { cwd: cwdOrOptions }
            : (cwdOrOptions && typeof cwdOrOptions === 'object' ? cwdOrOptions : {});
        const targetCwd =
          typeof opts.cwd === 'string' && opts.cwd.trim().length > 0
            ? opts.cwd.trim()
            : getDefaultCwd();

        const settings = providerRegistry.getSettings() as ProviderSettings & {
          autoAuditorConfig?: Partial<AutoAuditorConfig>;
        };
        const baseConfig = normalizeAutoAuditorConfig(settings.autoAuditorConfig);

        const assignment = modelManager.getAssignment(getActiveAgent());
        const authorProvider = assignment?.provider ?? settings.defaultProvider;
        const authorModel = assignment?.modelName ?? settings.defaultModel;

        const candidateModels = modelManager
          .getModels()
          .filter((m) => providerRegistry?.getProvider(m.provider)?.isConfigured())
          .map((m) => ({ provider: m.provider as string, model: m.id }));

        const projectRules = loadProjectRules(targetCwd).combined || undefined;
        const hasCustomTarget = Boolean(opts.baseRef || opts.prNumber);
        const diffTarget = opts.prNumber
          ? { mode: 'pr' as const, prNumber: opts.prNumber }
          : opts.baseRef
            ? { mode: 'branch' as const, baseRef: opts.baseRef }
            : { mode: 'working_tree' as const };

        const report = await runAuditRemediationLoop({
          cwd: targetCwd,
          config: {
            ...baseConfig,
            autoRemediate: false,
            maxRounds: 1,
          },
          authorProvider,
          authorModel,
          candidateModels,
          projectRules,
          diffTarget,
          ...(hasCustomTarget
            ? {
                getDiff: async () => {
                  const res = await extractBranchOrPrDiff(targetCwd, {
                    baseRef: opts.baseRef,
                    prNumber: opts.prNumber,
                  });
                  return { diff: res.diff, stats: res.stats };
                },
              }
            : {}),
          ...(baseConfig.verifyGateEnabled !== false && !opts.prNumber
            ? {
                verifyGate: () =>
                  runVerifyGate({
                    cwd: targetCwd,
                    command: baseConfig.verifyCommand,
                  }),
              }
            : {}),
          callAuditor: async (req) => {
            const audProvider = getProviderRegistry()?.getProvider(req.provider as ProviderId);
            if (!audProvider || !audProvider.isConfigured()) {
              throw new Error(`Auditor provider '${req.provider}' is not configured`);
            }
            const gpuPermit = isLocalInferenceProvider(req.provider)
              ? await localInferenceScheduler.acquire({
                  slotId: `auditor:manual:${req.provider}:${req.model}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
                  provider: req.provider,
                  model: req.model,
                  endpointKey: resolveLocalEndpointKey(req.provider, req.model, settings),
                  singleGpuParallelEnabled: settings.singleGpuParallelEnabled,
                  maxLocalParallelSlots: settings.ollamaParallelSlots,
                  maxLoadedModels:
                    settings.ollamaMaxLoadedModels ??
                    (settings as { maxLoadedModels?: number }).maxLoadedModels,
                  signal: req.signal,
                })
              : null;
            try {
              // Strictly read-only: NO tools passed to the Auditor provider.
              let text = '';
              for await (const chunk of audProvider.stream({
                model: req.model,
                messages: [
                  { role: 'system', content: req.systemPrompt },
                  { role: 'user', content: req.userPrompt },
                ],
                format: req.responseSchema,
                temperature: 0.1,
                signal: req.signal,
              })) {
                if (req.signal?.aborted) break;
                if (chunk.type === 'text') {
                  text += chunk.text;
                } else if (chunk.type === 'error') {
                  throw new Error(chunk.error || 'Auditor stream error');
                }
              }
              return { text };
            } finally {
              gpuPermit?.release();
            }
          },
      });

      return { success: true, report };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[auditor:run-now] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('auditor:export-sarif', async (_event, report: AuditReport) => {
    try {
      if (!report || typeof report !== 'object') {
        return { success: false, error: 'Invalid audit report' };
      }
      return { success: true, sarif: formatAuditSarif(report) };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[auditor:export-sarif] Failed:', msg);
      return { success: false, error: msg };
    }
  });
}
