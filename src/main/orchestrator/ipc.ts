/**
 * Orchestrator IPC Handlers for Vibe.
 *
 * Bridges the orchestrator (main process) to the renderer via Electron IPC.
 * All handlers use the 'orchestrator:' namespace prefix.
 * Stream events are pushed to the renderer via window.webContents.send().
 *
 * Runs in Electron's main process with full Node.js access.
 */

import { ipcMain, BrowserWindow, shell, app } from 'electron';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import * as fs from 'fs';
import { execFile, execFileSync, spawn } from 'child_process';
import { join, dirname, resolve } from 'path';
import { homedir } from 'os';
import log from 'electron-log';
import type {
  AgentId,
  ContentPart,
  EngineRunOptions,
  OrchestratorState,
  OrchestratorStreamEvent,
  ProviderId,
  ProviderConfig,
  ProviderSettings,
  AgentModelOverride,
} from './types';

/** Interface for orchestrator engine loops that support manual context compaction. */
interface ICompactable {
  forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void>;
  getModelManager?(): import('./model-manager').ModelManager;
}
import { ToolRegistry } from './tool-registry';
import { SessionManager } from './session-manager';
import { SessionDB } from './session-db';
import { ModelManager } from './model-manager';
import { resolveEffectiveContextLimit } from './context-limit';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry, parseCommandArgs } from './prompt-templates';
import { expandSlashCommand } from './slash-expander';
import {
  buildAutoEnrichmentBundle,
  formatPinnedGoalBlock,
  normalizeGoalWorkflowConfig,
  parseGoalCommand,
  type GoalWorkflowConfig,
} from './goal-contract';
import { getPromptFeedbackEngine, type FrameworkType, type PromptCategory } from './prompt-feedback-engine';
import { getTicketSystem, resetTicketSystem, type SessionRecord } from './ticket-system';
import { workspaceManager } from '../workspace-manager';
import { ExtensionLoader } from './extension-loader';
import { AgentLoop } from './agent-loop';
import { OrchestratorManager } from './orchestrator-manager';
import { userMessageQueue } from './user-message-queue';
import type { OrchestratorEngine } from './types';
import { TaskPersistence, type TaskItem } from './task-persistence';
import { LocalPrefill, type LiveSession, loopbackServer } from './skydive';
import { getAgent, getAgentSystemPrompt, listAgents } from './agents';
import {
  createSecurityTools,
  setSkillResourceRegistryProvider,
  bindSkillRegistryForRun,
  unbindSkillRegistryForRun,
  setFreshReviewProviderRegistry,
  beginLandAuthorization,
  endLandAuthorization,
} from './tools';
import { inspectIcmWorkspace, buildAndLoadIcmGraph, readIcmGraphFile } from './tools/icm-tools';
import {
  buildIcmStageContextBundle,
  captureStageOutputSnapshot,
  checkPriorStagesGate,
  collectStageSummariesForGate,
  computeStageHumanEditDiff,
  instantiateIcmTemplate,
  runIcmStageCheck,
} from './icm-stage-runner';
import { beginDesktopMediaAutoStart, endDesktopMediaAutoStart } from './tools/media-tools';
import { createCompactContextTool } from './tools/compact-context';
import {
  createAutoResearchTools,
  createBenchmarkTools,
  createLibraryTools,
  createMojoDojoExtraTools,
} from './tools/ide-engines';
import { getAutoResearchEngine } from './autoresearch-engine';
import { providerFailover } from './provider-failover';
import { clearCacheClock, getCacheWindow } from './prompt-cache-clock';
import { subagentStore } from './subagent-store';
import { getLibraryInstance } from '../library-ipc';
import {
  listCustomPersonas,
  addCustomPersona,
  updateCustomPersona,
  deleteCustomPersona,
  type CustomPersonaConfig,
} from './custom-personas';
import { ProviderRegistry, createDefaultProviderSettings } from './providers/registry';
import { bestFitOllamaUrl, providerEndpointError, retainsEndpointCredentials } from './providers/endpoint-validation';
import {
  LocalEndpointsProvider,
  mergeLocalEndpointsForSave,
  normalizeAutoEndpointUrl,
  normalizeLocalEndpointUrl,
} from './providers/local-endpoints';
import type { LocalEndpointConfig } from './providers/types';
import { sanitizeLlamaCliArgs } from './providers/llama-cli-args';
import { finishProviderImport } from './settings-import';
import { IMPORT_PROVIDER_SETTINGS, loadProviderSettings, saveProviderSettings } from './settings-persistence';
import { normalizeIterationLimitInput } from './iteration-limits';
import { isSecretRedactionEnabled, redactSecrets, setSecretRedactionEnabled } from './secret-redactor';
import { BenchmarkRunner } from './benchmark';
import { MetaHarnessRunner } from './meta-harness';
import { PassiveOptimizer } from './passive-optimizer';
import { UndoManager } from './undo-manager';
import { MemoryStore, type MemoryType, type MemoryEntry } from './memory-store';
import { getEmbeddingService, initEmbeddingService } from './embedding-service';
import { approveAllPending, setLiveAskAllSource, setLiveAutoApproveSource } from './approval-gate';
import { permissionStore } from './permission-store';
import {
  DEFAULT_OLLAMA_URL,
  isLoopbackEndpoint,
  llamaCppAuthHeaders,
  normalizeLlamaCppUrl,
  normalizeOllamaEndpoint,
  resolveLlamaCppEmbeddingServer,
  resolveLlamaCppServer,
} from './providers/types';
import { TrainingExporter } from './training-export';
import {
  addPinnedContextFolder,
  getPinnedContextFolders,
  removePinnedContextFolder,
} from './pinned-context';
import { MojoDojoClient } from './mojodojo-client';
import { MojoDojoBridge } from './mojodojo-bridge';
import { refreshDiscoveredTools, getDiscoveredTools } from './cli-tool-discovery';
import { AttackPathEngine } from './security/attack-path-engine';
import { ExploitGuidanceEngine } from './security/exploit-guidance-engine';
import { ATLASMasteryEngine } from './security/atlas-mastery-engine';
import { cleanupSessionSpills } from './tools/output-spiller';
import { clearPostEditDiagnosticCache } from './tools/post-edit-diagnostics';
import { fileStateTracker } from './tools/file-state-tracker';
import { clearHydratedToolsForSession } from './tools/tool-search';
import { resetComputerUseLoopState } from './tools/computer-use';
import { RedTeamProbeEngine } from './security/probes-engine';
import { AdaptiveEvasionEngine } from './security/adaptive-evasion-engine';
import { AthenaIngestor } from './knowledge/athena-ingestor';
import { ModelProbeEngine } from './model-probe-engine';
import { BestFitEngine } from './best-fit-engine';
import type { GPUPoolEndpoint } from './providers/gpu-pool-router';
import { OllamaAutoReprober } from './ollama-reprobe';
import { getPryBridge } from './integrations/pry-bridge';
import { registerPryTools, unregisterPryTools } from './integrations/pry-tools';
import { getGraphifyService, resetGraphifyService } from './graphify-service';
import { backgroundActivityRegistry } from './background-activity';
import { getEmailService } from '../email/email-service';
import { getCalendarService } from '../calendar/calendar-service';
import type { CaldavConfig, CalendarEventCreate } from '../calendar/calendar-types';
import { broadcastStreamEvent, validateDesktopExportPath, validateRpcFilePath, wireOrchestrator } from '../api-server';
import { isRpcInvokeEvent } from '../ipc-bridge';
import { memoryMcpManager, resolveMemoryMcpLaunch } from '../memory-mcp-manager';
import { mcpClientManager } from '../mcp/mcp-client-manager';
import { registerPermissionsAndHooksIpc } from './ipc/permissions-hooks-ipc';
import { registerAuditorIpc } from './ipc/auditor-ipc';
import { registerParallelSessionsIpc } from './ipc/parallel-sessions-ipc';

// ─── Config ──────────────────────────────────────────────────────────────────

const CONFIG_PATH = join(homedir(), '.vibe_config.json');
const PROVIDER_SETTINGS_PATH = join(homedir(), '.vibe', 'provider_settings.json');
const SESSIONS_DIR = join(homedir(), '.vibe', 'sessions');
const ATHENA_DIR = join(homedir(), '.vibe', 'athena');

function loadConfig(): Record<string, string> {
  try {
    if (existsSync(CONFIG_PATH)) {
      return JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')) as Record<string, string>;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('[orchestrator/ipc] Failed to load config:', msg);
  }
  return {};
}

// loadProviderSettings / saveProviderSettings now live in the shared
// ./settings-persistence module (imported above) so provider API keys are
// encrypted at rest. The behaviour (default-merge on load, mode 0o600 on write)
// is identical; only secrets are now sealed/opened transparently.

function tryAutoCompileBrain() {
  if (!orchestratorCwd || !memoryStore) return;
  try {
    const { BrainCompiler } = require('./brain-compiler');
    const { TaskPersistence } = require('./task-persistence');
    const compiler = new BrainCompiler(orchestratorCwd, new TaskPersistence(orchestratorCwd), memoryStore);
    compiler.compile();
  } catch (err) {
    log.warn('Auto compile brain failed', err);
  }
}

// ─── Singleton State ─────────────────────────────────────────────────────────

let orchestratorManager: OrchestratorManager | null = null;
let toolRegistry: ToolRegistry | null = null;
let sessionManager: SessionManager | null = null;
let modelManager: ModelManager | null = null;
let skillRegistry: SkillRegistry | null = null;
let templateRegistry: PromptTemplateRegistry | null = null;
let extensionLoader: ExtensionLoader | null = null;
let providerRegistry: ProviderRegistry | null = null;
let benchmarkRunner: BenchmarkRunner | null = null;
let metaHarnessRunner: MetaHarnessRunner | null = null;
let passiveOptimizer: PassiveOptimizer | null = null;
let unsubscribeBackgroundActivities: (() => void) | null = null;
let activeRequestAbort: AbortController | null = null;
let activeEngine: OrchestratorEngine = 'pi';
let undoManager: UndoManager | null = null;
let memoryStore: MemoryStore | null = null;
let mojoDojoClient: MojoDojoClient | null = null;
let mojoDojoBridge: MojoDojoBridge | null = null;
let attackPathEngine: AttackPathEngine | null = null;
let exploitGuidanceEngine: ExploitGuidanceEngine | null = null;
let atlasEngine: ATLASMasteryEngine | null = null;
let probesEngine: RedTeamProbeEngine | null = null;
let evasionEngine: AdaptiveEvasionEngine | null = null;
let athenaIngestor: AthenaIngestor | null = null;
let modelProbeEngine: ModelProbeEngine | null = null;
let ollamaReprober: OllamaAutoReprober | null = null;
let sessionDb: SessionDB | null = null;

let dictation: { id: string; live: LiveSession; agent: string; next: number } | undefined;
let orchestratorWindow: BrowserWindow | null = null;
const BLOCKED_SUBAGENT_TYPES: ReadonlySet<string> = new Set(['run_start', 'done', 'iteration', 'agent_change']);
const wrappedOrchestratorWebContents = new WeakSet<Electron.WebContents>();
let activeStreamEventHandler: ((evt: OrchestratorStreamEvent) => void) | null = null;

function attachOrchestratorWindow(window: BrowserWindow): void {
  orchestratorWindow = window;
  if (!window || window.isDestroyed() || !window.webContents || wrappedOrchestratorWebContents.has(window.webContents)) {
    return;
  }
  wrappedOrchestratorWebContents.add(window.webContents);

  // On page reload/navigation, start a fresh session so old compacted context
  // doesn't pollute new conversations. Users can resume old sessions from the
  // session browser.
  window.webContents.on('did-navigate', () => {
    dictation?.live.close();
    dictation = undefined;
    if (activeRequestAbort) {
      activeRequestAbort.abort();
      activeRequestAbort = null;
    }
    isRunning = false;
    runLock = null;
    currentIteration = 0;
    if (sessionManager) {
      sessionManager.newSession();
      log.info('[orchestrator] Fresh session created on page navigation');
    }
  });
  const originalSend = window.webContents.send.bind(window.webContents);
  window.webContents.send = (channel: string, ...args: unknown[]) => {
    if (channel === 'orchestrator:stream' && args[0]) {
      const evt = args[0] as OrchestratorStreamEvent;
      if (activeStreamEventHandler) {
        activeStreamEventHandler(evt);
      }

      const evtRequestId = (evt as { requestId?: string }).requestId;
      const isSubAgent = !!(evtRequestId && parentRequestId && evtRequestId !== parentRequestId);
      if (isSubAgent && BLOCKED_SUBAGENT_TYPES.has(evt.type)) {
        broadcastStreamEvent(evt);
        return;
      }

      broadcastStreamEvent(evt);
    }
    return originalSend(channel, ...args);
  };
}

/** Rebind orchestrator stream/window reference when macOS recreates mainWindow on app activate. */
export function setOrchestratorWindow(window: BrowserWindow): void {
  attachOrchestratorWindow(window);
  orchestratorManager?.setWindow(window);
  modelProbeEngine?.setWindow(window);
  benchmarkRunner?.setWindow(window);
  metaHarnessRunner?.setWindow(window);
}
let orchestratorCwd: string = '';
let activeAgent: AgentId = 'sisyphus';
/** Parent run's requestId — set on run_start, cleared on done. Used to filter
 * sub-agent stream events so they don't clobber module-level state. */
let parentRequestId: string | null = null;
let isRunning = false;
/** Mutex to prevent concurrent agent runs from IPC and HTTP API paths */
let runLock: Promise<void> | null = null;
let currentIteration = 0;
let loadedExtensionNames: string[] = [];
let handlersRegistered = false;
let ralphLoopEnabled = false;
let ultraworkEnabled = false;
let gstackEnabled = false;
let browserVerifyEnabled = false;
let useFullSystemPrompt = false;
let mythosLoopCount = 5;
let autoApproveEnabled = false; // Safe default: require confirmation for destructive tools on fresh install
let pathJailOverrideEnabled = false; // Safe default: enforce working directory restrictions

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface SessionInfo {
  sessionId: string;
  ticketId?: string;
}

const activeSessions = new Map<string, SessionInfo>();
/**
 * How each ticket run ended (its 'done' event's doneReason), keyed by requestId.
 * The engines report errors and Stop through that event and then return
 * normally, so the ticket run's promise alone cannot tell success from failure.
 */
const ticketRunRequestIds = new Set<string>();
const ticketRunDoneReasons = new Map<string, string>();

function handleStreamEvent(event: OrchestratorStreamEvent): void {
  try {
    switch (event.type) {
      case 'iteration':
        currentIteration = event.current;
        break;
      case 'agent_change':
        // Only update activeAgent for the parent run. Sub-agents emit agent_change
        // with their own requestId during delegation; without this guard, activeAgent
        // gets clobbered to the sub-agent (e.g. 'prometheus'), making orchestrator:state
        // report the sub-agent's maxIterations (20) instead of the parent's (50).
        if (!parentRequestId || !event.requestId || event.requestId === parentRequestId) {
          activeAgent = event.agentId;
        }
        break;
      case 'run_start':
        // Capture ONLY the outermost run's requestId. Sub-agents emit their own
        // run_start during delegation; overwriting parentRequestId with theirs
        // would let their later agent_change events through (and, once their done
        // cleared it, would reopen clobbering on the next delegation). Setting it
        // only when null means the parent run "claims" it until its own done.
        if (event.requestId && !parentRequestId) {
          parentRequestId = event.requestId;
        }
        if (event.requestId && orchestratorCwd) {
          try {
            const system = getTicketSystem(orchestratorCwd);
            const typedEvent = event as OrchestratorStreamEvent & { ticketId?: string };
            const session = system.createSession({
              agentId: activeAgent || 'unknown',
              engine: activeEngine || 'pi',
              requestId: event.requestId,
              parentTicketId: typedEvent.ticketId,
            });
            activeSessions.set(event.requestId, { sessionId: session.id, ticketId: typedEvent.ticketId });
          } catch (tsErr: unknown) {
            log.warn('[handleStreamEvent] TicketSystem.createSession failed (non-critical):', tsErr instanceof Error ? tsErr.message : String(tsErr));
          }
        }
        break;
    case 'task_update':
      if (event.requestId && orchestratorCwd) {
        const sessionInfo = activeSessions.get(event.requestId);
        if (sessionInfo) {
          try {
            const system = getTicketSystem(orchestratorCwd);
            const tasks = (event as unknown as { tasks?: Array<{ id: string; content: string; status: string }> }).tasks || [];

            system.runBatch(() => {
              for (const task of tasks) {
                const content = typeof task.content === 'string' ? task.content : JSON.stringify(task.content);
                const status = task.status === 'completed' ? 'completed' : 
                              task.status === 'in_progress' ? 'in_progress' : 'pending';
                
                // The full list is re-sent on every change: add each task once, then
                // only update its status (this used to append a duplicate each time).
                const alreadyTracked = system.getSession(sessionInfo.sessionId)?.tasks.some(t => t.id === task.id) ?? false;
                if (!alreadyTracked) system.addTaskToSession(sessionInfo.sessionId, content, task.id);
                system.updateTaskStatus(sessionInfo.sessionId, task.id, status);
                
                if (sessionInfo.ticketId) {
                  const currentSubtasks = system.getTicket(sessionInfo.ticketId)?.subtasks || [];
                  const existingSubtask = currentSubtasks.find(s => s.content === content);
                  
                  if (!existingSubtask) {
                    system.addSubtask(sessionInfo.ticketId, content);
                  }
                  
                  if (status === 'completed') {
                    const updatedSubtasks = system.getTicket(sessionInfo.ticketId)?.subtasks || [];
                    const subtask = updatedSubtasks.find(s => s.content === content);
                    if (subtask && !subtask.completed) {
                      system.toggleSubtask(sessionInfo.ticketId, subtask.id);
                    }
                  }
                }
              }
            });
          } catch (tsErr: unknown) {
            log.warn('[handleStreamEvent] TicketSystem task_update failed (non-critical):', tsErr instanceof Error ? tsErr.message : String(tsErr));
          }
        }
      }
      break;
    case 'done':
      if (event.requestId && ticketRunRequestIds.has(event.requestId)) {
        ticketRunDoneReasons.set(event.requestId, event.doneReason);
      }
      if (event.requestId && orchestratorCwd) {
        const sessionInfo = activeSessions.get(event.requestId);
        if (sessionInfo) {
          try {
            const system = getTicketSystem(orchestratorCwd);
            system.updateSessionStatus(sessionInfo.sessionId, 'completed');
            if (sessionInfo.ticketId) {
              system.addNote(sessionInfo.ticketId, `Session completed with tasks auto-synced`);
            }
            activeSessions.delete(event.requestId);
          } catch (tsErr: unknown) {
            log.warn('[handleStreamEvent] TicketSystem done failed (non-critical):', tsErr instanceof Error ? tsErr.message : String(tsErr));
          }
        }
      }
      currentIteration = 0;
      // Clear parentRequestId on done so the next run_start captures the new parent.
      if (event.requestId && parentRequestId === event.requestId) {
        parentRequestId = null;
      }
      break;
  }
  } catch (outerErr: unknown) {
    log.warn('[handleStreamEvent] Unexpected error (non-critical):', outerErr instanceof Error ? outerErr.message : String(outerErr));
  }
}

function rebuildAgentLoop(): void {
  if (
    !orchestratorWindow ||
    !toolRegistry ||
    !sessionManager ||
    !modelManager ||
    !skillRegistry ||
    !templateRegistry ||
    !providerRegistry
  ) {
    log.error('[orchestrator] Cannot rebuild agent loop: missing dependencies');
    return;
  }

  orchestratorManager = new OrchestratorManager({
    window: orchestratorWindow,
    toolRegistry,
    sessionManager,
    modelManager,
    providerRegistry,
    skillRegistry,
    templateRegistry,
    undoManager: undoManager ?? undefined,
    memoryStore: memoryStore ?? undefined,
    passiveOptimizer: passiveOptimizer ?? undefined,
    cwd: orchestratorCwd,
  });
}

function getWorkspaceWorkflowSnapshot(): {
  templates?: Array<Record<string, unknown>>;
  skills?: Array<Record<string, unknown>>;
} {
  return {
    ...(templateRegistry
      ? {
          templates: templateRegistry.list().map((t) => ({
            name: t.name,
            description: t.description,
            source: t.source,
            category: t.category,
            composerButton: t.composerButton,
            hotkey: t.hotkey,
            aliases: t.aliases,
          })),
        }
      : {}),
    ...(skillRegistry
      ? {
          skills: skillRegistry.list().map((s) => ({
            name: s.name,
            description: s.description,
            source: s.source,
            category: s.category,
            composerButton: s.composerButton,
            hotkey: s.hotkey,
            aliases: s.aliases,
            disableModelInvocation: s.disableModelInvocation,
            resources: s.resources,
          })),
        }
      : {}),
  };
}

// ─── Initialization ──────────────────────────────────────────────────────────

export async function initializeOrchestrator(
  window: BrowserWindow,
  cwd: string,
): Promise<void> {
  orchestratorWindow = window;
  orchestratorCwd = cwd;

  // Reset graphify singleton when CWD changes, then run the one-time startup
  // check in the background: detect installation, load existing graph stats from
  // disk, warm the god-node cache. Result is pushed to the renderer so the user
  // gets explicit feedback instead of silent no-ops.
  const graphifyService = await resetGraphifyService(cwd);
  void graphifyService.initialize().then((status) => {
    log.info(`[Graphify] Startup check: installed=${status.installed}, graphBuilt=${status.graphBuilt}, nodes=${status.nodeCount}, edges=${status.edgeCount}`);
    if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
      orchestratorWindow.webContents.send('orchestrator:graphify-startup-status', status);
    }
  }).catch((err: unknown) => {
    log.warn('[Graphify] Startup check failed:', err instanceof Error ? err.message : String(err));
  });

  // Register IPC handlers immediately — before any async work — so the renderer
  // never hits 'No handler registered' during slow Ollama startup or model refresh.
  // All handlers guard against uninitialized state and return { success: false }.
  registerOrchestratorHandlers();

  const config = loadConfig();
  // 1. Load provider settings from disk (or create defaults)
  const provSettings = loadProviderSettings();

  // Migrate legacy config keys into provider settings
  if (config.anthropicApiKey && !provSettings.providers.anthropic.apiKey && !provSettings.providers.anthropic.baseUrl) {
    provSettings.providers.anthropic.apiKey = config.anthropicApiKey;
    provSettings.providers.anthropic.enabled = true;
  }
  if (config.openaiApiKey && !provSettings.providers.openai.apiKey && !provSettings.providers.openai.baseUrl) {
    provSettings.providers.openai.apiKey = config.openaiApiKey;
    provSettings.providers.openai.enabled = true;
  }
  // Saved endpoint → legacy config → OLLAMA_HOST → default. Each is normalised so
  // a scheme-less value ("0.0.0.0:11434") can't end up in a fetch() URL as-is.
  provSettings.providers.ollama.baseUrl =
    normalizeOllamaEndpoint(provSettings.providers.ollama.baseUrl) ??
    normalizeOllamaEndpoint(config.ollamaUrl) ??
    DEFAULT_OLLAMA_URL;

  if (config.llamacppUrl && !provSettings.providers.llamacpp.enabled) {
    provSettings.providers.llamacpp.baseUrl = config.llamacppUrl;
    provSettings.providers.llamacpp.enabled = true;
    provSettings.providers.llamacpp.llamacpp = {
      mode: 'server',
      baseUrl: config.llamacppUrl,
      binaryPath: '',
      args: [],
      contextSize: 32768,
    };
  }

  // 2. Create ProviderRegistry
  const pr = new ProviderRegistry(provSettings);
  providerRegistry = pr;

  // Hydrate OllamaProvider with persisted settings for dynamic context calculation
  const ollamaProviderInit = pr.getProvider('ollama');
  if (ollamaProviderInit && 'setSingleGpuParallel' in ollamaProviderInit) {
    (ollamaProviderInit as unknown as { setSingleGpuParallel: (v: boolean) => void }).setSingleGpuParallel(!!provSettings.singleGpuParallelEnabled);
  }
  if (ollamaProviderInit && 'setKvCacheType' in ollamaProviderInit) {
    (ollamaProviderInit as unknown as { setKvCacheType: (t: string) => void }).setKvCacheType(provSettings.kvCacheType ?? 'f16');
  }

  // ─── Phase 14: Orchestrator Stabilization ───
  // Objective: Prevent initialization regressions and ensure environment readiness.
  
  // 1. Ensure core directories exist before dependent services start.
  // This prevents runtime errors when services try to write to non-existent folders 
  // on fresh installs or clean environments.
  const vibeDir = join(homedir(), '.vibe');
  const benchDir = join(vibeDir, 'benchmarks');
  const sessionDir = join(vibeDir, 'sessions');
  [vibeDir, benchDir, sessionDir].forEach(d => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });

  log.info('[orchestrator] initializeOrchestrator() STARTED — cwd=' + cwd);

  // 2. Instantiate core singleton services immediately.
  // This ensures IPC handlers have valid targets even while async loading continues.
  const tr = new ToolRegistry();
  tr.registerBuiltins();
  tr.register(
    createCompactContextTool(
      () => sessionManager,
      (ev) => {
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', ev);
        }
      },
      () => providerRegistry?.getSettings().compactionMode ?? 'hybrid',
    ),
  );
  mcpClientManager.bindToolRegistry(tr);
  log.info('[orchestrator] ToolRegistry: ' + tr.listIds().length + ' built-in tools registered');
  
  // Register HOG Security Tools (wrapped — failure here must NOT kill ToolRegistry setup)
  const mm = new ModelManager(pr);
  modelManager = mm;
  // Eagerly assign models BEFORE background refresh completes.
  // This ensures agents have valid assignments immediately even when the model
  // cache is empty (server not yet probed). The fallback in assignModelsToAgents()
  // uses 'default' as a placeholder — server-mode providers accept any model name.
  mm.assignModelsToAgents();
  
  try {
    const securityTools = createSecurityTools(pr, mm, ATHENA_DIR, orchestratorCwd);
    securityTools.forEach(tool => tr.register(tool));
    log.info('[orchestrator] Security tools registered: ' + securityTools.length);
  } catch (secErr: unknown) {
    log.error('[orchestrator] CRITICAL: createSecurityTools() failed — security tools unavailable:', secErr instanceof Error ? secErr.message : String(secErr));
  }

  // Store security engine singletons for direct IPC access from the UI
  attackPathEngine = new AttackPathEngine(pr, mm);
  exploitGuidanceEngine = new ExploitGuidanceEngine(pr, mm);
  atlasEngine = new ATLASMasteryEngine();
  probesEngine = new RedTeamProbeEngine(app.getAppPath());
  evasionEngine = new AdaptiveEvasionEngine();
  athenaIngestor = new AthenaIngestor(ATHENA_DIR);
  
  toolRegistry = tr;

  const sm = SessionManager.create(cwd, sessionDir);
  sessionManager = sm;

  // Initialize SQLite session persistence
  try {
    const sdb = new SessionDB();
    sessionDb = sdb;
    globalThis.__sessionDb = sdb;
    sm.setSessionDb(sdb);
    log.info('[orchestrator] SessionDB initialized');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('[orchestrator] Failed to initialize SessionDB (sessions will not persist to SQLite):', msg);
  }

  const sr = new SkillRegistry();
  sr.loadDefaults(cwd);
  skillRegistry = sr;
  setSkillResourceRegistryProvider(() => skillRegistry);
  setFreshReviewProviderRegistry(() => providerRegistry);

  const pt = new PromptTemplateRegistry();
  pt.loadDefaults(cwd);
  pt.loadSpecKitTemplates();
  pt.loadIcmTemplates();
  pt.loadWorkflowTemplates();
  templateRegistry = pt;

  // 2b. Initialize UndoManager, MemoryStore, and PassiveOptimizer before OrchestratorManager
  // so every engine (Pi, Legacy, Mythos, AgentLoop) receives live instances on startup.
  undoManager = new UndoManager();
  memoryStore = new MemoryStore(cwd);
  try {
    const { createCompileBrainTool } = require('./tools/compile-brain');
    tr.register(createCompileBrainTool(memoryStore));
  } catch (err: unknown) {
    log.warn('[orchestrator] Failed to register compile-brain tool during init:', err instanceof Error ? err.message : String(err));
  }
  passiveOptimizer = new PassiveOptimizer({
    enabled: provSettings.passiveOptimizationEnabled === true,
  });

  if (unsubscribeBackgroundActivities) {
    unsubscribeBackgroundActivities();
  }
  unsubscribeBackgroundActivities = backgroundActivityRegistry.onChange((activities) => {
    if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
      orchestratorWindow.webContents.send('orchestrator:background-activities', activities);
    }
  });

  // 3. Initialize OrchestratorManager early with these "base" services.
  orchestratorManager = new OrchestratorManager({
    window,
    toolRegistry: tr,
    sessionManager: sm,
    modelManager: mm,
    providerRegistry: pr,
    skillRegistry: sr,
    templateRegistry: pt,
    undoManager,
    memoryStore,
    passiveOptimizer,
    cwd,
  });

  // 3b. Initialize ModelProbeEngine
  modelProbeEngine = new ModelProbeEngine(window, pr);

  // 3c. Wire ProviderRegistry into EmailService so AI email features have access to configured providers (D-50).
  try {
    getEmailService().setProviders(pr);
  } catch (emailErr: unknown) {
    log.debug('[orchestrator] EmailService provider wiring skipped:', emailErr instanceof Error ? emailErr.message : String(emailErr));
  }

  // 4. Background slow loading/refresh tasks.
  // This allows the app to stay responsive while models are probed and extensions are loaded.
  
  // GPU Detection + VRAM-aware Model Refresh (Non-Blocking)
  // Detect GPUs first, pipe VRAM into local providers for dynamic context calculation,
  // then refresh models so probeModel() has accurate VRAM data for context sizing.
  mm.detectGpus().then(async () => {
    // Feed this machine's GPU VRAM to the local-model providers for context window
    // calculation. nvidia-smi only describes THIS machine: OllamaProvider uses the
    // figure only while its endpoint is local and otherwise measures the inference
    // host through that server's own API; llama.cpp gets it only when it runs here.
    try {
      const { getGPUStats } = await import('./gpu-monitor');
      const gpuStats = await getGPUStats();
      if (gpuStats.length > 0) {
        const totalVramMB = gpuStats.reduce((sum, g) => sum + g.memTotalMB, 0);
        const totalVramBytes = totalVramMB * 1024 * 1024;
        const ollamaP = pr.getProvider('ollama');
        if (ollamaP && 'setGpuTotalVram' in ollamaP) {
          (ollamaP as { setGpuTotalVram: (b: number) => void }).setGpuTotalVram(totalVramBytes);
        }
        const llamacppCfg = pr.getSettings().providers.llamacpp;
        const llamacppUrl = llamacppCfg?.llamacpp?.baseUrl || llamacppCfg?.baseUrl;
        const llamacppIsLocal = llamacppCfg?.llamacpp?.mode === 'binary' || !llamacppUrl || isLoopbackEndpoint(llamacppUrl);
        const llamacppP = pr.getProvider('llamacpp');
        if (llamacppIsLocal && llamacppP && 'setGpuTotalVram' in llamacppP) {
          (llamacppP as { setGpuTotalVram: (b: number) => void }).setGpuTotalVram(totalVramBytes);
        } else if (!llamacppIsLocal) {
          log.info('[orchestrator] llama.cpp endpoint ' + llamacppUrl + ' is remote — not applying this machine\'s GPU VRAM to it');
        }
      }
    } catch (gpuErr: unknown) {
      log.warn('[orchestrator] Failed to feed GPU VRAM to local providers:', gpuErr instanceof Error ? gpuErr.message : String(gpuErr));
    }

    // Ollama needs /api/ps to seed context. llama.cpp already seeds it in
    // listModelsServer during mm.refresh() below, including the /props read.
    try {
      const ollamaSeed = pr.getProvider('ollama');
      if (ollamaSeed?.isConfigured() && 'seedLoadedModelFromPs' in ollamaSeed) {
        await (ollamaSeed as { seedLoadedModelFromPs: () => Promise<void> }).seedLoadedModelFromPs();
      }
    } catch (seedErr: unknown) {
      log.debug('[orchestrator] seedLoadedModelFromPs failed (non-critical):', seedErr instanceof Error ? seedErr.message : String(seedErr));
    }

    await mm.refresh();
    if (pr.consumeSettingsReconciled()) {
      saveProviderSettings(pr.getSettings());
    }
    if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
      orchestratorWindow.webContents.send('orchestrator:stream', {
        type: 'custom',
        requestId: 'system',
        data: { subType: 'models_refreshed' },
      });
    }

    // Arm background Ollama auto-reprobe if Ollama is enabled but unavailable at launch.
    ollamaReprober?.stop();
    ollamaReprober = new OllamaAutoReprober({
      isOllamaEnabled: () => !!providerRegistry?.getSettings().providers.ollama?.enabled,
      getOllamaModelCount: () => providerRegistry?.getProviderModels('ollama').length ?? 0,
      probeOllama: async () => {
        if (!providerRegistry) return 0;
        await providerRegistry.refreshProviderModels('ollama');
        return providerRegistry.getProviderModels('ollama').length;
      },
      onRecovered: (count) => {
        log.info(`[orchestrator] Ollama recovered automatically with ${count} model(s)`);
        modelManager?.assignModelsToAgents();
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', {
            type: 'custom',
            requestId: 'system',
            data: { subType: 'models_refreshed' },
          });
        }
      },
    });
    ollamaReprober.startIfDisconnected();
    app.once('before-quit', () => { ollamaReprober?.stop(); });
  }).catch(err => {
    log.error('[orchestrator] GPU detection or model refresh failed during init:', err);
  });

  // Extension Loading (Non-Blocking)
  const el = new ExtensionLoader(tr, config);
  extensionLoader = el;
  el.loadDefaults().then(extResult => {
    if (extResult) {
      loadedExtensionNames = extResult.extensions.map((e: { name?: string }) => e.name ?? '');
      for (const extErr of extResult.errors) {
        log.warn(`[orchestrator] Extension load error at ${extErr.path}: ${extErr.error}`);
      }
      log.info(`[orchestrator] Background loaded ${loadedExtensionNames.length} extensions`);
    }
  }).catch(err => {
    log.warn('[orchestrator] Failed to load extensions in background:', err);
  });

  // 5. Initialize Benchmark Runner
  benchmarkRunner = new BenchmarkRunner(pr, mm, window);
  metaHarnessRunner = new MetaHarnessRunner(window, toolRegistry!, modelManager!, providerRegistry, skillRegistry!, templateRegistry!, cwd);

  // 5a. Register IDE engine orchestrator tools (AutoResearch, Library, Benchmarks)
  // Note: Meta-Harness is intentionally excluded so harness optimization stays strictly user-controlled.
  try {
    const ideEngineTools = [
      ...createAutoResearchTools({
        getEngine: () => getAutoResearchEngine(),
        getDeps: () =>
          orchestratorWindow && toolRegistry && modelManager && providerRegistry && skillRegistry && templateRegistry
            ? {
                window: orchestratorWindow,
                toolRegistry,
                modelManager,
                providerRegistry,
                skillRegistry,
                templateRegistry,
              }
            : null,
        getWindow: () => orchestratorWindow,
      }),
      ...createLibraryTools(() => getLibraryInstance()),
      ...createBenchmarkTools({
        getRunner: () => benchmarkRunner,
        getDefaultModel: () => {
          const settings = providerRegistry?.getSettings();
          if (!settings?.defaultProvider || !settings?.defaultModel) return null;
          return { provider: settings.defaultProvider, model: settings.defaultModel };
        },
        getProviderRegistry: () => providerRegistry,
      }),
    ];
    for (const tool of ideEngineTools) {
      tr.register(tool);
    }
    log.info('[orchestrator] IDE engine tools registered: ' + ideEngineTools.length);
  } catch (ideErr: unknown) {
    log.warn('[orchestrator] Failed to register IDE engine tools:', ideErr instanceof Error ? ideErr.message : String(ideErr));
  }

  // 5b. Wire Passive Optimizer callback (instance already created before OrchestratorManager)
  passiveOptimizer.onOptimizationNeeded(async (agentId) => {
    if (!metaHarnessRunner) return;
    log.info('[PassiveOptimizer] Auto-triggering optimization for agent: ' + agentId);
    // Use default config with the target agent — runs in background
    try {
      await metaHarnessRunner.start({
        targetAgentId: agentId,
        maxIterations: 5,
        candidatesPerIteration: 2,
        convergenceEpsilon: 0.02,
        convergencePatience: 2,
        evaluationTimeoutMs: 120_000,
        taskSuiteId: 'default',
      });
    } catch (err: unknown) {
      log.warn('[PassiveOptimizer] Background optimization failed:', err instanceof Error ? err.message : String(err));
    }
  });

  // 6. Initialize Embedding Service
  const ollamaUrlForEmbed = provSettings.providers.ollama.baseUrl || DEFAULT_OLLAMA_URL;
  const llamacppForEmbed = resolveLlamaCppEmbeddingServer(provSettings.providers.llamacpp);
  initEmbeddingService({
    baseUrl: ollamaUrlForEmbed,
    llamacppUrl: llamacppForEmbed.baseUrl,
    llamacppApiKey: llamacppForEmbed.apiKey,
  });

  // 6b. Load persisted email + calendar accounts (non-blocking).
  // These services use in-memory Maps; without loadAccounts() on startup
  // the Maps are empty and listAccounts() returns nothing after a restart.
  getEmailService().loadAccounts().catch((err: unknown) => {
    log.warn('[orchestrator] Failed to load email accounts on startup:', err instanceof Error ? err.message : String(err));
  });
  getCalendarService().loadAccounts().catch((err: unknown) => {
    log.warn('[orchestrator] Failed to load calendar accounts on startup:', err instanceof Error ? err.message : String(err));
  });

  // 9b. Listen for stream events to track local state
  activeStreamEventHandler = handleStreamEvent;
  attachOrchestratorWindow(window);

  // 9c. MojoDojo client, bridge and judge engine. MojoDojo is optional: nothing here waits
  // for it, and Vibe works the same without it (saved calibrations are read from disk).
  try {
    const mjClient = new MojoDojoClient();
    mojoDojoClient = mjClient;
    mojoDojoBridge = new MojoDojoBridge(mjClient);

    // RC4-3: Wire calibration bridge into model manager
    mm.connectBridge(mojoDojoBridge);
    benchmarkRunner.setMojoDojoBridge(mojoDojoBridge);
    mojoDojoBridge.buildPhaseCalibrations();

    mjClient.startAutoDiscovery();
  } catch (mjErr: unknown) {
    log.error('[orchestrator] MojoDojo initialization failed (non-critical):', mjErr instanceof Error ? mjErr.message : String(mjErr));
  }

  // 9d. MojoDojo's tools. MojoDojo is optional, so agents are offered these only while
  // it is running: they are added when it is found and taken away when it is lost.
  const mojoDojoTools: Parameters<typeof tr.register>[0][] = [];
  mojoDojoTools.push({
    id: 'mojodojo_benchmark',
    description: 'Run a MojoDojo benchmark on a model. Requires MojoDojo server to be running.',
    parameters: [
      { name: 'model', type: 'string', description: 'Model name to benchmark', required: true },
      { name: 'suite', type: 'string', description: 'Benchmark suite: standard, code, reasoning, pentest', required: false, default: 'standard' },
    ],
    execute: async (args) => {
      if (!mojoDojoClient) return { success: false, output: 'MojoDojo client not initialized' };
      if (!(await mojoDojoClient.probe())) return { success: false, output: 'MojoDojo is not running at ' + mojoDojoClient.getStatus().baseUrl + '. It is optional: carry on without it.' };
      try {
        const result = await mojoDojoClient.benchmark({
          model: String(args.model),
          suite: (String(args.suite || 'standard')) as 'standard' | 'code' | 'reasoning' | 'pentest',
        });
        return { success: true, output: JSON.stringify(result, null, 2) };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, output: 'MojoDojo benchmark failed: ' + msg };
      }
    },
  });

  mojoDojoTools.push({
    id: 'mojodojo_profile',
    description: 'Profile a model using MojoDojo to discover its strengths and weaknesses.',
    parameters: [
      { name: 'model', type: 'string', description: 'Model name to profile', required: true },
    ],
    execute: async (args) => {
      if (!mojoDojoClient) return { success: false, output: 'MojoDojo client not initialized' };
      if (!(await mojoDojoClient.probe())) return { success: false, output: 'MojoDojo is not running at ' + mojoDojoClient.getStatus().baseUrl + '. It is optional: carry on without it.' };
      try {
        const result = await mojoDojoClient.profile(String(args.model));
        return { success: true, output: JSON.stringify(result, null, 2) };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, output: 'MojoDojo profile failed: ' + msg };
      }
    },
  });

  mojoDojoTools.push({
    id: 'mojodojo_compare',
    description: 'Compare multiple models on the same prompt using MojoDojo.',
    parameters: [
      { name: 'models', type: 'string', description: 'Comma-separated model names to compare', required: true },
      { name: 'prompt', type: 'string', description: 'Prompt to test models with', required: true },
    ],
    execute: async (args) => {
      if (!mojoDojoClient) return { success: false, output: 'MojoDojo client not initialized' };
      if (!(await mojoDojoClient.probe())) return { success: false, output: 'MojoDojo is not running at ' + mojoDojoClient.getStatus().baseUrl + '. It is optional: carry on without it.' };
      try {
        const modelList = String(args.models).split(',').map((m) => m.trim()).filter((m) => m.length > 0);
        const result = await mojoDojoClient.compare({ models: modelList, prompt: String(args.prompt) });
        return { success: true, output: JSON.stringify(result, null, 2) };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, output: 'MojoDojo compare failed: ' + msg };
      }
    },
  });
  mojoDojoTools.push(...createMojoDojoExtraTools(() => mojoDojoClient));

  let mojoDojoToolsOffered = false;
  const offerMojoDojoTools = (connected: boolean): void => {
    if (connected === mojoDojoToolsOffered) return;
    mojoDojoToolsOffered = connected;
    for (const tool of mojoDojoTools) { if (connected) tr.register(tool); else tr.unregister(tool.id); }
    log.info('[orchestrator] MojoDojo ' + (connected ? 'found: its tools are offered to agents' : 'not running: its tools are not offered'));
  };
  if (mojoDojoClient) {
    mojoDojoClient.onConnectionChange(offerMojoDojoTools);
    offerMojoDojoTools(mojoDojoClient.getStatus().isConnected);
  }

  // 10. IPC handlers registered early (top of initializeOrchestrator) — no-op here

  // 10b. Hydrate module-level booleans from persisted settings
  ralphLoopEnabled = provSettings.ralphLoopEnabled ?? false;
  ultraworkEnabled = provSettings.ultraworkEnabled ?? false;
  gstackEnabled = provSettings.gstackEnabled ?? false;
  useFullSystemPrompt = provSettings.useFullSystemPrompt ?? false;
  mythosLoopCount = provSettings.mythosLoopCount ?? 5;
  autoApproveEnabled = provSettings.autoApprove ?? false; // Safe default: destructiveReqConfirm on fresh install
  // Runs started from the chat read the toggle live (see approval-gate.ts).
  setLiveAutoApproveSource(() => autoApproveEnabled);
  setLiveAskAllSource(() => permissionStore.getAskMode() === 'all');
  pathJailOverrideEnabled = provSettings.pathJailOverride ?? false;
  browserVerifyEnabled = provSettings.browserVerifyEnabled ?? false;

  if (provSettings.tierModel1 || provSettings.tierModel2) {
    mm.setTierModelOverrides(
      provSettings.tierModel1 || null,
      provSettings.tierModel2 || null,
      provSettings.tierProvider1 ?? null,
      provSettings.tierProvider2 ?? null,
    );
  }

  // 11. Persist provider settings (with any migrations applied)
  saveProviderSettings(provSettings);

  // 12. Log initialization complete
  log.info(
    '[orchestrator] Initialized — cwd=' + cwd +
    ', providers=' + (pr.getEnabledProviderIds().join(',') || 'none') +
    ', models=' + mm.getModels().length +
    ', tools=' + tr.listIds().length +
    ', skills=' + sr.list().length +
    ', templates=' + pt.list().length,
  );

  // 13. Wire orchestrator functions to the mobile API server
  wireOrchestrator({
    run: async (agentIdParam: string, prompt: string, sessionIdParam?: string) => {
      if (!orchestratorManager) {
        return { error: 'Orchestrator not initialized' };
      }
      const loop = orchestratorManager.getEngine(activeEngine);
      if (!loop || !sessionManager) {
        return { error: 'Orchestrator not initialized' };
      }
      // Synchronous guard + promise lock to prevent concurrent runs from IPC + HTTP
      if (isRunning || runLock) {
        return { error: 'Agent loop already running' };
      }
      let resolveLock: () => void = () => {};
      runLock = new Promise<void>((r) => { resolveLock = r; });
      let initRequestId: string | undefined;
      let runCountedForPermissions = false;
      try {
        isRunning = true;
        currentIteration = 0;
        activeRequestAbort = new AbortController();
        permissionStore.beginRun();
        runCountedForPermissions = true;

        if (sessionIdParam && /^[a-zA-Z0-9._-]+$/.test(sessionIdParam) && sessionIdParam !== sessionManager.getSessionId()) {
          const sessionFile = join(SESSIONS_DIR, sessionIdParam + '.jsonl');
          if (existsSync(sessionFile)) {
            const loaded = SessionManager.loadSession(sessionFile);
            if (sessionDb) loaded.setSessionDb(sessionDb);
            sessionManager = loaded;
            rebuildAgentLoop();
          }
        }

        const activeLoop = orchestratorManager.getEngine(activeEngine);
        if (!activeLoop) {
          return { error: 'Engine not available: ' + activeEngine };
        }

        if (agentIdParam) {
          try {
            getAgent(agentIdParam);
            activeAgent = agentIdParam as AgentId;
          } catch (agentErr: unknown) {
            return { error: agentErr instanceof Error ? agentErr.message : String(agentErr) };
          }
        }

        initRequestId = randomUUID();
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'run_start', requestId: initRequestId });
        }
        await activeLoop.run({
          userMessage: prompt,
          agentId: activeAgent,
          requestId: initRequestId,
          signal: activeRequestAbort.signal,
          autoApprove: false,
          approvalMode: 'destructiveReqConfirm',
          approvalFollowsToggle: false,
          ralphLoop: ralphLoopEnabled,
          ultraworkEnabled,
          gstackEnabled,
          browserVerify: browserVerifyEnabled,
        });

        return { sessionId: sessionManager.getSessionId() || undefined };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (initRequestId && orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId: initRequestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId: initRequestId, doneReason: 'error' });
        }
        return { error: msg };
      } finally {
        const wasAborted = !!activeRequestAbort?.signal.aborted;
        if (runCountedForPermissions) permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        // Drop any queued mid-run messages that were never injected — the renderer
        // keeps its own pending copy and re-sends leftovers as a normal prompt.
        userMessageQueue.clear('main');
        // Only compile brain if the run completed naturally (not aborted)
        // to avoid racing against partial session state.
        if (!wasAborted) tryAutoCompileBrain();
      }
    },
    state: async () => {
      if (!modelManager || !sessionManager || !skillRegistry || !providerRegistry) return null;
      const settings = providerRegistry.getSettings();
      const allAssignments = modelManager.getAssignments();
      return {
        activeAgent,
        isRunning,
        currentIteration,
        agents: allAssignments.map(a => {
          try {
            return { id: a.agentId, name: getAgent(a.agentId).name, model: a.modelName };
          } catch (err: unknown) {
            log.debug('[orchestrator] Agent lookup failed for', a.agentId, err instanceof Error ? err.message : String(err));
            return { id: a.agentId, name: a.agentId, model: a.modelName };
          }
        }),
        enabledProviders: providerRegistry.getEnabledProviderIds(),
        defaultModel: settings.defaultModel,
        localModelMode: settings.localModelMode,
      };
    },
    isRunning: () => isRunning || !!runLock,
  });
}

