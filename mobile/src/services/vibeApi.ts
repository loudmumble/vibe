/**
 * vibeApi.ts — Strongly-typed mobile client for the desktop Vibe IPC bridge.
 *
 * Wraps transport.ts (`rpc`, `send`, `subscribeEvents`) with exact desktop IPC
 * channel names and enforces client-side awareness of desktop-only restricted
 * channels (credentials, publish, library) so mobile never attempts blocked calls.
 */
import { rpc, send, type RpcResult, type SendResult } from './transport';

// ─── Security Boundary Helper ────────────────────────────────────────────────

const DESKTOP_ONLY_EXACT = new Set([
  'ai:get-provider-key',
  'config:export',
  'config:import',
  'media:start-local',
  'media:stop-local',
  'media:embed-show',
  'media:embed-bounds',
  'media:embed-hide',
  'media:embed-reload',
  'media:embed-status',
]);

export function isDesktopOnlyChannel(channel: string): boolean {
  return (
    channel.startsWith('library:') ||
    channel.startsWith('publish:') ||
    channel.startsWith('git:publish-') ||
    channel.startsWith('media:embed-') ||
    DESKTOP_ONLY_EXACT.has(channel)
  );
}

/** Safe RPC wrapper that refuses desktop-only restricted channels before sending. */
export async function safeRpc<T = unknown>(
  channel: string,
  args: unknown[] = [],
  signal?: AbortSignal,
): Promise<RpcResult<T>> {
  if (!channel || typeof channel !== 'string') {
    return { success: false, error: 'Invalid IPC channel' };
  }
  if (isDesktopOnlyChannel(channel)) {
    return { success: false, error: `Channel "${channel}" is restricted to the desktop app` };
  }
  return rpc<T>(channel, args, signal);
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface RemoteMediaGalleryItem {
  filePath: string;
  relativePath: string;
  filename: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  sizeBytes: number;
  mtimeMs: number;
  hasComfyMetadata: boolean;
  promptPreview?: string;
}

export interface RemoteAgentDef {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  mode?: string;
  maxIterations?: number;
}

export interface RemoteApprovalRequest {
  approvalId: string;
  toolId: string;
  toolName?: string;
  description?: string;
  args?: Record<string, unknown>;
  reason?: string;
  kind?: 'tool' | 'folder' | 'data-leak' | 'land';
  targetPath?: string;
  options?: Array<{ id: string; label: string; scope?: string }>;
}

export interface RemoteBackgroundActivity {
  id: string;
  kind: string;
  label: string;
  agentId?: string;
  model?: string;
  status: 'running' | 'stopping' | 'failed-stop';
  startedAt: number;
  lastError?: string;
}

export interface RemoteMcpElicitationRequest {
  requestId: string;
  serverId: string;
  message: string;
  requestedSchema?: Record<string, unknown>;
}

export interface RemoteSessionSummary {
  id: string;
  title?: string;
  cwd?: string;
  updatedAt?: number;
  messageCount?: number;
}

export interface RemoteTicket {
  id: string;
  title: string;
  description?: string;
  status: string;
  priority?: string;
  labels?: string[];
  createdAt?: number;
  updatedAt?: number;
}

export interface RemoteMemoryEntry {
  id: string;
  category: string;
  content: string;
  pinned?: boolean;
  createdAt?: number;
}

export interface RemoteProviderInfo {
  id: string;
  name?: string;
  displayName?: string;
  enabled: boolean;
  baseUrl?: string;
  connected?: boolean;
  modelCount?: number;
  llamacppMode?: 'binary' | 'server';
  llamacppBinaryPath?: string;
  llamacppContextSize?: number;
  llamacppArgs?: string[];
}

export interface RemoteMcpServer {
  id: string;
  name?: string;
  transport?: string;
  connected?: boolean;
  status?: string;
  toolCount?: number;
}

// ─── Orchestrator & Agent APIs ───────────────────────────────────────────────

export const vibeApi = {
  // State & discovery
  getOrchestratorState: () =>
    safeRpc<{
      success?: boolean;
      state?: {
        cwd?: string;
        activeAgent?: string;
        sessionId?: string;
        isRunning?: boolean;
        engine?: string;
        autoApprove?: boolean;
        compactionMode?: 'deterministic' | 'hybrid' | 'model';
        secretRedactionEnabled?: boolean;
        passiveOptimizationEnabled?: boolean;
        llmMemoryExtractionEnabled?: boolean;
      };
    }>('orchestrator:state'),

  listAgents: () =>
    safeRpc<{ success?: boolean; agents?: RemoteAgentDef[] }>('orchestrator:agents'),

  listCustomPersonas: () =>
    safeRpc<{ success?: boolean; personas?: RemoteAgentDef[] }>('orchestrator:custom-personas'),

  switchAgent: (agentId: string) =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:switch-agent', [agentId]),

  setCwd: (cwd: string) =>
    safeRpc<{ success: boolean; cwd?: string; error?: string }>('orchestrator:set-cwd', [cwd]),

  sendPrompt: (
    message: string,
    opts?: {
      agentId?: string;
      maxIterations?: number;
      autoApprove?: boolean;
      engine?: string;
      planMode?: boolean;
      autoAudit?: boolean;
    },
  ) =>
    safeRpc<{ success?: boolean; sessionId?: string; error?: string }>('orchestrator:prompt', [
      message,
      opts?.agentId,
      undefined,
      opts?.maxIterations,
      undefined,
      opts?.autoApprove,
      opts?.engine,
      undefined,
      undefined,
      {
        planMode: opts?.planMode,
        autoAudit: opts?.autoAudit,
      },
    ]),

  abortRun: () => safeRpc<{ success: boolean }>('orchestrator:abort'),

  setAutoApprove: (enabled: boolean) =>
    safeRpc<{ success: boolean }>('orchestrator:set-auto-approve', [enabled]),

  setCompactionMode: (mode: 'deterministic' | 'hybrid' | 'model') =>
    safeRpc<{ success: boolean }>('orchestrator:set-compaction-mode', [mode]),

  compactContext: () =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:compact'),

  setSecretRedaction: (enabled: boolean) =>
    safeRpc<{ success: boolean; enabled?: boolean }>('orchestrator:set-secret-redaction', [enabled]),

  // Goal Workflow & Geometric Reasoner
  getGoalWorkflowConfig: () =>
    safeRpc<{ success?: boolean; config?: Record<string, unknown>; error?: string }>(
      'orchestrator:get-goal-workflow-config',
    ),

  setGoalWorkflowConfig: (patch: Record<string, unknown>) =>
    safeRpc<{ success?: boolean; config?: Record<string, unknown>; error?: string }>(
      'orchestrator:set-goal-workflow-config',
      [patch],
    ),

  getGoalContract: () =>
    safeRpc<{ success?: boolean; contract?: Record<string, unknown> | null; error?: string }>(
      'orchestrator:get-goal-contract',
    ),

  clearGoalContract: () =>
    safeRpc<{ success?: boolean; contract?: null; error?: string }>(
      'orchestrator:clear-goal-contract',
    ),

  // Approvals (uses POST /api/send -> ipcMain.on('orchestrator:approval_response'))
  respondApproval: (
    approvalId: string,
    approved: boolean,
    scope?: 'once' | 'run' | 'always',
    optionId?: string,
  ): Promise<SendResult> =>
    send('orchestrator:approval_response', [
      {
        approvalId,
        approved,
        ...(scope ? { scope } : {}),
        ...(optionId ? { optionId } : {}),
      },
    ]),

  // MCP Elicitation
  respondMcpElicitation: (
    requestId: string,
    response: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> },
  ) => safeRpc<{ success: boolean; error?: string }>('mcp:elicitation-response', [requestId, response]),

  // Background Activity Monitor
  listBackgroundActivities: () =>
    safeRpc<{
      success?: boolean;
      activities?: RemoteBackgroundActivity[];
      preferences?: { passiveOptimizationEnabled?: boolean; llmMemoryExtractionEnabled?: boolean };
    }>('orchestrator:background-activities-list'),

  stopBackgroundActivity: (id: string) =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:background-activity-stop', [id]),

  stopAllBackgroundActivities: () =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:background-activity-stop-all'),

  setBackgroundPreferences: (prefs: {
    passiveOptimizationEnabled?: boolean;
    llmMemoryExtractionEnabled?: boolean;
  }) => safeRpc<{ success: boolean; error?: string }>('orchestrator:set-background-preferences', [prefs]),

  // Sessions & Undo
  listSessions: () =>
    safeRpc<{ success?: boolean; sessions?: RemoteSessionSummary[] }>('orchestrator:sessions'),

  loadSession: (sessionId: string) =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:load-session', [sessionId]),

  newSession: (cwd?: string) =>
    safeRpc<{ success: boolean; sessionId?: string; error?: string }>('orchestrator:new-session', cwd ? [cwd] : []),

  forkSession: () =>
    safeRpc<{ success: boolean; sessionId?: string; error?: string }>('orchestrator:fork-session'),

  listUndoTurns: () =>
    safeRpc<{
      success?: boolean;
      turns?: Array<{
        turnEntryId?: string;
        id?: string;
        parentEntryId?: string;
        fileCount?: number;
        label?: string;
        timestamp?: number;
      }>;
    }>('orchestrator:undo-turns'),

  undoTurn: (turnEntryId: string, mode: 'conversation' | 'full' = 'conversation') =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:undo', [turnEntryId, mode]),

  // Workflows (ICM Architect, Templates, Skills)
  getIcmStatus: () =>
    safeRpc<{
      success?: boolean;
      initialized?: boolean;
      root?: string;
      files?: string[];
      error?: string;
    }>('orchestrator:icm-status'),

  buildIcmGraph: () =>
    safeRpc<{
      success?: boolean;
      graphCwd?: string;
      nodes?: Array<{ id: string; label?: string; path?: string; kind?: string }>;
      edges?: Array<{ from: string; to: string }>;
      error?: string;
    }>('orchestrator:icm-graph'),

  readIcmGraphFile: (graphCwd: string, relPath: string) =>
    safeRpc<{ success?: boolean; content?: string; error?: string }>('orchestrator:icm-read-file', [graphCwd, relPath]),

  listSkills: () =>
    safeRpc<{ success?: boolean; skills?: Array<{ name: string; description?: string }> }>('orchestrator:skills'),

  listTemplates: () =>
    safeRpc<{ success?: boolean; templates?: Array<{ name: string; description?: string }> }>('orchestrator:templates'),

  // Tickets
  listTickets: () =>
    safeRpc<{ success?: boolean; tickets?: RemoteTicket[]; error?: string }>('orchestrator:tickets:list'),

  createTicket: (payload: { title: string; description?: string; priority?: string; labels?: string[] }) =>
    safeRpc<{ success?: boolean; ticket?: RemoteTicket; error?: string }>('orchestrator:tickets:create', [payload]),

  updateTicket: (id: string, updates: Partial<RemoteTicket>) =>
    safeRpc<{ success?: boolean; ticket?: RemoteTicket; error?: string }>('orchestrator:tickets:update', [id, updates]),

  deleteTicket: (id: string) =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:tickets:delete', [id]),

  executeTicket: (id: string) =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:tickets:execute', [id]),

  // Persistent Memory & OpenBrain
  listMemories: () =>
    safeRpc<{ success?: boolean; memories?: RemoteMemoryEntry[]; error?: string }>('orchestrator:memories'),

  addMemory: (entry: { category: string; content: string; pinned: boolean }) =>
    safeRpc<{ success?: boolean; memory?: RemoteMemoryEntry; error?: string }>('orchestrator:add-memory', [entry]),

  deleteMemory: (id: string) =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:delete-memory', [id]),

  compileBrain: () =>
    safeRpc<{ success?: boolean; summary?: string; error?: string }>('orchestrator:compile-brain'),

  // AutoResearch
  getAutoResearchStatus: () =>
    safeRpc<{ success?: boolean; state?: Record<string, unknown>; error?: string }>('orchestrator:autoresearch:status'),

  startAutoResearch: (config: Record<string, unknown>) =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:autoresearch:start', [config]),

  stopAutoResearch: () =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:autoresearch:stop'),

  getAutoResearchHistory: () =>
    safeRpc<{ success?: boolean; experiments?: Array<Record<string, unknown>>; error?: string }>('orchestrator:autoresearch:history'),

  // Benchmarks
  getBenchmarkHistory: () =>
    safeRpc<{ success?: boolean; runs?: Array<Record<string, unknown>>; error?: string }>('orchestrator:benchmark-history'),

  getBenchmarkLatest: () =>
    safeRpc<{ success?: boolean; run?: Record<string, unknown>; error?: string }>('orchestrator:benchmark-latest'),

  abortBenchmark: () =>
    safeRpc<{ success?: boolean; error?: string }>('orchestrator:benchmark-abort'),

  // Code Auditor
  getAuditorConfig: () =>
    safeRpc<{ success?: boolean; config?: Record<string, unknown>; error?: string }>('auditor:get-config'),

  runAuditorNow: (cwd?: string) =>
    safeRpc<{ success?: boolean; report?: Record<string, unknown>; error?: string }>('auditor:run-now', cwd ? [cwd] : []),

  // Remote Desktop Settings (Providers, Permissions, Sandbox, MCP)
  listProviders: () =>
    safeRpc<{
      success?: boolean;
      providers?: RemoteProviderInfo[];
      capabilities?: { colabSafeConfigure?: boolean };
      settings?: Record<string, unknown>;
    }>('orchestrator:providers'),

  configureProvider: (providerId: string, update: Record<string, unknown>) =>
    safeRpc<{
      success: boolean;
      modelCount?: number;
      persisted?: boolean;
      authError?: string;
      discoveryError?: string;
      superseded?: boolean;
      error?: string;
    }>('orchestrator:configure-provider', [providerId, update]),

  refreshModels: () =>
    safeRpc<{ success: boolean; error?: string }>('orchestrator:refresh-models'),

  getPermissions: () =>
    safeRpc<{
      mode?: 'auto' | 'risky' | 'all';
      runnerMode?: 'auto' | 'required' | 'off';
      rules?: Array<{ id: string; tool?: string; pattern?: string }>;
    }>('permissions:get'),

  setPermissionMode: (mode: 'auto' | 'risky' | 'all') =>
    safeRpc<{ success?: boolean }>('permissions:set-mode', [mode]),

  setRunnerMode: (mode: 'auto' | 'required' | 'off') =>
    safeRpc<{ success?: boolean }>('permissions:set-runner-mode', [mode]),

  clearPermissionRules: () =>
    safeRpc<{ success?: boolean }>('permissions:clear-rules'),

  getSandboxStatus: () =>
    safeRpc<{
      available?: string[];
      resolved?: string;
      config?: { backend: string; allowNetworkInAgent: boolean };
    }>('sandbox:status'),

  setSandboxConfig: (config: Record<string, unknown>) =>
    safeRpc<{ resolved?: string; config?: Record<string, unknown> }>('sandbox:set-config', [config]),

  listMcpServers: () =>
    safeRpc<RemoteMcpServer[]>('mcp:list-servers'),

  connectMcpServer: (id: string) =>
    safeRpc<{ success?: boolean; error?: string }>('mcp:connect', [id]),

  disconnectMcpServer: (id: string) =>
    safeRpc<{ success?: boolean; error?: string }>('mcp:disconnect', [id]),

  // Remote Files
  renameRemoteFile: (oldPath: string, newPath: string) =>
    safeRpc<{ success: boolean; path?: string; error?: string }>('file:rename', [oldPath, newPath]),

  deleteRemoteFile: (targetPath: string) =>
    safeRpc<{ success: boolean; error?: string }>('file:delete', [targetPath]),

  // ComfyUI Media Studio
  mediaHealth: () =>
    safeRpc<{ success?: boolean; health?: { online: boolean; gpuName?: string; baseUrl?: string; error?: string }; ffmpeg?: { ffmpeg: boolean; ffprobe: boolean } }>('media:health'),

  mediaInventory: () =>
    safeRpc<{ success?: boolean; inventory?: { checkpoints: string[]; loras: string[]; upscalers: string[]; hasLtxVideo?: boolean; hasWanVideo?: boolean } }>('media:inventory'),

  mediaFreeVram: () =>
    safeRpc<{ success?: boolean; error?: string }>('media:free-vram'),

  mediaCancelJob: (jobId?: string) =>
    safeRpc<{ success?: boolean; error?: string }>('media:cancel-job', jobId ? [jobId] : []),

  mediaJobStatus: (jobId: string) =>
    safeRpc<{
      success?: boolean;
      job?: {
        jobId: string;
        status: 'running' | 'completed' | 'failed' | 'cancelled' | 'not_found';
        promptId?: string;
        outputs?: Array<{ filePath: string; relativePath: string; filename: string; mediaType: 'image' | 'video' }>;
        error?: string;
        updatedAt: number;
      };
      error?: string;
    }>('media:job-status', [jobId]),

  mediaApplyColabConnect: (rawConnect: string) =>
    safeRpc<{ success?: boolean; preset?: string; error?: string }>('media:apply-colab-connect', [rawConnect]),

  mediaRunBuiltin: (payload: Record<string, unknown>) =>
    safeRpc<{
      success?: boolean;
      jobId?: string;
      outputs?: Array<{ filePath: string; relativePath: string; filename: string; mediaType: 'image' | 'video' }>;
      error?: string;
    }>('media:run-builtin', [payload]),

  mediaBuildBuiltinGraph: (payload: Record<string, unknown>) =>
    safeRpc<{
      success?: boolean;
      json?: string;
      nodeCount?: number;
      error?: string;
    }>('media:build-builtin-graph', [payload]),

  mediaRunCustomWorkflow: (payload: Record<string, unknown>) =>
    safeRpc<{
      success?: boolean;
      jobId?: string;
      outputs?: Array<{ filePath: string; relativePath: string; filename: string; mediaType: 'image' | 'video' }>;
      error?: string;
    }>('media:run-custom-workflow', [payload]),

  mediaListGallery: (workspaceRoot: string, subdir?: string) =>
    safeRpc<{ success?: boolean; items?: RemoteMediaGalleryItem[]; outputDir?: string }>('media:list-gallery', subdir ? [workspaceRoot, subdir] : [workspaceRoot]),

  mediaReadAsset: (filePath: string, workspaceRoot?: string) =>
    safeRpc<{ success?: boolean; dataUrl?: string; mediaType?: 'image' | 'video'; error?: string }>('media:read-asset', workspaceRoot ? [filePath, workspaceRoot] : [filePath]),

  mediaDeleteAsset: (filePath: string, workspaceRoot?: string) =>
    safeRpc<{ success?: boolean; error?: string }>('media:delete-asset', workspaceRoot ? [filePath, workspaceRoot] : [filePath]),
};