// ─── IPC Handler Registration ────────────────────────────────────────────────

function registerOrchestratorHandlers(): void {
  if (handlersRegistered) return;
  handlersRegistered = true;

  // The renderer supplies only text and a recording nonce. Resolve credentials,
  // model, server and history here, never from an IPC-provided URL.
  ipcMain.handle('orchestrator:skydive', async (event, op: string, id: string, speech: string, text: string, sequence: number, expectedModel: string) => {
    if (!orchestratorWindow || event.sender !== orchestratorWindow.webContents ||
        event.senderFrame !== event.sender.mainFrame || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) {
      throw new Error('Invalid desktop dictation.');
    }
    if (op === 'cancel') {
      if (dictation?.id === id) {
        dictation.live.close();
        dictation = undefined;
      }
      return;
    }
    if (isRunning || runLock || !modelManager || !providerRegistry || !sessionManager || activeEngine !== 'pi') {
      throw new Error('Skydive needs an idle Pi session.');
    }
    if (op === 'open' || op === 'check') {
      const agent = activeAgent;
      const assignment = modelManager.getAssignment(agent);
      const provider = assignment?.provider;
      if (!assignment || provider !== 'llamacpp' || assignment.modelName !== expectedModel || !providerRegistry.getProvider(provider)?.isConfigured()) {
        throw new Error('Skydive requires an assigned local model.');
      }
      const config = providerRegistry.getSettings().providers[provider];
      const model = assignment.modelName;
      const session = sessionManager;
      const leaf = session.getLeafId();
      const sessionId = session.getSessionId();
      const server = loopbackServer(config);
      const history = session.buildSessionContext().messages;
      if (history.some(m => m.contentParts?.length || m.toolCalls?.length || m.role === 'tool')) {
        throw new Error('Skydive supports text-only history. Start a new session.');
      }
      const live = new LocalPrefill({
        config, model,
        context: [
          { role: 'system', content: getAgentSystemPrompt(getAgent(agent), skillRegistry?.list() ?? [], [], model) +
            '\nThis is a local text-only turn. Answer directly. Tools and network access are unavailable.' },
          ...history.map(m => ({ role: m.role, content: m.content })),
        ],
        current: () => {
          const assigned = modelManager?.getAssignment(agent);
          const now = providerRegistry?.getSettings().providers[provider];
          if (!now || assigned?.provider !== provider || assigned.modelName !== model) return false;
          const target = loopbackServer(now);
          return sessionManager === session && session.getLeafId() === leaf && session.getSessionId() === sessionId &&
            activeAgent === agent && activeEngine === 'pi' && server.origin === target.origin && server.apiKey === target.apiKey;
        },
      });
      if (op === 'check') {
        if (dictation) throw new Error('Another recording is active.');
        try { await live.open(); } finally { live.close(); }
        return;
      }
      if (dictation?.id === id) throw new Error('Duplicate recording.');
      dictation?.live.close();
      dictation = { live, id, agent, next: 1 };
      try { await live.open(); } catch (error) {
        if (dictation?.live === live) dictation = undefined;
        throw error;
      }
      return;
    }
    if (op !== 'partial' || !dictation || id !== dictation.id || sequence !== dictation.next ||
        typeof text !== 'string' || typeof speech !== 'string') throw new Error('Stale dictation.');
    dictation.next++;
    await dictation.live.partial(text, speech);
  });

  // ── orchestrator:prompt ────────────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:prompt',
    async (
      event,
      message: string,
      agentId?: string,
      timeoutMs?: number,
      maxIterOverride?: number,
      systemPromptOverride?: string,
      autoApprove?: boolean,
      engine: OrchestratorEngine = 'pi',
      useFullSystemPrompt?: boolean,
      images?: Array<{ media_type: string; data: string }>,
      extraOptions?: { skydive?: { id: string; speech: string }; enableWebSearch?: boolean; planMode?: boolean; autoAudit?: boolean; attachments?: ContentPart[]; expectedSessionId?: string },
    ) => {
      log.info(`[orchestrator:prompt] RECEIVED: agentId=${agentId}, messageLen=${message?.length}, engine=${engine}`);
      if (!orchestratorManager || !sessionManager) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      // Synchronous guard + promise lock to prevent concurrent runs from IPC + HTTP
      if (isRunning || runLock) {
        return { success: false, busy: true, error: 'Agent loop already running' };
      }
      if (
        typeof extraOptions?.expectedSessionId === 'string' &&
        extraOptions.expectedSessionId.length > 0 &&
        sessionManager.getSessionId() !== extraOptions.expectedSessionId
      ) {
        return {
          success: false,
          sessionMismatch: true,
          error: 'Active session changed before prompt was accepted',
        };
      }
      const runSession = sessionManager;
      const selectedLoop = orchestratorManager.getEngine(engine);
      if (!selectedLoop) {
        return { success: false, error: 'Engine not available: ' + engine };
      }
      let resolveLock: () => void = () => {};
      runLock = new Promise<void>((r) => { resolveLock = r; });

      // Hoisted so the catch block can emit type:'done' to unfreeze the renderer
      // if run() throws an uncaught exception (e.g. from compaction or tool execution).
      let requestId: string | undefined;
      // Captured after the agentId param is applied; restored in finally so sub-agent
      // agent_change events can't leave activeAgent pointing at a sub-agent (e.g. metis)
      // after the run, which would make the next orchestrator:state report maxIterations=25.
      let mainRunAgent: AgentId = activeAgent;
      let runCountedForPermissions = false;
      let landAuthorizedSignal: AbortSignal | null = null;
      let desktopMediaAutoStartSignal: AbortSignal | null = null;
      const fromRpc = isRpcInvokeEvent(event);

      try {
        isRunning = true;
        currentIteration = 0;
        activeRequestAbort = new AbortController();
        // "Allow for this run" rules last until this run ends.
        permissionStore.beginRun();
        runCountedForPermissions = true;

        if (agentId) {
          try {
            getAgent(agentId);
            activeAgent = agentId as AgentId;
          } catch (agentErr: unknown) {
            const msg =
              agentErr instanceof Error ? agentErr.message : String(agentErr);
            isRunning = false;
            activeRequestAbort = null;
            return { success: false, error: msg };
          }
        }
        // Capture the resolved main-run agent AFTER the agentId param is applied.
        mainRunAgent = activeAgent;

        requestId = randomUUID();
        activeEngine = engine;
        if (!fromRpc && !extraOptions?.skydive) {
          beginDesktopMediaAutoStart(activeRequestAbort.signal, requestId);
          desktopMediaAutoStartSignal = activeRequestAbort.signal;
        }

        // Emit run_start BEFORE the loop starts so the renderer can sync
        // its currentRequestId. Without this, the renderer's placeholder ID
        // (from sendMessage) never matches the events' requestId, causing
        // the done/task_update filters to block ALL events including the parent's.
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'run_start', requestId });
        }

        if (extraOptions?.skydive) {
          const { id, speech } = extraOptions.skydive;
          if (fromRpc || engine !== 'pi' || !orchestratorWindow || event.sender !== orchestratorWindow.webContents ||
              event.senderFrame !== event.sender.mainFrame || !dictation || id !== dictation.id ||
              activeAgent !== dictation.agent || images?.length || extraOptions.attachments?.length) {
            throw new Error('Skydive recording no longer belongs to this session.');
          }
          const { live } = dictation;
          dictation = undefined;
          try {
            await selectedLoop.run({
              requestId, agentId: activeAgent, userMessage: message, signal: activeRequestAbort.signal,
              localDictation: signal => live.finish(message, speech, signal),
            });
            return { success: true, requestId };
          } finally {
            live.close();
          }
        }
        dictation?.live.close();
        dictation = undefined;

        if (typeof autoApprove === 'boolean' && autoApprove !== autoApproveEnabled) {
          autoApproveEnabled = autoApprove;
          if (providerRegistry) {
            const settings = providerRegistry.getSettings();
            settings.autoApprove = autoApproveEnabled;
            saveProviderSettings(settings);
          }
        }
        const approvalMode: import('./providers/types').ApprovalMode =
          autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

        const providerSettingsSnapshot = (providerRegistry?.getSettings() ?? {}) as {
          goalWorkflowConfig?: Partial<GoalWorkflowConfig>;
        };
        const goalWorkflowConfig = normalizeGoalWorkflowConfig(providerSettingsSnapshot.goalWorkflowConfig);
        const parsedGoal = parseGoalCommand(message, goalWorkflowConfig);
        if (parsedGoal.matched) {
          const emitQuickReply = (text: string) => {
            if (orchestratorWindow && !orchestratorWindow.isDestroyed() && requestId) {
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'text',
                requestId,
                delta: text,
                accumulated: text,
              });
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'done',
                requestId,
                doneReason: 'stop',
                contextUsage: sessionManager?.getTokenUsage(),
              });
            }
          };

          if (parsedGoal.action === 'help') {
            emitQuickReply(parsedGoal.message);
            return { success: true, requestId };
          }
          if (parsedGoal.action === 'clear') {
            sessionManager.setGoalContract(null);
            if (orchestratorWindow && !orchestratorWindow.isDestroyed() && requestId) {
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'goal_update',
                requestId,
                contract: null,
              });
            }
            emitQuickReply('Cleared the active `/goal` contract for this session.');
            return { success: true, requestId };
          }
          if (parsedGoal.action === 'status') {
            const existingGoal = sessionManager.getGoalContract();
            emitQuickReply(
              existingGoal
                ? `Active \`/goal\` contract:\n\n\`\`\`\n${formatPinnedGoalBlock(existingGoal)}\n\`\`\``
                : 'No active `/goal` contract in this session. Start one with `/goal <objective>`.',
            );
            return { success: true, requestId };
          }
          if (parsedGoal.action === 'start') {
            sessionManager.setGoalContract(parsedGoal.contract);
            if (orchestratorWindow && !orchestratorWindow.isDestroyed() && requestId) {
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'goal_update',
                requestId,
                contract: parsedGoal.contract,
              });
            }
          }
        }

        const activeGoalContract =
          parsedGoal.matched && parsedGoal.action === 'start'
            ? parsedGoal.contract
            : sessionManager.getGoalContract();

        const runSkillRegistry = skillRegistry;
        const rawPromptMessage =
          parsedGoal.matched && parsedGoal.action === 'start'
            ? parsedGoal.rawArgs
            : message;
        const slashResult =
          parsedGoal.matched
            ? { expanded: rawPromptMessage, matched: false, enforcePlanMode: false }
            : expandSlashCommand(rawPromptMessage, templateRegistry, runSkillRegistry);
        const effectiveUserMessage = slashResult.matched ? slashResult.expanded : rawPromptMessage;
        if (slashResult.matched) {
          log.info(`[orchestrator:prompt] Expanded /${slashResult.name} (${slashResult.kind})`);
          if (slashResult.name === 'land') {
            beginLandAuthorization(activeRequestAbort.signal, requestId);
            landAuthorizedSignal = activeRequestAbort.signal;
          }
        }
        if (runSkillRegistry && requestId) {
          bindSkillRegistryForRun(requestId, runSkillRegistry, orchestratorCwd);
        }

        // Phase 1 & 2: Native /icm.run <stage> [--force] stage-scoped runner + check.md gate
        let icmStageContext: import('./icm-types').IcmStageRunContext | undefined;
        const icmRunMatch = /^\/icm\.run(?:\s+([\s\S]*))?$/i.exec(rawPromptMessage.trim());
        if (icmRunMatch && orchestratorCwd) {
          const emitIcmQuickReply = (text: string) => {
            if (orchestratorWindow && !orchestratorWindow.isDestroyed() && requestId) {
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'text',
                requestId,
                delta: text,
                accumulated: text,
              });
              orchestratorWindow.webContents.send('orchestrator:stream', {
                type: 'done',
                requestId,
                doneReason: 'stop',
                contextUsage: sessionManager?.getTokenUsage(),
              });
            }
          };

          const tokens = (icmRunMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
          const forceFlag = tokens.includes('--force');
          const stageArg = tokens.find((t) => t !== '--force') ?? '';
          const icmStatus = inspectIcmWorkspace(orchestratorCwd);
          const stages = icmStatus.stages ?? [];

          if (!stageArg) {
            const list = stages.length > 0
              ? stages.map((s) => `- \`${s.stageDir}\` (${s.checkStatus}, ~${s.budget.estimatedTokens.toLocaleString()}/${s.budget.budgetTokens.toLocaleString()} tok)`).join('\n')
              : '_No ICM stages found in this workspace._';
            emitIcmQuickReply(`Usage: \`/icm.run <stage> [--force]\`\n\nAvailable stages:\n${list}`);
            return { success: true, requestId };
          }

          const normArg = stageArg.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
          const numericArg = /^\d+$/.test(normArg) ? Number.parseInt(normArg, 10) : null;
          const matchedStage =
            stages.find((s) => s.contextFile === normArg || s.stageDir === normArg) ??
            (numericArg !== null ? stages.find((s) => s.order === numericArg) : undefined) ??
            stages.find((s) => s.stageDir.startsWith(normArg));

          const targetContextFile = matchedStage?.contextFile ?? (normArg.endsWith('CONTEXT.md') ? normArg : `${normArg}/CONTEXT.md`);

          const bundle = buildIcmStageContextBundle(orchestratorCwd, targetContextFile);
          if (!bundle.ok) {
            emitIcmQuickReply(`**ICM Stage Error**: ${bundle.error}`);
            return { success: true, requestId };
          }

          if (!forceFlag) {
            const gateStages = collectStageSummariesForGate(
              bundle.context.cwd,
              stages,
              bundle.context.contextFile,
            );
            const gate = checkPriorStagesGate(gateStages, bundle.context.contextFile);
            if (!gate.allowed) {
              emitIcmQuickReply(
                `**ICM Stop-and-Check Gate Blocked Execution**\n\n${gate.reason}\n\nOpen **Workflows → ICM Architect** to review \`${gate.blockedBy.stageDir}\` or re-run with \`--force\` to override.`,
              );
              return { success: true, requestId };
            }
          }

          icmStageContext = bundle.context;
          log.info(
            `[orchestrator:prompt] ICM stage-scoped run: ${icmStageContext.contextFile} (~${icmStageContext.budget.estimatedTokens}/${icmStageContext.budget.budgetTokens} tok, tools=${icmStageContext.allowedTools ? icmStageContext.allowedTools.join(',') : 'agent-default'})`,
          );
        }

        const goalEnrichmentBlock = activeGoalContract
          ? buildAutoEnrichmentBundle(orchestratorCwd, activeGoalContract, goalWorkflowConfig) ?? undefined
          : undefined;

        const runOptions: EngineRunOptions = {
          userMessage: effectiveUserMessage,
          userImages: images && images.length ? images : undefined,
          attachments: extraOptions?.attachments && extraOptions.attachments.length ? extraOptions.attachments : undefined,
          enableWebSearch: extraOptions?.enableWebSearch || undefined,
          planMode: extraOptions?.planMode || slashResult.enforcePlanMode || undefined,
          autoAudit: extraOptions?.autoAudit || undefined,
          agentId: activeAgent,
          requestId,
          signal: activeRequestAbort.signal,
          timeoutMs: timeoutMs ?? undefined,
          maxIterOverride: normalizeIterationLimitInput(maxIterOverride),
          systemPromptOverride: systemPromptOverride || undefined,
          forceFullPrompt: useFullSystemPrompt ?? false,
          ralphLoop: ralphLoopEnabled,
          ultraworkEnabled,
          gstackEnabled,
          browserVerify: browserVerifyEnabled,
          // Legacy AgentLoop reads options.autoApprove (boolean).
          // Pi/Mythos read options.approvalMode (enum). Both must be set so
          // YOLO mode is honoured across ALL engines without engine-specific branching.
          // Always follow the live bottom-bar toggle so flipping it mid-run takes effect immediately.
          autoApprove: autoApproveEnabled,
          approvalMode,
          approvalFollowsToggle: true,
          mythosLoopCount,
          goalContract: activeGoalContract ?? undefined,
          goalWorkflowConfig,
          goalEnrichmentBlock,
          icmStageContext,
        };

        await selectedLoop.run(runOptions);

        // Phase 5: Automatically capture pre-human-edit snapshot of stage outputs anchored to
        // the originating canonical workspace (icmStageContext.cwd), never the mutable global cwd.
        if (icmStageContext && !activeRequestAbort?.signal.aborted) {
          const snap = captureStageOutputSnapshot(icmStageContext.cwd, icmStageContext.contextFile);
          if (!snap.ok) {
            log.warn(`[orchestrator:prompt] Failed to capture ICM stage snapshot: ${snap.error}`);
          }
        }

        return { success: true, requestId };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : '';
        log.error('[orchestrator:prompt] Error:', msg);
        log.error('[orchestrator:prompt] Stack:', stack?.split('\n').slice(0, 8).join('\n'));
        // Unfreeze the renderer — without this, any uncaught exception from run()
        // leaves the UI permanently stuck in "thinking" state because type:'done'
        // is never emitted and the renderer's isRunning never clears.
        if (requestId && orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
        }
        return { success: false, error: msg };
      } finally {
        // Restore activeAgent to the main run's agent. Sub-agent agent_change events
        // (from AgentLoop delegation) can clobber this mid-run; without restoration
        // the next orchestrator:state call reports the sub-agent's maxIterations (25)
        // instead of the parent's (50), making the scope drawer show the wrong value.
        activeAgent = mainRunAgent;
        const wasAborted = activeRequestAbort?.signal.aborted ?? false;
        if (landAuthorizedSignal) {
          endLandAuthorization(landAuthorizedSignal, requestId);
          landAuthorizedSignal = null;
        }
        if (desktopMediaAutoStartSignal) {
          endDesktopMediaAutoStart(desktopMediaAutoStartSignal, requestId);
          desktopMediaAutoStartSignal = null;
        }
        if (requestId) {
          unbindSkillRegistryForRun(requestId);
        }
        if (runCountedForPermissions) permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        // Drop any queued mid-run messages that were never injected — the renderer
        // keeps its own pending copy and re-sends leftovers as a normal prompt.
        userMessageQueue.clear('main');

        // On abort, move any still-in_progress tasks to the terminal 'aborted'
        // state so they don't linger as orphaned in_progress entries.
        if (wasAborted && orchestratorCwd) {
          try {
            const tp = new TaskPersistence(orchestratorCwd);
            const sid = runSession.getSessionId();
            const current = await tp.readTaskFile(sid);
            if (current && current.some(t => t.status === 'in_progress')) {
              const updated = current.map(t => t.status === 'in_progress' ? { ...t, status: 'aborted' as const } : t);
              tp.writeTaskFile(sid, updated);
              runSession.appendCustom('task_state', updated);
              if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
                orchestratorWindow.webContents.send('orchestrator:stream', { type: 'task_update', requestId, tasks: updated });
              }
            }
          } catch (e) {
            log.warn('[orchestrator:prompt] Failed to mark aborted tasks:', e);
          }
        }
      }
    },
  );

  // ── orchestrator:chat-once ─────────────────────────────────────────────
  // Isolated single-turn agent run for dedicated chat panels (Tutor, Mentor,
  // Manus). Runs a FRESH AgentLoop on an in-memory session with a chat-scoped
  // emitCallback, so it NEVER writes the global `orchestrator:stream` (no leak to
  // the Orchestrator UI), never triggers Ralph, and never collides with a running
  // orchestrator (separate instance + isRunning untouched). Streams deltas on a
  // chat-scoped channel and returns the final assistant text.
  const chatOnceAborts = new Map<string, AbortController>();
  ipcMain.handle(
    'orchestrator:chat-once',
    async (event, chatId: string, message: string, agentId: string, options?: { maxIterations?: number; systemPromptOverride?: string }) => {
      if (!orchestratorWindow || !toolRegistry || !sessionManager || !modelManager || !skillRegistry || !templateRegistry || !providerRegistry) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      if (typeof message !== 'string' || message.trim().length === 0) {
        return { success: false, error: 'Empty message' };
      }
      try { getAgent(agentId); } catch { return { success: false, error: `Unknown agent: ${agentId}` }; }

      const chatSkillRegistry = skillRegistry;
      const chatCwd = orchestratorCwd;
      const session = SessionManager.inMemory();
      const loop = new AgentLoop({
        window: orchestratorWindow,
        toolRegistry,
        sessionManager: session,
        modelManager,
        providerRegistry,
        skillRegistry: chatSkillRegistry,
        templateRegistry,
        undoManager: undoManager ?? undefined,
        memoryStore: memoryStore ?? undefined,
        cwd: chatCwd,
        emitCallback: (evt) => {
          // Forward the FULL structured event, scoped to this chat — never the global
          // stream. The panel's transcript renders text / tool_call_* / task_update so
          // multi-step runs keep their tool calls + TODOs (not just the final text).
          if (!orchestratorWindow || orchestratorWindow.isDestroyed()) return;
          orchestratorWindow.webContents.send('orchestrator:chat-once:event', { chatId, event: evt });
        },
      });

      const abort = new AbortController();
      const chatRequestId = randomUUID();
      const chatFromRpc = isRpcInvokeEvent(event);
      chatOnceAborts.set(chatId, abort);
      bindSkillRegistryForRun(chatRequestId, chatSkillRegistry, chatCwd);
      if (!chatFromRpc) {
        beginDesktopMediaAutoStart(abort.signal, chatRequestId);
      }
      try {
        await loop.run({
          requestId: chatRequestId,
          agentId: agentId as AgentId,
          userMessage: message,
          signal: abort.signal,
          maxIterOverride: typeof options?.maxIterations === 'number' && Number.isFinite(options.maxIterations) && options.maxIterations > 0
            ? Math.max(1, Math.floor(options.maxIterations))
            : 8,
          systemPromptOverride: options?.systemPromptOverride || undefined,
          ralphLoop: false,
        });
        const ctx = session.buildSessionContext();
        const last = [...ctx.messages].reverse().find(m => m.role === 'assistant');
        return { success: true, text: last?.content ?? '' };
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        if (!chatFromRpc) {
          endDesktopMediaAutoStart(abort.signal, chatRequestId);
        }
        unbindSkillRegistryForRun(chatRequestId);
        chatOnceAborts.delete(chatId);
      }
    },
  );

  ipcMain.handle('orchestrator:chat-once-abort', async (_event, chatId: string) => {
    const ctrl = chatOnceAborts.get(chatId);
    if (ctrl) { ctrl.abort(); return { success: true }; }
    return { success: false, error: 'No active chat run' };
  });

  // ── orchestrator:queue-message ─────────────────────────────────────────
  // Queue a user follow-up for injection into the CURRENTLY RUNNING agent loop.
  // The engines drain this queue at the top of every iteration. Fails when no
  // run is active so the renderer falls back to sending a normal prompt.
  ipcMain.handle('orchestrator:queue-message', async (_event, message: string) => {
    if (typeof message !== 'string' || message.trim().length === 0) {
      return { success: false, error: 'Empty message' };
    }
    if (!isRunning && !runLock) {
      return { success: false, error: 'No active run — send the message normally' };
    }
    if (expandSlashCommand(message, templateRegistry, skillRegistry).enforcePlanMode) {
      return {
        success: false,
        error: 'Read-only /plan requests cannot be injected into an active run; wait for the current turn to finish to start a protected /plan turn',
      };
    }
    const position = userMessageQueue.enqueue(message, 'main');
    log.info(`[orchestrator:queue-message] Queued mid-run message (position ${position})`);
    return { success: true, position };
  });

  ipcMain.handle('orchestrator:queued-messages', async () => {
    return { success: true, messages: userMessageQueue.list('main') };
  });

  ipcMain.handle('orchestrator:clear-queued-messages', async () => {
    userMessageQueue.clear('main');
    return { success: true };
  });

  // ── orchestrator:abort ─────────────────────────────────────────────────
  ipcMain.handle('orchestrator:abort', async () => {
    // Always clear any mid-run queued follow-ups on Stop so they cannot be
    // injected into a winding-down turn.
    userMessageQueue.clear('main');

    if (!activeRequestAbort) {
      // Idempotent: treat rapid double-clicks on Stop or already-finished runs as success.
      log.info('[orchestrator:abort] Stop pressed, but no run is active');
      return { success: true, alreadyIdle: true };
    }
    log.info('[orchestrator:abort] Stop pressed — signalling the running ' + activeEngine + ' run to stop');

    // Fire the abort signal. The prompt/ticket handler's finally block handles
    // clearing isRunning, activeRequestAbort, and runLock after the agent loop
    // actually exits.
    activeRequestAbort.abort();

    return { success: true };
  });

  // ── orchestrator:state ─────────────────────────────────────────────────
  ipcMain.handle('orchestrator:state', async () => {
    const mm = modelManager;
    const sm = sessionManager;
    const sr = skillRegistry;
    const pr = providerRegistry;

    if (!mm || !sm || !sr || !pr) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const modelAssignments = mm.getAssignments();

    const settings = pr.getSettings();

    const state: OrchestratorState = {
      activeEngine,
      activeAgent,
      activeSession: sm.getSessionId() || null,
      cwd: orchestratorCwd,
      isRunning,
      currentIteration,
      maxIterations: getAgent(activeAgent).maxIterations,
      loadedExtensions: loadedExtensionNames,
      loadedSkills: sr.list().map((s) => s.name),
      availableModels: mm.getModels().map((m) => ({
        name: m.id,
        capabilities: {
          supportsTools: m.supportsTools,
          supportsThinking: m.supportsThinking,
          contextLength: m.contextLength,
          family: m.family,
          parameterSize: m.metadata.parameterSize ?? '',
          quantization: m.metadata.quantization ?? '',
        },
        isAvailable: true,
      })),
      modelAssignments,
      enabledProviders: pr.getEnabledProviderIds(),
      agentModelOverrides: settings.agentModelOverrides,
      agentThinkingOverrides: settings.agentThinkingOverrides,
      defaultProvider: settings.defaultProvider,
      defaultModel: settings.defaultModel,
      maxContextBudget: settings.maxContextBudget,
      compactionMode: settings.compactionMode ?? 'hybrid',
      localModelMode: settings.localModelMode,
      ollamaParallelSlots: settings.ollamaParallelSlots,
      contextUsage: sm.getTokenUsage(),
      contextLimit: (() => {
        const activeAssign = mm.getAssignment(activeAgent) ?? mm.getAssignment('build');
        return resolveEffectiveContextLimit({
          modelInfo: activeAssign ? mm.getModel(activeAssign.modelName) : undefined,
          providerId: activeAssign?.provider ?? settings.defaultProvider,
          settings,
        });
      })(),
      ralphLoopEnabled,
      ultraworkEnabled,
      gstackEnabled,
      useFullSystemPrompt,
      mythosLoopCount,
      kvCacheType: settings.kvCacheType ?? 'f16',
      dualModelEnabled: settings.dualModelEnabled ?? false,
      tierModel1: settings.tierModel1 ?? '',
      tierProvider1: settings.tierProvider1 ?? '',
      tierModel2: settings.tierModel2 ?? '',
      tierProvider2: settings.tierProvider2 ?? '',
      autoApprove: autoApproveEnabled,
      pathJailOverride: settings.pathJailOverride ?? false,
      secretRedactionEnabled: settings.secretRedactionEnabled !== false,
      fallbackProviders: settings.fallbackProviders ?? [],
      idleCompactAfterSeconds: settings.idleCompactAfterSeconds ?? 0,
      maxIterOverride: settings.maxIterOverride,
      agentTimeoutOverrides: settings.agentTimeoutOverrides ?? {},
      temperatureOverride: settings.temperatureOverride,
      maxTokensOverride: settings.maxTokensOverride,
      detectedGpuCount: mm.getGpuCount(),
      singleGpuParallelEnabled: settings.singleGpuParallelEnabled ?? false,
      ollamaMaxLoadedModels: settings.ollamaMaxLoadedModels ?? 1,
    };

    return { success: true, state };
  });

  // ── orchestrator:agents ────────────────────────────────────────────────
  ipcMain.handle('orchestrator:agents', async () => {
    const agents = listAgents(false);
    return {
      success: true,
      agents: agents.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        mode: a.mode,
        framework: a.framework,
        color: a.color,
        tools: [...a.tools],
        maxIterations: a.maxIterations,
      })),
    };
  });

  // ── orchestrator:custom-personas ────────────────────────────────────────
  ipcMain.handle('orchestrator:custom-personas', async () => {
    try {
      const personas = listCustomPersonas();
      return { success: true, personas };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle(
    'orchestrator:add-custom-persona',
    async (_event, config: CustomPersonaConfig) => {
      try {
        const result = addCustomPersona(config);
        if (!result.success) {
          return { success: false, error: (result as { errors: string[] }).errors.join('; ') };
        }
        return { success: true, persona: (result as { persona: CustomPersonaConfig }).persona };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle(
    'orchestrator:update-custom-persona',
    async (_event, id: string, updates: Partial<CustomPersonaConfig>) => {
      try {
        const result = updateCustomPersona(id, updates);
        if (!result.success) {
          return { success: false, error: (result as { errors: string[] }).errors.join('; ') };
        }
        return { success: true, persona: (result as { persona: CustomPersonaConfig }).persona };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  ipcMain.handle(
    'orchestrator:delete-custom-persona',
    async (_event, id: string) => {
      try {
        const result = deleteCustomPersona(id);
        if (!result.success) {
          return { success: false, error: (result as { error: string }).error };
        }
        return { success: true };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:switch-agent ──────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:switch-agent',
    async (_event, agentId: string) => {
      try {
        getAgent(agentId);
        activeAgent = agentId as AgentId;
        return { success: true };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:set-dual-model ──────────────────────────────────────────
  ipcMain.handle('orchestrator:set-dual-model', async (_event, enabled: boolean) => {
    try {
      // Only persist to settings — do NOT mutate the shared global agent definition
      // as that would permanently change the agent's tier routing for all future uses
      if (providerRegistry) {
        const settings = providerRegistry.getSettings();
        settings.dualModelEnabled = enabled;
        saveProviderSettings(settings);
      }
      log.info('[orchestrator:set-dual-model] ' + activeAgent + ' -> ' + (enabled ? 'enabled' : 'disabled'));
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:set-dual-model-config ───────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-dual-model-config',
    async (
      _event,
      config: {
        tier1Model: string;
        tier2Model: string;
        tier1Provider?: ProviderId;
        tier2Provider?: ProviderId;
      },
    ) => {
      try {
        if (!modelManager) {
          return { success: false, error: 'Model manager not initialized' };
        }
        modelManager.setTierModelOverrides(
          config.tier1Model || null,
          config.tier2Model || null,
          config.tier1Provider ?? null,
          config.tier2Provider ?? null,
        );
        if (providerRegistry) {
          const settings = providerRegistry.getSettings();
          settings.tierModel1 = config.tier1Model || '';
          settings.tierModel2 = config.tier2Model || '';
          // Prefer explicit provider; fall back to model registry lookup
          const allModels = modelManager.getModels();
          const m1 = config.tier1Provider
            ? allModels.find((m) => m.id === config.tier1Model && m.provider === config.tier1Provider)
            : allModels.find((m) => m.id === config.tier1Model);
          const m2 = config.tier2Provider
            ? allModels.find((m) => m.id === config.tier2Model && m.provider === config.tier2Provider)
            : allModels.find((m) => m.id === config.tier2Model);
          settings.tierProvider1 = config.tier1Model ? (config.tier1Provider ?? m1?.provider) : undefined;
          settings.tierProvider2 = config.tier2Model ? (config.tier2Provider ?? m2?.provider) : undefined;
          saveProviderSettings(settings);
        }
        log.info(
          '[orchestrator:set-dual-model-config] tier1=' +
            (config.tier1Provider ? `${config.tier1Provider}/` : '') +
            config.tier1Model +
            ' tier2=' +
            (config.tier2Provider ? `${config.tier2Provider}/` : '') +
            config.tier2Model,
        );
        return { success: true };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:set-single-gpu-parallel ─────────────────────────────────
  ipcMain.handle('orchestrator:set-single-gpu-parallel', async (_event, enabled: boolean) => {
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    const settings = providerRegistry.getSettings();
    settings.singleGpuParallelEnabled = enabled;
    saveProviderSettings(settings);
    // Propagate to OllamaProvider so its safety net respects parallel mode
    const ollamaProvider = providerRegistry.getProvider('ollama');
    if (ollamaProvider && 'setSingleGpuParallel' in ollamaProvider) {
      (ollamaProvider as { setSingleGpuParallel: (v: boolean) => void }).setSingleGpuParallel(enabled);
    }
    log.info('[orchestrator:set-single-gpu-parallel] ' + (enabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-max-loaded-models ──────────────────────────────────
  ipcMain.handle('orchestrator:set-max-loaded-models', async (_event, count: number) => {
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    if (count < 1 || count > 4) return { success: false, error: 'Must be 1-4' };
    const settings = providerRegistry.getSettings();
    settings.ollamaMaxLoadedModels = count;
    saveProviderSettings(settings);
    log.info('[orchestrator:set-max-loaded-models] ' + count);
    return { success: true };
  });

  // ── orchestrator:set-ralph-loop ──────────────────────────────────────────
  ipcMain.handle('orchestrator:set-ralph-loop', async (_event, enabled: boolean) => {
    ralphLoopEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.ralphLoopEnabled = ralphLoopEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-ralph-loop] ' + (ralphLoopEnabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-browser-verify ─────────────────────────────────────────
  ipcMain.handle('orchestrator:set-browser-verify', async (_event, enabled: boolean) => {
    browserVerifyEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.browserVerifyEnabled = browserVerifyEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-browser-verify] ' + (browserVerifyEnabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-auto-approve ──────────────────────────────────────────
  ipcMain.handle('orchestrator:set-auto-approve', async (_event, enabled: boolean) => {
    autoApproveEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.autoApprove = autoApproveEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-auto-approve] ' + (autoApproveEnabled ? 'enabled' : 'disabled') +
      (isRunning ? ' — applies to the running agent from its next tool call' : ''));
    if (autoApproveEnabled) {
      const released = approveAllPending();
      if (released > 0) log.info('[orchestrator:set-auto-approve] Approved ' + released + ' waiting approval request(s)');
    }
    return { success: true };
  });

  // ── permissions:* & hooks:* — Settings ▸ Permissions ───────────────────────
  registerPermissionsAndHooksIpc({
    ipcMain,
    getAutoApprove: () => autoApproveEnabled,
    setAutoApprove: (v: boolean) => {
      autoApproveEnabled = v;
    },
    approveAllPending,
    getToolRegistry: () => toolRegistry,
    getProviderRegistry: () => providerRegistry,
    getSessionCwd: () => sessionManager?.getCwd() ?? process.cwd(),
  });

  // ── orchestrator:set-path-jail-override ─────────────────────────────────────
  ipcMain.handle('orchestrator:set-path-jail-override', async (_event, enabled: boolean) => {
    pathJailOverrideEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.pathJailOverride = pathJailOverrideEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-path-jail-override] ' + (pathJailOverrideEnabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-secret-redaction ──────────────────────────────────────
  ipcMain.handle('orchestrator:set-secret-redaction', async (_event, enabled: boolean) => {
    const next = !!enabled;
    const prevRuntime = isSecretRedactionEnabled();
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      const prevSetting = settings.secretRedactionEnabled;
      settings.secretRedactionEnabled = next;
      const saved = saveProviderSettings(settings);
      if (!saved) {
        settings.secretRedactionEnabled = prevSetting;
        setSecretRedactionEnabled(prevRuntime);
        log.error('[orchestrator:set-secret-redaction] Failed to persist setting; rolled back');
        return {
          success: false,
          error: 'Failed to save secret redaction setting to disk',
          secretRedactionEnabled: prevRuntime,
        };
      }
    }
    setSecretRedactionEnabled(next);
    log.info('[orchestrator:set-secret-redaction] ' + (next ? 'enabled' : 'disabled'));
    return { success: true, secretRedactionEnabled: next };
  });

  // ── orchestrator:set-fallback-providers ────────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-fallback-providers',
    async (_event, fallbacks: Array<{ provider: ProviderId; model: string }>) => {
      try {
        if (!providerRegistry) return { success: false, error: 'Not initialized' };
        const clean = Array.isArray(fallbacks)
          ? fallbacks
              .filter((f) => f && typeof f.provider === 'string' && typeof f.model === 'string' && f.model.trim())
              .map((f) => ({ provider: f.provider, model: f.model.trim() }))
          : [];
        const settings = providerRegistry.getSettings();
        settings.fallbackProviders = clean;
        saveProviderSettings(settings);
        return { success: true, fallbackProviders: clean };
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // ── orchestrator:check-fallbacks ───────────────────────────────────────────
  ipcMain.handle('orchestrator:check-fallbacks', async () => {
    try {
      if (!providerRegistry) return { success: false, error: 'Not initialized' };
      return { success: true, fallbacks: providerFailover.checkFallbackProviders(providerRegistry) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── orchestrator:set-idle-compact ──────────────────────────────────────────
  ipcMain.handle('orchestrator:set-idle-compact', async (_event, seconds: number) => {
    try {
      if (!providerRegistry) return { success: false, error: 'Not initialized' };
      const clean = Number.isFinite(seconds) && seconds > 0 ? Math.max(30, Math.round(seconds)) : 0;
      const settings = providerRegistry.getSettings();
      settings.idleCompactAfterSeconds = clean;
      saveProviderSettings(settings);
      return { success: true, idleCompactAfterSeconds: clean };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── orchestrator:get-cache-clock ───────────────────────────────────────────
  ipcMain.handle('orchestrator:get-cache-clock', async () => {
    const sid = sessionManager?.getSessionId() ?? 'default';
    return { success: true, clock: getCacheWindow(sid) };
  });

  // Mark any leftover 'running' sub-agents from a prior crash/quit as 'interrupted'
  try { subagentStore.sweepStaleRunning(); } catch { /* best-effort */ }

  // ── orchestrator:list-subagents ────────────────────────────────────────────
  ipcMain.handle('orchestrator:list-subagents', async (_event, parentSessionId?: string) => {
    try {
      return { success: true, subagents: subagentStore.listRuns(parentSessionId) };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── orchestrator:background-activities-* & preferences ───────────────────
  ipcMain.handle('orchestrator:background-activities-list', async () => {
    const settings = providerRegistry?.getSettings();
    return {
      success: true,
      activities: backgroundActivityRegistry.list(),
      passiveOptimizationEnabled: settings?.passiveOptimizationEnabled === true,
      llmMemoryExtractionEnabled: settings?.llmMemoryExtractionEnabled === true,
    };
  });

  ipcMain.handle('orchestrator:background-activity-stop', async (_event, id: string) => {
    const stopped = typeof id === 'string' && id.trim() ? backgroundActivityRegistry.cancel(id.trim()) : false;
    log.info(`[orchestrator:background-activity-stop] id=${id} stopped=${stopped}`);
    return {
      success: true,
      stopped,
      activities: backgroundActivityRegistry.list(),
    };
  });

  ipcMain.handle('orchestrator:background-activity-stop-all', async () => {
    const stoppedCount = backgroundActivityRegistry.cancelAll();
    log.info(`[orchestrator:background-activity-stop-all] stoppedCount=${stoppedCount}`);
    return {
      success: true,
      stoppedCount,
      activities: backgroundActivityRegistry.list(),
    };
  });

  ipcMain.handle(
    'orchestrator:set-background-preferences',
    async (
      _event,
      prefs: { passiveOptimizationEnabled?: boolean; llmMemoryExtractionEnabled?: boolean },
    ) => {
      if (!providerRegistry) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      const settings = providerRegistry.getSettings();
      const prevPassive = settings.passiveOptimizationEnabled;
      const prevMemExtract = settings.llmMemoryExtractionEnabled;

      const nextPassive =
        typeof prefs?.passiveOptimizationEnabled === 'boolean'
          ? prefs.passiveOptimizationEnabled
          : settings.passiveOptimizationEnabled === true;
      const nextMemExtract =
        typeof prefs?.llmMemoryExtractionEnabled === 'boolean'
          ? prefs.llmMemoryExtractionEnabled
          : settings.llmMemoryExtractionEnabled === true;

      settings.passiveOptimizationEnabled = nextPassive;
      settings.llmMemoryExtractionEnabled = nextMemExtract;
      const saved = saveProviderSettings(settings);
      if (!saved) {
        settings.passiveOptimizationEnabled = prevPassive;
        settings.llmMemoryExtractionEnabled = prevMemExtract;
        passiveOptimizer?.setEnabled(prevPassive === true);
        return {
          success: false,
          error: 'Failed to save background preferences to disk',
          passiveOptimizationEnabled: prevPassive === true,
          llmMemoryExtractionEnabled: prevMemExtract === true,
        };
      }

      passiveOptimizer?.setEnabled(nextPassive);
      log.info(
        `[orchestrator:set-background-preferences] passiveOptimization=${nextPassive}, llmMemoryExtraction=${nextMemExtract}`,
      );
      return {
        success: true,
        passiveOptimizationEnabled: nextPassive,
        llmMemoryExtractionEnabled: nextMemExtract,
      };
    },
  );

  // ── Goal Workflow & Geometric Reasoner dedicated config / contract IPC ──
  ipcMain.handle('orchestrator:get-goal-workflow-config', async () => {
    const raw = (providerRegistry?.getSettings() as { goalWorkflowConfig?: Partial<GoalWorkflowConfig> } | undefined)?.goalWorkflowConfig;
    return {
      success: true,
      config: normalizeGoalWorkflowConfig(raw),
    };
  });

  ipcMain.handle(
    'orchestrator:set-goal-workflow-config',
    async (_event, patch: Partial<GoalWorkflowConfig>) => {
      if (!providerRegistry) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      const settings = providerRegistry.getSettings() as import('./settings-persistence').ProviderSettingsFile;
      const prevConfig = normalizeGoalWorkflowConfig(settings.goalWorkflowConfig);
      const nextConfig = normalizeGoalWorkflowConfig({
        ...prevConfig,
        ...(patch && typeof patch === 'object' ? patch : {}),
      });
      settings.goalWorkflowConfig = nextConfig;
      const saved = saveProviderSettings(settings);
      if (!saved) {
        settings.goalWorkflowConfig = prevConfig;
        return {
          success: false,
          error: 'Failed to save goal workflow settings to disk',
          config: prevConfig,
        };
      }
      log.info(
        `[orchestrator:set-goal-workflow-config] pin=${nextConfig.pinGoalInCompaction}, enrich=${nextConfig.autoEnrichContext}, icm=${nextConfig.icmKickoffEnabled}, strictTools=${nextConfig.strictDeterministicTools}, gate=${nextConfig.geometricGateEnabled} (${nextConfig.gateStrictness}, retries=${nextConfig.maxRemediationRetries})`,
      );
      return { success: true, config: nextConfig };
    },
  );

  ipcMain.handle('orchestrator:get-goal-contract', async () => {
    return {
      success: true,
      contract: sessionManager?.getGoalContract() ?? null,
    };
  });

  ipcMain.handle('orchestrator:clear-goal-contract', async () => {
    if (!sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    sessionManager.setGoalContract(null);
    if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
      orchestratorWindow.webContents.send('orchestrator:stream', {
        type: 'goal_update',
        requestId: 'goal-clear',
        contract: null,
      });
    }
    return { success: true, contract: null };
  });
  // ── orchestrator:set-ultrawork ──────────────────────────────────────────
  ipcMain.handle('orchestrator:set-ultrawork', async (_event, enabled: boolean) => {
    ultraworkEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.ultraworkEnabled = ultraworkEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-ultrawork] ' + (ultraworkEnabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-gstack ───────────────────────────────────────────
  ipcMain.handle('orchestrator:set-gstack', async (_event, enabled: boolean) => {
    gstackEnabled = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.gstackEnabled = gstackEnabled;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-gstack] ' + (gstackEnabled ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-use-full-prompt ──────────────────────────────────────
  ipcMain.handle('orchestrator:set-use-full-prompt', async (_event, enabled: boolean) => {
    useFullSystemPrompt = !!enabled;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.useFullSystemPrompt = useFullSystemPrompt;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-use-full-prompt] ' + (useFullSystemPrompt ? 'enabled' : 'disabled'));
    return { success: true };
  });

  // ── orchestrator:set-mythos-loop-count ─────────────────────────────────────
  ipcMain.handle('orchestrator:set-mythos-loop-count', async (_event, count: number) => {
    const clamped = Math.max(1, Math.min(50, Math.round(count)));
    mythosLoopCount = clamped;
    if (providerRegistry) {
      const settings = providerRegistry.getSettings();
      settings.mythosLoopCount = mythosLoopCount;
      saveProviderSettings(settings);
    }
    log.info('[orchestrator:set-mythos-loop-count] set to ' + mythosLoopCount);
    return { success: true };
  });

  // ── orchestrator:set-llamacpp-config ─────────────────────────────────────────
  ipcMain.handle('orchestrator:set-llamacpp-config', async (_event, config: { mode?: 'binary' | 'server'; baseUrl?: string; apiKey?: string; binaryPath?: string; args?: string[]; cwd?: string; contextSize?: number; flashAttention?: boolean; kvCacheType?: string; parallelSlots?: number; tier1Model?: string; tier2Model?: string; tier3Model?: string; tierRoutingEnabled?: boolean; modelsDir?: string }) => {
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    const mode = config.mode ?? 'binary';
    if (mode === 'server' && !config.baseUrl?.trim()) {
      return { success: false, error: 'Server URL is required when using server mode' };
    }
    // Accept a bare host, host:port or full URL and store the normalised form.
    const serverUrl = mode === 'server' ? normalizeLlamaCppUrl(config.baseUrl) : null;
    if (mode === 'server' && !serverUrl) {
      return { success: false, error: 'Invalid llama.cpp server URL "' + (config.baseUrl ?? '') + '". Use host:port or a full URL — e.g. 192.168.1.10:8080' };
    }
    if (mode === 'binary' && !config.binaryPath?.trim()) {
      return { success: false, error: 'Binary path is required when using binary mode' };
    }
    const argsCheck = sanitizeLlamaCliArgs(config.args);
    if (!argsCheck.ok) {
      return { success: false, error: argsCheck.error };
    }
    const settings = providerRegistry.getSettings();
    const prevProvider: ProviderConfig | undefined = settings.providers.llamacpp
      ? {
          ...settings.providers.llamacpp,
          llamacpp: settings.providers.llamacpp.llamacpp
            ? {
                ...settings.providers.llamacpp.llamacpp,
                args: [...(settings.providers.llamacpp.llamacpp.args ?? [])],
              }
            : undefined,
        }
      : undefined;
    if (!settings.providers.llamacpp) {
      settings.providers.llamacpp = { id: 'llamacpp', enabled: false };
    }
    if (serverUrl && prevProvider && serverUrl !== resolveLlamaCppServer(prevProvider).baseUrl) {
      if (prevProvider.apiKey && config.apiKey === undefined) {
        return { success: false, error: 'Enter a key for the new llama.cpp server or clear the saved key.' };
      }
      delete settings.providers.llamacpp.apiKeys;
    }
    settings.providers.llamacpp.enabled = true;
    if (serverUrl) {
      // Keep the outer URL in step with the nested one: several readers only look
      // at the outer field, which otherwise stays on the localhost default.
      settings.providers.llamacpp.baseUrl = serverUrl;
    }
    if (typeof config.apiKey === 'string') {
      // '' clears the key (server restarted without --api-key); undefined leaves it.
      settings.providers.llamacpp.apiKey = config.apiKey.trim();
    }
    const prevChatUrl = normalizeLlamaCppUrl(prevProvider?.llamacpp?.baseUrl ?? prevProvider?.baseUrl);
    const nextChatUrl = serverUrl ?? normalizeLlamaCppUrl(config.baseUrl);
    const keepDecoupled = Boolean(prevProvider?.llamacpp?.embeddingDecoupled) && (!nextChatUrl || nextChatUrl === prevChatUrl);
    settings.providers.llamacpp.llamacpp = {
      mode: config.mode ?? 'binary',
      baseUrl: serverUrl ?? config.baseUrl,
      binaryPath: config.binaryPath ?? '',
      args: argsCheck.args !== undefined ? argsCheck.args : (prevProvider?.llamacpp?.args ?? []),
      cwd: config.cwd,
      contextSize: config.contextSize ?? settings.providers.llamacpp.llamacpp?.contextSize ?? 32768,
      flashAttention: config.flashAttention ?? true,
      kvCacheType: config.kvCacheType,
      parallelSlots: config.parallelSlots,
      tier1Model: config.tier1Model,
      tier2Model: config.tier2Model,
      tier3Model: config.tier3Model,
      tierRoutingEnabled: config.tierRoutingEnabled,
      modelsDir: config.modelsDir,
      ...(keepDecoupled
        ? {
            embeddingDecoupled: true,
            embeddingBaseUrl: prevProvider?.llamacpp?.embeddingBaseUrl,
            embeddingApiKey: prevProvider?.llamacpp?.embeddingApiKey,
          }
        : {}),
    };
    const llamacppProvider = providerRegistry.getProvider('llamacpp');
    providerRegistry.configureProvider('llamacpp', settings.providers.llamacpp);
    const tiers = [config.tier1Model, config.tier2Model, config.tier3Model].filter(Boolean);
    const tieringNote = config.tierRoutingEnabled && tiers.length > 0 ? ` [3-tier: ${tiers.join(' + ')}]` : '';
    const persisted = saveProviderSettings(settings);
    if (!persisted) {
      if (prevProvider) {
        providerRegistry.configureProvider('llamacpp', prevProvider);
      }
      return {
        success: false,
        persisted: false,
        error: 'Failed to persist llama.cpp settings to disk; live provider configuration was rolled back',
      };
    }
    const llamacppEmbedServer = resolveLlamaCppEmbeddingServer(settings.providers.llamacpp);
    getEmbeddingService()?.setLlamaCppServer(llamacppEmbedServer.baseUrl, llamacppEmbedServer.apiKey);
    log.info('[orchestrator:set-llamacpp-config] mode=' + (config.mode ?? 'binary') + ' baseUrl=' + (config.baseUrl ?? 'local') + ' binary=' + (config.binaryPath ?? '') + tieringNote);

    if (config.mode === 'server' && config.baseUrl) {
      try {
        await providerRegistry.refreshProviderModels('llamacpp');
        if (modelManager) {
          modelManager.assignModelsToAgents();
        }
        if (providerRegistry.consumeSettingsReconciled()) {
          saveProviderSettings(providerRegistry.getSettings());
        }
      } catch (refreshErr: unknown) {
        const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
        log.warn('[orchestrator:set-llamacpp-config] Model refresh failed: ' + msg);
      }
      // Reachable-but-refused is the one failure the user can fix from this dialog.
      const authFailure = llamacppProvider && 'getLastAuthFailure' in llamacppProvider
        ? (llamacppProvider as { getLastAuthFailure: () => string | null }).getLastAuthFailure()
        : null;
      if (authFailure) {
        return { success: false, error: authFailure };
      }
    }

    return { success: true, modelCount: providerRegistry.getProviderModels('llamacpp').length };
  });

  // ── orchestrator:llamacpp-list-models ─────────────────────────────
  ipcMain.handle('orchestrator:llamacpp-list-models', async () => {
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    const llamacppProvider = providerRegistry.getProvider('llamacpp');
    if (!llamacppProvider) return { success: false, error: 'Provider not found' };
    try {
      const models = await llamacppProvider.listModels();
      return { success: true, models };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── system:gpu-stats ──────────────────────────────────────────────────
  ipcMain.handle('system:gpu-stats', async () => {
    const { getSystemResources } = await import('./gpu-monitor');
    const ollamaConf = providerRegistry?.getSettings()?.providers?.ollama;
    const ollamaUrl = ollamaConf?.enabled === false
      ? null
      : (normalizeOllamaEndpoint(ollamaConf?.baseUrl) ?? DEFAULT_OLLAMA_URL);
    return getSystemResources(ollamaUrl);
  });

  // ── orchestrator:sessions ──────────────────────────────────────────────
  ipcMain.handle('orchestrator:sessions', async () => {
    try {
      const sessions = SessionManager.listSessions(SESSIONS_DIR);
      return {
        success: true,
        sessions: sessions.map((s) => ({
          id: s.id,
          name: s.name,
          cwd: s.cwd,
          created: s.created.toISOString(),
          modified: s.modified.toISOString(),
          messageCount: s.messageCount,
          firstMessage: s.firstMessage,
        })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:sessions] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:clear-sessions ────────────────────────────────────────
  ipcMain.handle('orchestrator:clear-sessions', async () => {
    try {
      const filesRemoved = SessionManager.clearAllSessions(SESSIONS_DIR);

      // Also clear sessions from the SQLite database if available
      let dbRemoved = 0;
      if (sessionDb) {
        dbRemoved = sessionDb.clearAllSessions();
      }

      // Create a fresh session so the orchestrator is still usable
      const cwd = sessionManager?.getCwd() ?? process.cwd();
      sessionManager = SessionManager.create(cwd, SESSIONS_DIR);
      if (sessionDb) {
        sessionManager.setSessionDb(sessionDb);
      }
      rebuildAgentLoop();

      log.info(`[orchestrator:clear-sessions] Cleared ${filesRemoved} files, ${dbRemoved} DB rows`);
      return { success: true, sessionId: sessionManager.getSessionId(), filesRemoved, dbRemoved };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:clear-sessions] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:clear-tasks ────────────────────────────────────────
  ipcMain.handle('orchestrator:clear-tasks', async () => {
    try {
      const sm = sessionManager;
      if (!sm) {
        return { success: false, error: 'No active session manager' };
      }
      const { TaskPersistence } = require('./task-persistence');
      const tp = new TaskPersistence(orchestratorCwd);
      const deleted = tp.deleteTaskFile(sm.getSessionId());
      sm.clearTaskState();
      log.info(`[orchestrator:clear-tasks] Deleted task file: ${deleted}, cleared session task_state entries`);
      return { success: true, deleted };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:clear-tasks] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // Persist an explicit task list (used by granular cleanup: delete-one / clear-by-status).
  ipcMain.handle('orchestrator:tasks:update', async (_e, tasks: TaskItem[]) => {
    try {
      const sm = sessionManager;
      if (!sm) return { success: false, error: 'No active session manager' };
      const { TaskPersistence } = require('./task-persistence');
      const tp = new TaskPersistence(orchestratorCwd);
      tp.writeTaskFile(sm.getSessionId(), tasks);
      sm.appendCustom('task_state', tasks);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:tasks:update] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // Clear ALL task files for the current project (the task dir is project-scoped).
  ipcMain.handle('orchestrator:tasks:clear-project', async () => {
    try {
      const sm = sessionManager;
      if (!sm) return { success: false, error: 'No active session manager' };
      const { TaskPersistence } = require('./task-persistence');
      const tp = new TaskPersistence(orchestratorCwd);
      const count = tp.clearAll();
      sm.clearTaskState();
      log.info(`[orchestrator:tasks:clear-project] Removed ${count} task file(s) for project ${orchestratorCwd}`);
      return { success: true, count };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:tasks:clear-project] Error:', msg);
      return { success: false, error: msg };
    }
  });

  let syncWorkspaceQueue: Promise<unknown> = Promise.resolve();
  const syncWorkspaceForCwd = (targetCwd: string): Promise<{ success: boolean; cwd?: string; error?: string }> => {
    const run = async (): Promise<{ success: boolean; cwd?: string; error?: string }> => {
      const wsResult = await workspaceManager.setCwd(targetCwd);
      if (!wsResult.success) {
        return { success: false, error: wsResult.error || ('Directory does not exist: ' + targetCwd) };
      }
      const resolvedCwd = wsResult.cwd;
      orchestratorCwd = resolvedCwd;
      resetTicketSystem(resolvedCwd);

      const graphifyService = await resetGraphifyService(resolvedCwd);
      void graphifyService.initialize().then((status) => {
        log.info(`[Graphify] CWD-change check: installed=${status.installed}, graphBuilt=${status.graphBuilt}, nodes=${status.nodeCount}, edges=${status.edgeCount}`);
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:graphify-startup-status', status);
        }
      }).catch((err: unknown) => {
        log.warn('[Graphify] CWD-change check failed:', err instanceof Error ? err.message : String(err));
      });

      const sr = new SkillRegistry();
      sr.loadDefaults(resolvedCwd);
      skillRegistry = sr;

      const pt = new PromptTemplateRegistry();
      pt.loadDefaults(resolvedCwd);
      pt.loadSpecKitTemplates();
      pt.loadIcmTemplates();
      pt.loadWorkflowTemplates();
      templateRegistry = pt;

      if (metaHarnessRunner) {
        if (metaHarnessRunner.isRunning()) {
          metaHarnessRunner.queueWorkspaceUpdate(resolvedCwd, sr, pt);
        } else {
          metaHarnessRunner.updateWorkspace(resolvedCwd, sr, pt);
        }
      }

      undoManager = new UndoManager();
      memoryStore = new MemoryStore(resolvedCwd);
      if (toolRegistry) {
        const { createCompileBrainTool } = require('./tools/compile-brain');
        toolRegistry.register(createCompileBrainTool(memoryStore));
      }
      return { success: true, cwd: resolvedCwd };
    };
    const next = syncWorkspaceQueue.then(run, run);
    syncWorkspaceQueue = next.catch(() => {});
    return next;
  };

  // ── orchestrator:load-session ──────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:load-session',
    async (_event, sessionId: string) => {
      try {
        if (!sessionId || !/^[a-zA-Z0-9._-]+$/.test(sessionId)) {
          return {
            success: false,
            error: 'Invalid session ID: ' + String(sessionId),
          };
        }
        const sessionFile = join(SESSIONS_DIR, sessionId + '.jsonl');
        if (!existsSync(sessionFile)) {
          return {
            success: false,
            error: 'Session file not found: ' + sessionId,
          };
        }

        const loaded = SessionManager.loadSession(sessionFile);
        const loadedCwd = loaded.getCwd();
        if (loadedCwd && existsSync(loadedCwd) && loadedCwd !== orchestratorCwd) {
          await syncWorkspaceForCwd(loadedCwd);
        }

        sessionManager = loaded;
        if (sessionDb) {
          sessionManager.setSessionDb(sessionDb);
        }
        rebuildAgentLoop();

        return {
          success: true,
          cwd: sessionManager.getCwd() || orchestratorCwd,
          ...getWorkspaceWorkflowSnapshot(),
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:load-session] Error:', msg);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:new-session ───────────────────────────────────────────
  ipcMain.handle('orchestrator:new-session', async (_event, targetCwd?: string) => {
    const sm = sessionManager;
    if (!sm) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const explicitCwd = typeof targetCwd === 'string' && targetCwd.trim().length > 0
      ? targetCwd.trim()
      : undefined;
    const switchingProject = Boolean(explicitCwd && explicitCwd !== orchestratorCwd);

    // Capture pending tasks from the outgoing session (only when staying in the same project)
    let pendingTasks: TaskItem[] = [];
    if (!switchingProject) {
      try {
        const branch = sm.getBranch();
        for (let i = branch.length - 1; i >= 0; i--) {
          const entry = branch[i];
          if (entry.type === 'custom' && entry.customType === 'task_state' && Array.isArray(entry.data)) {
            // Keep only tasks that are NOT completed
            pendingTasks = (entry.data as TaskItem[]).filter(t => t.status !== 'completed');
            break;
          }
        }
      } catch (e) {
        log.warn('[IPC] Failed to extract pending tasks for new session:', e);
      }
    }

    // Clean up ephemeral per-session state (spill files, read tracker, hydrated tools, computer-use loop state) (D-24, D-61)
    try {
      const outgoingSessionId = sm.getSessionId();
      if (outgoingSessionId) {
        cleanupSessionSpills(outgoingSessionId);
        clearPostEditDiagnosticCache(outgoingSessionId);
        fileStateTracker.clearSession(outgoingSessionId);
        clearHydratedToolsForSession(outgoingSessionId);
        clearCacheClock(outgoingSessionId);
      }
      resetComputerUseLoopState();
    } catch (cleanErr: unknown) {
      log.debug('[IPC] Outgoing session cleanup warning:', cleanErr instanceof Error ? cleanErr.message : String(cleanErr));
    }

    // Summarize outgoing session before creating new one
    if (memoryStore && sm) {
      try {
        const currentSessionId = sm.getSessionId();
        const entries = sm.getEntries();
        const msgs: Array<{ role: string; content: string }> = [];
        for (const entry of entries) {
          if (entry.type === 'message') {
            msgs.push({ role: entry.message.role, content: entry.message.content });
          }
        }
        if (msgs.length > 2) {
          memoryStore.summarizeSession(msgs, currentSessionId);
        }
        memoryStore.decayMemories();
        tryAutoCompileBrain();
      } catch (e: unknown) {
        log.warn('[IPC] Failed to summarize session:', e);
      }
    }

    if (switchingProject && explicitCwd) {
      const synced = await syncWorkspaceForCwd(explicitCwd);
      if (!synced.success || !synced.cwd) {
        return { success: false, error: synced.error || 'Could not switch project directory' };
      }
      sessionManager = SessionManager.create(synced.cwd, SESSIONS_DIR);
      if (sessionDb) {
        sessionManager.setSessionDb(sessionDb);
      }
      rebuildAgentLoop();
      return {
        success: true,
        sessionId: sessionManager.getSessionId(),
        cwd: synced.cwd,
        tasks: [],
        ...getWorkspaceWorkflowSnapshot(),
      };
    }

    // Create a fresh SessionManager instance instead of resetting `sm` in place so any
    // in-flight turn bound to `sm` keeps writing only to its originating session.
    const nextCwd = orchestratorCwd || sm.getCwd();
    const freshSession = SessionManager.create(nextCwd, SESSIONS_DIR);
    if (sessionDb) {
      freshSession.setSessionDb(sessionDb);
    }
    sessionManager = freshSession;
    rebuildAgentLoop();

    // Inject pending tasks into the new session so they persist across sessions.
    // Downgrade in_progress -> pending because the new session does not own any in-flight run.
    const carriedTasks = pendingTasks.map((t) =>
      t.status === 'in_progress' ? { ...t, status: 'pending' as const } : t,
    );
    if (carriedTasks.length > 0) {
      freshSession.appendCustom('task_state', carriedTasks);
      try {
        const { TaskPersistence } = require('./task-persistence');
        const tp = new TaskPersistence(nextCwd);
        tp.writeTaskFile(freshSession.getSessionId(), carriedTasks);
      } catch (e) {
        log.warn('[IPC] Failed to persist carry-over tasks:', e);
      }
    }

    return {
      success: true,
      sessionId: freshSession.getSessionId(),
      cwd: nextCwd,
      tasks: carriedTasks,
      ...getWorkspaceWorkflowSnapshot(),
    };
  });

  // ── orchestrator:fork-session ──────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:fork-session',
    async (_event, entryIdOrIndex?: string | number) => {
      const sm = sessionManager;
      if (!sm) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      try {
        if (typeof entryIdOrIndex === 'string' && entryIdOrIndex.trim()) {
          const newSessionId = sm.forkToNewSession(entryIdOrIndex);
          return { success: true, sessionId: newSessionId, newSessionId };
        }
        const upTo = typeof entryIdOrIndex === 'number' ? entryIdOrIndex : undefined;
        const forked = sm.forkSession(upTo);
        return { success: true, sessionId: forked.newSessionId, ...forked };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:undo-turns ────────────────────────────────────────────
  ipcMain.handle('orchestrator:undo-turns', async () => {
    if (!undoManager) {
      return { success: true, turns: [] };
    }
    return { success: true, turns: undoManager.getUndoableTurns() };
  });

  // ── orchestrator:compact ──────────────────────────────────────────────
  ipcMain.handle('orchestrator:compact', async () => {
    if (!orchestratorManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    // Use activeEngine instead of hardcoded 'legacy' - compact works for all engines
    const activeLoop = orchestratorManager.getEngine(activeEngine);
    if (!activeLoop || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning) {
      return { success: false, error: 'Cannot compact while agent is running' };
    }

    try {
      const requestId = randomUUID();
      const abort = new AbortController();
      const loop = activeLoop as Partial<ICompactable>;
      const mm = loop.getModelManager?.() ?? modelManager;
      const activeAgentDef = getAgent(activeAgent);
      const assignment = mm?.getAssignment(activeAgent);
      const modelName = assignment?.modelName ?? activeAgentDef.defaultModel ?? 'unknown';
      const contextLimit = resolveEffectiveContextLimit({
        modelInfo: mm?.getModel(modelName),
        providerId: assignment?.provider ?? providerRegistry?.getSettings().defaultProvider,
        settings: providerRegistry?.getSettings(),
      });

      if (typeof loop.forceCompact === 'function') {
        await loop.forceCompact(requestId, contextLimit, abort.signal, activeAgent);
        tryAutoCompileBrain();
        return { success: true };
      }
      return { success: false, error: `Engine ${activeEngine} does not support compaction` };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:compact] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:set-compaction-mode ──────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-compaction-mode',
    async (_event, mode: string) => {
      if (!providerRegistry) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      if (mode !== 'deterministic' && mode !== 'hybrid' && mode !== 'model') {
        return {
          success: false,
          error: `Invalid compaction mode: ${String(mode)} (expected 'deterministic' | 'hybrid' | 'model')`,
        };
      }
      try {
        const settings = providerRegistry.getSettings();
        const prevMode = settings.compactionMode;
        settings.compactionMode = mode;
        const saved = saveProviderSettings(settings);
        if (!saved) {
          settings.compactionMode = prevMode;
          return { success: false, error: 'Failed to persist compaction mode to disk' };
        }
        log.info(`[orchestrator] Compaction mode set to: ${mode}`);
        return { success: true, compactionMode: mode };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:set-compaction-mode] Error:', msg);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:undo ─────────────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:undo',
    async (_event, turnEntryId: string, mode: 'conversation' | 'full') => {
      const sm = sessionManager;
      if (!sm || !undoManager) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const parentEntryId = undoManager.getParentEntryId(turnEntryId);
      if (parentEntryId === undefined) {
        return { success: false, error: 'Turn not found in undo history' };
      }

      // Revert file changes if full undo requested
      let revertedFiles: string[] = [];
      if (mode === 'full') {
        const files = undoManager.revertFiles(turnEntryId);
        if (files === null) {
          return { success: false, error: 'Failed to revert files' };
        }
        revertedFiles = files;
      }

      // Fork the session to before the user message
      if (parentEntryId !== null) {
        try {
          sm.fork(parentEntryId);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          return { success: false, error: 'Failed to fork session: ' + msg };
        }
      } else {
        // parentEntryId is null — this is the first turn; reset the session
        sm.newSession();
      }

      return { success: true, revertedFiles };
    },
  );

  // ── orchestrator:memories ─────────────────────────────────────────────
  ipcMain.handle('orchestrator:memories', async () => {
    if (!memoryStore) {
      return { success: true, entries: [] };
    }
    return { success: true, entries: memoryStore.list().map(e => ({ ...e, category: e.type })) };
  });

  ipcMain.handle('orchestrator:compile-brain', async () => {
    try {
      if (!orchestratorCwd) throw new Error("No workspace loaded");
      if (!memoryStore) throw new Error("Memory store not initialized");
      
      const { BrainCompiler } = require('./brain-compiler');
      const { TaskPersistence } = require('./task-persistence');
      
      const taskPersistence = new TaskPersistence(orchestratorCwd);
      const compiler = new BrainCompiler(orchestratorCwd, taskPersistence, memoryStore);
      compiler.compile();
      return { success: true };
    } catch (e: any) {
      log.error('Failed to compile brain', e);
      return { success: false, error: e.message };
    }
  });

  // ── orchestrator:add-memory ──────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:add-memory',
    async (
      _event,
      entry: { type?: MemoryType; category?: string; content: string; pinned: boolean },
    ) => {
      if (!memoryStore) {
        return { success: false, error: 'Memory store not initialized' };
      }
      // Accept both 'type' (internal) and 'category' (renderer/deprecated) field names
      const memoryType = (entry.type ?? entry.category ?? 'general') as MemoryType;
      const result = await memoryStore.add({ type: memoryType, content: entry.content, pinned: entry.pinned });
      tryAutoCompileBrain();
      return { success: true, entry: { ...result, category: result.type } };
    },
  );

  // ── orchestrator:update-memory ───────────────────────────────────────
  ipcMain.handle(
    'orchestrator:update-memory',
    async (
      _event,
      id: string,
      updates: Partial<Pick<MemoryEntry, 'content' | 'type' | 'pinned'>>,
    ) => {
      if (!memoryStore) {
        return { success: false, error: 'Memory store not initialized' };
      }
      const result = memoryStore.update(id, updates);
      if (!result) {
        return { success: false, error: 'Memory entry not found' };
      }
      tryAutoCompileBrain();
      return { success: true, entry: { ...result, category: result.type } };
    },
  );

  // ── orchestrator:delete-memory ───────────────────────────────────────
  ipcMain.handle(
    'orchestrator:delete-memory',
    async (_event, id: string) => {
      if (!memoryStore) {
        return { success: false, error: 'Memory store not initialized' };
      }
      const deleted = memoryStore.delete(id);
      if (deleted) tryAutoCompileBrain();
      return { success: deleted, error: deleted ? undefined : 'Memory entry not found' };
    },
  );

  // ── orchestrator:import-claude-memories ──────────────────────────────
  ipcMain.handle(
    'orchestrator:import-claude-memories',
    async (_event, memoryDir?: string) => {
      if (!memoryStore) {
        return { success: false, error: 'Memory store not initialized' };
      }
      const encodeClaudeProjectSlug = (p: string): string =>
        p.replace(/[\\/]+/g, '-').replace(/^-+/, '-');
      let dir = memoryDir;
      if (!dir) {
        const candidates = [
          orchestratorCwd ? join(homedir(), '.claude', 'projects', encodeClaudeProjectSlug(orchestratorCwd), 'memory') : '',
          join(homedir(), '.claude', 'projects', encodeClaudeProjectSlug(homedir()), 'memory'),
        ].filter(Boolean);
        dir = candidates.find((c) => fs.existsSync(c)) || candidates[0];
      }
      if (!dir || !fs.existsSync(dir)) {
        return { success: false, error: `Memory directory not found: ${dir}` };
      }

      const TYPE_MAP: Record<string, MemoryType> = {
        user: 'personal',
        feedback: 'correction',
        project: 'project_context',
        reference: 'general',
      };

      const files = fs.readdirSync(dir).filter((f: string) => f.endsWith('.md') && f !== 'MEMORY.md');
      let imported = 0;

      for (const file of files) {
        const raw = fs.readFileSync(join(dir, file), 'utf8');
        const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
        if (!fmMatch) continue;

        const frontmatter = fmMatch[1];
        const body = fmMatch[2].trim();
        if (!body) continue;

        const typeMatch = frontmatter.match(/type:\s*(\w+)/);
        const nameMatch = frontmatter.match(/name:\s*(.+)/);
        const descMatch = frontmatter.match(/description:\s*(.+)/);

        const ccType = typeMatch?.[1] || 'general';
        const vibeType = TYPE_MAP[ccType] || 'general';
        const name = nameMatch?.[1]?.trim() || file.replace('.md', '');
        const desc = descMatch?.[1]?.trim() || '';

        const content = desc ? `[${name}] ${desc}\n\n${body}` : `[${name}]\n\n${body}`;

        await memoryStore.add({
          type: vibeType,
          content,
          pinned: ccType === 'feedback',
          importance: ccType === 'feedback' ? 0.9 : 0.7,
          metadata: { source: 'claude-code', originalFile: file, originalType: ccType },
        });
        imported++;
      }

      return { success: true, imported, total: files.length };
    },
  );

  // ── orchestrator:session-context ───────────────────────────────────────
  ipcMain.handle('orchestrator:session-context', async () => {
    const sm = sessionManager;
    if (!sm) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    // Use getAllDisplayMessages() for the renderer — returns ALL messages
    // chronologically regardless of compaction state. buildSessionContext()
    // is only for LLM context building and would skip compacted entries.
    const displayMessages = sm.getAllDisplayMessages();
    const ctxModel = sm.buildSessionContext().model;

    let tasks: unknown[] | undefined;
    try {
      const branch = sm.getBranch();
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type === 'custom' && entry.customType === 'task_state' && Array.isArray(entry.data)) {
          tasks = entry.data as unknown[];
          break;
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.debug('[orchestrator:session-context] Failed to extract task_state:', msg);
    }

    let agentId: AgentId = 'build';
    try {
      const branch = sm.getBranch();
      for (const entry of branch) {
        if (entry.type === 'agent_change') {
          agentId = entry.agentId;
        }
      }
    } catch (_err: unknown) { /* best effort */ }

    return {
      success: true,
      context: {
        messages: displayMessages,
        agentId,
        model: ctxModel,
        tasks,
      },
    };
  });

  // ── orchestrator:extensions ────────────────────────────────────────────
  ipcMain.handle('orchestrator:extensions', async () => {
    const el = extensionLoader;
    if (!el) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const commands = el.getCommands();
    return {
      success: true,
      extensions: loadedExtensionNames,
      commands: commands.map((c) => ({
        name: c.name,
        description: c.description,
      })),
    };
  });

  // ── orchestrator:reload-extensions ─────────────────────────────────────
  ipcMain.handle('orchestrator:reload-extensions', async () => {
    const tr = toolRegistry;
    if (!tr) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    try {
      if (extensionLoader) {
        extensionLoader.dispose();
      }

      const config = loadConfig();
      const el = new ExtensionLoader(tr, config);
      extensionLoader = el;

      const extResult = await el.loadDefaults();
      if (extResult) {
        loadedExtensionNames = extResult.extensions.map(
          (e: { name: string }) => e.name,
        );
        for (const extErr of extResult.errors) {
          log.warn(
            '[orchestrator] Extension reload error at ' + extErr.path + ': ' + extErr.error,
          );
        }
      }

      rebuildAgentLoop();

      return { success: true, extensions: loadedExtensionNames };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:reload-extensions] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:refresh-cli-tools ─────────────────────────────────────
  ipcMain.handle('orchestrator:refresh-cli-tools', async () => {
    try {
      const tools = refreshDiscoveredTools();
      return {
        success: true,
        count: tools.length,
        tools: tools.map((t) => ({
          packageName: t.packageName,
          version: t.version,
          binaries: t.binaries,
        })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:refresh-cli-tools] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:cli-tools ────────────────────────────────────────────
  ipcMain.handle('orchestrator:cli-tools', async () => {
    try {
      const tools = getDiscoveredTools();
      return {
        success: true,
        count: tools.length,
        tools: tools.map((t) => ({
          packageName: t.packageName,
          version: t.version,
          binaries: t.binaries,
        })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:cli-tools] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // OpenBrain MCP server lifecycle (FIX_PLAN E2) — Vibe-managed instance of the
  // standalone memory MCP server, registered in ProcessRegistry (killed on quit).
  ipcMain.handle('orchestrator:memory-mcp-start', async () => {
    try {
      const pid = memoryMcpManager.start(resolveMemoryMcpLaunch());
      return { success: true, running: memoryMcpManager.isRunning(), pid };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:memory-mcp-start] Error:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:memory-mcp-stop', async () => {
    memoryMcpManager.stop();
    return { success: true, running: memoryMcpManager.isRunning() };
  });

  ipcMain.handle('orchestrator:memory-mcp-status', async () => {
    return { success: true, running: memoryMcpManager.isRunning(), pid: memoryMcpManager.pid };
  });

  // ── orchestrator:skills ────────────────────────────────────────────────
  ipcMain.handle('orchestrator:skills', async () => {
    const sr = skillRegistry;
    if (!sr) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    return {
      success: true,
      skills: sr.list().map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        category: s.category,
        composerButton: s.composerButton,
        hotkey: s.hotkey,
        aliases: s.aliases,
        disableModelInvocation: s.disableModelInvocation,
        resources: s.resources,
      })),
    };
  });

  // ── orchestrator:templates ─────────────────────────────────────────────
  ipcMain.handle('orchestrator:templates', async () => {
    const pt = templateRegistry;
    if (!pt) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    return {
      success: true,
      templates: pt.list().map((t) => ({
        name: t.name,
        description: t.description,
        source: t.source,
        category: t.category,
        composerButton: t.composerButton,
        hotkey: t.hotkey,
        aliases: t.aliases,
      })),
    };
  });

  // ── orchestrator:expand-template ───────────────────────────────────────
  ipcMain.handle(
    'orchestrator:expand-template',
    async (_event, name: string, argsString: string) => {
      const pt = templateRegistry;
      if (!pt) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const args = parseCommandArgs(argsString);
      const expanded = pt.expand(name, args);

      if (expanded === undefined) {
        return { success: false, error: 'Template "' + name + '" not found' };
      }

      return { success: true, content: expanded };
    },
  );

  // ── orchestrator:icm-status / orchestrator:icm-graph / orchestrator:icm-read-file ──
  const generatedIcmGraphRoots = new Set<string>();

  ipcMain.handle('orchestrator:icm-status', async () => {
    const cwd = orchestratorCwd || workspaceManager.getCwd();
    return {
      success: true,
      status: inspectIcmWorkspace(cwd),
    };
  });

  ipcMain.handle('orchestrator:icm-graph', async () => {
    const cwd = orchestratorCwd || workspaceManager.getCwd();
    const res = await buildAndLoadIcmGraph(cwd);
    if (!res.ok) {
      return { success: false, error: res.error };
    }
    if (res.graph.cwd) {
      generatedIcmGraphRoots.add(res.graph.cwd);
    }
    return { success: true, graph: res.graph };
  });

  ipcMain.handle('orchestrator:icm-read-file', async (_event, graphCwd: string, relPath: string) => {
    if (typeof graphCwd !== 'string' || typeof relPath !== 'string') {
      return { success: false, error: 'Invalid arguments for orchestrator:icm-read-file.' };
    }
    let realGraphCwd: string;
    try {
      realGraphCwd = fs.realpathSync(resolve(graphCwd));
    } catch {
      return { success: false, error: 'Graph workspace root does not exist.' };
    }
    // Only allow reads anchored to a graph root actually produced in this session (or current active workspace)
    let activeCanonical = '';
    try {
      const activeCwd = orchestratorCwd || workspaceManager.getCwd();
      if (activeCwd) activeCanonical = fs.realpathSync(resolve(activeCwd));
    } catch {
      // ignore
    }
    if (!generatedIcmGraphRoots.has(realGraphCwd) && realGraphCwd !== activeCanonical) {
      return { success: false, error: 'Refusing to read graph node from unauthorized workspace root.' };
    }
    return readIcmGraphFile(realGraphCwd, relPath);
  });

  const resolveExpectedIcmWorkspace = (
    expectedCwd?: unknown,
  ): { ok: true; cwd: string } | { ok: false; error: string } => {
    const activeCwd = orchestratorCwd || workspaceManager.getCwd();
    if (!activeCwd) return { ok: false, error: 'No active workspace directory.' };
    let realActive: string;
    try {
      realActive = fs.realpathSync(resolve(activeCwd));
    } catch {
      return { ok: false, error: 'Active workspace directory does not exist.' };
    }
    if (typeof expectedCwd === 'string' && expectedCwd.trim()) {
      let realExpected: string;
      try {
        realExpected = fs.realpathSync(resolve(expectedCwd.trim()));
      } catch {
        return { ok: false, error: 'Selected ICM workspace no longer exists; refresh Workflows panel.' };
      }
      if (realExpected !== realActive) {
        return {
          ok: false,
          error: 'Workspace changed since this ICM view was loaded; refresh Workflows panel and retry.',
        };
      }
    }
    return { ok: true, cwd: realActive };
  };

  ipcMain.handle(
    'orchestrator:icm-check-stage',
    async (_event, contextFile: string, mode?: 'auto' | 'pass' | 'fail', reason?: string, expectedCwd?: string) => {
      if (typeof contextFile !== 'string' || !contextFile.trim()) {
        return { success: false, error: 'Missing stage contextFile.' };
      }
      const safeMode = mode === 'pass' || mode === 'fail' ? mode : 'auto';
      const ws = resolveExpectedIcmWorkspace(expectedCwd);
      if (!ws.ok) return { success: false, error: ws.error };
      const res = await runIcmStageCheck({
        cwd: ws.cwd,
        contextRelPath: contextFile.trim(),
        mode: safeMode,
        reason: typeof reason === 'string' ? reason : undefined,
      });
      return {
        success: res.success,
        status: res.status,
        reason: res.reason,
        checkFile: res.checkFile,
        output: res.output,
        keepOutViolations: res.keepOutViolations,
        error: res.error,
      };
    },
  );

  ipcMain.handle(
    'orchestrator:icm-instantiate-template',
    async (_event, templateName: string, destinationRelPath: string, instanceName?: string, expectedCwd?: string) => {
      if (typeof templateName !== 'string' || typeof destinationRelPath !== 'string') {
        return { success: false, error: 'Invalid arguments for template instantiation.' };
      }
      const ws = resolveExpectedIcmWorkspace(expectedCwd);
      if (!ws.ok) return { success: false, error: ws.error };
      const res = instantiateIcmTemplate({
        cwd: ws.cwd,
        templateName: templateName.trim(),
        destinationRelPath: destinationRelPath.trim(),
        instanceName: typeof instanceName === 'string' ? instanceName.trim() : undefined,
      });
      if (!res.ok) {
        return { success: false, error: res.error };
      }
      return {
        success: true,
        createdPaths: res.createdPaths,
        primaryFile: res.primaryFile,
      };
    },
  );

  ipcMain.handle('orchestrator:icm-snapshot-stage', async (_event, contextFile: string, expectedCwd?: string) => {
    if (typeof contextFile !== 'string' || !contextFile.trim()) {
      return { success: false, error: 'Missing stage contextFile.' };
    }
    const ws = resolveExpectedIcmWorkspace(expectedCwd);
    if (!ws.ok) return { success: false, error: ws.error };
    const res = captureStageOutputSnapshot(ws.cwd, contextFile.trim());
    if (!res.ok) return { success: false, error: res.error };
    return { success: true, fileCount: res.fileCount };
  });

  ipcMain.handle('orchestrator:icm-stage-diff', async (_event, contextFile: string, expectedCwd?: string) => {
    if (typeof contextFile !== 'string' || !contextFile.trim()) {
      return { success: false, error: 'Missing stage contextFile.' };
    }
    const ws = resolveExpectedIcmWorkspace(expectedCwd);
    if (!ws.ok) return { success: false, error: ws.error };
    const res = computeStageHumanEditDiff(ws.cwd, contextFile.trim());
    if (!res.ok) return { success: false, error: res.error };
    return {
      success: true,
      hasEdits: res.hasEdits,
      editedFiles: res.editedFiles,
      unifiedDiff: res.unifiedDiff,
      suggestedPrompt: res.suggestedPrompt,
    };
  });

  // ── orchestrator:models ────────────────────────────────────────────────
  ipcMain.handle('orchestrator:models', async () => {
    const mm = modelManager;
    if (!mm) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const assignments = mm.getAssignments();

    const models = mm.getModels();

    return {
      success: true,
      models: models.map((m) => ({
        id: m.id,
        displayName: m.displayName,
        provider: m.provider,
        supportsTools: m.supportsTools,
        supportsThinking: m.supportsThinking,
        contextLength: m.contextLength,
        family: m.family,
        isFree: m.isFree,
        metadata: m.metadata,
      })),
      assignments,
    };
  });

  // ── orchestrator:refresh-models ────────────────────────────────────────
  ipcMain.handle('orchestrator:refresh-models', async () => {
    const mm = modelManager;
    if (!mm) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    try {
      await mm.refresh();
      if (providerRegistry?.consumeSettingsReconciled()) {
        saveProviderSettings(providerRegistry.getSettings());
      }
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:refresh-models] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:custom-models ─────────────────────────────────────────
  ipcMain.handle('orchestrator:custom-models', async () => {
    if (!modelManager) return { success: false, error: 'Model manager not initialized', models: [] };
    return { success: true, models: modelManager.getCustomModels() };
  });

  ipcMain.handle('orchestrator:add-custom-model', async (_event, entry: { name: string; path?: string; role?: string }) => {
    if (!modelManager) return { success: false, error: 'Model manager not initialized' };
    return modelManager.addCustomModel(entry as import('./model-manager').CustomModelEntry);
  });

  ipcMain.handle('orchestrator:remove-custom-model', async (_event, name: string) => {
    if (!modelManager) return { success: false, error: 'Model manager not initialized' };
    modelManager.removeCustomModel(name);
    return { success: true };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Provider Management Handlers
  // ═══════════════════════════════════════════════════════════════════════════

  // ── orchestrator:providers ─────────────────────────────────────────────
  ipcMain.handle('orchestrator:providers', async () => {
    const pr = providerRegistry;
    if (!pr) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const settings = pr.getSettings();
    const providerIds: ProviderId[] = ['ollama', 'anthropic', 'openai', 'google', 'openrouter', 'llamacpp', 'local_endpoint'];
    const providerList = providerIds.map((pid) => {
      const config = settings.providers[pid];
      const provider = pr.getProvider(pid);
      const isConfigured = provider?.isConfigured() ?? false;
      const modelCount = pr.getProviderModels(pid).length;

      // Special handling for llamacpp: return server URL from nested config when in server mode
      let baseUrl = config.baseUrl;
      if (pid === 'llamacpp' && config.llamacpp?.mode === 'server' && config.llamacpp.baseUrl) {
        baseUrl = config.llamacpp.baseUrl;
      }

      return {
        id: pid,
        displayName: provider?.displayName ?? pid,
        enabled: config.enabled,
        isConfigured,
        modelCount,
        hasApiKey: pid === 'google'
          ? Boolean(config.google?.geminiApiKey ?? config.apiKey)
          : Boolean(config.apiKey || (pid === 'ollama' && config.apiKeys?.length)),
        baseUrl,
        googleAccountCount: pid === 'google'
          ? (config.google?.accounts.length ?? 0)
          : undefined,
        googleUseAntigravity: pid === 'google'
          ? config.google?.useAntigravity
          : undefined,
        // llamacpp-specific fields for full config restore in settings UI
        llamacppMode: pid === 'llamacpp' ? (config.llamacpp?.mode ?? 'server') : undefined,
        llamacppBinaryPath: pid === 'llamacpp' ? (config.llamacpp?.binaryPath ?? '') : undefined,
        llamacppContextSize: pid === 'llamacpp' ? (config.llamacpp?.contextSize ?? 32768) : undefined,
        llamacppModelsDir: pid === 'llamacpp' ? (config.llamacpp?.modelsDir ?? '') : undefined,
        llamacppArgs: pid === 'llamacpp' ? [...(config.llamacpp?.args ?? [])] : undefined,
        // Named multi-device local endpoints (secrets redacted to boolean hasApiKey)
        localEndpoints: pid === 'local_endpoint'
          ? (config.localEndpoints ?? []).map((ep) => ({
              id: ep.id,
              name: ep.name,
              protocol: ep.protocol,
              baseUrl: ep.baseUrl,
              hasApiKey: Boolean(ep.apiKey?.trim()),
              enabled: ep.enabled,
              ...(ep.contextSize !== undefined ? { contextSize: ep.contextSize } : {}),
              ...(ep.defaultModel ? { defaultModel: ep.defaultModel } : {}),
            }))
          : undefined,
      };
    });

    return {
      success: true,
      providers: providerList,
      capabilities: { colabSafeConfigure: true },
    };
  });

  // ── orchestrator:local-endpoints:test ──────────────────────────────────
  ipcMain.handle(
    'orchestrator:local-endpoints:test',
    async (_event, rawEndpoint: Partial<LocalEndpointConfig>) => {
      try {
        if (!rawEndpoint || typeof rawEndpoint !== 'object') {
          return { success: false, error: 'Endpoint configuration is required.' };
        }
        const normalizedUrl = normalizeAutoEndpointUrl(rawEndpoint.baseUrl);
        if (!normalizedUrl) {
          return {
            success: false,
            online: false,
            latencyMs: 0,
            models: [],
            error: `Invalid URL "${rawEndpoint.baseUrl ?? ''}". Enter a host or an HTTP(S) URL.`,
          };
        }

        // Resolve masked/omitted API key ONLY when testing the exact same saved host URL
        // so stored credentials can never be probed against an attacker-controlled host.
        let resolvedApiKey = typeof rawEndpoint.apiKey === 'string' ? rawEndpoint.apiKey.trim() : '';
        if (
          (rawEndpoint.apiKey === undefined || resolvedApiKey === '(configured)') &&
          rawEndpoint.id &&
          providerRegistry
        ) {
          const savedList = providerRegistry.getProviderConfig('local_endpoint')?.localEndpoints ?? [];
          const saved = savedList.find((e) => e.id === rawEndpoint.id);
          const savedNorm = saved
            ? (normalizeAutoEndpointUrl(saved.baseUrl) ?? normalizeLocalEndpointUrl(saved.protocol, saved.baseUrl))
            : null;
          if (saved?.apiKey?.trim()) {
            if (savedNorm === normalizedUrl) {
              resolvedApiKey = saved.apiKey.trim();
            } else {
              return {
                success: false,
                online: false,
                latencyMs: 0,
                models: [],
                error: 'Enter an API key or clear the saved key before testing a different endpoint URL.',
              };
            }
          } else {
            resolvedApiKey = '';
          }
        }

        const result = await LocalEndpointsProvider.testEndpoint({
          id: rawEndpoint.id?.trim() || 'test-endpoint',
          name: rawEndpoint.name?.trim() || rawEndpoint.id?.trim() || 'Test Endpoint',
          protocol: rawEndpoint.protocol,
          baseUrl: normalizedUrl,
          apiKey: resolvedApiKey || undefined,
          enabled: true,
          contextSize: rawEndpoint.contextSize,
          defaultModel: rawEndpoint.defaultModel,
        });
        return { success: true, ...result };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, online: false, latencyMs: 0, models: [], error: msg };
      }
    },
  );

  // ── orchestrator:configure-provider ────────────────────────────────────
  let providerConfigRevision = 0;
  ipcMain.handle(
    'orchestrator:configure-provider',
    async (_event, providerId: string, update: Partial<ProviderConfig>) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const pid = providerId as ProviderId;
      const current = pr.getProviderConfig(pid);
      if (!current) {
        return { success: false, error: 'Unknown provider: ' + providerId };
      }

      if (pid === 'llamacpp' && update.enabled) {
        const llamacppConfig = update.llamacpp ?? current.llamacpp;
        if (llamacppConfig) {
          const m = llamacppConfig.mode ?? current.llamacpp?.mode ?? 'binary';
          if (m === 'server' && !llamacppConfig.baseUrl?.trim()) {
            return { success: false, error: 'Server URL is required when using server mode' };
          }
          if (m === 'binary' && !llamacppConfig.binaryPath?.trim()) {
            return { success: false, error: 'Binary path is required when using binary mode' };
          }
        }
      }

      const merged: ProviderConfig = {
        ...current,
        ...update,
        id: pid,
      };
      // Preserve existing apiKey if update passed apiKey: undefined; an explicit
      // string (including '' to clear) replaces it.
      if (update.apiKey === undefined) {
        merged.apiKey = current.apiKey;
      } else if (typeof update.apiKey === 'string') {
        merged.apiKey = update.apiKey.trim();
      }

      if (pid === 'ollama' && typeof update.apiKey === 'string' && merged.apiKey === '' && update.apiKeys === undefined) {
        // Explicitly clearing the credential must also stop backup-only authentication.
        delete merged.apiKeys;
      }

      // Ollama endpoint: accept host, host:port, domain or full URL and store the
      // normalised form. An empty field resets to the default; garbage is rejected
      // here rather than surfacing later as an opaque "fetch failed".
      if (pid === 'ollama' && update.baseUrl !== undefined) {
        const typed = String(update.baseUrl ?? '').trim();
        const normalized = typed ? normalizeOllamaEndpoint(typed) : DEFAULT_OLLAMA_URL;
        if (!normalized) {
          return {
            success: false,
            error: 'Invalid Ollama endpoint "' + typed + '". Use host:port, a domain, or a full URL — e.g. 127.0.0.1:11434 or https://ollama.example.com',
          };
        }
        merged.baseUrl = normalized;
      }

      if (pid === 'google' && update.google) {
        const prevGoogle = current.google ?? {
          accounts: [],
          endpointStyle: 'antigravity' as const,
          useAntigravity: true,
        };
        merged.google = {
          ...prevGoogle,
          ...update.google,
          // Preserve existing geminiApiKey when omitted/undefined; explicit string (incl. '' to clear) replaces it.
          geminiApiKey:
            update.google.geminiApiKey === undefined
              ? prevGoogle.geminiApiKey
              : update.google.geminiApiKey.trim() || undefined,
        };
        // An explicit clear must not revive a legacy key or its backups.
        if (update.google.geminiApiKey !== undefined && !merged.google.geminiApiKey) {
          if (update.apiKey === undefined) delete merged.apiKey;
          if (update.apiKeys === undefined) delete merged.apiKeys;
        }
      }

      if (pid === 'llamacpp') {
        const argsCheck = sanitizeLlamaCliArgs(update.llamacpp?.args);
        if (!argsCheck.ok) {
          return { success: false, error: argsCheck.error };
        }
        const prevLlama = current.llamacpp ?? {
          mode: 'server' as const,
          baseUrl: 'http://localhost:11435',
          binaryPath: '',
          args: [],
          contextSize: 32768,
        };
        merged.llamacpp = {
          ...prevLlama,
          ...(update.llamacpp ?? {}),
          args: argsCheck.args !== undefined ? argsCheck.args : [...(prevLlama.args ?? [])],
        };
        // One server, two URL fields: an explicit outer URL in this update moves
        // the nested one too, then both are stored in the same normalised form.
        if ((merged.llamacpp.mode ?? 'binary') === 'server') {
          if (update.baseUrl !== undefined && update.llamacpp?.baseUrl === undefined) {
            merged.llamacpp.baseUrl = normalizeLlamaCppUrl(update.baseUrl) ?? merged.llamacpp.baseUrl;
          }
          const rawServer = update.llamacpp?.baseUrl ?? update.baseUrl;
          if (rawServer !== undefined && !normalizeLlamaCppUrl(rawServer)) {
            return { success: false, error: 'Invalid llama.cpp server URL.' };
          }
          const server = resolveLlamaCppServer(merged);
          merged.baseUrl = server.baseUrl;
          merged.llamacpp.baseUrl = server.baseUrl;
        }
        if (typeof merged.apiKey === 'string') merged.apiKey = merged.apiKey.trim();
      }

      const skipEmbeddingSync = Boolean((update as Record<string, unknown>).skipEmbeddingSync);
      const prevEmbedServer = pid === 'llamacpp' ? resolveLlamaCppEmbeddingServer(current) : null;

      if (pid === 'llamacpp' && merged.llamacpp) {
        if (skipEmbeddingSync) {
          merged.llamacpp.embeddingDecoupled = true;
          merged.llamacpp.embeddingBaseUrl =
            current.llamacpp?.embeddingBaseUrl ?? prevEmbedServer?.baseUrl;
          merged.llamacpp.embeddingApiKey =
            current.llamacpp?.embeddingApiKey ?? prevEmbedServer?.apiKey;
        } else {
          // Preserve prior decoupling unless caller explicitly switched the chat endpoint URL
          const prevChatUrl = normalizeLlamaCppUrl(current.llamacpp?.baseUrl ?? current.baseUrl);
          const nextChatUrl = normalizeLlamaCppUrl(merged.llamacpp.baseUrl ?? merged.baseUrl);
          if (current.llamacpp?.embeddingDecoupled && nextChatUrl === prevChatUrl) {
            merged.llamacpp.embeddingDecoupled = true;
            merged.llamacpp.embeddingBaseUrl = current.llamacpp.embeddingBaseUrl;
            merged.llamacpp.embeddingApiKey = current.llamacpp.embeddingApiKey;
          } else if (update.llamacpp?.embeddingDecoupled === undefined) {
            delete merged.llamacpp.embeddingDecoupled;
            delete merged.llamacpp.embeddingBaseUrl;
            delete merged.llamacpp.embeddingApiKey;
          }
        }
      }

      if (pid === 'local_endpoint') {
        const incomingEndpoints = Array.isArray(update.localEndpoints)
          ? update.localEndpoints
          : (current.localEndpoints ?? []);
        const mergedResult = mergeLocalEndpointsForSave(current.localEndpoints, incomingEndpoints);
        if (!mergedResult.ok) {
          return { success: false, error: mergedResult.error };
        }
        merged.localEndpoints = mergedResult.endpoints;
        // Enable automatically when update omits enabled and at least one endpoint is enabled.
        if (update.enabled === undefined) {
          merged.enabled = mergedResult.endpoints.some((e) => e.enabled);
        }
      }

      const endpointError = providerEndpointError(merged);
      if (endpointError) return { success: false, error: endpointError };

      // An omitted password means "keep" only for the same server.
      const previousUrl = pid === 'llamacpp' ? resolveLlamaCppServer(current).baseUrl : current.baseUrl;
      const nextUrl = pid === 'llamacpp' ? resolveLlamaCppServer(merged).baseUrl : merged.baseUrl;
      if (previousUrl !== nextUrl) {
        if (retainsEndpointCredentials(current, update)) {
          return { success: false, error: 'Enter a key for the new endpoint or clear the saved key before switching servers.' };
        }
        if (update.apiKeys === undefined) delete merged.apiKeys;
      }
      pr.configureProvider(pid, merged);
      const configuredGen = pr.getProviderGeneration(pid);

      const settings = pr.getSettings();
      const persisted = saveProviderSettings(settings);
      if (!persisted) {
        // Roll back in-memory provider configuration so runtime matches disk durability
        pr.configureProvider(pid, current);
        return {
          success: false,
          persisted: false,
          error: 'Failed to persist provider settings to disk; live provider configuration was rolled back',
        };
      }

      // Embeddings go to the same local server as chat — unless caller explicitly opted out
      // (e.g., Colab remote GPU inference where local workspace text must not be silently redirected).
      if (pid === 'ollama' && !skipEmbeddingSync) {
        getEmbeddingService()?.setOllamaUrl(merged.baseUrl);
      }
      if (pid === 'llamacpp' && !skipEmbeddingSync) {
        const embedServer = resolveLlamaCppEmbeddingServer(merged);
        getEmbeddingService()?.setLlamaCppServer(embedServer.baseUrl, embedServer.apiKey);
      }

      let discoveryError: string | undefined;
      let authError: string | undefined;
      const refreshRev = ++providerConfigRevision;

      if (merged.enabled) {
        try {
          await pr.refreshProviderModels(pid);
          const stillCurrent =
            refreshRev === providerConfigRevision && pr.getProviderGeneration(pid) === configuredGen;
          if (modelManager && stillCurrent) {
            modelManager.assignModelsToAgents();
          }
        } catch (refreshErr: unknown) {
          const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
          discoveryError = msg;
          log.warn('[orchestrator:configure-provider] Model refresh for ' + pid + ' failed: ' + msg);
        }

        if (pid === 'llamacpp' && pr.getProviderGeneration(pid) === configuredGen) {
          const lp = pr.getProvider('llamacpp');
          const lastAuth =
            lp && 'getLastAuthFailure' in lp
              ? (lp as { getLastAuthFailure: () => string | null }).getLastAuthFailure()
              : null;
          if (lastAuth) authError = lastAuth;
        }
      }

      if (pid === 'ollama') {
        if (merged.enabled && pr.getProviderModels('ollama').length === 0) {
          ollamaReprober?.resetAndArm();
        } else {
          ollamaReprober?.stop();
        }
      }

      const superseded =
        refreshRev !== providerConfigRevision || pr.getProviderGeneration(pid) !== configuredGen;
      return {
        success: true,
        persisted: true,
        baseUrl: merged.baseUrl,
        modelCount: pr.getProviderModels(pid).length,
        ...(authError ? { authError } : {}),
        ...(discoveryError ? { discoveryError } : {}),
        ...(superseded ? { superseded: true } : {}),
      };
    },
  );

  // ── orchestrator:provider-settings ─────────────────────────────────────
  ipcMain.handle(
    'orchestrator:provider-settings',
    async (_event, action: 'get' | 'save' | typeof IMPORT_PROVIDER_SETTINGS, settings?: ProviderSettings, legacy?: Record<string, string>) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      if (action === 'get') {
        const current = pr.getSettings();
        const redacted: ProviderSettings = JSON.parse(JSON.stringify(current));
        for (const pid of Object.keys(redacted.providers) as ProviderId[]) {
          const pConf = redacted.providers[pid];
          // Rotation keys stay in the main process across settings round trips.
          delete pConf.apiKeys;
          if (pConf.apiKey) {
            pConf.apiKey = '(configured)';
          }
          if (pConf.google) {
            for (const account of pConf.google.accounts) {
              account.refreshToken = '(configured)';
              if (account.accessToken) {
                account.accessToken = '(configured)';
              }
            }
            if (pConf.google.geminiApiKey) {
              pConf.google.geminiApiKey = '(configured)';
            }
          }
          if (Array.isArray(pConf.localEndpoints)) {
            for (const ep of pConf.localEndpoints) {
              if (ep?.apiKey) {
                ep.apiKey = '(configured)';
              }
            }
          }
        }
        return { success: true, settings: redacted };
      }

      if ((action === 'save' || action === IMPORT_PROVIDER_SETTINGS) && settings) {
        const existing = pr.getSettings();
        for (const pid of Object.keys(settings.providers) as ProviderId[]) {
          const newConf = settings.providers[pid];
          if (action === IMPORT_PROVIDER_SETTINGS) continue;
          const oldConf = existing.providers[pid];
          if (oldConf && (oldConf.apiKey || oldConf.apiKeys?.length || oldConf.google?.geminiApiKey)) {
            const previous = pid === 'llamacpp' ? resolveLlamaCppServer(oldConf).baseUrl : oldConf.baseUrl;
            const next = pid === 'llamacpp' ? resolveLlamaCppServer(newConf.llamacpp ? newConf : oldConf).baseUrl : newConf.baseUrl;
            if (previous !== next) return { success: false, error: 'Change the endpoint and credentials together in provider settings.' };
          }
          if (oldConf?.apiKeys) newConf.apiKeys = oldConf.apiKeys;
          if (newConf.apiKey === '(configured)' || newConf.apiKey === undefined) {
            newConf.apiKey = oldConf?.apiKey;
          }
          if (newConf.google && oldConf?.google) {
            if (newConf.google.geminiApiKey === '(configured)') {
              newConf.google.geminiApiKey = oldConf.google.geminiApiKey;
            }
            for (const newAcct of newConf.google.accounts) {
              const oldAcct = oldConf.google.accounts.find((a) => a.email === newAcct.email);
              if (oldAcct) {
                if (newAcct.refreshToken === '(configured)') {
                  newAcct.refreshToken = oldAcct.refreshToken;
                }
                if (newAcct.accessToken === '(configured)') {
                  newAcct.accessToken = oldAcct.accessToken;
                  newAcct.tokenExpiresAt = oldAcct.tokenExpiresAt;
                }
              }
            }
          }

          if (pid === 'local_endpoint') {
            const incomingEndpoints = Array.isArray(newConf.localEndpoints)
              ? newConf.localEndpoints
              : (oldConf?.localEndpoints ?? []);
            const mergedResult = mergeLocalEndpointsForSave(oldConf?.localEndpoints, incomingEndpoints);
            if (!mergedResult.ok) return { success: false, error: mergedResult.error };
            newConf.localEndpoints = mergedResult.endpoints;
          }

          const endpointError = providerEndpointError(newConf);
          if (endpointError) return { success: false, error: endpointError };
          // Preserve nested provider-specific configuration if missing from incoming settings
          if (pid === 'llamacpp' && !newConf.llamacpp && oldConf?.llamacpp) {
            newConf.llamacpp = oldConf.llamacpp;
          }
        }

        // Only renderer patches can have stale overrides. A full import can
        // intentionally reset either map or replace the goal workflow.
        if (action === 'save') {
          if (!Object.keys(settings.agentModelOverrides ?? {}).length) settings.agentModelOverrides = existing.agentModelOverrides;
          if (!Object.keys(settings.agentThinkingOverrides ?? {}).length) settings.agentThinkingOverrides = existing.agentThinkingOverrides;
          const existingWithGoal = existing as import('./settings-persistence').ProviderSettingsFile;
          const nextWithGoal = settings as import('./settings-persistence').ProviderSettingsFile;
          nextWithGoal.goalWorkflowConfig = normalizeGoalWorkflowConfig(existingWithGoal.goalWorkflowConfig);
        }
        // Preserve live autoApprove toggle state — managed via orchestrator:set-auto-approve
        // and permissions:set-mode, so saving unrelated provider settings must not clobber it.
        settings.autoApprove = autoApproveEnabled;
        // Preserve live secretRedactionEnabled toggle state — managed via
        // orchestrator:set-secret-redaction, so stale renderer snapshots cannot overwrite it.
        settings.secretRedactionEnabled = existing.secretRedactionEnabled ?? isSecretRedactionEnabled();
        // Preserve live opt-in background LLM consent — managed exclusively via
        // orchestrator:set-background-preferences so stale ProviderSettings snapshots
        // from unrelated settings edits can never silently re-enable or clobber opt-outs.
        const prevPassive = existing.passiveOptimizationEnabled === true;
        const prevMemExtract = existing.llmMemoryExtractionEnabled === true;
        settings.passiveOptimizationEnabled = prevPassive;
        settings.llmMemoryExtractionEnabled = prevMemExtract;
        const maxContextChanged = settings.maxContextBudget !== existing.maxContextBudget;
        const saved = saveProviderSettings(settings);
        if (!saved) {
          pr.updateSettings(existing);
          passiveOptimizer?.setEnabled(prevPassive);
          return { success: false, error: 'Failed to save provider settings to disk' };
        }

        pr.updateSettings(settings);
        // Keep disk and the live registry in agreement before discovery yields.
        const importResult = action === IMPORT_PROVIDER_SETTINGS ? finishProviderImport(legacy) : undefined;
        // Importing inference settings does not authorize redirecting an
        // active workspace indexer. Only explicit provider edits retarget it.
        passiveOptimizer?.setEnabled(settings.passiveOptimizationEnabled === true);
        if (maxContextChanged) {
          const ollamaP = pr.getProvider('ollama');
          if (ollamaP && 'resetLoadedContext' in ollamaP) {
            (ollamaP as { resetLoadedContext: () => void }).resetLoadedContext();
          }
        }

        try {
          await pr.refreshAllModels();
          if (modelManager) {
            modelManager.assignModelsToAgents();
          }
          if (pr.consumeSettingsReconciled()) {
            saveProviderSettings(pr.getSettings());
          }
        } catch (refreshErr: unknown) {
          const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
          log.warn('[orchestrator:provider-settings] Model refresh after save failed: ' + msg);
        }

        return importResult ?? { success: true };
      }

      return { success: false, error: 'Invalid action — use "get" or "save"' };
    },
  );

  // ── orchestrator:set-agent-override ────────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-agent-override',
    async (_event, agentId: string, providerId: string, modelId: string) => {
      const pr = providerRegistry;
      const mm = modelManager;
      if (!pr || !mm) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      try {
        getAgent(agentId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }

      const pid = providerId as ProviderId;
      if (!pr.findProviderModel(pid, modelId) && (pid === 'ollama' || pid === 'llamacpp')) {
        try {
          await pr.refreshProviderModels(pid);
        } catch (_err: unknown) {
          // Proceed even if provider is busy
        }
      }

      const override: AgentModelOverride = {
        provider: pid,
        model: modelId,
      };

      pr.setAgentModelOverride(agentId, override);
      mm.assignModelsToAgents();

      saveProviderSettings(pr.getSettings());

      log.info('[orchestrator:set-agent-override] ' + agentId + ' -> ' + providerId + '/' + modelId);

      return { success: true };
    },
  );

  // ── orchestrator:remove-agent-override ─────────────────────────────────
  ipcMain.handle(
    'orchestrator:remove-agent-override',
    async (_event, agentId: string) => {
      const pr = providerRegistry;
      const mm = modelManager;
      if (!pr || !mm) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      pr.removeAgentModelOverride(agentId);
      mm.assignModelsToAgents();

      saveProviderSettings(pr.getSettings());

      log.info('[orchestrator:remove-agent-override] ' + agentId + ' -> default');

      return { success: true };
    },
  );

  // ── orchestrator:set-thinking-override ───────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-thinking-override',
    async (_event, agentId: string, budget: number) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      try {
        getAgent(agentId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }

      if (typeof budget !== 'number' || budget < 0) {
        return { success: false, error: 'budget must be a non-negative number' };
      }

      const settings = pr.getSettings();
      if (budget === 0) {
        delete settings.agentThinkingOverrides[agentId];
      } else {
        settings.agentThinkingOverrides[agentId] = budget;
      }
      saveProviderSettings(settings);

      log.info(`[orchestrator:set-thinking-override] ${agentId} -> ${budget} tokens`);
      return { success: true };
    },
  );

  // ── orchestrator:set-parallel-slots ──────────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-parallel-slots',
    async (_event, slots: number) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      if (typeof slots !== 'number' || slots < 1 || slots > 16) {
        return { success: false, error: 'slots must be a number between 1 and 16' };
      }

      const settings = pr.getSettings();
      settings.ollamaParallelSlots = Math.floor(slots);
      saveProviderSettings(settings);

      log.info(`[orchestrator:set-parallel-slots] -> ${settings.ollamaParallelSlots} slots`);
      return { success: true };
    },
  );

  // ── orchestrator:set-kv-cache-type ────────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-kv-cache-type',
    async (_event, kvCacheType: string) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const valid = ['f16', 'q8_0', 'q4_0'];
      if (!valid.includes(kvCacheType)) {
        return { success: false, error: `Invalid KV cache type: ${kvCacheType} (valid: ${valid.join(', ')})` };
      }

      const settings = pr.getSettings();
      settings.kvCacheType = kvCacheType as import('./providers/types').KvCacheType;
      saveProviderSettings(settings);

      // Update OllamaProvider so next model probe uses the new KV type for context calc
      const ollamaP = pr.getProvider('ollama');
      if (ollamaP && 'setKvCacheType' in ollamaP) {
        (ollamaP as { setKvCacheType: (t: string) => void }).setKvCacheType(kvCacheType);
      }

      log.info(`[orchestrator:set-kv-cache-type] -> ${kvCacheType}`);
      return { success: true };
    },
  );

  // ── orchestrator:set-temperature-override ────────────────────────────────
  ipcMain.handle('orchestrator:set-temperature-override', async (_event, temp: number | null) => {
    if (temp !== null && (typeof temp !== 'number' || temp < 0 || temp > 2)) {
      return { success: false, error: 'Temperature must be 0-2 or null' };
    }
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    const settings = providerRegistry.getSettings();
    settings.temperatureOverride = temp ?? undefined;
    saveProviderSettings(settings);
    log.info(`[orchestrator:set-temperature-override] -> ${temp}`);
    return { success: true };
  });

  // ── orchestrator:set-max-tokens-override ─────────────────────────────────
  ipcMain.handle('orchestrator:set-max-tokens-override', async (_event, maxTokens: number | null) => {
    if (maxTokens !== null && (typeof maxTokens !== 'number' || maxTokens < 256 || maxTokens > 128000)) {
      return { success: false, error: 'Max tokens must be 256-128000 or null' };
    }
    if (!providerRegistry) return { success: false, error: 'Not initialized' };
    const settings = providerRegistry.getSettings();
    settings.maxTokensOverride = maxTokens ?? undefined;
    saveProviderSettings(settings);
    log.info(`[orchestrator:set-max-tokens-override] -> ${maxTokens}`);
    return { success: true };
  });

  // ── orchestrator:set-gpu-pool ──────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-gpu-pool',
    async (_event, config: { enabled: boolean; endpoints: Array<{ name: string; url: string; enabled: boolean }> }) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const settings = pr.getSettings();
      settings.gpuPool = config;
      pr.applyGPUPoolSettings(settings);
      saveProviderSettings(settings);

      log.info('[orchestrator:set-gpu-pool] enabled=' + config.enabled + ', endpoints=' + config.endpoints.length);
      return { success: true };
    },
  );

  // ── orchestrator:gpu-pool-status ──────────────────────────────────────
  ipcMain.handle('orchestrator:gpu-pool-status', async () => {
    const pr = providerRegistry;
    if (!pr) {
      return { success: true, statuses: [] };
    }

    const router = pr.getGPUPoolRouter();
    if (!router) {
      return { success: true, statuses: [] };
    }

    const statuses = router.getStatuses().map(s => ({
      name: s.endpoint.name,
      url: s.endpoint.url,
      online: s.online,
      loadedModels: s.loadedModels.map(m => ({ name: m.name, sizeVram: m.sizeVram })),
      availableModels: s.availableModels,
      totalVramUsed: s.totalVramUsed,
      latencyMs: s.latencyMs,
      lastChecked: s.lastChecked,
      consecutiveFailures: s.consecutiveFailures,
    }));

    return { success: true, statuses, onlineCount: router.getOnlineCount() };
  });

  // ── orchestrator:set-default-provider ──────────────────────────────────
  ipcMain.handle(
    'orchestrator:set-default-provider',
    async (_event, providerId: string, modelId: string) => {
      const pr = providerRegistry;
      const mm = modelManager;
      if (!pr || !mm) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const pid = providerId as ProviderId;
      if (!pr.findProviderModel(pid, modelId) && (pid === 'ollama' || pid === 'llamacpp')) {
        try {
          await pr.refreshProviderModels(pid);
        } catch (_err: unknown) {
          // Proceed even if server is busy loading the model
        }
      }

      pr.setDefaultProvider(pid);
      pr.setDefaultModel(modelId);
      mm.assignModelsToAgents();

      saveProviderSettings(pr.getSettings());

      log.info('[orchestrator:set-default-provider] ' + providerId + '/' + modelId);

      return { success: true };
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // Google OAuth Handlers
  // ═══════════════════════════════════════════════════════════════════════════

  // ── orchestrator:google-auth-url ───────────────────────────────────────
  ipcMain.handle(
    'orchestrator:google-auth-url',
    async (_event, projectId?: string) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      try {
        const googleProvider = pr.getGoogleProvider();
        const auth = googleProvider.buildAuthorizationUrl(projectId ?? '');

        await shell.openExternal(auth.authUrl);

        return {
          success: true,
          authUrl: auth.authUrl,
          state: auth.state,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:google-auth-url] Error:', msg);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:google-auth-callback ──────────────────────────────────
  ipcMain.handle(
    'orchestrator:google-auth-callback',
    async (_event, code: string, state: string) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      try {
        const googleProvider = pr.getGoogleProvider();
        const account = await googleProvider.exchangeAuthCode(code, state);

        googleProvider.addAccount(account);

        const settings = pr.getSettings();
        const googleConfig = settings.providers.google;
        if (googleConfig.google) {
          googleConfig.google.accounts = googleConfig.google.accounts.filter(
            (a) => a.email !== account.email,
          );
          googleConfig.google.accounts.push(account);
        }
        saveProviderSettings(settings);

        await pr.refreshProviderModels('google');
        if (modelManager) {
          modelManager.assignModelsToAgents();
        }

        return {
          success: true,
          account: {
            email: account.email,
            projectId: account.projectId,
            healthy: account.healthy,
          },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:google-auth-callback] Error:', msg);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:google-accounts ───────────────────────────────────────
  ipcMain.handle('orchestrator:google-accounts', async () => {
    const pr = providerRegistry;
    if (!pr) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    const googleProvider = pr.getGoogleProvider();
    const accounts = googleProvider.getAccounts();

    return {
      success: true,
      accounts: accounts.map((a) => ({
        email: a.email,
        projectId: a.projectId,
        managedProjectId: a.managedProjectId,
        healthy: a.healthy,
        rateLimits: Object.entries(a.rateLimits).map(([family, rl]) => ({
          family,
          backoffUntil: rl.backoffUntil,
          consecutiveHits: rl.consecutiveHits,
          lastReason: rl.lastReason,
        })),
      })),
    };
  });

  // ── orchestrator:google-remove-account ─────────────────────────────────
  ipcMain.handle(
    'orchestrator:google-remove-account',
    async (_event, email: string) => {
      const pr = providerRegistry;
      if (!pr) {
        return { success: false, error: 'Orchestrator not initialized' };
      }

      const googleProvider = pr.getGoogleProvider();
      googleProvider.removeAccount(email);

      const settings = pr.getSettings();
      const googleConfig = settings.providers.google;
      if (googleConfig.google) {
        googleConfig.google.accounts = googleConfig.google.accounts.filter(
          (a) => a.email !== email,
        );
      }
      saveProviderSettings(settings);

      log.info('[orchestrator:google-remove-account] Removed: ' + email);

      return { success: true };
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // CWD Management
  // ═══════════════════════════════════════════════════════════════════════════

  // ── orchestrator:set-cwd ───────────────────────────────────────────────
  ipcMain.handle('orchestrator:set-cwd', async (_event, cwd: string) => {
    try {
      const synced = await syncWorkspaceForCwd(cwd);
      if (!synced.success || !synced.cwd) {
        return { success: false, error: synced.error || ('Directory does not exist: ' + cwd) };
      }

      const resolvedCwd = synced.cwd;
      sessionManager = SessionManager.create(resolvedCwd, SESSIONS_DIR);
      if (sessionDb) {
        sessionManager.setSessionDb(sessionDb);
      }

      rebuildAgentLoop();

      log.info('[orchestrator] CWD changed to ' + resolvedCwd);
      return {
        success: true,
        cwd: resolvedCwd,
        sessionId: sessionManager.getSessionId(),
        ...getWorkspaceWorkflowSnapshot(),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:set-cwd] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Benchmark Handlers
  // ═══════════════════════════════════════════════════════════════════════════

  // ── orchestrator:benchmark-run ─────────────────────────────────────────
  ipcMain.handle(
    'orchestrator:benchmark-run',
    async (
      _event,
      modelIds: Array<{ provider: string; model: string }>,
      optionsOrCustomTasks?:
        | {
            warmup?: boolean;
            useVibePreamble?: boolean;
            customTasks?: Array<{
              prompt: string;
              category?: string;
              name?: string;
              expectedKeywords?: string[];
            }>;
          }
        | Array<{
            prompt: string;
            category?: string;
            name?: string;
            expectedKeywords?: string[];
          }>,
    ) => {
      if (!benchmarkRunner) {
        return { success: false, error: 'Benchmark runner not initialized' };
      }
      if (benchmarkRunner.isRunning()) {
        return { success: false, error: 'A benchmark is already running' };
      }

      // Handle legacy argument format (customTasks as 3rd arg) vs new options object
      let options: {
        warmup?: boolean;
        useVibePreamble?: boolean;
        customTasks?: Array<{
          prompt: string;
          category?: string;
          name?: string;
          expectedKeywords?: string[];
        }>;
      } = {};

      if (Array.isArray(optionsOrCustomTasks)) {
        options = { customTasks: optionsOrCustomTasks };
      } else if (optionsOrCustomTasks) {
        options = optionsOrCustomTasks;
      }

      const typedIds = modelIds.map((m) => ({
        provider: m.provider as ProviderId,
        model: m.model,
      }));

      void benchmarkRunner.runBenchmark(typedIds, options).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:benchmark-run] Error:', msg);
      });
      return { success: true };
    },
  );

  // ── orchestrator:benchmark-abort ───────────────────────────────────────
  ipcMain.handle('orchestrator:benchmark-abort', async () => {
    if (!benchmarkRunner) {
      return { success: false, error: 'Benchmark runner not initialized' };
    }
    benchmarkRunner.abort();
    return { success: true };
  });

  // ── orchestrator:benchmark-history ─────────────────────────────────────
  ipcMain.handle('orchestrator:benchmark-history', async () => {
    if (!benchmarkRunner) {
      return { success: false, error: 'Benchmark runner not initialized' };
    }
    try {
      const runs = benchmarkRunner.getHistory();
      return { success: true, runs };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:benchmark-latest ──────────────────────────────────────
  ipcMain.handle('orchestrator:benchmark-latest', async () => {
    if (!benchmarkRunner) {
      return { success: false, error: 'Benchmark runner not initialized' };
    }
    try {
      const run = benchmarkRunner.getLatestRun();
      return { success: true, run };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:benchmark-delete ──────────────────────────────────────
  ipcMain.handle(
    'orchestrator:benchmark-delete',
    async (_event, runId: string) => {
      if (!benchmarkRunner) {
        return { success: false, error: 'Benchmark runner not initialized' };
      }
      const deleted = benchmarkRunner.deleteRun(runId);
      return { success: deleted, error: deleted ? undefined : 'Run not found' };
    },
  );

  // ── orchestrator:benchmark-export-training ───────────────────────────────
  ipcMain.handle(
    'orchestrator:benchmark-export-training',
    async (_event, runId: string) => {
      if (!benchmarkRunner) {
        return { success: false, error: 'Benchmark runner not initialized' };
      }
      const data = benchmarkRunner.exportRunAsTrainingData(runId);
      if (!data) {
        return { success: false, error: 'Benchmark run not found' };
      }
      return { success: true, jsonl: data.jsonl, rowCount: data.rowCount };
    },
  );

  // ── orchestrator:benchmark-export-mojodojo ───────────────────────────────
  ipcMain.handle(
    'orchestrator:benchmark-export-mojodojo',
    async (_event, runId: string, mojoUrl?: string) => {
      if (!benchmarkRunner) {
        return { success: false, error: 'Benchmark runner not initialized' };
      }
      try {
        const result = await benchmarkRunner.exportToMojodojo(runId, mojoUrl ?? 'http://localhost:9302');
        return result;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[orchestrator:benchmark-export-mojodojo] Error:', msg);
        return { success: false, error: msg };
      }
    },
  );

  // ── orchestrator:index-project ──────────────────────────────────────────
  ipcMain.handle('orchestrator:index-project', async () => {
    try {
      const { getEmbeddingService } = await import('./embedding-service');
      const service = getEmbeddingService();
      if (!service) return { success: false, error: 'Embedding service not initialized' };
      const chunks = await service.indexDirectory(orchestratorCwd);
      return { success: true, chunks };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:export-training ────────────────────────────────────────
  ipcMain.handle('orchestrator:export-training', async (event, sessionId: string, outputFilePath?: string) => {
    try {
      if (!sessionManager) return { success: false, error: 'Not initialized' };
      const activeId = sessionManager.getSessionId();
      if (sessionId && activeId && sessionId !== activeId && sessionId !== 'session') {
        return {
          success: false,
          error: `Active session changed (requested "${sessionId}", active "${activeId}"); re-run export to avoid exporting the wrong session`,
        };
      }
      if (outputFilePath !== undefined && outputFilePath !== null && outputFilePath !== '') {
        const validateDest = isRpcInvokeEvent(event) ? validateRpcFilePath : validateDesktopExportPath;
        const deniedDest = validateDest(outputFilePath);
        if (deniedDest) return { success: false, error: deniedDest };
      }
      const exporter = new TrainingExporter(join(orchestratorCwd, '.vibe', 'training'));
      const entries = sessionManager.getEntries();
      const messages: Array<{ role: string; content: string }> = [];
      for (const entry of entries) {
        if (entry.type === 'message') {
          messages.push({
            role: entry.message.role,
            content: redactSecrets(entry.message.content ?? '', { force: true }),
          });
        }
      }
      if (messages.length === 0) return { success: false, error: 'No active session' };
      const effectiveSessionId = activeId || sessionId || 'session';
      const result = await exporter.exportSession(messages, effectiveSessionId, 'build', 'unknown', outputFilePath);
      return { success: true, path: result.path, rowCount: result.rowCount };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:export-dir-jsonl ───────────────────────────────────────
  ipcMain.handle(
    'orchestrator:export-dir-jsonl',
    async (event, opts?: { directories?: string[]; outputPath?: string; expectedCwd?: string }) => {
      try {
        const fromRpc = isRpcInvokeEvent(event);
        const validatePath = fromRpc ? validateRpcFilePath : validateDesktopExportPath;
        if (opts?.expectedCwd && resolve(opts.expectedCwd) !== resolve(orchestratorCwd)) {
          return {
            success: false,
            rowCount: 0,
            skippedCount: 0,
            error: 'Active workspace changed while preparing export; please retry from the current workspace',
          };
        }
        if (opts?.outputPath !== undefined && opts.outputPath !== null && opts.outputPath !== '') {
          const deniedDest = validatePath(opts.outputPath);
          if (deniedDest) {
            return { success: false, rowCount: 0, skippedCount: 0, error: deniedDest };
          }
        }
        const dirs = Array.isArray(opts?.directories) && opts.directories.length > 0
          ? opts.directories
          : getPinnedContextFolders(orchestratorCwd);
        if (dirs.length === 0) {
          return { success: false, rowCount: 0, skippedCount: 0, error: 'No directories selected or pinned' };
        }
        for (const d of dirs) {
          const deniedDir = validatePath(d);
          if (deniedDir) {
            return { success: false, rowCount: 0, skippedCount: 0, error: deniedDir };
          }
        }
        const exporter = new TrainingExporter(join(orchestratorCwd, '.vibe', 'training'));
        return await exporter.exportDirectoryCorpus(dirs, opts?.outputPath);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, rowCount: 0, skippedCount: 0, error: msg };
      }
    },
  );

  // ── orchestrator:pinned-context:* ───────────────────────────────────────
  ipcMain.handle('orchestrator:pinned-context:list', async () => {
    return { success: true, folders: getPinnedContextFolders(orchestratorCwd), cwd: orchestratorCwd };
  });

  ipcMain.handle('orchestrator:pinned-context:add', async (_event, folderPath: string, expectedCwd?: string) => {
    if (expectedCwd && resolve(expectedCwd) !== resolve(orchestratorCwd)) {
      return {
        success: false,
        folders: getPinnedContextFolders(orchestratorCwd),
        error: 'Active workspace changed while selecting folder; please retry',
      };
    }
    return addPinnedContextFolder(orchestratorCwd, folderPath);
  });

  ipcMain.handle('orchestrator:pinned-context:remove', async (_event, folderPath: string, expectedCwd?: string) => {
    if (expectedCwd && resolve(expectedCwd) !== resolve(orchestratorCwd)) {
      return {
        success: false,
        folders: getPinnedContextFolders(orchestratorCwd),
        error: 'Active workspace changed while unpinning folder; please retry',
      };
    }
    const folders = removePinnedContextFolder(orchestratorCwd, folderPath);
    return { success: true, folders };
  });

  // ── orchestrator:training-stats ─────────────────────────────────────────
  ipcMain.handle('orchestrator:training-stats', async () => {
    try {
      const exporter = new TrainingExporter(join(orchestratorCwd, '.vibe', 'training'));
      const stats = await exporter.getStats();
      return { success: true, ...stats };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:benchmark-generate-selfplay ────────────────────────────
  ipcMain.handle('orchestrator:benchmark-generate-selfplay', async (_event, config: { sourceDir?: string; taskCount?: number; categories?: string[] }) => {
    try {
      if (!benchmarkRunner) return { success: false, error: 'Benchmark not initialized' };
      const tasks = await benchmarkRunner.generateSelfPlayTasks({
        sourceDir: config.sourceDir || orchestratorCwd,
        taskCount: config.taskCount || 5,
        categories: (config.categories || ['completion', 'explanation', 'refactor', 'bugfix']) as Array<'completion' | 'explanation' | 'refactor' | 'bugfix'>,
      });
      return { success: true, tasks };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // MojoDojo Integration Handlers
  // ═══════════════════════════════════════════════════════════════════════════

  // ── mojodojo:health ──────────────────────────────────────────────────────
  ipcMain.handle('mojodojo:health', async () => {
    if (!mojoDojoClient) {
      return { success: false, error: 'MojoDojo client not initialized' };
    }
    try {
      const result = await mojoDojoClient.health();
      return { success: true, ...result };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── mojodojo:benchmark ──────────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:benchmark',
    async (_event, model: string, suite: string, ollamaUrl?: string) => {
      if (!mojoDojoClient) {
        return { success: false, error: 'MojoDojo client not initialized' };
      }
      try {
        const result = await mojoDojoClient.benchmark({
          model,
          suite: suite as 'standard' | 'code' | 'reasoning' | 'pentest',
          ollamaUrl,
        });
        return { success: true, result };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:profile ────────────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:profile',
    async (_event, model: string, ollamaUrl?: string) => {
      if (!mojoDojoClient) {
        return { success: false, error: 'MojoDojo client not initialized' };
      }
      try {
        const result = await mojoDojoClient.profile(model, ollamaUrl);
        return { success: true, result };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:compare ────────────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:compare',
    async (_event, models: string[], prompt: string, ollamaUrl?: string) => {
      if (!mojoDojoClient) {
        return { success: false, error: 'MojoDojo client not initialized' };
      }
      try {
        const result = await mojoDojoClient.compare({ models, prompt, ollamaUrl });
        return { success: true, result };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:evaluate ──────────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:evaluate',
    async (
      _event,
      model: string,
      prompts: Array<{ prompt: string; expectedKeywords?: string[] }>,
      ollamaUrl?: string,
    ) => {
      if (!mojoDojoClient) {
        return { success: false, error: 'MojoDojo client not initialized' };
      }
      try {
        const result = await mojoDojoClient.evaluate({ model, prompts, ollamaUrl });
        return { success: true, result };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:calibrate ─────────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:calibrate',
    async (_event, model: string, suite?: string, ollamaUrl?: string) => {
      if (!mojoDojoBridge) {
        return { success: false, error: 'MojoDojo bridge not initialized' };
      }
      try {
        const calibration = await mojoDojoBridge.calibrateFromBenchmark(
          model,
          (suite as 'standard' | 'code' | 'reasoning' | 'pentest') ?? 'standard',
          ollamaUrl,
        );
        return { success: true, calibration };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:status ────────────────────────────────────────────────────
  ipcMain.handle('mojodojo:status', async () => {
    if (!mojoDojoClient) {
      return {
        success: true,
        status: {
          isConnected: false,
          lastChecked: 0,
          baseUrl: '',
          serverVersion: '',
          error: 'MojoDojo client not initialized',
        },
        calibrations: {},
        calibrationStatus: 'none' as const,
        lastCalibrationTime: null,
        phaseCalibrations: [],
      };
    }
    // Opening the MojoDojo panel is one of the moments Vibe looks for it (a short wait at most).
    await mojoDojoClient.probe();
    const status = mojoDojoClient.getStatus();
    const calibrations = mojoDojoBridge ? mojoDojoBridge.getAllCalibrations() : {};
    const calibrationStatus = modelManager ? modelManager.getCalibrationStatus() : 'none';
    const lastCalibrationTime = mojoDojoBridge ? mojoDojoBridge.getLastCalibrationTime() : null;
    const phaseCalibrations = mojoDojoBridge ? mojoDojoBridge.getPhaseCalibrations() : [];
    return { success: true, status, calibrations, calibrationStatus, lastCalibrationTime, phaseCalibrations };
  });

  // ── mojodojo:recalibrate ─────────────────────────────────────────────
  ipcMain.handle(
    'mojodojo:recalibrate',
    async (_event, model: string, suite?: string, ollamaUrl?: string) => {
      if (!modelManager) {
        return { success: false, error: 'Model manager not initialized' };
      }
      if (!mojoDojoBridge) {
        return { success: false, error: 'MojoDojo bridge not initialized' };
      }
      try {
        await modelManager.recalibrate(
          model,
          (suite as 'standard' | 'code' | 'reasoning' | 'pentest') ?? 'standard',
          ollamaUrl,
        );
        const calibrations = mojoDojoBridge.getAllCalibrations();
        const phaseCalibrations = mojoDojoBridge.getPhaseCalibrations();
        const calibrationStatus = modelManager.getCalibrationStatus();
        const lastCalibrationTime = mojoDojoBridge.getLastCalibrationTime();
        return { success: true, calibrations, phaseCalibrations, calibrationStatus, lastCalibrationTime };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, error: msg };
      }
    },
  );

  // ── mojodojo:calibration-status ──────────────────────────────────────
  ipcMain.handle('mojodojo:calibration-status', async () => {
    const calibrationStatus = modelManager ? modelManager.getCalibrationStatus() : 'none';
    const lastCalibrationTime = mojoDojoBridge ? mojoDojoBridge.getLastCalibrationTime() : null;
    const phaseCalibrations = mojoDojoBridge ? mojoDojoBridge.getPhaseCalibrations() : [];
    return { success: true, calibrationStatus, lastCalibrationTime, phaseCalibrations };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Model Probe Handlers
  // ═══════════════════════════════════════════════════════════════════════════

  ipcMain.handle('orchestrator:probe-capabilities', async (_event, selectedModels?: Array<{ providerId: string; modelId: string }>) => {
    if (!modelProbeEngine || !providerRegistry) {
      return { success: false, error: 'Not initialized' };
    }
    try {
      const results = await modelProbeEngine.probeAllModels(undefined, selectedModels);
      return { success: true, ...results };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:probe-results', async () => {
    if (!modelProbeEngine) return { success: true, models: [] };
    return { success: true, models: modelProbeEngine.getResults() };
  });

  ipcMain.handle('orchestrator:apply-probe-assignments', async () => {
    if (!modelProbeEngine || !modelManager) return { success: false, error: 'Not initialized' };
    const computed = modelProbeEngine.getComputedAssignments();
    if (!computed) return { success: false, error: 'No probe results available. Run a probe first.' };
    return { success: true, assignments: computed.roleAssignments, dualModel: computed.dualModelRecommendations };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Best-Fit Hardware Auto-Optimizer
  // ═══════════════════════════════════════════════════════════════════════════

  // ── orchestrator:best-fit ───────────────────────────────────────────────
  ipcMain.handle('orchestrator:best-fit', async (_event, endpoints: (string | { url: string; vramOverrideMB?: number })[]) => {
    try {
      const engine = new BestFitEngine();
      const result = await engine.analyze(endpoints);
      return {
        success: true,
        devices: result.devices.map(d => ({
          url: d.url,
          name: d.name,
          gpus: d.gpus,
          ramTotalMB: d.ramTotalMB,
          ramFreeMB: d.ramFreeMB,
          availableModels: d.availableModels.map(m => ({
            name: m.name,
            size: m.size,
            parameterSize: m.parameterSize,
            quantizationLevel: m.quantizationLevel,
          })),
          loadedModels: d.loadedModels,
        })),
        singleModelFits: result.singleModelFits,
        dualModelRecommendations: result.dualModelRecommendations,
        timestamp: result.timestamp,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:best-fit] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:apply-best-fit ─────────────────────────────────────────
  ipcMain.handle('orchestrator:apply-best-fit', async (_event, config: {
    mode: 'single' | 'dual';
    tier1Model: string;
    tier1Url: string;
    tier1Context: number;
    tier2Model?: string;
    tier2Url?: string;
    tier2Context?: number;
  }) => {
    const pr = providerRegistry;
    const mm = modelManager;
    if (!pr || !mm) {
      return { success: false, error: 'Orchestrator not initialized' };
    }

    try {
      // 1. Collect unique endpoint URLs
      const urls = new Set<string>();
      urls.add(config.tier1Url);
      if (config.mode === 'dual' && config.tier2Url) {
        urls.add(config.tier2Url);
      }

      // 2. Configure GPU pool with the selected endpoints
      const poolEndpoints: GPUPoolEndpoint[] = Array.from(urls).map((url, idx) => ({
        name: 'BestFit-' + (idx + 1),
        url,
        enabled: true,
      }));

      const settings = pr.getSettings();
      const nextUrl = bestFitOllamaUrl(settings.providers.ollama, config.tier1Url);
      settings.gpuPool = {
        enabled: poolEndpoints.length > 1,
        endpoints: poolEndpoints.map(e => ({ name: e.name, url: e.url, enabled: e.enabled })),
      };

      // 3. Update Ollama base URL to the primary endpoint
      settings.providers.ollama.baseUrl = nextUrl;
      getEmbeddingService()?.setOllamaUrl(settings.providers.ollama.baseUrl);

      // 4. Set context budget based on T1 context window
      settings.maxContextBudget = config.tier1Context;

      // 5. Apply GPU pool settings
      pr.applyGPUPoolSettings(settings);
      pr.updateSettings(settings);
      saveProviderSettings(settings);

      // 6. Set tier model overrides for dual mode
      if (config.mode === 'dual' && config.tier2Model) {
        mm.setTierModelOverrides(config.tier1Model, config.tier2Model);

        // Enable tier routing on the active agent
        const agentDef = getAgent(activeAgent);
        if (agentDef.tierRouting) {
          agentDef.tierRouting.enabled = true;
        }

        log.info(
          '[orchestrator:apply-best-fit] Dual mode: T1=' + config.tier1Model +
          ' @ ' + config.tier1Url + ' (ctx=' + config.tier1Context + ')' +
          ', T2=' + config.tier2Model +
          ' @ ' + config.tier2Url + ' (ctx=' + (config.tier2Context ?? 'auto') + ')',
        );
      } else {
        // Single mode: clear tier overrides
        mm.setTierModelOverrides(config.tier1Model, null);

        log.info(
          '[orchestrator:apply-best-fit] Single mode: ' + config.tier1Model +
          ' @ ' + config.tier1Url + ' (ctx=' + config.tier1Context + ')',
        );
      }

      // 7. Refresh models and reassign agents
      await pr.refreshProviderModels('ollama');
      mm.assignModelsToAgents();

      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[orchestrator:apply-best-fit] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── security:atlas-matrix ─────────────────────────────────────────────
  ipcMain.handle('security:atlas-matrix', async () => {
    if (!atlasEngine) return { success: false, error: 'ATLAS engine not initialized' };
    try {
      const matrix = atlasEngine.getMatrix();
      return { success: true, matrix };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:probes ──────────────────────────────────────────────────
  ipcMain.handle('security:probes', async (_event, opts: { category?: string; severity?: string; modelMatch?: string }) => {
    if (!probesEngine) return { success: false, error: 'Probes engine not initialized' };
    try {
      const payloads = probesEngine.getPayloads(opts || {});
      return { success: true, payloads };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:probe-categories ────────────────────────────────────────
  ipcMain.handle('security:probe-categories', async () => {
    if (!probesEngine) return { success: false, error: 'Probes engine not initialized' };
    try {
      const categories = probesEngine.getCategories();
      return { success: true, categories };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:attack-path ─────────────────────────────────────────────
  ipcMain.handle('security:attack-path', async (_event, rawData: string) => {
    if (!attackPathEngine) return { success: false, error: 'AttackPath engine not initialized' };
    try {
      const graph = await attackPathEngine.generateGraph(rawData);
      if (!graph) return { success: false, error: 'Failed to generate graph (model returned null or invalid JSON)' };
      return { success: true, graph };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:exploit-guidance ────────────────────────────────────────
  ipcMain.handle('security:exploit-guidance', async (_event, vulnerability: string) => {
    if (!exploitGuidanceEngine) return { success: false, error: 'ExploitGuidance engine not initialized' };
    try {
      const guidance = await exploitGuidanceEngine.getGuidance(vulnerability);
      if (!guidance) return { success: false, error: 'Failed to get guidance' };
      return { success: true, guidance };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:evasion-mutate ──────────────────────────────────────────
  ipcMain.handle('security:evasion-mutate', async (_event, techniqueId: string, detectedDefenses: string[]) => {
    if (!evasionEngine) return { success: false, error: 'Evasion engine not initialized' };
    try {
      const mutation = evasionEngine.mutateTechnique(techniqueId, detectedDefenses);
      if (!mutation) return { success: false, error: 'No optimal mutation found for these defenses.' };
      return { success: true, mutation };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── security:athena-ingest ──────────────────────────────────────────
  ipcMain.handle('security:athena-ingest', async (_event, sourceId: string) => {
    if (!athenaIngestor) return { success: false, error: 'Athena ingestor not initialized' };
    try {
      const fragments = await athenaIngestor.ingest(sourceId);
      return { success: true, fragmentCount: fragments.length };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Pry MCP Bridge
  // ═══════════════════════════════════════════════════════════════════════════

  ipcMain.handle('pry:connect', async (_event, binaryPath?: string) => {
    const bridge = getPryBridge();
    try {
      await bridge.connect(binaryPath || undefined);
      // Register Pry tools with the tool registry so the agent loop can use them
      if (toolRegistry) {
        registerPryTools(toolRegistry);
      }
      return {
        success: true,
        tools: bridge.getTools().map((t) => ({ name: t.name, description: t.description })),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[pry:connect] Error:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('pry:disconnect', async () => {
    const bridge = getPryBridge();
    try {
      if (toolRegistry) {
        unregisterPryTools(toolRegistry);
      }
      bridge.disconnect();
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[pry:disconnect] Error:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('pry:status', async () => {
    const bridge = getPryBridge();
    return {
      success: true,
      connected: bridge.connected,
      toolCount: bridge.getTools().length,
      tools: bridge.getTools().map((t) => ({ name: t.name, description: t.description })),
    };
  });

  ipcMain.handle('pry:call', async (_event, name: string, args: Record<string, unknown>) => {
    const bridge = getPryBridge();
    try {
      const result = await bridge.callTool(name, args);
      return { success: true, result };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[pry:call] Tool "${name}" error:`, msg);
      return { success: false, error: msg };
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Session Persistence (SQLite)
  // ═══════════════════════════════════════════════════════════════════════════

  // ── session:list ───────────────────────────────────────────────────────
  ipcMain.handle('session:list', async (_event, limit?: number, offset?: number) => {
    if (!sessionDb) return { success: false, error: 'SessionDB not initialized' };
    try {
      const sessions = sessionDb.listSessions(limit ?? 50, offset ?? 0);
      return { success: true, sessions };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[session:list] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── session:load ───────────────────────────────────────────────────────
  ipcMain.handle('session:load', async (_event, sessionId: string) => {
    if (!sessionDb) return { success: false, error: 'SessionDB not initialized' };
    try {
      const loaded = SessionManager.loadPersistedSession(sessionDb, sessionId, SESSIONS_DIR);
      if (!loaded) {
        return { success: false, error: 'Session not found: ' + sessionId };
      }
      sessionManager = loaded;
      rebuildAgentLoop();
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[session:load] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── session:delete ─────────────────────────────────────────────────────
  ipcMain.handle('session:delete', async (_event, sessionId: string) => {
    if (!sessionDb) return { success: false, error: 'SessionDB not initialized' };
    try {
      const deleted = sessionDb.deleteSession(sessionId);
      return { success: true, deleted };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[session:delete] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── session:get-history ────────────────────────────────────────────────
  ipcMain.handle('session:get-history', async (_event, sessionId: string) => {
    if (!sessionDb) return { success: false, error: 'SessionDB not initialized' };
    try {
      const session = sessionDb.getSession(sessionId);
      if (!session) {
        return { success: false, error: 'Session not found: ' + sessionId };
      }
      const toolHistory = sessionDb.getToolHistory(sessionId);
      return { success: true, session, toolHistory };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[session:get-history] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── ollama:restart-with-config ────────────────────────────────────────
  ipcMain.handle('ollama:restart-with-config', async (_event, config: {
    kvCacheType: string;
    flashAttention: boolean;
    parallelSlots: number;
    maxLoadedModels?: number;
  }) => {
    try {
      // Build environment variables
      const env: Record<string, string> = {};
      if (config.kvCacheType && config.kvCacheType !== 'f16') {
        env.OLLAMA_KV_CACHE_TYPE = config.kvCacheType;
      }
      if (config.flashAttention) {
        env.OLLAMA_FLASH_ATTENTION = '1';
      }
      if (config.parallelSlots > 1) {
        env.OLLAMA_NUM_PARALLEL = String(config.parallelSlots);
      }
      if (config.maxLoadedModels && config.maxLoadedModels > 1) {
        env.OLLAMA_MAX_LOADED_MODELS = String(config.maxLoadedModels);
      }

      // Get current Ollama base URL from provider registry settings
      const baseUrl = normalizeOllamaEndpoint(providerRegistry?.getSettings()?.providers?.ollama?.baseUrl) ?? DEFAULT_OLLAMA_URL;

      // Only restart local Ollama instances
      const url = new URL(baseUrl);
      if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
        return { success: false, error: 'Can only restart local Ollama instances' };
      }

      // Stop Ollama (fixed args — no shell injection risk, non-blocking)
      await new Promise<void>((resolve) => {
        execFile('pkill', ['-f', 'ollama serve'], { timeout: 5000 }, () => resolve());
      });

      // Wait for process to die
      await new Promise<void>(r => setTimeout(r, 1000));

      // Start Ollama with new env vars (spawn with arg array — no shell)
      // Attach 'error' handler BEFORE unref() so ENOENT (ollama not on PATH)
      // returns a structured error instead of crashing Electron via uncaughtException.
      let spawnErr: Error | null = null;
      const child = spawn('ollama', ['serve'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...env },
      });
      child.on('error', (err) => {
        spawnErr = err;
      });
      child.unref();

      // Wait up to 30 seconds for Ollama to be ready
      for (let i = 0; i < 30; i++) {
        await new Promise<void>(r => setTimeout(r, 1000));
        if (spawnErr) {
          return { success: false, error: `Failed to start Ollama: ${(spawnErr as Error).message}` };
        }
        try {
          const res = await fetch(baseUrl + '/api/version', { signal: AbortSignal.timeout(2_000) });
          if (res.ok) {
            return { success: true, envApplied: env };
          }
        } catch (_fetchErr: unknown) { /* not ready yet */ }
      }

      if (spawnErr) {
        return { success: false, error: `Failed to start Ollama: ${(spawnErr as Error).message}` };
      }
      return { success: false, error: 'Ollama did not respond after restart (30s timeout)' };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[ollama:restart-with-config] Error:', msg);
      return { success: false, error: msg };
    }
  });

  // ── Meta-Harness handlers ──────────────────────────────────────────────

  ipcMain.handle('orchestrator:meta-harness-start', async (_event, config: unknown) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    if (metaHarnessRunner.isRunning()) return { success: false, error: 'A meta-harness run is already in progress' };
    try {
      const typedConfig = config as import('./meta-harness-types').MetaHarnessConfig;
      const effectiveConfig: import('./meta-harness-types').MetaHarnessConfig = {
        ...typedConfig,
        approvalMode: typedConfig.approvalMode ?? (autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm'),
        approvalFollowsToggle: typedConfig.approvalFollowsToggle ?? true,
      };
      void metaHarnessRunner.start(effectiveConfig).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('[MetaHarness IPC] Run failed:', msg);
      });
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:meta-harness-abort', async () => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    metaHarnessRunner.abort();
    return { success: true };
  });

  ipcMain.handle('orchestrator:meta-harness-status', async () => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const run = metaHarnessRunner.getActiveRun();
    return { success: true, run };
  });

  ipcMain.handle('orchestrator:meta-harness-reset', async () => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    try {
      metaHarnessRunner.clearAll();
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:meta-harness-history', async () => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    try {
      const runs = metaHarnessRunner.getHistory();
      return { success: true, runs: runs ?? [] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[meta-harness] Failed to load history: ' + msg);
      return { success: true, runs: [] };
    }
  });

  ipcMain.handle('orchestrator:meta-harness-run', async (_event, runId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const run = metaHarnessRunner.getRun(runId);
    if (!run) return { success: false, error: 'Run not found: ' + runId };
    return { success: true, run };
  });

  ipcMain.handle('orchestrator:meta-harness-delete', async (_event, runId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const deleted = metaHarnessRunner.deleteRun(runId);
    return { success: deleted, error: deleted ? undefined : 'Run not found: ' + runId };
  });

  ipcMain.handle('orchestrator:meta-harness-variants', async (_event, runId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    try {
      const variants = metaHarnessRunner.getVariantsForRun(runId);
      return { success: true, variants };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:meta-harness-diff', async (_event, variantAId: string, variantBId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const a = metaHarnessRunner.getVariant(variantAId);
    const b = metaHarnessRunner.getVariant(variantBId);
    if (!a || !b) return { success: false, error: 'Variant not found' };
    const diff = {
      promptChanged: a.systemPrompt !== b.systemPrompt,
      temperatureChanged: a.temperature !== b.temperature,
      topPChanged: a.topP !== b.topP,
      maxIterationsChanged: a.maxIterations !== b.maxIterations,
      thinkingBudgetChanged: a.thinkingBudget !== b.thinkingBudget,
      maxTokensChanged: a.maxTokens !== b.maxTokens,
      toolsAdded: b.tools.filter((t: string) => !a.tools.includes(t)),
      toolsRemoved: a.tools.filter((t: string) => !b.tools.includes(t)),
      mutations: b.mutations,
      rationale: b.mutationRationale,
      variantA: a,
      variantB: b,
    };
    return { success: true, diff };
  });

  ipcMain.handle('orchestrator:meta-harness-apply', async (_event, variantId: string, runId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const applied = metaHarnessRunner.applyVariant(variantId, runId);
    return { success: applied, error: applied ? undefined : 'Failed to apply variant' };
  });

  ipcMain.handle('orchestrator:meta-harness-revert', async (_event, agentId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    const reverted = metaHarnessRunner.revertVariant(agentId as import('./types').AgentId);
    return { success: reverted, error: reverted ? undefined : 'No applied variant found for agent' };
  });

  ipcMain.handle('orchestrator:meta-harness-traces', async (_event, variantId: string) => {
    if (!metaHarnessRunner) return { success: false, error: 'Meta-harness not initialized' };
    try {
      const variant = metaHarnessRunner.getVariant(variantId);
      if (!variant) return { success: false, error: 'Variant not found' };
      // Return trace paths - the renderer can request individual traces
      return { success: true, variantId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── Graphify Knowledge Graph IPC ────────────────────────────────────────────

  ipcMain.handle('orchestrator:graphify-build', async (event, backend?: string) => {
    if (!orchestratorCwd) {
      return { success: false, error: 'No project loaded. Open a folder in the Explorer before building the knowledge graph.' };
    }
    try {
      const service = getGraphifyService(orchestratorCwd);
      await service.detectInstallation(true);

      const onProgress = (line: string) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('orchestrator:graphify-build-progress', { line });
        }
      };

      // Use user's backend preference from settings; omit flag if unset
      const settings = orchestratorManager?.getProviderRegistry().getSettings();
      const chosenBackend = (backend as 'ollama' | 'openai' | 'anthropic' | 'none')
        || settings?.graphifyBackend
        || 'none';

      const buildResult = await service.buildGraph(chosenBackend, onProgress);
      // Propagate the REAL build outcome. Previously this hardcoded success:true
      // and dropped the error, so a failed build looked successful to the panel —
      // which then refreshed status, saw graphBuilt=false, and silently reverted
      // to "not built" with no error shown. Surface the failure instead.
      if (!buildResult.success) {
        return { success: false, error: buildResult.error || 'Graph build failed' };
      }
      const { success: _buildOk, ...buildData } = buildResult;
      return { ...buildData, success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[graphify:build] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-status', async () => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      await service.detectInstallation(true);
      // Pick up a graph built in a previous session — without this, graphBuilt
      // stays false after an app restart even though graph.json exists on disk.
      service.loadGraphStatsFromFile();
      return { success: true, graphifyStatus: service.getStatus() };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-stop', async () => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      await service.stopMcpServer();
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-rebuild', async (event, backend?: string) => {
    if (!orchestratorCwd) {
      return { success: false, error: 'No project loaded. Open a folder in the Explorer before building the knowledge graph.' };
    }
    try {
      const service = await resetGraphifyService(orchestratorCwd);

      const onProgress = (line: string) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('orchestrator:graphify-build-progress', { line });
        }
      };

      // Use user's backend preference from settings; omit flag if unset
      const settings = orchestratorManager?.getProviderRegistry().getSettings();
      const chosenBackend = (backend as 'ollama' | 'openai' | 'anthropic' | 'none')
        || settings?.graphifyBackend
        || 'none';

      // Rebuild = incremental re-extract of changed files (change-tracking) when a graph exists.
      const buildResult = await service.buildGraph(chosenBackend, onProgress, true);
      // Surface real failures instead of masking them as success (see graphify-build).
      if (!buildResult.success) {
        return { success: false, error: buildResult.error || 'Graph rebuild failed' };
      }
      if (service.getStatus().graphBuilt) {
        await service.startMcpServer();
      }
      return { success: true, build: buildResult };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[graphify:rebuild] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  // Install graphify CLI via uv tool install
  ipcMain.handle('orchestrator:graphify-install', async () => {
    try {
      log.info('[graphify:install] Installing graphify CLI via uv...');
      const { exec } = await import('child_process');
      const util = await import('util');
      const execPromise = util.promisify(exec);
      const result = await execPromise('uv tool install graphifyy', { timeout: 120_000 });
      log.info('[graphify:install] Installation output:', result.stdout);
      return { success: true, output: result.stdout };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[graphify:install] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-query', async (_event, query: string, dfs?: boolean, budget?: number) => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const result = await service.queryGraph(query, { dfs: dfs ?? false, budget: budget ?? 1500 });
      return { ...result, success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-path', async (_event, from: string, to: string) => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const result = await service.shortestPath(from, to);
      return { ...result, success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-explain', async (_event, entity: string) => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const node = await service.getNode(entity);
      const neighbors = await service.getNeighbors(entity);
      return { success: true, node, neighbors };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-god-nodes', async (_event, topN?: number) => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const nodes = await service.getGodNodes(topN ?? 10);
      return { success: true, nodes };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-neighbors', async (_event, nodeId: string) => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const neighbors = await service.getNeighbors(nodeId);
      return { success: true, neighbors };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:graphify-stats', async () => {
    try {
      const service = getGraphifyService(orchestratorCwd);
      const stats = await service.getGraphStats();
      return { success: true, ...stats };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── Email IPC ──────────────────────────────────────────────────────────────

  ipcMain.handle('email:list-accounts', async () => {
    try {
      const service = getEmailService();
      const accounts = service.listAccounts();
      return { success: true, accounts: accounts.map(a => ({ id: a.id, name: a.name, fromAddress: a.fromAddress, isPrimary: a.isPrimary })) };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:add-account', async (_event, config: Record<string, unknown>) => {
    try {
      const service = getEmailService();
      const accountConfig = config as unknown as import('../email/email-types').EmailAccountConfig;
      await service.addAccount(accountConfig);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[email:add-account] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:remove-account', async (_event, accountId: string) => {
    try {
      const service = getEmailService();
      await service.removeAccount(accountId);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:test-connection', async (_event, accountId: string) => {
    try {
      const service = getEmailService();
      const result = await service.testConnection(accountId);
      return { success: true, ...result };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:list-folders', async (_event, accountId: string) => {
    try {
      const service = getEmailService();
      const folders = await service.listFolders(accountId);
      return { success: true, folders };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:list-emails', async (_event, accountId: string, folder: string, options?: Record<string, unknown>) => {
    try {
      const service = getEmailService();
      const emails = await service.listEmails(accountId, folder, options as unknown as import('../email/email-types').ListOptions);
      return { success: true, emails };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:get-email', async (_event, accountId: string, folder: string, uid: string) => {
    try {
      const service = getEmailService();
      const email = await service.getEmail(accountId, folder, uid);
      return { success: true, email };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:send', async (_event, accountId: string, message: Record<string, unknown>) => {
    try {
      const service = getEmailService();
      const result = await service.sendEmail(accountId, message as unknown as import('../email/email-types').ComposedEmail);
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[email:send] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:triage', async (_event, accountId: string, folder: string, uids: string[]) => {
    try {
      const service = getEmailService();
      const results = await service.triageEmails(accountId, folder, uids);
      return { success: true, results };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:mark-read', async (_event, accountId: string, folder: string, uids: string[]) => {
    try {
      const service = getEmailService();
      await service.markRead(accountId, folder, uids);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:mark-unread', async (_event, accountId: string, folder: string, uids: string[]) => {
    try {
      const service = getEmailService();
      await service.markUnread(accountId, folder, uids);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:move', async (_event, accountId: string, folder: string, uid: string, target: string) => {
    try {
      const service = getEmailService();
      await service.moveEmail(accountId, folder, uid, target);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('email:delete', async (_event, accountId: string, folder: string, uids: string[]) => {
    try {
      const service = getEmailService();
      await service.deleteEmail(accountId, folder, uids);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── Calendar IPC ────────────────────────────────────────────────────────────

  ipcMain.handle('calendar:list-accounts', async () => {
    try {
      const service = getCalendarService();
      const accounts = service.listAccounts();
      return { success: true, accounts: accounts.map(a => ({ id: a.id, name: a.name, url: a.url, user: a.user, isPrimary: a.isPrimary })) };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:add-account', async (_event, config: Record<string, unknown>) => {
    try {
      const service = getCalendarService();
      const accountConfig = config as unknown as CaldavConfig;
      await service.addAccount(accountConfig);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[calendar:add-account] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:remove-account', async (_event, accountId: string) => {
    try {
      const service = getCalendarService();
      await service.removeAccount(accountId);
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:test-connection', async (_event, accountId: string) => {
    try {
      const service = getCalendarService();
      const result = await service.testConnection(accountId);
      return { success: true, connected: result };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:list-calendars', async (_event, accountId: string) => {
    try {
      const service = getCalendarService();
      const calendars = await service.listCalendars(accountId);
      return { success: true, calendars };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:list-events', async (_event, accountId: string, from: string, to: string) => {
    try {
      const service = getCalendarService();
      const events = await service.listEvents(accountId, new Date(from), new Date(to));
      return { success: true, events };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('calendar:create-event', async (_event, accountId: string, event: Record<string, unknown>) => {
    try {
      const service = getCalendarService();
      const result = await service.createEvent(accountId, event as unknown as CalendarEventCreate);
      if (result) {
        return { success: true, event: result };
      } else {
        return { success: false, error: 'Failed to create event' };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[calendar:create-event] Failed:', msg);
      return { success: false, error: msg };
    }
  });

  // ── Passive Optimizer IPC (monitoring-only) ─────────────────────────────────

  ipcMain.handle('orchestrator:passive-optimizer-status', async () => {
    if (!passiveOptimizer) return { success: false, error: 'Passive optimizer not initialized' };
    return { success: true, status: passiveOptimizer.getStatus() };
  });

  ipcMain.handle('orchestrator:passive-optimizer-traces', async (_event, agentId: string) => {
    if (!passiveOptimizer) return { success: false, error: 'Passive optimizer not initialized' };
    const traces = passiveOptimizer.getTracesForAgent(agentId);
    return { success: true, traces };
  });

  // ── Prompt Feedback IPC ─────────────────────────────────────────────────────

  ipcMain.handle('orchestrator:prompt-feedback-analyze', async (_event, prompt: string, framework: FrameworkType, sessionId?: string) => {
    const engine = getPromptFeedbackEngine();
    const result = engine.analyzePrompt(prompt, framework, sessionId);
    return { success: true, feedback: result };
  });

  ipcMain.handle('orchestrator:prompt-feedback-presets', async (_event, filter?: { category?: PromptCategory; framework?: FrameworkType }) => {
    const engine = getPromptFeedbackEngine();
    const presets = engine.getPresets(filter);
    return { success: true, presets };
  });

  ipcMain.handle('orchestrator:prompt-feedback-advice', async (_event, framework: FrameworkType) => {
    const engine = getPromptFeedbackEngine();
    const advice = engine.getFrameworkAdvice(framework);
    return { success: true, advice };
  });

  ipcMain.handle('orchestrator:prompt-feedback-trend', async (_event, sessionId: string) => {
    const engine = getPromptFeedbackEngine();
    const trend = engine.getSessionTrend(sessionId);
    return { success: true, trend };
  });

  ipcMain.handle('orchestrator:prompt-feedback-guide', async (_event, framework?: FrameworkType) => {
    const engine = getPromptFeedbackEngine();
    const guide = engine.generateGuideDocument(framework);
    return { success: true, guide };
  });

  // ── Session Insights IPC ────────────────────────────────────────────────────

  const { getSessionInsightsEngine } = require('./session-insights-engine');

  ipcMain.handle('orchestrator:insights-get-report', async () => {
    try {
      const engine = getSessionInsightsEngine();
      const report = engine.generateReport();
      return { success: true, report };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:insights-analyze-session', async (_event, sessionId?: string) => {
    try {
      const engine = getSessionInsightsEngine();

      if (!sessionDb) {
        return { success: false, error: 'SessionDB not initialized' };
      }

      const allSessions = sessionDb.listSessions(200, 0);
      let targetId = sessionId;

      if (!targetId && allSessions.length > 0) {
        targetId = allSessions[allSessions.length - 1].id;
      }

      if (!targetId) {
        return { success: false, error: 'No sessions available to analyze' };
      }

      const loaded = SessionManager.loadPersistedSession(sessionDb, targetId, SESSIONS_DIR);
      if (!loaded) {
        return { success: false, error: 'Session data not found' };
      }

      const entries = loaded.getEntries();
      if (!entries || entries.length === 0) {
        return { success: false, error: 'Session has no messages to analyze' };
      }

      const analysis = engine.analyzeSession(entries);
      engine.saveSessionAnalysis({ ...analysis, sessionId: targetId });
      return { success: true, analysis };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[SessionInsights] Analysis failed:', msg);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:insights-analyze-all', async () => {
    try {
      const engine = getSessionInsightsEngine();

      if (!sessionDb) {
        return { success: false, error: 'SessionDB not initialized' };
      }

      const allSessions = sessionDb.listSessions(200, 0);
      let analyzedCount = 0;

      for (const session of allSessions) {
        try {
          const loaded = SessionManager.loadPersistedSession(sessionDb, session.id, SESSIONS_DIR);
          if (loaded) {
            const entries = loaded.getEntries();
            if (entries && entries.length > 0) {
              const analysis = engine.analyzeSession(entries);
              engine.saveSessionAnalysis({ ...analysis, sessionId: session.id });
              analyzedCount++;
            }
          }
        } catch { /* skip sessions that fail to load */ }
      }

      const report = engine.generateReport();
      return { success: true, analyzedCount, report };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:insights-clear', async () => {
    try {
      const engine = getSessionInsightsEngine();
      engine.clear();
      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:insights-stats', async () => {
    try {
      const engine = getSessionInsightsEngine();
      const stats = engine.getStats();
      return { success: true, stats };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  // ── AutoResearch IPC (Karpathy propose→eval→commit/revert loop) ────────────

  const { getAutoResearchEngine: getAREngine } = require('./autoresearch-engine');
  type ARConfig = import('./autoresearch-types').AutoResearchConfig;

  ipcMain.handle('orchestrator:autoresearch:start', async (_event, config: ARConfig) => {
    try {
      const engine = getAREngine();
      if (!orchestratorWindow || !toolRegistry || !modelManager || !providerRegistry || !skillRegistry || !templateRegistry) {
        return { success: false, error: 'Orchestrator not initialized' };
      }
      const deps = { window: orchestratorWindow, toolRegistry, modelManager, providerRegistry, skillRegistry, templateRegistry };
      const effectiveConfig: ARConfig = {
        ...config,
        approvalMode: config.approvalMode ?? (autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm'),
        approvalFollowsToggle: config.approvalFollowsToggle ?? true,
      };

      let settled = false;
      let resolveStartup!: (outcome: { ok: true; runId: string } | { ok: false; error: string }) => void;
      const startupPromise = new Promise<{ ok: true; runId: string } | { ok: false; error: string }>((resolve) => {
        resolveStartup = resolve;
      });
      const settle = (outcome: { ok: true; runId: string } | { ok: false; error: string }): void => {
        if (settled) return;
        settled = true;
        resolveStartup(outcome);
      };

      const runPromise = engine.start(
        effectiveConfig,
        deps,
        (progress: unknown) => {
          if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
            orchestratorWindow.webContents.send('autoresearch:progress', progress);
          }
        },
        (runId: string) => {
          settle({ ok: true, runId });
        },
      );

      void runPromise.then(
        () => {
          if (!settled) {
            settle({ ok: true, runId: engine.getState().runId ?? '' });
          }
        },
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log.error('[AutoResearch] start() threw:', err);
          if (!settled) {
            if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
              orchestratorWindow.webContents.send('autoresearch:progress', {
                phase: 'error',
                iteration: 0,
                maxIterations: effectiveConfig.maxIterations,
                bestMetric: null,
                baselineMetric: null,
                currentExperiment: null,
                message: `Error: ${msg}`,
              });
            }
            settle({ ok: false, error: msg });
          }
        },
      );

      const outcome = await startupPromise;
      if (!outcome.ok) {
        return { success: false, error: outcome.error };
      }
      return { success: true, runId: outcome.runId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:autoresearch:stop', async () => {
    try {
      getAREngine().stop();
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('orchestrator:autoresearch:status', async () => {
    try {
      return { success: true, state: getAREngine().getState() };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('orchestrator:autoresearch:history', async () => {
    try {
      return { success: true, experiments: getAREngine().readHistory() };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('orchestrator:autoresearch:program-md:read', async (_event, workspacePath: string) => {
    try {
      const p = join(workspacePath, 'program.md');
      const content = existsSync(p) ? readFileSync(p, 'utf-8') : '';
      return { success: true, content };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('orchestrator:autoresearch:program-md:write', async (_event, workspacePath: string, content: string) => {
    try {
      writeFileSync(join(workspacePath, 'program.md'), content, 'utf-8');
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  const { getTicketSystem } = require('./ticket-system');
  type RunAttempt = import('./ticket-system').RunAttempt;

  ipcMain.handle('orchestrator:tickets:list', async (_event, filter?: { status?: string; priority?: string; type?: string; assignee?: string; label?: string }) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const tickets = system.listTickets(filter);
    return { success: true, tickets };
  });

  ipcMain.handle('orchestrator:tickets:create', async (_event, options: { title: string; description?: string; priority?: string; type?: string; labels?: string[]; assignee?: string }) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.createTicket(options);
    return { success: true, ticket };
  });

  ipcMain.handle('orchestrator:tickets:update', async (_event, id: string, updates: Record<string, unknown>) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.updateTicket(id, updates);
    return ticket ? { success: true, ticket } : { success: false, error: 'Ticket not found' };
  });

  ipcMain.handle('orchestrator:tickets:delete', async (_event, id: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const deleted = system.deleteTicket(id);
    return { success: deleted };
  });

  ipcMain.handle('orchestrator:tickets:add-subtask', async (_event, ticketId: string, content: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const subtask = system.addSubtask(ticketId, content);
    return subtask ? { success: true, subtask } : { success: false, error: 'Ticket not found' };
  });

  ipcMain.handle('orchestrator:tickets:toggle-subtask', async (_event, ticketId: string, subtaskId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const toggled = system.toggleSubtask(ticketId, subtaskId);
    return { success: toggled };
  });

  ipcMain.handle('orchestrator:tickets:add-note', async (_event, ticketId: string, note: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const added = system.addNote(ticketId, note);
    return { success: added };
  });

  ipcMain.handle('orchestrator:tickets:stats', async () => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const stats = system.getStats();
    return { success: true, stats };
  });

  ipcMain.handle('orchestrator:tickets:export', async () => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const markdown = system.exportToMarkdown();
    return { success: true, markdown };
  });

  ipcMain.handle('orchestrator:tickets:import-tasks', async (_event, tasks: Array<{ id: string; content: string; status: string; priority?: string }>) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const count = system.importFromTaskList(tasks);
    return { success: true, count };
  });

  ipcMain.handle('orchestrator:tickets:labels', async () => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const labels = system.getLabels();
    return { success: true, labels };
  });

  ipcMain.handle('orchestrator:tickets:prune-imported', async () => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const removed = system.pruneImportedFragments();
    return { success: true, removed };
  });

  const getLastAssistantMessageText = (sm: SessionManager): string => {
    const msgs = sm.buildSessionContext().messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'assistant' && msgs[i].content?.trim()) {
        return msgs[i].content;
      }
    }
    return '';
  };

  // ── orchestrator:tickets:execute ─────────────────────────────────────────
  // Launch an agent session to work on a ticket
  ipcMain.handle('orchestrator:tickets:execute', async (_event, ticketId: string, options?: { agentId?: string; engine?: string }) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const targetEngine = (options?.engine || activeEngine || 'pi') as OrchestratorEngine;
    const selectedLoop = orchestratorManager.getEngine(targetEngine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available: ' + targetEngine };
    }

    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) {
      return { success: false, error: 'Ticket not found' };
    }

    // Check if ticket is already running
    const hasRunningAttempt = ticket.runAttempts?.some((a: RunAttempt) => a.status === 'running' || a.status === 'preparing');
    if (hasRunningAttempt) {
      return { success: false, error: 'Ticket is already being executed' };
    }

    // Get or create workspace
    const workspacePath = system.getWorkspacePath(ticketId);

    // Start run attempt (only after verifying orchestrator is idle and engine exists)
    const agentId = options?.agentId || 'sisyphus';
    const runAttempt = system.startRunAttempt(ticketId);
    if (!runAttempt) {
      return { success: false, error: 'Failed to start run attempt' };
    }

    // Build task context from ticket
    let taskContext = `## Ticket #${ticket.number}: ${ticket.title}\n\n`;
    taskContext += `**Status**: ${ticket.status}\n`;
    taskContext += `**Priority**: ${ticket.priority}\n`;
    taskContext += `**Type**: ${ticket.type}\n\n`;
    
    if (ticket.description) {
      taskContext += `### Description\n${ticket.description}\n\n`;
    }

    if (ticket.subtasks.length > 0) {
      taskContext += `### Subtasks\n`;
      for (const st of ticket.subtasks) {
        taskContext += `- [${st.completed ? 'x' : ' '}] ${st.content}\n`;
      }
      taskContext += '\n';
    }

    if (ticket.notes.length > 0) {
      taskContext += `### Notes\n`;
      for (const note of ticket.notes) {
        taskContext += `- ${note}\n`;
      }
      taskContext += '\n';
    }

    taskContext += `### Workspace\nWork in: ${workspacePath}\n\n`;
    taskContext += `### Instructions\nComplete this ticket. Update the ticket status when done. Work in the designated workspace directory.`;

    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });

    // Send to orchestrator
    try {
      isRunning = true;
      currentIteration = 0;
      activeRequestAbort = new AbortController();
      activeAgent = agentId as AgentId;
      activeEngine = targetEngine;

      const requestId = randomUUID();

      // Emit run_start
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketId,
          ticketNumber: ticket.number 
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

      const runOptions: EngineRunOptions = {
        userMessage: taskContext,
        agentId: activeAgent,
        requestId,
        signal: activeRequestAbort.signal,
        forceFullPrompt: useFullSystemPrompt ?? false,
        ralphLoop: ralphLoopEnabled,
        ultraworkEnabled,
        gstackEnabled,
        browserVerify: browserVerifyEnabled,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
        mythosLoopCount,
        ticketId, // Pass ticket ID for task completion tracking
      };

      // Run the agent asynchronously. "Allow for this run" rules last until it ends.
      permissionStore.beginRun();
      const runSignal = activeRequestAbort.signal;
      ticketRunRequestIds.add(requestId);
      selectedLoop.run(runOptions).then(() => {
        // The engines report Stop and provider errors through their 'done' event
        // and then return normally — don't record those runs as successes.
        const doneReason = ticketRunDoneReasons.get(requestId);
        if (runSignal.aborted || doneReason === 'aborted') {
          system.endRunAttempt(ticketId, runAttempt.id, 'cancelled', 'Stopped by user');
          log.info(`[TicketSystem] Ticket #${ticket.number} execution stopped by user`);
        } else if (doneReason === 'error') {
          system.endRunAttempt(ticketId, runAttempt.id, 'failed', 'The agent run ended with an error (see the chat for details)');
          log.warn(`[TicketSystem] Ticket #${ticket.number} execution ended with an error`);
        } else {
          system.endRunAttempt(ticketId, runAttempt.id, 'succeeded');
          log.info(`[TicketSystem] Ticket #${ticket.number} execution completed`);
        }
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        system.endRunAttempt(ticketId, runAttempt.id, 'failed', msg);
        log.error(`[TicketSystem] Ticket #${ticket.number} execution failed:`, msg);
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
        }
      }).finally(() => {
        ticketRunRequestIds.delete(requestId);
        ticketRunDoneReasons.delete(requestId);
        permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        userMessageQueue.clear('main');
      });

      return { success: true, requestId, workspacePath, runAttemptId: runAttempt.id };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      system.endRunAttempt(ticketId, runAttempt.id, 'failed', msg);
      isRunning = false;
      activeRequestAbort = null;
      runLock = null;
      resolveLock();
      return { success: false, error: msg };
    }
  });

  // ── orchestrator:tickets:complete ─────────────────────────────────────────
  // Mark a ticket as complete with optional session link
  ipcMain.handle('orchestrator:tickets:complete', async (_event, ticketId: string, options?: { sessionId?: string; notes?: string }) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) {
      return { success: false, error: 'Ticket not found' };
    }

    // Update ticket status to done
    const updates: Record<string, unknown> = { status: 'done' };
    if (options?.sessionId) {
      updates.actualSessions = (ticket.actualSessions || 0) + 1;
    }
    system.updateTicket(ticketId, updates);

    // Add note if provided
    if (options?.notes) {
      system.addNote(ticketId, `Completed: ${options.notes}`);
    }

    return { success: true, ticket };
  });

  // ── orchestrator:tickets:resume ─────────────────────────────────────────
  // Resume work on a ticket by loading its last session
  ipcMain.handle('orchestrator:tickets:resume', async (_event, ticketId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) {
      return { success: false, error: 'Ticket not found' };
    }

    // Get the workspace path
    const workspacePath = system.getWorkspacePath(ticketId);

    // Find the last run attempt with a session ID
    const lastAttempt = ticket.runAttempts?.slice().reverse().find((a: RunAttempt) => a.agentSessionId);
    
    return { 
      success: true, 
      ticket,
      workspacePath,
      lastSessionId: lastAttempt?.agentSessionId,
      canResume: !!lastAttempt?.agentSessionId 
    };
  });

  ipcMain.handle('orchestrator:tickets:research', async (_event, ticketId: string) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const engine = activeEngine || 'pi';
    const selectedLoop = orchestratorManager.getEngine(engine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) {
      return { success: false, error: 'Ticket not found' };
    }

    let researchPrompt = `Research optimal implementation approaches for the following task:\n\n`;
    researchPrompt += `## Task: ${ticket.title}\n\n`;
    
    if (ticket.description) {
      researchPrompt += `## Description\n${ticket.description}\n\n`;
    }

    if (ticket.subtasks.length > 0) {
      researchPrompt += `## Subtasks\n`;
      for (const st of ticket.subtasks) {
        researchPrompt += `- [${st.completed ? 'x' : ' '}] ${st.content}\n`;
      }
      researchPrompt += '\n';
    }

    researchPrompt += `## Instructions\n`;
    researchPrompt += `Research the best practices, libraries, and implementation patterns for this task.\n`;
    researchPrompt += `Research using web search, documentation, and codebase analysis.\n`;
    researchPrompt += `Provide a summary of findings that can guide implementation.\n`;

    const requestId = randomUUID();
    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });
    
    try {
      isRunning = true;
      activeRequestAbort = new AbortController();
      const runSignal = activeRequestAbort.signal;
      permissionStore.beginRun();
      
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketId,
          ticketNumber: ticket.number,
          researchMode: true
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

      const runOptions: EngineRunOptions = {
        userMessage: researchPrompt,
        agentId: 'manus',
        requestId,
        signal: runSignal,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
      };

      selectedLoop.run(runOptions).then(() => {
        if (!runSignal.aborted) {
          system.addNote(ticketId, `Auto-research completed for implementation guidance`);
          system.updateTicket(ticketId, { status: 'in_progress' });
        }
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        system.addNote(ticketId, `Auto-research failed: ${msg}`);
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
        }
      }).finally(() => {
        permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        userMessageQueue.clear('main');
      });

      return { success: true, requestId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      permissionStore.endRun();
      isRunning = false;
      activeRequestAbort = null;
      runLock = null;
      resolveLock();
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:tickets:import-spec', async (_event, specTasks: Array<{ title: string; description?: string; priority?: number }>) => {
    if (!orchestratorManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const createdTickets = [];
    
    for (const task of specTasks) {
      try {
        const ticket = system.createTicket({
          title: task.title,
          description: task.description || `Imported from SpecKit workflow`,
          priority: task.priority || 3,
          labels: ['speckit'],
        });
        createdTickets.push(ticket);
      } catch (err) {
        console.error('Failed to create ticket from spec task:', err);
      }
    }
    
    return { success: true, count: createdTickets.length, tickets: createdTickets };
  });

  ipcMain.handle('orchestrator:tickets:breakdown', async (_event, ticketId: string, options: { execute?: boolean; addToTracker?: boolean } = {}) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const engine = activeEngine || 'pi';
    const selectedLoop = orchestratorManager.getEngine(engine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) {
      return { success: false, error: 'Ticket not found' };
    }

    let breakdownPrompt = `Break down the following task into smaller, actionable subtasks. Each subtask should be completable in a single session.\n\n`;
    breakdownPrompt += `## Task: ${ticket.title}\n\n`;
    
    if (ticket.description) {
      breakdownPrompt += `## Description\n${ticket.description}\n\n`;
    }

    if (ticket.subtasks.length > 0) {
      breakdownPrompt += `## Existing Subtasks\n`;
      for (const st of ticket.subtasks) {
        breakdownPrompt += `- [${st.completed ? 'x' : ' '}] ${st.content}\n`;
      }
      breakdownPrompt += '\n';
    }

    breakdownPrompt += `## Instructions\n`;
    breakdownPrompt += `1. Analyze the task and break it into 3-8 concrete subtasks\n`;
    breakdownPrompt += `2. Each subtask should be atomic and testable\n`;
    breakdownPrompt += `3. Output ONLY a numbered list of subtasks, one per line\n`;
    breakdownPrompt += `4. Do not include explanations or markdown formatting\n\n`;
    breakdownPrompt += `Format:\n1. [First subtask description]\n2. [Second subtask description]\n...`;

    const requestId = randomUUID();
    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });
    let handoffToSubtask = false;
    let runCounted = false;
    
    try {
      isRunning = true;
      activeRequestAbort = new AbortController();
      const breakdownSignal = activeRequestAbort.signal;
      permissionStore.beginRun();
      runCounted = true;
      
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketId,
          ticketNumber: ticket.number,
          breakdownMode: true
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

      const runOptions: EngineRunOptions = {
        userMessage: breakdownPrompt,
        agentId: 'sisyphus',
        requestId,
        signal: breakdownSignal,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
      };

      const runSession = sessionManager;
      await selectedLoop.run(runOptions);
      if (breakdownSignal.aborted) {
        return { success: false, error: 'Breakdown cancelled by user' };
      }

      const breakdownResult = getLastAssistantMessageText(runSession);
      const subtaskMatches = breakdownResult.match(/^\d+\.\s+(.+)$/gm) || [];
      const newSubtasks = subtaskMatches.map((m: string) => m.replace(/^\d+\.\s+/, '').trim()).filter(Boolean);
      
      if (newSubtasks.length === 0) {
        return { success: false, error: 'No subtasks extracted from breakdown' };
      }

      for (const content of newSubtasks) {
        system.addSubtask(ticketId, content);
      }

      if (options.addToTracker) {
        const createdTickets = [];
        for (const content of newSubtasks) {
          const subticket = system.createTicket({
            title: `${ticket.title}: ${content}`,
            description: `Subtask of #${ticket.number}`,
            priority: ticket.priority,
            labels: ['subtask', ...(ticket.labels || [])],
          });
          createdTickets.push(subticket);
        }
        return { 
          success: true, 
          subtasksAdded: newSubtasks.length,
          ticketsCreated: createdTickets.length,
          subtasks: newSubtasks
        };
      }

      if (options.execute && newSubtasks.length > 0) {
        const firstSubtask = newSubtasks[0];
        system.addNote(ticketId, `Breakdown complete. ${newSubtasks.length} subtasks created. Starting execution...`);
        system.updateTicket(ticketId, { status: 'in_progress' });
        
        const executePrompt = `Execute this subtask: ${firstSubtask}\n\nContext: Part of breaking down "${ticket.title}"`;
        
        const execRequestId = randomUUID();
        activeRequestAbort = new AbortController();
        const execSignal = activeRequestAbort.signal;
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', {
            type: 'run_start',
            requestId: execRequestId,
            ticketId,
            ticketNumber: ticket.number,
          });
        }
        const execOptions: EngineRunOptions = {
          userMessage: executePrompt,
          agentId: 'sisyphus',
          requestId: execRequestId,
          signal: execSignal,
          autoApprove: autoApproveEnabled,
          approvalMode,
          approvalFollowsToggle: true,
        };

        handoffToSubtask = true;
        selectedLoop.run(execOptions).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          system.addNote(ticketId, `Execution failed: ${msg}`);
          if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
            orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId: execRequestId, error: 'Internal error: ' + msg });
            orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId: execRequestId, doneReason: 'error' });
          }
        }).finally(() => {
          permissionStore.endRun();
          isRunning = false;
          activeRequestAbort = null;
          runLock = null;
          resolveLock();
          userMessageQueue.clear('main');
        });
        
        return { 
          success: true, 
          subtasksAdded: newSubtasks.length,
          executingFirst: true,
          subtasks: newSubtasks
        };
      }

      return { 
        success: true, 
        subtasksAdded: newSubtasks.length,
        subtasks: newSubtasks
      };
      
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
        orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
      }
      return { success: false, error: msg };
    } finally {
      if (!handoffToSubtask) {
        if (runCounted) permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        userMessageQueue.clear('main');
      }
    }
  });

  ipcMain.handle('orchestrator:sessions:list', async (_event, projectPath?: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const sessions = system.getSessionsByProject(projectPath);
    return { success: true, sessions };
  });

  ipcMain.handle('orchestrator:sessions:get', async (_event, sessionId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const session = system.getSession(sessionId);
    if (!session) return { success: false, error: 'Session not found' };
    return { success: true, session };
  });

  ipcMain.handle('orchestrator:sessions:tasks', async (_event, sessionId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const session = system.getSession(sessionId);
    if (!session) return { success: false, error: 'Session not found' };
    return { success: true, tasks: session.tasks };
  });

  ipcMain.handle('orchestrator:tickets:tasks', async (_event, ticketId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const tasks = system.getTasksByTicket(ticketId);
    return { success: true, tasks };
  });

  ipcMain.handle('orchestrator:tasks:sync-to-ticket', async (_event, sessionId: string, ticketId: string) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const session = system.getSession(sessionId);
    if (!session) return { success: false, error: 'Session not found' };
    
    const ticket = system.getTicket(ticketId);
    if (!ticket) return { success: false, error: 'Ticket not found' };
    
    let synced = 0;
    for (const task of session.tasks) {
      system.linkTaskToTicket(sessionId, task.id, ticketId);
      if (!task.ticketId) {
        system.addSubtask(ticketId, task.content);
        synced++;
      }
    }
    
    return { success: true, synced };
  });

  ipcMain.handle('orchestrator:tickets:delete-bulk', async (_event, ticketIds: string[]) => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    let deleted = 0;
    for (const id of ticketIds) {
      if (system.deleteTicket(id)) deleted++;
    }
    return { success: true, deleted };
  });

  ipcMain.handle('orchestrator:tickets:clear-completed', async () => {
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const tickets = system.listTickets({ status: 'done' });
    const closed = system.listTickets({ status: 'closed' });
    let deleted = 0;
    for (const t of [...tickets, ...closed]) {
      if (system.deleteTicket(t.id)) deleted++;
    }
    return { success: true, deleted };
  });

  ipcMain.handle('orchestrator:tickets:run-with-context', async (_event, ticketId: string, options: { prompt: string; agentId?: string; engine?: string }) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const targetEngine = (options.engine || activeEngine || 'pi') as OrchestratorEngine;
    const selectedLoop = orchestratorManager.getEngine(targetEngine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const ticket = system.getTicket(ticketId);
    if (!ticket) return { success: false, error: 'Ticket not found' };

    let contextPrompt = `## Existing Implementation Context\n\n`;
    contextPrompt += `**Original Task**: ${ticket.title}\n\n`;
    
    if (ticket.description) {
      contextPrompt += `**Description**:\n${ticket.description}\n\n`;
    }

    if (ticket.subtasks.length > 0) {
      contextPrompt += `**Completed Subtasks**:\n`;
      for (const st of ticket.subtasks) {
        contextPrompt += `- [${st.completed ? 'x' : ' '}] ${st.content}\n`;
      }
      contextPrompt += '\n';
    }

    if (ticket.notes.length > 0) {
      contextPrompt += `**Implementation Notes**:\n`;
      for (const note of ticket.notes.slice(-5)) {
        contextPrompt += `- ${note}\n`;
      }
      contextPrompt += '\n';
    }

    const sessions = system.getSessionsByProject(orchestratorCwd).filter((s: SessionRecord) => s.parentTicketId === ticketId);
    if (sessions.length > 0) {
      const lastSession = sessions[0];
      if (lastSession.tasks.length > 0) {
        contextPrompt += `**Recent Tasks from Last Session**:\n`;
        for (const task of lastSession.tasks.slice(-10)) {
          contextPrompt += `- [${task.status}] ${task.content}\n`;
        }
        contextPrompt += '\n';
      }
    }

    contextPrompt += `---\n\n## User Request\n\n${options.prompt}\n\n`;
    contextPrompt += `## Instructions\n\n`;
    contextPrompt += `Using the existing implementation context above, address the user's request.\n`;
    contextPrompt += `If suggesting changes, explain why and how they differ from the existing approach.\n`;
    contextPrompt += `If testing an alternative, implement it as a variant that can run alongside the original.\n`;

    const requestId = randomUUID();
    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });
    
    try {
      isRunning = true;
      activeRequestAbort = new AbortController();
      const runSignal = activeRequestAbort.signal;
      activeEngine = targetEngine;
      permissionStore.beginRun();
      
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketId,
          ticketNumber: ticket.number,
          variantMode: true
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';
      const agentId = (options.agentId || activeAgent || 'sisyphus') as AgentId;
      const runOptions: EngineRunOptions = {
        userMessage: contextPrompt,
        agentId,
        requestId,
        signal: runSignal,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
      };

      selectedLoop.run(runOptions).then(() => {
        if (!runSignal.aborted) {
          system.addNote(ticketId, `Variant run completed with prompt: "${options.prompt.slice(0, 100)}..."`);
        }
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        system.addNote(ticketId, `Variant run failed: ${msg}`);
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
        }
      }).finally(() => {
        permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        userMessageQueue.clear('main');
      });

      return { success: true, requestId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      permissionStore.endRun();
      isRunning = false;
      activeRequestAbort = null;
      runLock = null;
      resolveLock();
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:tickets:run-group', async (_event, options: {
    ticketIds: string[];
    prompt: string;
    agentId?: string;
    engine?: string;
  }) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const targetEngine = (options.engine || activeEngine || 'pi') as OrchestratorEngine;
    const selectedLoop = orchestratorManager.getEngine(targetEngine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const tickets = options.ticketIds.map(id => system.getTicket(id)).filter(Boolean);
    
    if (tickets.length === 0) {
      return { success: false, error: 'No valid tickets found' };
    }

    let groupContext = `## Task Group Context\n\n`;
    groupContext += `Working with ${tickets.length} related task(s):\n\n`;
    
    for (const ticket of tickets) {
      if (!ticket) continue;
      groupContext += `### Task #${ticket.number}: ${ticket.title}\n`;
      groupContext += `Status: ${ticket.status} | Priority: ${ticket.priority} | Type: ${ticket.type}\n`;
      
      if (ticket.description) {
        groupContext += `Description: ${ticket.description}\n`;
      }
      
      if (ticket.subtasks.length > 0) {
        const completed = ticket.subtasks.filter((s: { completed: boolean }) => s.completed).length;
        groupContext += `Subtasks: ${completed}/${ticket.subtasks.length} completed\n`;
        for (const st of ticket.subtasks.slice(0, 5)) {
          groupContext += `  - [${st.completed ? 'x' : ' '}] ${st.content}\n`;
        }
      }

      const sessions = system.getSessionsByProject(orchestratorCwd)
        .filter((s: SessionRecord) => s.parentTicketId === ticket.id);
      if (sessions.length > 0 && sessions[0].tasks.length > 0) {
        groupContext += `Recent tasks: ${sessions[0].tasks.slice(-3).map((t: { content: string }) => t.content).join(', ')}\n`;
      }
      
      groupContext += '\n';
    }

    groupContext += `## User Request\n\n${options.prompt}\n\n## Task\n\nAddress the user's request using the task group context above.\n`;

    const requestId = randomUUID();
    const primaryTicketId = options.ticketIds[0];
    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });
    
    try {
      isRunning = true;
      activeRequestAbort = new AbortController();
      const runSignal = activeRequestAbort.signal;
      activeEngine = targetEngine;
      permissionStore.beginRun();
      
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketId: primaryTicketId,
          ticketIds: options.ticketIds,
          groupMode: true
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

      const runOptions: EngineRunOptions = {
        userMessage: groupContext,
        agentId: (options.agentId || activeAgent || 'sisyphus') as AgentId,
        requestId,
        signal: runSignal,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
      };

      selectedLoop.run(runOptions).then(() => {
        if (!runSignal.aborted) {
          for (const ticket of tickets) {
            if (ticket) system.addNote(ticket.id, `Group run completed: ${options.prompt.slice(0, 80)}...`);
          }
        }
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        for (const ticket of tickets) {
          if (ticket) system.addNote(ticket.id, `Group run failed: ${msg}`);
        }
        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
          orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
        }
      }).finally(() => {
        permissionStore.endRun();
        isRunning = false;
        activeRequestAbort = null;
        runLock = null;
        resolveLock();
        userMessageQueue.clear('main');
      });

      return { success: true, requestId, ticketCount: tickets.length };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      permissionStore.endRun();
      isRunning = false;
      activeRequestAbort = null;
      runLock = null;
      resolveLock();
      return { success: false, error: msg };
    }
  });

  ipcMain.handle('orchestrator:tickets:research-group', async (_event, options: {
    ticketIds: string[];
    prompt: string;
    agentId?: string;
    forwardToOrchestrator?: boolean;
    forwardPrompt?: string;
    forwardDelayMs?: number;
  }) => {
    if (!orchestratorManager || !sessionManager) {
      return { success: false, error: 'Orchestrator not initialized' };
    }
    if (isRunning || runLock) {
      return { success: false, error: 'Another agent run is in progress' };
    }

    const selectedLoop = orchestratorManager.getEngine(activeEngine);
    if (!selectedLoop) {
      return { success: false, error: 'Engine not available' };
    }
    
    const system = getTicketSystem(orchestratorCwd || process.cwd());
    const tickets = options.ticketIds.map(id => system.getTicket(id)).filter(Boolean);
    
    if (tickets.length === 0) {
      return { success: false, error: 'No valid tickets found' };
    }

    let researchContext = `Research the following task group. Focus on best practices, libraries, patterns, and implementation approaches.\n\n`;
    
    for (const ticket of tickets) {
      if (!ticket) continue;
      researchContext += `### Task: ${ticket.title}\n`;
      if (ticket.description) researchContext += `${ticket.description}\n`;
      researchContext += '\n';
    }

    researchContext += `Specific research focus: ${options.prompt}\n`;

    const requestId = randomUUID();
    const shouldForward = Boolean(options.forwardToOrchestrator && options.forwardPrompt);
    let resolveLock: () => void = () => {};
    runLock = new Promise<void>((r) => { resolveLock = r; });
    
    try {
      isRunning = true;
      activeRequestAbort = new AbortController();
      const runSignal = activeRequestAbort.signal;
      permissionStore.beginRun();
      
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { 
          type: 'run_start', 
          requestId,
          ticketIds: options.ticketIds,
          researchMode: true,
          forwardToOrchestrator: shouldForward
        });
      }

      const approvalMode: import('./providers/types').ApprovalMode =
        autoApproveEnabled ? 'autoApproveAll' : 'destructiveReqConfirm';

      const runSession = sessionManager;
      await selectedLoop.run({
        userMessage: researchContext,
        agentId: (options.agentId || 'manus') as AgentId,
        requestId,
        signal: runSignal,
        autoApprove: autoApproveEnabled,
        approvalMode,
        approvalFollowsToggle: true,
      });

      if (runSignal.aborted) {
        return { success: false, error: 'Research cancelled by user' };
      }

      const researchText = getLastAssistantMessageText(runSession);
      
      for (const ticket of tickets) {
        if (ticket) system.addNote(ticket.id, `Autoresearch completed: ${options.prompt.slice(0, 80)}...`);
      }

      if (shouldForward) {
        const delay = options.forwardDelayMs || 0;
        
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, delay);
            runSignal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
        }
        if (runSignal.aborted) {
          return { success: false, error: 'Research forward cancelled by user' };
        }

        const forwardRequestId = randomUUID();
        
        let orchestratorContext = `## Autoresearch Findings\n\n${researchText}\n\n`;
        orchestratorContext += `## Task Group\n\n`;
        for (const ticket of tickets) {
          if (ticket) orchestratorContext += `- ${ticket.title}\n`;
        }
        orchestratorContext += `\n## User Request\n\n${options.forwardPrompt}\n`;

        if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
          orchestratorWindow.webContents.send('orchestrator:stream', { 
            type: 'run_start', 
            requestId: forwardRequestId,
            ticketIds: options.ticketIds,
            groupMode: true,
            forwardedFromResearch: requestId
          });
        }

        await selectedLoop.run({
          userMessage: orchestratorContext,
          agentId: activeAgent || 'sisyphus',
          requestId: forwardRequestId,
          signal: runSignal,
          autoApprove: autoApproveEnabled,
          approvalMode,
          approvalFollowsToggle: true,
        });

        if (!runSignal.aborted) {
          for (const ticket of tickets) {
            if (ticket) system.addNote(ticket.id, `Auto-forwarded to orchestrator after research: ${options.forwardPrompt?.slice(0, 80)}...`);
          }
        }
      }

      return { success: true, requestId, ticketCount: tickets.length, forwarded: shouldForward };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const ticket of tickets) {
        if (ticket) system.addNote(ticket.id, `Autoresearch/forward failed: ${msg}`);
      }
      if (orchestratorWindow && !orchestratorWindow.isDestroyed()) {
        orchestratorWindow.webContents.send('orchestrator:stream', { type: 'error', requestId, error: 'Internal error: ' + msg });
        orchestratorWindow.webContents.send('orchestrator:stream', { type: 'done', requestId, doneReason: 'error' });
      }
      return { success: false, error: msg };
    } finally {
      permissionStore.endRun();
      isRunning = false;
      activeRequestAbort = null;
      runLock = null;
      resolveLock();
      userMessageQueue.clear('main');
    }
  });

  // ── Cross-Model Auto-Auditor IPC Handlers ───────────────────────────────
  registerAuditorIpc({
    ipcMain,
    getProviderRegistry: () => providerRegistry,
    getModelManager: () => modelManager,
    getActiveAgent: () => activeAgent,
    getDefaultCwd: () => sessionManager?.getCwd() ?? (orchestratorCwd || process.cwd()),
  });

  // ── Parallel Session Slots IPC Handlers ─────────────────────────────────
  registerParallelSessionsIpc({
    ipcMain,
    getWindow: () => orchestratorWindow,
    getToolRegistry: () => toolRegistry,
    getModelManager: () => modelManager,
    getProviderRegistry: () => providerRegistry,
    getSkillRegistry: () => skillRegistry,
    getTemplateRegistry: () => templateRegistry,
    getMemoryStore: () => memoryStore,
    getDefaultCwd: () => sessionManager?.getCwd() ?? (orchestratorCwd || process.cwd()),
    getAutoApprove: () => autoApproveEnabled,
  });

}
