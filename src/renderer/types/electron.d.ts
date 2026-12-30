import type { PublishConfig, DetectResult, PreviewResult, PublishRunResult, RegistryEntry } from '../../main/publish/publish-types';
import type { MobileServerConfig } from '../../main/mobile-server-config';
import type {
  IcmStatusIpcResult,
  IcmGraphIpcResult,
  IcmReadFileIpcResult,
  IcmStageCheckIpcResult,
  IcmInstantiateTemplateIpcResult,
  IcmStageSnapshotIpcResult,
  IcmStageDiffIpcResult,
} from '../../main/orchestrator/icm-types';

import type {
  RemoteSessionScope,
  RemoteSessionView,
  PendingPairingView,
  CreatedPairingResult,
  SavedRemoteEnvironmentView,
} from '../../main/remote/remote-auth';
import type { TailscaleStatusInfo } from '../../main/remote/tailscale-serve';
import type {
  AuditCategory,
  AuditLedgerConfig,
  AuditLedgerEntry,
  AuditStorageStats,
  AuditVerificationResult,
} from '../../main/security/audit-ledger';
import type { WorkspaceAclGrant } from '../../main/security/workspace-acl';

export interface AuditStateResult {
  success: boolean;
  error?: string;
  warning?: string;
  platform?: string;
  config?: AuditLedgerConfig;
  stats?: AuditStorageStats;
  toolRunner?: ToolRunnerState;
  setfaclAvailable?: boolean;
  activeWorkspace?: string;
  activeWorkspaceGrant?: WorkspaceAclGrant | null;
  aclGrants?: WorkspaceAclGrant[];
}

export interface MobileConfigResult {
  success: boolean;
  error?: string;
  config?: MobileServerConfig;
  status?: { running: boolean; host: string; apiPort: number; wsPort: number; hasToken: boolean };
  lanUrls?: string[];
}

export interface RemoteStateResult {
  success: boolean;
  error?: string;
  enabled?: boolean;
  exposeLan?: boolean;
  apiPort?: number;
  wsPort?: number;
  running?: boolean;
  identity?: { environmentId: string; machineName: string };
  tailscale?: TailscaleStatusInfo;
  lanUrls?: string[];
  recommendedUrl?: string;
  sessions?: RemoteSessionView[];
  pendingPairings?: PendingPairingView[];
  savedEnvironments?: SavedRemoteEnvironmentView[];
}

export interface RemotePairingResult {
  success: boolean;
  error?: string;
  pairing?: CreatedPairingResult;
  state?: RemoteStateResult;
}

export interface RemoteProbeResult {
  success: boolean;
  online: boolean;
  latencyMs?: number;
  environmentId?: string;
  machineName?: string;
  scope?: RemoteSessionScope;
  error?: string;
}

export interface IpcResult {
  success: boolean;
  error?: string;
  message?: string;
  response?: string;
  result?: string;
  outputPath?: string;
  stdout?: string;
  stderr?: string;
  content?: string;
  state?: OrchestratorStateResponse['state'];
  models?: ProviderModelData[];
  agents?: OrchestratorAgentInfo[];
  providers?: ProviderInfo[];
  extensions?: string[];
  skills?: Array<{ name: string; description: string; source: string }>;
  templates?: Array<{ name: string; description: string; source: string }>;
  sessions?: OrchestratorSessionInfo[];
  entries?: MemoryEntryInfo[];
  entry?: MemoryEntryInfo;
  personas?: CustomPersonaConfig[];
  memories?: MemoryEntryInfo[];
  run?: BenchmarkRunData;
  runs?: BenchmarkRunData[];
  variants?: unknown[];
  diff?: string;
  traces?: unknown[];
  orchestrator?: MuxOrchestratorInfo;
  orchestrators?: MuxOrchestratorInfo[];
  status?: string;
  graphifyStatus?: { installed: boolean; graphBuilt: boolean; serverRunning: boolean; nodeCount: number; edgeCount: number; godNodes: string[] };
  graphifyQueryResult?: { summary: string; error?: string };
  graphifyPathResult?: { path: string[]; found: boolean; error?: string };
  graphifyExplainResult?: { node: unknown; neighbors: unknown[] };
  graphifyGodNodesResult?: Array<{ id: string; label: string; fileType: string; sourceFile: string; community?: string | number }>;
  graphifyNeighborsResult?: Array<{ source: string; target: string; relation: string; confidence: string; sourceFile: string }>;
  graphifyStatsResult?: { totalNodes: number; totalEdges: number; communities: number };
  settings?: ProviderSettingsData;
  config?: AppConfig;
  stats?: GameStats;
  gpus?: GPUStatsData[];
  accounts?: unknown[];
  authUrl?: string;
  sessionId?: string;
  requestId?: string;
  results?: unknown[];
  feedback?: unknown;
  guide?: string;
  advice?: string[];
  presets?: unknown[];
  trend?: unknown;
  report?: unknown;
  analyzedCount?: number;
  count?: number;
  path?: string;
  pairs?: number;
  jsonl?: string;
  rowCount?: number;
  assignments?: Array<{ agentId: string; provider: string; modelName: string; reason: string }>;
  emailAccounts?: Array<{ id: string; name: string; fromAddress: string; isPrimary: boolean }>;
  calendarAccounts?: Array<{ id: string; name: string; url: string; user: string; isPrimary: boolean }>;
  calendars?: Array<{ url: string; name: string; color?: string }>;
  events?: Array<{ id: string; title: string; start: string; end: string; allDay: boolean; location?: string; status?: string }>;
  folders?: Array<{ path: string; name: string; delimiter: string; totalCount: number; unreadCount: number; specialUse?: string }>;
  emails?: unknown[];
  email?: unknown;
  dualModel?: DualModelRecommendationData[];
  dualModelRecommendations?: DualModelRecommendationData[];
  singleModelFits?: BestFitModelFitResult[];
  devices?: BestFitDeviceProfile[];
  roleAssignments?: Record<string, { modelId: string; providerId: string; score: number }>;
  poolData?: unknown;
  poolStatus?: GPUPoolStatusResponse;
  toolCalls?: unknown[];
  aborted?: boolean;
  file?: string;
  isBinary?: boolean;
  fileSize?: number;
  line?: number;
  offset?: number;
  hex?: string;
  bytes?: number;
  sz?: number;
  activeBackground?: string;
  activeForeground?: string;
  context?: OrchestratorSessionContext;
  output?: string;
  log?: string;
  current?: string;
  branch?: string;
  staged?: string;
  unstaged?: string;
  short?: string;
  trim?: string;
  hasImage?: boolean;
  dataUrl?: string;
  available?: boolean;
  running?: boolean;
  calibration?: MojoDojoCalibrationData;
  calibrationStatus?: MojoDojoCalibrationStatusType;
  calibrations?: Record<string, MojoDojoCalibrationData>;
  lastCalibrationTime?: string | null;
  phaseCalibrations?: MojoDojoPhaseCalibrationData[];
  version?: string;
  tool_use_id?: string;
  tickets?: Ticket[];
  ticket?: Ticket;
  tasks?: TrackedTask[];
  turns?: number;
  prefs?: { emulator: string; ghosttyConfig?: Record<string, string> };
  prefixes?: string[];
  modelInfo?: OllamaShowResult['modelInfo'];
  pattern?: string;
  strings?: string[];
  nodes?: CallGraphNode[];
  hexDump?: string;
  startAddr?: number;
  endAddr?: number;
  totalSize?: number;
  canResume?: boolean;
  lastSessionId?: string;
  tools?: Array<{ name: string; description: string; parameters?: Record<string, unknown> }>;
  text?: string;
  fallback?: string;
  id?: string;
  onlineCount?: number;
  statuses?: GPUPoolEndpointStatus[];
  context?: OrchestratorSessionContext;
  turns?: number;
}

/** Settings ▸ Permissions: 'auto' = no approval cards, 'risky' = ask for risky tools, 'all' = ask for every tool. */
export type PermissionsMode = 'auto' | 'risky' | 'all';
export interface PermissionRuleView {
  id?: string;
  kind: 'tool' | 'command' | 'path';
  tool?: string;
  prefix?: string;
  root?: string;
  access?: 'read' | 'write';
  createdAt?: number;
  description: string;
}
/** Where file, shell and git tools run (the vibe-agent service account). */
export type ToolRunnerMode = 'auto' | 'required' | 'off';
export interface ToolRunnerState {
  mode: ToolRunnerMode;
  installed: boolean;
  available: boolean;
  socketPath: string;
  user?: string;
  uid?: number;
  version?: string;
  error?: string;
}
export interface UnifiedRunnerStatus {
  uid: number;
  user: string;
  configuredBackend: string;
  resolvedBackend: string;
  bwrapAvailable: boolean;
  systemdUserScope: boolean;
  slice: string;
  auditLogPath: string;
  recentCount: number;
  hostToolchainBackend?: string;
  allowNetworkInAgent?: boolean;
}
export interface UnifiedAuditEntryView {
  ts: string;
  uid: number;
  user: string;
  sessionId?: string;
  agentId?: string;
  toolId: string;
  started?: boolean;
  unit?: string;
  slice?: string;
  backend: string;
  isolated: boolean;
  systemdScoped: boolean;
  cwd: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}
export interface PermissionsState {
  toolRunner: ToolRunnerState;
  unifiedRunner?: UnifiedRunnerStatus;
  mode: PermissionsMode;
  askMode: 'risky' | 'all';
  autoApprove: boolean;
  computerUseEnabled?: boolean;
  riskyTools: string[];
  customRiskyTools: boolean;
  defaultRiskyTools: string[];
  allTools: string[];
  rules: PermissionRuleView[];
  runRules: PermissionRuleView[];
}
// ---- The Library ----
export type LibrarySourceKind = 'yours' | 'official' | 'reference' | 'other';
/** Every Library call answers ok with its result, or not ok with the reason in words. */
export type LibraryReply<T> = { ok: boolean; error?: string } & Partial<T>;
export interface LibraryQuote { sourceId: string; text: string; stance: 'supports' | 'differs' }
export interface LibraryContent { title: string; body: string; quotes: LibraryQuote[]; /** Files the entry is about, as whole paths. */ files?: string[] }
export interface LibraryQuoteCheck extends LibraryQuote {
  source: { title: string; kind: LibrarySourceKind; from: string; permanent?: string; fetchedAt: string } | null;
  found: boolean;
  sourceIntact: boolean;
}
export interface LibraryEntryView {
  entry: LibraryContent & { id: string; draftedBy: string; approvedAt?: string; createdAt?: string };
  approved: boolean;
  sealed: boolean;
  quotes: LibraryQuoteCheck[];
  support: { supports: Record<LibrarySourceKind, number>; differs: number; unfound: number };
}
export interface LibrarySourceSummary {
  id: string; kind: LibrarySourceKind; title: string; from: string; permanent?: string; fetchedAt: string;
  words: number; cut: boolean; intact: boolean; quotedBy: number;
}
export interface LibraryOverview {
  entries: LibraryEntryView[];
  drafts: LibraryEntryView[];
  sources: LibrarySourceSummary[];
  unaccounted: string[];
  historyBrokenAt: number | null;
}
export interface LibraryHistoryLine { n: number; at: string; action: string; id: string; title: string }
export interface LibraryReviewChange {
  path: string; state: 'changed' | 'added' | 'removed'; before: string; now: string; size: number; restorable: boolean;
  question?: { note: string; at: string; hash: string; stale: boolean };
}
export interface LibraryReviewLook {
  started: boolean; id: string; root: string; startedAt?: string; via?: 'git' | 'walk'; watched: number;
  changes: LibraryReviewChange[]; tooMany: boolean; thorough: boolean;
  /** False when the record of what has been read is not the one Vibe sealed. */
  intact: boolean;
}
export interface LibraryDiffRow { kind: 'same' | 'del' | 'add' | 'gap'; text: string; a: number; b: number }
export interface LibraryReviewDiff {
  path: string; state: 'changed' | 'added' | 'removed' | 'same'; before: string; now: string; unshown?: string;
  rows: LibraryDiffRow[]; added: number; removed: number;
}
export interface LibraryHit { where: 'entry' | 'source' | 'draft'; id: string; title: string; snippet: string; score: number }

export interface ElectronAPI {
  // File operations
  readFile:        (filePath: string)                       => Promise<{ success: boolean; content?: string; isBinary?: boolean; fileSize?: number; message?: string; error?: string }>;
  writeFile:       (filePath: string, content: string)      => Promise<{ success: boolean; error?: string }>;
  renameFile:      (oldPath: string, newPath: string)       => Promise<{ success: boolean; path?: string; error?: string }>;
  deleteFile:      (targetPath: string)                     => Promise<{ success: boolean; error?: string }>;
  fileExists:      (filePath: string)                       => Promise<boolean>;
  listDir:         (dirPath: string)                        => Promise<{ success: boolean; files?: DirEntry[]; error?: string }>;
  listAllFiles:    (root: string)                           => Promise<{ success: boolean; files?: string[]; truncated?: boolean; error?: string }>;
  stat:            (filePath: string)                       => Promise<{ success: boolean; stats?: FileStat; error?: string }>;

  // Dialog
  openFileDialog:  (options: DialogOptions)                 => Promise<{ canceled: boolean; filePaths: string[] }>;
  saveFileDialog:  (options: DialogOptions)                 => Promise<{ canceled: boolean; filePath?: string }>;
  openProjectDialog: ()                                     => Promise<{ canceled: boolean; filePaths: string[] }>;
  openFileEmit:      ()                                     => Promise<{ canceled: boolean; filePaths: string[] }>;
  gdbStart: (binaryPath: string, args: string, cwd?: string) => Promise<{ success: boolean; error?: string }>;
  gdbSend:  (cmd: string)                                     => Promise<{ success: boolean; error?: string }>;
  gdbStop:  ()                                                => Promise<{ success: boolean }>;
  onGdbData: (cb: (data: string) => void)                     => (() => void);
  onGdbExit: (cb: (exitCode: number) => void)                 => (() => void);
  lspAvailable: (language: string)                            => Promise<{ available: boolean }>;
  lspEnsure:    (language: string, absPath: string)           => Promise<{ ok: boolean }>;
  lspSync:      (language: string, absPath: string, text: string) => Promise<{ ok: boolean }>;
  lspRequest:   (language: string, absPath: string, method: string, params: unknown) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  onLspDiagnostics: (cb: (data: { language: string; uri: string; diagnostics: unknown[] }) => void) => (() => void);

  // The Library
  libraryOverview:     ()                                => Promise<LibraryReply<{ overview: LibraryOverview; keyProtected: boolean; running: boolean }>>;
  libraryHistory:      ()                                => Promise<LibraryReply<{ lines: LibraryHistoryLine[]; brokenAt: number | null }>>;
  librarySearch:       (query: string)                   => Promise<LibraryReply<{ hits: LibraryHit[] }>>;
  librarySource:       (id: string)                      => Promise<LibraryReply<{ source: LibrarySourceSummary; text: string }>>;
  libraryAddPage:      (url: string)                     => Promise<LibraryReply<{ source: LibrarySourceSummary }>>;
  libraryAddWikipedia: (query: string)                   => Promise<LibraryReply<{ source: LibrarySourceSummary }>>;
  libraryAddFile:      ()                                => Promise<LibraryReply<{ source: LibrarySourceSummary | null }>>;
  libraryRecheck:      (id: string)                      => Promise<LibraryReply<{ same: boolean; newer?: LibrarySourceSummary }>>;
  librarySetKind:      (id: string, kind: LibrarySourceKind) => Promise<LibraryReply<{ source: LibrarySourceSummary }>>;
  libraryRemoveSource: (id: string)                      => Promise<LibraryReply<{}>>;
  librarySaveDraft:    (content: LibraryContent)         => Promise<LibraryReply<{ draft: LibraryEntryView }>>;
  libraryReject:       (id: string)                      => Promise<LibraryReply<{}>>;
  libraryApprove:      (content: LibraryContent, from?: { proposal?: string; replaces?: string }) => Promise<LibraryReply<{ entry: LibraryEntryView }>>;
  libraryRemoveEntry:  (id: string)                      => Promise<LibraryReply<{}>>;
  libraryForAgent:     (id: string)                      => Promise<LibraryReply<{ text: string }>>;
  libraryReviewLook:       (root: string, thorough?: boolean) => Promise<LibraryReply<{ look: LibraryReviewLook }>>;
  libraryReviewDiff:       (root: string, file: string)       => Promise<LibraryReply<{ diff: LibraryReviewDiff }>>;
  libraryReviewStart:      (root: string)                     => Promise<LibraryReply<{ watched: number; unkept: number; tooMany: boolean; via: string }>>;
  libraryReviewUnderstood: (root: string, file: string, seen: string) => Promise<LibraryReply<{}>>;
  libraryReviewPutBack:    (root: string, file: string, seen: string) => Promise<LibraryReply<{ setAside: string }>>;
  libraryReviewQuestion:   (root: string, file: string, seen: string, note: string) => Promise<LibraryReply<{}>>;
  libraryReviewStop:       (root: string)                     => Promise<LibraryReply<{}>>;

// Clipboard
  clipboardReadImage: () => Promise<{ success: boolean; hasImage: boolean; dataUrl?: string; error?: string }>;

  // Voice Dictation (Whisper)
  whisperMicrophoneAccess: () => Promise<{ allowed: boolean; error?: string }>;
  skydive: (op: 'check' | 'open' | 'partial' | 'cancel', id: string, speech?: string, text?: string, sequence?: number, model?: string) => Promise<void>;
  whisperTranscribeRecording: (wav: Uint8Array) => Promise<{ success: boolean; text?: string; error?: string }>;
  whisperTranscribe: (audioPath: string) => Promise<{ success: boolean; text?: string; error?: string }>;
  whisperStatus:      () => Promise<{ success: boolean; available: boolean; error?: string }>;

  // ─── Mux Socket API ────────────────────────────────────────────────────────
  muxWorkspaceList:   () => Promise<{ success: boolean; workspaces?: unknown; error?: string }>;
  muxWorkspaceCreate: (opts?: { cwd?: string; label?: string }) => Promise<{ success: boolean; workspace?: unknown; error?: string }>;
  muxWorkspaceClose:  (workspaceId: string) => Promise<{ success: boolean; error?: string }>;
  muxTabCreate:       (opts?: { workspace_id?: string; label?: string }) => Promise<{ success: boolean; tab?: unknown; error?: string }>;
  muxTabClose:        (tabId: string) => Promise<{ success: boolean; error?: string }>;
  muxPaneSplit:       (opts: { pane_id: string; direction?: string }) => Promise<{ success: boolean; pane?: unknown; error?: string }>;
  muxPaneRun:        (opts: { pane_id: string; command: string }) => Promise<{ success: boolean; error?: string }>;
  muxPaneRead:       (opts: { pane_id: string; source?: string; lines?: number }) => Promise<{ success: boolean; read?: unknown; error?: string }>;
  muxPaneClose:      (paneId: string) => Promise<{ success: boolean; error?: string }>;
  muxAgentStart:     (opts: { name: string; command: string; workspace_id?: string }) => Promise<{ success: boolean; agent?: unknown; error?: string }>;
  muxAgentList:      () => Promise<{ success: boolean; agents?: unknown; error?: string }>;
  muxAgentSend:      (opts: { agent_name: string; text: string }) => Promise<{ success: boolean; error?: string }>;
  muxPaneSendText:   (opts: { pane_id: string; text: string }) => Promise<{ success: boolean; error?: string }>;

  // ─── Mux Orchestrator API ─────────────────────────────────────────────────
  muxOrchestratorCreate: (opts?: {
    workspace_id?: string;
    tab_id?: string;
    split_pane_id?: string;
    split_direction?: 'right' | 'down';
    focus?: boolean;
    agent_id?: string;
    cwd?: string;
  }) => Promise<{ success: boolean; orchestrator?: MuxOrchestratorInfo; error?: string }>;
  muxOrchestratorPrompt:  (orchestratorId: string, text: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  muxOrchestratorSend:    (orchestratorId: string, text: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  muxOrchestratorApprove: (orchestratorId: string, toolCallId: string, approved: boolean) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  muxOrchestratorCompact: (orchestratorId: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  muxOrchestratorAbort:   (orchestratorId: string) => Promise<{ success: boolean; result?: unknown; error?: string }>;
  muxOrchestratorList:    () => Promise<{ success: boolean; orchestrators?: MuxOrchestratorInfo[]; error?: string }>;
  muxOrchestratorGet:     (orchestratorId: string) => Promise<{ success: boolean; orchestrator?: MuxOrchestratorInfo; error?: string }>;

  onMuxOrchestratorStatusChanged: (cb: (event: MuxOrchestratorStatusEvent) => void) => (() => void);
  onMuxOrchestratorMessage:       (cb: (event: MuxOrchestratorMessageEvent) => void) => (() => void);

  // ─── Tutor Test Runner ──────────────────────────────────────────────────
  tutorRunTests: (args: {
    code: string;
    language: string;
    testCases: Array<{ name: string; input: string; expectedOutput: string; regex?: boolean }>;
  }) => Promise<{
    success: boolean;
    error?: string;
    results: Array<{ name: string; passed: boolean; expected: string; actual: string; error?: string }>;
  }>;

  // ─── Security Dashboard ─────────────────────────────────────────────────
  securityAtlasMatrix:     ()                                                   => Promise<{ success: boolean; matrix?: SecurityAtlasTactic[];     error?: string }>;
  securityProbes:          (opts: { category?: string; severity?: string; modelMatch?: string }) => Promise<{ success: boolean; payloads?: SecurityRedTeamPayload[]; error?: string }>;
  securityProbeCategories: ()                                                   => Promise<{ success: boolean; categories?: string[];              error?: string }>;
  securityAttackPath:      (rawData: string)                                    => Promise<{ success: boolean; graph?: SecurityAttackPathGraph;    error?: string }>;
  securityExploitGuidance: (vulnerability: string)                              => Promise<{ success: boolean; guidance?: SecurityExploitGuidance; error?: string }>;
  securityEvasionMutate:   (techniqueId: string, defenses: string[])            => Promise<{ success: boolean; mutation?: SecurityEvasionMutation | null; error?: string }>;
  securityAthenaIngest:    (sourceId: string)                                   => Promise<{ success: boolean; fragmentCount?: number;             error?: string }>;

  // ─── Prompt Feedback ─────────────────────────────────────────────────────
  promptFeedbackAnalyze:  (prompt: string, framework: string, sessionId?: string) => Promise<{
    success: boolean;
    feedback?: {
      originalPrompt: string;
      optimizedPrompt: string;
      category: string;
      framework: string;
      qualityScore: {
        overall: number;
        specificity: number;
        context: number;
        structure: number;
        actionable: number;
      };
      feedbackItems: Array<{
        type: 'strength' | 'warning' | 'weakness' | 'suggestion';
        message: string;
        suggestion?: string;
      }>;
      suggestions: string[];
      timestamp: number;
    };
    error?: string;
  }>;
  promptFeedbackPresets:  (filter?: { category?: string; framework?: string }) => Promise<{
    success: boolean;
    presets?: Array<{
      id: string;
      name: string;
      category: string;
      framework: string;
      originalPrompt: string;
      optimizedPrompt: string;
      description: string;
    }>;
    error?: string;
  }>;
  promptFeedbackAdvice:   (framework: string) => Promise<{
    success: boolean;
    advice?: string[];
    error?: string;
  }>;
  promptFeedbackTrend:    (sessionId: string) => Promise<{
    success: boolean;
    trend?: {
      id: string;
      framework: string;
      startedAt: number;
      prompts: Array<{
        prompt: string;
        category: string;
        qualityScore: number;
      }>;
      improvementTrend: number[];
    };
    error?: string;
  }>;
  promptFeedbackGuide:    (framework?: string)                                     => Promise<{
    success: boolean;
    guide?: string;
    error?: string;
  }>;

  // ─── Session Insights ─────────────────────────────────────────────────────
  insightsGetReport:      ()                                                      => Promise<{
    success: boolean;
    report?: Record<string, unknown>;
    error?: string;
  }>;
  insightsAnalyzeSession: (sessionId?: string)                                    => Promise<{
    success: boolean;
    analysis?: Record<string, unknown>;
    error?: string;
  }>;
  insightsAnalyzeAll:     ()                                                      => Promise<{
    success: boolean;
    analyzedCount?: number;
    report?: Record<string, unknown>;
    error?: string;
  }>;
  insightsClear:          ()                                                      => Promise<{
    success: boolean;
    error?: string;
  }>;
  insightsStats:          ()                                                      => Promise<{
    success: boolean;
    stats?: {
      totalSessionsAnalyzed: number;
      totalFrictionEvents: number;
      totalSuccessPatterns: number;
      lastAnalyzedAt: number;
    };
    error?: string;
  }>;

  // ─── Pry MCP Bridge ─────────────────────────────────────────────────────
  pryConnect:              (binaryPath?: string)                                   => Promise<PryConnectResponse>;
  pryDisconnect:           ()                                                      => Promise<{ success: boolean; error?: string }>;
  pryStatus:               ()                                                      => Promise<PryStatusResponse>;
  pryCall:                 (name: string, args: Record<string, unknown>)           => Promise<{ success: boolean; result?: unknown; error?: string }>;

  // ─── Model Probe ────────────────────────────────────────────────────────
  orchestratorBestFit:          (endpoints: (string | { url: string; vramOverrideMB?: number })[])        => Promise<BestFitResponse>;
  orchestratorApplyBestFit:     (config: BestFitApplyConfig)                                             => Promise<{ success: boolean; error?: string }>;

  orchestratorProbeCapabilities: (selectedModels?: Array<{ providerId: string; modelId: string }>) => Promise<ProbeCapabilitiesResponse>;
  orchestratorProbeResults:      () => Promise<{ success: boolean; models: ModelProbeResultData[] }>;
  orchestratorApplyProbeAssignments: () => Promise<ProbeApplyResponse>;
  onProbeProgress:               (cb: (progress: ProbeProgressData) => void) => (() => void);

  // ─── MojoDojo ───────────────────────────────────────────────────────────
  mojoDojoHealth:     ()                                                                          => Promise<MojoDojoHealthResponse>;
  mojoDojoBenchmark:  (model: string, suite: string, ollamaUrl?: string)                           => Promise<MojoDojoBenchmarkResponse>;
  mojoDojoProfile:    (model: string, ollamaUrl?: string)                                          => Promise<MojoDojoProfileResponse>;
  mojoDojoCompare:    (models: string[], prompt: string, ollamaUrl?: string)                       => Promise<MojoDojoCompareResponse>;
  mojoDojoEvaluate:   (model: string, prompts: Array<{ prompt: string; expectedKeywords?: string[] }>, ollamaUrl?: string) => Promise<MojoDojoEvaluateResponse>;
  mojoDojoCalibrate:  (model: string, suite?: string, ollamaUrl?: string)                          => Promise<MojoDojoCalibrateResponse>;
  mojoDojoStatus:     ()                                                                          => Promise<MojoDojoStatusResponse>;
  mojoDojoRecalibrate: (model: string, suite?: string, ollamaUrl?: string)                         => Promise<MojoDojoRecalibrateResponse>;
  mojoDojoCalibrationStatus: ()                                                                   => Promise<MojoDojoCalibrationStatusResponse>;

  // ─── ClaudeCode-Direct ───────────────────────────────────────────────────
  claudeCodeSend:            (message: string)                       => Promise<{ success: boolean; sessionId?: string | null; error?: string }>;
  claudeCodeAbort:           ()                                       => Promise<{ success: boolean }>;
  claudeCodeNewSession:      ()                                       => Promise<{ success: boolean }>;
  claudeCodeGetConfig:       ()                                       => Promise<ClaudeCodeConfig>;
  claudeCodeSetConfig:       (patch: Partial<ClaudeCodeConfig>)       => Promise<{ success: boolean }>;
  claudeCodeStatus:          ()                                       => Promise<ClaudeCodeStatus>;
  /** Whether the claude CLI is installed and what it will answer with. Starts nothing that costs. */
  claudeCodeAuthStatus:      ()                                       => Promise<ClaudeCodeAuthStatus>;
  claudeCodeToolPresets:     ()                                       => Promise<ClaudeCodeToolPresets>;
  claudeCodeListSessions:   (cwd?: string) => Promise<Array<{
    id: string; name: string; preview: string; modifiedAt: number; sizeBytes: number;
  }>>;
  claudeCodeResumeSession:  (sessionId: string, fork?: boolean) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  onClaudeCodeEvent:         (cb: (event: Record<string, unknown>) => void) => (() => void);
  onClaudeCodeStatus:        (cb: (status: Record<string, unknown>) => void) => (() => void);
  onClaudeCodeRaw:           (cb: (text: string) => void)             => (() => void);
  onClaudeCodeStderr:        (cb: (text: string) => void)             => (() => void);
  onClaudeCodeError:         (cb: (err: { message: string }) => void) => (() => void);
  onClaudeCodeSessionCleared:(cb: () => void)                         => (() => void);

  // ─── ClaudeCode Optimization ─────────────────────────────────────────────
  claudeCodeSendOptimized: (payload: {
    message: string; mode: string; gstackEnabled: boolean;
    cpevEnabled: boolean; cpevClassifyModel: string; cpevVerifyModel: string;
    allowedTools: string[]; isResume: boolean;
  }) => Promise<{ success: boolean; sessionId?: string | null; error?: string }>;

  claudeCodeOrchestrate: (payload: {
    tasks: Array<{ id: string; text: string }>;
    cpevClassifyModel: string; cpevVerifyModel: string; ralphMaxIterations: number;
    taskSessionMode: 'independent' | 'chain'; gstackEnabled: boolean; allowedTools: string[];
  }) => Promise<{ success: boolean }>;

  claudeCodeOrchestrateAbort: () => Promise<{ success: boolean }>;

  onClaudeCodeOptChips: (cb: (markers: Array<{ type: string; tool: string; reason: string }>) => void) => (() => void);

  onClaudeCodeOptVerifyResult: (cb: (result: { pass: boolean; reason: string; successCriteria: string }) => void) => (() => void);

  onClaudeCodeOrchProgress: (cb: (progress: { taskId: string; status: string; phase?: string; sessionId?: string }) => void) => (() => void);

  onClaudeCodeOrchRunning: (cb: (running: boolean) => void) => (() => void);

  claudeCodeOptClassify: (payload: { message: string; model: string }) => Promise<IpcResult>;

  claudeCodeOptVerify: (payload: { successCriteria: string; output: string; model: string }) => Promise<IpcResult>;

  claudeCodeReadClaudeMd: (cwd?: string) => Promise<Array<{
    path: string; content: string; exists: boolean; charCount: number;
  }>>;
  claudeCodeWriteClaudeMd: (payload: { path: string; content: string }) => Promise<{ success: boolean; charCount?: number; error?: string }>;
  claudeCodeReadHooksConfig: () => Promise<{ hooks: Record<string, unknown> }>;
  claudeCodeWriteHooksConfig: (hooks: Record<string, unknown>) => Promise<{ success: boolean; error?: string }>;

  // ─── QwenCode-Direct ────────────────────────────────────────────────────
  qwencodeSend: (message: string) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  qwencodeAbort: () => Promise<{ success: boolean }>;
  qwencodeNewSession: () => Promise<{ success: boolean }>;
  qwencodeGetConfig: () => Promise<Record<string, unknown>>;
  qwencodeSetConfig: (config: Record<string, unknown>) => Promise<{ success: boolean }>;
  qwencodeStatus: () => Promise<{ running: boolean; sessionId: string | null; installed?: boolean; version?: string | null }>;
  qwencodeToolPresets: () => Promise<{ readOnly: string[]; writes: string[]; exec: string[]; all: string[] }>;
  qwencodeListSessions: (cwd?: string) => Promise<Array<{ id: string; name?: string; preview?: string; modifiedAt: string }>>;
  qwencodeResumeSession: (opts: { sessionId: string; fork?: boolean }) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  qwencodeReadProjectMd: (cwd?: string) => Promise<Array<{ path: string; content: string; exists: boolean; charCount: number }>>;
  qwencodeWriteProjectMd: (opts: { path: string; content: string }) => Promise<{ success: boolean; charCount?: number; error?: string }>;
  qwencodeReadHooksConfig: () => Promise<{ hooks: Record<string, unknown> }>;
  qwencodeWriteHooksConfig: (hooks: Record<string, unknown>) => Promise<{ success: boolean; error?: string }>;
  qwencodeSendOptimized: (opts: Record<string, unknown>) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  onQwencodeEvent: (cb: (data: unknown) => void) => (() => void);
  onQwencodeStatus: (cb: (data: unknown) => void) => (() => void);
  onQwencodeError: (cb: (data: unknown) => void) => (() => void);
  onQwencodeRaw: (cb: (data: string) => void) => (() => void);
  onQwencodeStderr: (cb: (data: string) => void) => (() => void);
  onQwencodeSessionCleared: (cb: () => void) => (() => void);

  // ─── HermesAgent-Direct ──────────────────────────────────────────────────
  hermesagentSend: (message: string) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  hermesagentAbort: () => Promise<{ success: boolean }>;
  hermesagentNewSession: () => Promise<{ success: boolean }>;
  hermesagentGetConfig: () => Promise<Record<string, unknown>>;
  hermesagentSetConfig: (config: Record<string, unknown>) => Promise<{ success: boolean }>;
  hermesagentStatus: () => Promise<{ running: boolean; sessionId: string | null }>;
  hermesagentToolPresets: () => Promise<{ readOnly: string[]; writes: string[]; exec: string[]; all: string[] }>;
  hermesagentListSessions: (cwd?: string) => Promise<Array<{ id: string; name?: string; preview?: string; modifiedAt: string }>>;
  hermesagentResumeSession: (opts: { sessionId: string }) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  hermesagentSendOptimized: (opts: Record<string, unknown>) => Promise<{ success: boolean; error?: string; sessionId?: string }>;
  hermesagentSetModelTier: (tier: string) => Promise<{ success: boolean }>;
  hermesagentSetAutoApprove: (enabled: boolean) => Promise<{ success: boolean }>;
  hermesagentSetGstack: (directive: string) => Promise<{ success: boolean }>;
  hermesagentSaveSession: (payload: { sessionId: string; entries: unknown[] }) => Promise<{ success: boolean; error?: string }>;
  hermesagentLoadSession: (sessionId: string) => Promise<{ success: boolean; entries?: unknown[]; error?: string }>;
  hermesagentListVibeSessions: () => Promise<Array<{ id: string; modifiedAt: number; sizeBytes: number }>>;
  onHermesagentEvent: (cb: (data: unknown) => void) => (() => void);
  onHermesagentStatus: (cb: (data: unknown) => void) => (() => void);
  onHermesagentError: (cb: (data: unknown) => void) => (() => void);
  onHermesagentRaw: (cb: (data: string) => void) => (() => void);
  onHermesagentStderr: (cb: (data: string) => void) => (() => void);
  onHermesagentSessionCleared: (cb: () => void) => (() => void);

  // ─── Session Persistence ────────────────────────────────────────────────
  sessionList:    (limit?: number, offset?: number)  => Promise<{ success: boolean; sessions?: Array<{ id: string; title: string; agentId: string; createdAt: number; updatedAt: number }>; error?: string }>;
  sessionLoad:    (sessionId: string)                => Promise<{ success: boolean; error?: string }>;
  sessionDelete:  (sessionId: string)                => Promise<{ success: boolean; error?: string }>;
  sessionGetHistory: (sessionId: string)             => Promise<{ success: boolean; entries?: unknown[]; error?: string }>;

  // ─── Custom Models ──────────────────────────────────────────────────────
  customModels:       ()                                                   => Promise<{ success: boolean; models?: Array<{ name: string; path?: string; role?: string }>; error?: string }>;
  addCustomModel:     (entry: { name: string; path?: string; role?: string }) => Promise<{ success: boolean; error?: string }>;
  removeCustomModel:  (name: string)                                       => Promise<{ success: boolean; error?: string }>;

  // ─── Ollama Restart ─────────────────────────────────────────────────────
  ollamaRestartWithConfig: (config: { kvCacheType: string; flashAttention: boolean; parallelSlots: number; maxLoadedModels?: number }) => Promise<{ success: boolean; envApplied?: Record<string, string>; error?: string }>;

  // ─── Shell ────────────────────────────────────────────────────────────────
  execute:      (cmd: string, cwd?: string)                        => Promise<IpcResult>;
  spawn:        (cmd: string, args: string[], opts: Record<string, unknown>) => Promise<IpcResult>;

  // ─── PTY ──────────────────────────────────────────────────────────────────
  ptyCreate:    (cwd?: string, command?: string | { filePath: string }, sessionName?: string) => Promise<IpcResult>;
  ptyWrite:     (id: string, data: string)                          => Promise<IpcResult>;
  ptyResize:    (id: string, cols: number, rows: number)            => Promise<IpcResult>;
  ptyKill:      (id: string)                                        => Promise<IpcResult>;

  // ─── Binary / Pwntools ─────────────────────────────────────────────────────
  analyzeBinary:  (binaryPath: string)                               => Promise<IpcResult>;
  generatePattern: (length: number)                                  => Promise<IpcResult>;
  findOffset:     (pattern: string, value: string)                  => Promise<IpcResult>;
  callgraphAnalyze: (binaryPath: string)                            => Promise<IpcResult>;
  heapAnalyze:    (pid: number)                                      => Promise<IpcResult>;

  // ─── Agent Tools ──────────────────────────────────────────────────────────
  agentRunCommand:   (cmd: string, cwd?: string)                     => Promise<IpcResult>;
  agentReadFile:     (filePath: string)                               => Promise<IpcResult>;
  agentWriteFile:    (filePath: string, content: string)              => Promise<IpcResult>;
  agentSearchCode:   (query: string, directory?: string, filePattern?: string) => Promise<IpcResult>;
  agentAnalyzeBinary: (binaryPath: string)                           => Promise<IpcResult>;

  // ─── AI / Ollama ──────────────────────────────────────────────────────────
  chatOllama:          (messages: Array<{ role: string; content: string }>, model: string, url?: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => Promise<IpcResult>;
  chatOllamaStream:    (messages: Array<{ role: string; content: string }>, model: string, url?: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => Promise<IpcResult>;
  chatOllamaAgent:     (requestId: string, messages: Array<{ role: string; content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, string> } }> }>, model: string, tools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }> | null, url?: string, images?: Array<{ media_type: string; data: string }>) => Promise<IpcResult>;
  abortOllama:         (requestId: string)                           => Promise<IpcResult>;
  checkOllama:          (url?: string)                                => Promise<{ running: boolean; models?: string[]; error?: string; url?: string }>;
  providerPs:           (provider: string, url?: string)              => Promise<IpcResult & { authorized?: boolean }>;
  ollamaShow:           (modelName: string, url?: string)            => Promise<IpcResult>;
  chatCloudStream:      (provider: string, messages: Array<{ role: string; content: string }>, model: string, temperature?: number, maxTokens?: number, images?: Array<{ media_type: string; data: string }>) => Promise<IpcResult>;
  classicChatStream:    (params: { model: string; system: string; messages: Array<{ role: string; content: unknown }>; tools: Array<Record<string, unknown>>; temperature?: number; maxTokens?: number; requestId: string }) => Promise<IpcResult>;
  exportTrainingData:  (messages: Array<{ role: string; content: string }>) => Promise<{ success: boolean; path?: string; pairs?: number; error?: string }>;

  // ─── Config ──────────────────────────────────────────────────────────────
  getConfig:      ()                                                   => Promise<IpcResult>;
  saveConfig:     (cfg: Record<string, string>)                       => Promise<IpcResult>;
  exportConfig:   ()                                                   => Promise<IpcResult>;
  importConfig:   ()                                                   => Promise<IpcResult>;

  // ─── Stats / GPU ────────────────────────────────────────────────────────
  getStats:       ()                                                   => Promise<IpcResult>;
  saveStats:      (stats: GameStats | Record<string, unknown>)                    => Promise<IpcResult>;
  getGPUStats:    ()                                                   => Promise<SystemResourcesData>;

  // ─── Window ──────────────────────────────────────────────────────────────
  minimize:       ()                                                   => Promise<IpcResult>;
  maximize:       ()                                                   => Promise<IpcResult>;
  close:          ()                                                   => Promise<IpcResult>;
  isMaximized:    ()                                                   => Promise<IpcResult>;
  openExternal:   (url: string)                                        => Promise<IpcResult>;

  // ─── PTY Event Listeners ─────────────────────────────────────────────────
  onPtyData:      (cb: (id: string, data: string) => void)            => (() => void);
  onPtyExit:      (cb: (id: string, code: number) => void)             => (() => void);
  onTerminalOutput: (cb: (data: string) => void)                       => (() => void);
  onOllamaStreamChunk: (cb: (accumulated: string) => void)             => (() => void);
  onOllamaAgentStream: (cb: (requestId: string, data: { type: string; accumulated?: string; toolCalls?: Array<{ name: string; arguments: Record<string, string> }>; doneReason?: string }) => void) => (() => void);
  onCloudStreamChunk: (cb: (accumulated: string) => void)              => (() => void);
  onClassicStreamEvent: (cb: (requestId: string, eventJson: string) => void) => (() => void);

  // ─── Menu / System Event Listeners ──────────────────────────────────────
  onFileOpen:           (cb: (path: string) => void)                   => (() => void);
  onFolderOpen:         (cb: (path: string) => void)                   => (() => void);
  onAITogglePanel:      (cb: () => void)                               => (() => void);
  onToggleAutocomplete: (cb: () => void)                               => (() => void);
  onTerminalNew:        (cb: () => void)                               => (() => void);
  onDecompilerOpen:     (cb: (path: string) => void)                   => (() => void);
  onMenuSave:           (cb: () => void)                               => (() => void);
  onMenuSaveAs:         (cb: () => void)                               => (() => void);
  onMenuNewFile:        (cb: () => void)                               => (() => void);
  onMenuCloseTab:       (cb: () => void)                               => (() => void);
  onViewToggleSidebar:  (cb: () => void)                               => (() => void);
  onViewToggleTerminal: (cb: () => void)                               => (() => void);
  onViewSearchPanel:    (cb: () => void)                               => (() => void);
  onViewGotoLine:       (cb: () => void)                               => (() => void);
  removeAllListeners:   (channel: string)                              => void;

  // ─── Benchmark Event Listener ───────────────────────────────────────────
  onBenchmarkProgress: (cb: (progress: { runId: string; status: string; currentModel: string; currentTask: string; completedTasks: number; totalTasks: number; completedModels: number; totalModels: number }) => void) => (() => void);

  // ─── Git ────────────────────────────────────────────────────────────────
  gitStatus:     (cwd: string)                                        => Promise<IpcResult>;
  gitDiff:       (cwd: string, staged: boolean)                       => Promise<IpcResult>;
  gitLog:        (cwd: string)                                        => Promise<IpcResult>;
  gitStage:      (cwd: string, files: string[])                       => Promise<IpcResult>;
  gitUnstage:    (cwd: string, files: string[])                       => Promise<IpcResult>;
  gitCommit:     (cwd: string, message: string)                       => Promise<IpcResult>;
  gitBranches:   (cwd: string)                                        => Promise<IpcResult>;
  gitCheckout:   (cwd: string, branch: string)                        => Promise<IpcResult>;
  gitFileAtHead: (absPath: string)                                     => Promise<{ success: boolean; content?: string }>;
  gitBlame:      (absPath: string)                                     => Promise<{ success: boolean; blame?: string }>;
  gitDiffFile:   (absPath: string)                                     => Promise<{ success: boolean; diff?: string; error?: string }>;
  gitApplyPatch: (absPath: string, patch: string, mode: 'stage' | 'revert' | 'unstage') => Promise<{ success: boolean; error?: string }>;
  gitFetch:      (cwd: string)                                         => Promise<IpcResult>;
  gitPull:       (cwd: string)                                         => Promise<IpcResult>;
  gitPush:       (cwd: string)                                         => Promise<IpcResult>;
  gitPublishLoadConfig: (cwd: string)                                       => Promise<{ success: boolean; error?: string; config?: PublishConfig | null }>;
  gitPublishSaveConfig: (cwd: string, config: PublishConfig)               => Promise<{ success: boolean; error?: string }>;
  gitPublishDetect:     (cwd: string)                                       => Promise<{ success: boolean; error?: string; result?: DetectResult }>;
  gitPublishPreview:    (cwd: string, config: PublishConfig)               => Promise<{ success: boolean; error?: string; preview?: PreviewResult }>;
  gitPublishRun:        (cwd: string, config: PublishConfig, token: string) => Promise<{ success: boolean; error?: string; result?: PublishRunResult }>;
  gitPublishRegistryList: ()                                                  => Promise<{ success: boolean; error?: string; registry?: RegistryEntry[] }>;
  gitPublishImport:     (cwd: string, githubRepo: string)                    => Promise<{ success: boolean; error?: string; registry?: RegistryEntry[]; imported?: boolean }>;
  gitPublishEject:      (cwd: string)                                        => Promise<{ success: boolean; error?: string; registry?: RegistryEntry[]; imported?: boolean }>;
  mobileGetConfig:      ()                                                    => Promise<MobileConfigResult>;
  mobileSetConfig:      (partial: Partial<MobileServerConfig>)               => Promise<MobileConfigResult>;
  mobileGenerateToken:  ()                                                    => Promise<{ success: boolean; error?: string; token?: string }>;
  remoteGetState:         ()                                                                                  => Promise<RemoteStateResult>;
  remoteSetEnabled:       (opts: { enabled: boolean; exposeLan?: boolean; apiPort?: number; wsPort?: number }) => Promise<RemoteStateResult>;
  remoteCreatePairing:    (opts?: { scope?: RemoteSessionScope; baseUrl?: string })                           => Promise<RemotePairingResult>;
  remoteRevokeSession:    (sessionId: string)                                                                 => Promise<{ success: boolean; revoked?: boolean; sessions?: RemoteSessionView[]; error?: string }>;
  remoteRevokeAllOthers:  (exceptSessionId?: string)                                                          => Promise<{ success: boolean; revokedCount?: number; sessions?: RemoteSessionView[]; error?: string }>;
  remotePairEnvironment:  (input: string)                                                                     => Promise<{ success: boolean; environment?: SavedRemoteEnvironmentView; savedEnvironments?: SavedRemoteEnvironmentView[]; error?: string }>;
  remoteRemoveEnvironment:(id: string)                                                                        => Promise<{ success: boolean; removed?: boolean; savedEnvironments?: SavedRemoteEnvironmentView[]; error?: string }>;
  remoteProbeEnvironment: (id: string)                                                                        => Promise<RemoteProbeResult>;
  remoteInvokeEnvironment:(id: string, channel: string, args?: unknown[])                                     => Promise<{ success: boolean; result?: unknown; error?: string }>;

  // ─── Orchestrator ────────────────────────────────────────────────────────
  orchestratorPrompt:              (message: string, agentId?: string, timeoutMs?: number, maxIterOverride?: number, systemPromptOverride?: string, autoApprove?: boolean, engine?: string, useFullSystemPrompt?: boolean, images?: Array<{ media_type: string; data: string }>, extraOptions?: { skydive?: { id: string; speech: string }; enableWebSearch?: boolean; planMode?: boolean; autoAudit?: boolean; attachments?: Array<Record<string, unknown>>; expectedSessionId?: string }) => Promise<IpcResult & { busy?: boolean; sessionMismatch?: boolean }>;
  orchestratorAbort:               ()                                   => Promise<IpcResult>;
  orchestratorChatOnce:            (chatId: string, message: string, agentId: string, options?: { maxIterations?: number; systemPromptOverride?: string }) => Promise<IpcResult & { text?: string }>;
  orchestratorChatOnceAbort:       (chatId: string)                     => Promise<IpcResult>;
  orchestratorQueueMessage:        (message: string)                    => Promise<IpcResult & { position?: number }>;
  orchestratorQueuedMessages:      ()                                   => Promise<IpcResult & { messages?: string[] }>;
  orchestratorClearQueuedMessages: ()                                   => Promise<IpcResult>;
  orchestratorState:               ()                                   => Promise<IpcResult>;
  orchestratorAgents:              ()                                   => Promise<IpcResult>;
  orchestratorSwitchAgent:         (agentId: string)                     => Promise<IpcResult>;
  orchestratorSessions:            ()                                   => Promise<IpcResult>;
  orchestratorClearSessions:       ()                                   => Promise<IpcResult>;
  orchestratorClearTasks:          ()                                   => Promise<IpcResult>;
  orchestratorUpdateTasks:         (tasks: Array<Record<string, unknown>>) => Promise<IpcResult>;
  orchestratorClearProjectTasks:   ()                                   => Promise<IpcResult>;
  orchestratorLoadSession:         (sessionId: string)                  => Promise<IpcResult & { cwd?: string }>;
  orchestratorNewSession:          (cwd?: string)                       => Promise<IpcResult & { sessionId?: string; cwd?: string }>;
  orchestratorForkSession:         (entryIdOrIndex?: string | number)  => Promise<IpcResult & { sessionId?: string; newSessionId?: string; parentSessionId?: string; copiedEntries?: number }>;
  orchestratorSessionCtx:          ()                                   => Promise<IpcResult>;
  orchestratorCompileBrain:        ()                                   => Promise<IpcResult>;
  orchestratorUndoTurns:           ()                                   => Promise<IpcResult>;
  orchestratorCompact:             ()                                   => Promise<IpcResult>;
  orchestratorSetCompactionMode:   (mode: 'deterministic' | 'hybrid' | 'model') => Promise<IpcResult & { compactionMode?: 'deterministic' | 'hybrid' | 'model' }>;
  orchestratorUndo:                (turnEntryId: string, mode: 'conversation' | 'full') => Promise<IpcResult>;
  orchestratorMemories:            ()                                   => Promise<IpcResult>;
  orchestratorAddMemory:           (entry: { category: string; content: string; pinned: boolean }) => Promise<IpcResult>;
  orchestratorUpdateMemory:        (id: string, updates: Record<string, unknown>) => Promise<IpcResult>;
  orchestratorDeleteMemory:        (id: string)                         => Promise<IpcResult>;
  orchestratorImportClaudeMemories: (dir?: string)                      => Promise<IpcResult>;
  orchestratorExtensions:          ()                                   => Promise<IpcResult>;
  orchestratorReloadExts:          ()                                   => Promise<IpcResult>;
  orchestratorSkills:              ()                                   => Promise<IpcResult>;
  orchestratorTemplates:           ()                                   => Promise<IpcResult>;
  orchestratorExpandTpl:           (name: string, args: string)         => Promise<IpcResult>;
  orchestratorIcmStatus:           ()                                   => Promise<IcmStatusIpcResult>;
  orchestratorIcmGraph:            ()                                   => Promise<IcmGraphIpcResult>;
  orchestratorIcmReadFile:         (graphCwd: string, relPath: string)  => Promise<IcmReadFileIpcResult>;
  orchestratorIcmCheckStage:       (contextFile: string, mode?: 'auto' | 'pass' | 'fail', reason?: string, expectedCwd?: string) => Promise<IcmStageCheckIpcResult>;
  orchestratorIcmInstantiateTemplate: (templateName: string, destinationRelPath: string, instanceName?: string, expectedCwd?: string) => Promise<IcmInstantiateTemplateIpcResult>;
  orchestratorIcmSnapshotStage:    (contextFile: string, expectedCwd?: string) => Promise<IcmStageSnapshotIpcResult>;
  orchestratorIcmStageDiff:        (contextFile: string, expectedCwd?: string) => Promise<IcmStageDiffIpcResult>;
  orchestratorModels:              ()                                   => Promise<IpcResult>;
  orchestratorRefreshModels:       ()                                   => Promise<IpcResult>;
  orchestratorSetCwd:              (cwd: string)                         => Promise<IpcResult>;
  orchestratorCliTools:            ()                                   => Promise<IpcResult>;
  orchestratorRefreshCliTools:     ()                                   => Promise<IpcResult>;
  memoryMcpStart:                  ()                                   => Promise<{ success: boolean; running?: boolean; pid?: number | null; error?: string }>;
  memoryMcpStop:                   ()                                   => Promise<{ success: boolean; running: boolean }>;
  memoryMcpStatus:                 ()                                   => Promise<{ success: boolean; running: boolean; pid?: number | null }>;
  orchestratorSetDualModel:        (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetDualModelConfig:  (config: { tier1Model: string; tier2Model: string; tier1Provider?: string; tier2Provider?: string }) => Promise<IpcResult>;
  orchestratorSetSingleGpuParallel: (enabled: boolean)                  => Promise<IpcResult>;
  orchestratorSetMaxLoadedModels:  (count: number)                       => Promise<IpcResult>;
  orchestratorSetRalphLoop:        (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetBrowserVerify:    (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetAutoApprove:      (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetPathJailOverride: (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetSecretRedaction: (enabled: boolean)                     => Promise<IpcResult>;
  orchestratorSetFallbackProviders: (fallbacks: Array<{ provider: string; model: string }>) => Promise<IpcResult>;
  orchestratorCheckFallbacks: ()                                         => Promise<{
    success: boolean;
    fallbacks?: Array<{ provider: string; model: string; configured: boolean; keyCount: number; cooldownMs: number; status: 'ready' | 'cooldown' | 'unconfigured' }>;
    error?: string;
  }>;
  orchestratorSetIdleCompact: (seconds: number)                          => Promise<IpcResult>;
  orchestratorGetCacheClock: ()                                          => Promise<{
    success: boolean;
    clock?: {
      sessionId: string;
      status: 'warm' | 'cold' | 'local_kv' | 'unknown';
      providerId: string | null;
      model: string | null;
      expiresAt: number | null;
      remainingMs: number;
      cacheReadTokens: number;
    };
  }>;
  orchestratorListSubagents: (parentSessionId?: string)                  => Promise<{
    success: boolean;
    subagents?: Array<{
      id: string;
      parentSessionId: string;
      agentId: string;
      task: string;
      status: 'running' | 'completed' | 'interrupted' | 'failed';
      createdAt: number;
      updatedAt: number;
      summary?: string;
      error?: string;
    }>;
    error?: string;
  }>;
  orchestratorBackgroundActivities: () => Promise<{
    success: boolean;
    activities?: Array<{
      id: string;
      kind: string;
      label: string;
      detail?: string;
      startedAt: number;
      status?: 'running' | 'stopping' | 'stop_failed';
      stopError?: string;
    }>;
    passiveOptimizationEnabled?: boolean;
    llmMemoryExtractionEnabled?: boolean;
    error?: string;
  }>;
  orchestratorStopBackgroundActivity: (id: string) => Promise<{
    success: boolean;
    stopped?: boolean;
    activities?: Array<{
      id: string;
      kind: string;
      label: string;
      detail?: string;
      startedAt: number;
      status?: 'running' | 'stopping' | 'stop_failed';
      stopError?: string;
    }>;
    error?: string;
  }>;
  orchestratorStopAllBackgroundActivities: () => Promise<{
    success: boolean;
    stoppedCount?: number;
    activities?: Array<{
      id: string;
      kind: string;
      label: string;
      detail?: string;
      startedAt: number;
      status?: 'running' | 'stopping' | 'stop_failed';
      stopError?: string;
    }>;
    error?: string;
  }>;
  orchestratorSetBackgroundPreferences: (prefs: {
    passiveOptimizationEnabled?: boolean;
    llmMemoryExtractionEnabled?: boolean;
  }) => Promise<{
    success: boolean;
    passiveOptimizationEnabled?: boolean;
    llmMemoryExtractionEnabled?: boolean;
    error?: string;
  }>;
  orchestratorGetGoalWorkflowConfig: () => Promise<{
    success: boolean;
    config?: import('../../main/orchestrator/goal-types').GoalWorkflowConfig;
    error?: string;
  }>;
  orchestratorSetGoalWorkflowConfig: (
    patch: Partial<import('../../main/orchestrator/goal-types').GoalWorkflowConfig>,
  ) => Promise<{
    success: boolean;
    config?: import('../../main/orchestrator/goal-types').GoalWorkflowConfig;
    error?: string;
  }>;
  orchestratorGetGoalContract: () => Promise<{
    success: boolean;
    contract?: import('../../main/orchestrator/goal-types').GoalContract | null;
    error?: string;
  }>;
  orchestratorClearGoalContract: () => Promise<{
    success: boolean;
    contract?: null;
    error?: string;
  }>;
  onOrchestratorBackgroundActivities: (
    cb: (
      activities: Array<{
        id: string;
        kind: string;
        label: string;
        detail?: string;
        startedAt: number;
        status?: 'running' | 'stopping' | 'stop_failed';
        stopError?: string;
      }>,
    ) => void,
  ) => () => void;
  orchestratorSetUltrawork:        (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetGstack:           (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetUseFullPrompt:    (enabled: boolean)                    => Promise<IpcResult>;
  orchestratorSetMythosLoopCount:  (count: number)                       => Promise<IpcResult>;
  orchestratorApprovalResponse:    (approvalId: string, approved: boolean, scope?: 'once' | 'run' | 'always', optionId?: string) => void;
  permissionsGet:                  () => Promise<PermissionsState>;
  permissionsSetMode:              (mode: PermissionsMode) => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsSetRiskyTools:        (tools: string[] | null) => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsRemoveRule:           (id: string) => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsClearRules:           () => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsSetRunnerMode:        (mode: ToolRunnerMode) => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsSetComputerUse:       (enabled: boolean) => Promise<PermissionsState & { success: boolean; error?: string }>;
  permissionsRunnerAudit:          (limit?: number) => Promise<{ entries: UnifiedAuditEntryView[]; auditLogPath: string; status: UnifiedRunnerStatus }>;
  auditGetState:                   () => Promise<AuditStateResult>;
  auditSetConfig:                  (partial: Partial<AuditLedgerConfig>) => Promise<AuditStateResult>;
  auditSetHardenedMode:            (enabled: boolean, opts?: { grantActiveWorkspace?: boolean }) => Promise<AuditStateResult>;
  auditVerifyIntegrity:            () => Promise<{ success: boolean; result?: AuditVerificationResult; error?: string }>;
  auditQuery:                      (opts?: { limit?: number; category?: AuditCategory | 'all' }) => Promise<{ success: boolean; entries?: AuditLedgerEntry[]; stats?: AuditStorageStats; error?: string }>;
  auditPruneNow:                   () => Promise<AuditStateResult & { pruned?: { prunedSegments: number; freedBytes: number; prunedUpToSeq: number } }>;
  auditGrantWorkspaceAcl:          (dirPath: string, opts?: { readOnly?: boolean; pinned?: boolean }) => Promise<{ success: boolean; grant?: WorkspaceAclGrant; warning?: string; error?: string; state?: AuditStateResult }>;
  auditSetWorkspaceAclPinned:      (dirPath: string, pinned: boolean) => Promise<{ success: boolean; grant?: WorkspaceAclGrant; error?: string; state?: AuditStateResult }>;
  auditRevokeWorkspaceAcl:         (dirPath: string) => Promise<{ success: boolean; error?: string; state?: AuditStateResult }>;
  hooksList:                       (cwd?: string) => Promise<{ success: boolean; userHooksPath: string; userHooksTrusted: boolean; userHooksReason?: string; userHooksCount: number; workspaceHooksPath: string; workspaceHooksPresent: boolean; workspaceHooksSha256?: string; workspaceHooksApproved: boolean; workspaceHooksCount: number; error?: string }>;
  hooksApproveWorkspace:           (cwd?: string) => Promise<{ success: boolean; userHooksPath: string; userHooksTrusted: boolean; userHooksReason?: string; userHooksCount: number; workspaceHooksPath: string; workspaceHooksPresent: boolean; workspaceHooksSha256?: string; workspaceHooksApproved: boolean; workspaceHooksCount: number; error?: string }>;
  hooksRevokeWorkspace:            (cwd?: string) => Promise<{ success: boolean; userHooksPath: string; userHooksTrusted: boolean; userHooksReason?: string; userHooksCount: number; workspaceHooksPath: string; workspaceHooksPresent: boolean; workspaceHooksSha256?: string; workspaceHooksApproved: boolean; workspaceHooksCount: number; error?: string }>;
  auditorGetConfig:                () => Promise<{ success: boolean; config?: { enabled: boolean; auditorProvider?: string; auditorModel?: string; auditors?: Array<{ id: string; provider: string; model: string; label?: string; enabled: boolean }>; minSeverity: 'critical' | 'high' | 'medium' | 'low'; maxRounds: number; autoRemediate: boolean }; error?: string }>;
  auditorSetConfig:                (patch: Record<string, unknown>) => Promise<{ success: boolean; config?: { enabled: boolean; auditorProvider?: string; auditorModel?: string; auditors?: Array<{ id: string; provider: string; model: string; label?: string; enabled: boolean }>; minSeverity: 'critical' | 'high' | 'medium' | 'low'; maxRounds: number; autoRemediate: boolean }; error?: string }>;
  auditorRunNow:                   (cwdOrOptions?: string | { cwd?: string; baseRef?: string; prNumber?: number }) => Promise<{ success: boolean; report?: Record<string, unknown>; error?: string }>;
  auditorExportSarif:              (report: unknown) => Promise<{ success: boolean; sarif?: string; error?: string }>;
  sessionsListSlots:               () => Promise<{ success: boolean; slots?: Array<Record<string, unknown>>; gpu?: { activeCount: number; queuedCount: number; activeSlots: Array<{ slotId: string; provider: string; model: string }>; queuedSlots: Array<{ slotId: string; provider: string; model: string }> }; error?: string }>;
  sessionsCreateSlot:              (opts?: { label?: string; cwd?: string; agentId?: string; engine?: string; isolatedWorktree?: boolean }) => Promise<{ success: boolean; slot?: Record<string, unknown>; slots?: Array<Record<string, unknown>>; error?: string }>;
  sessionsPromptSlot:              (slotId: string, prompt: string, options?: { agentId?: string; planMode?: boolean; autoAudit?: boolean }) => Promise<{ success: boolean; requestId?: string; slot?: Record<string, unknown>; error?: string }>;
  sessionsAbortSlot:               (slotId: string) => Promise<{ success: boolean; aborted?: boolean; slots?: Array<Record<string, unknown>>; error?: string }>;
  sessionsSlotDiff:                (slotId: string) => Promise<{ success: boolean; diff?: string; error?: string }>;
  sessionsApplySlotDiff:           (slotId: string) => Promise<{ success: boolean; appliedBytes?: number; error?: string }>;
  sessionsCloseSlot:               (slotId: string) => Promise<{ success: boolean; closed?: boolean; slots?: Array<Record<string, unknown>>; error?: string }>;
  orchestratorTuiStart:            (cols: number, rows: number, cwd?: string) => Promise<IpcResult>;
  orchestratorTuiInput:            (data: string)                         => void;
  orchestratorTuiResize:           (cols: number, rows: number)           => void;

  // ─── Orchestrator Stream Events ──────────────────────────────────────────
  onOrchestratorStream:   (cb: (event: { type: string; requestId: string; [key: string]: unknown }) => void) => (() => void);
  onOrchestratorSlotStream: (cb: (event: { slotId: string; type: string; [key: string]: unknown }) => void) => (() => void);
  onChatOnceEvent:        (cb: (data: { chatId: string; event: unknown }) => void) => (() => void);
  onOrchestratorTuiData: (cb: (data: string) => void)                     => (() => void);

  // ─── Orchestrator Provider Management ────────────────────────────────────
  orchestratorProviders:          ()                                                    => Promise<IpcResult>;
  orchestratorConfigureProvider:  (providerId: string, update: Record<string, unknown>) => Promise<IpcResult & { baseUrl?: string; modelCount?: number; persisted?: boolean; authError?: string; discoveryError?: string; superseded?: boolean }>;
  orchestratorProviderSettings:   (action: string, settings?: ProviderSettingsData | Record<string, unknown>) => Promise<IpcResult>;
  orchestratorTestLocalEndpoint:  (endpoint: LocalEndpointConfig | Record<string, unknown>) => Promise<LocalEndpointTestResult>;
  orchestratorSetAgentOverride:   (agentId: string, providerId: string, modelId: string) => Promise<IpcResult>;
  orchestratorRemoveAgentOverride: (agentId: string)                                    => Promise<IpcResult>;
  orchestratorSetDefaultProvider: (providerId: string, modelId: string)                  => Promise<IpcResult>;
  orchestratorSetThinkingOverride: (agentId: string, budget: number)                     => Promise<IpcResult>;
  orchestratorSetParallelSlots:  (slots: number)                                       => Promise<IpcResult>;
  orchestratorSetKvCacheType:     (kvCacheType: string)                                  => Promise<IpcResult>;
  orchestratorSetTemperatureOverride: (temp: number | null)                             => Promise<IpcResult>;
  orchestratorSetMaxTokensOverride: (maxTokens: number | null)                            => Promise<IpcResult>;
  orchestratorSetGPUPool:         (config: { enabled: boolean; endpoints: Array<{ name: string; url: string; enabled: boolean }> }) => Promise<IpcResult>;
  orchestratorGPUPoolStatus:     ()                                                     => Promise<IpcResult>;
  orchestratorIndexProject:       ()                                                     => Promise<IpcResult>;
  orchestratorExportTraining:     (sessionId: string, outputFilePath?: string)           => Promise<IpcResult & { path?: string; rowCount?: number }>;
  orchestratorExportDirJsonl:     (opts?: { directories?: string[]; outputPath?: string; expectedCwd?: string }) => Promise<{ success: boolean; path?: string; rowCount: number; skippedCount: number; error?: string }>;
  orchestratorTrainingStats:      ()                                                     => Promise<IpcResult>;
  orchestratorPinnedContextList:  ()                                                     => Promise<{ success: boolean; folders: string[]; cwd?: string }>;
  orchestratorPinnedContextAdd:   (folderPath: string, expectedCwd?: string)             => Promise<{ success: boolean; folders: string[]; added?: string; error?: string }>;
  orchestratorPinnedContextRemove: (folderPath: string, expectedCwd?: string)            => Promise<{ success: boolean; folders: string[]; error?: string }>;
  orchestratorBenchmarkGenerateSelfplay: (config: { sourceDir?: string; taskCount?: number; categories?: string[] }) => Promise<IpcResult>;

  // ─── Orchestrator Custom Personas ────────────────────────────────────────
  orchestratorCustomPersonas:       ()                                                    => Promise<IpcResult>;
  orchestratorAddCustomPersona:     (config: CustomPersonaConfig | Record<string, unknown>)                     => Promise<IpcResult>;
  orchestratorUpdateCustomPersona:  (id: string, updates: Record<string, unknown>)        => Promise<IpcResult>;
  orchestratorDeleteCustomPersona:  (id: string)                                          => Promise<IpcResult>;

  // ─── Orchestrator Google OAuth ───────────────────────────────────────────
  orchestratorGoogleAuthUrl:       (projectId?: string)                                   => Promise<{ success: boolean; authUrl?: string; state?: string; error?: string }>;
  orchestratorGoogleAuthCallback:  (code: string, state: string)                           => Promise<IpcResult>;
  orchestratorGoogleAccounts:      ()                                                      => Promise<IpcResult>;
  orchestratorGoogleRemoveAccount: (email: string)                                         => Promise<IpcResult>;

  // ─── Orchestrator Benchmark ──────────────────────────────────────────────
  orchestratorBenchmarkRun:     (modelIds: Array<{ provider: string; model: string }>, options?: { warmup?: boolean; useVibePreamble?: boolean; customTasks?: Array<{ prompt: string; category?: string; name?: string; expectedKeywords?: string[] }> }) => Promise<IpcResult>;
  orchestratorBenchmarkAbort:   ()                                                        => Promise<IpcResult>;
  orchestratorBenchmarkHistory: ()                                                        => Promise<IpcResult>;
  orchestratorBenchmarkLatest:  ()                                                        => Promise<IpcResult>;
  orchestratorBenchmarkDelete:   (runId: string)                                           => Promise<IpcResult>;
  orchestratorBenchmarkExportTraining: (runId: string)                                      => Promise<IpcResult>;
  orchestratorBenchmarkExportMojodojo: (runId: string, mojoUrl?: string)                    => Promise<IpcResult>;
  detectTools:                   ()                                                        => Promise<Omit<IpcResult, 'tools'> & { tools?: Record<string, { found: boolean; path: string | null }> }>;

  // ─── Meta-Harness ────────────────────────────────────────────────────────
  metaHarnessStart:   (config: Record<string, unknown>)                    => Promise<IpcResult>;
  metaHarnessAbort:   ()                                                    => Promise<IpcResult>;
  metaHarnessStatus:  ()                                                    => Promise<IpcResult>;
  metaHarnessHistory: ()                                                    => Promise<IpcResult>;
  metaHarnessReset:   ()                                                    => Promise<IpcResult>;
  metaHarnessRun:      (runId: string)                                      => Promise<IpcResult>;
  metaHarnessDelete:   (runId: string)                                      => Promise<IpcResult>;
  metaHarnessVariants: (runId: string)                                      => Promise<IpcResult>;
  metaHarnessDiff:     (variantAId: string, variantBId: string)             => Promise<IpcResult>;
  metaHarnessApply:   (variantId: string, runId: string)                    => Promise<IpcResult>;
  metaHarnessRevert:  (agentId: string)                                     => Promise<IpcResult>;
  metaHarnessTraces:  (variantId: string)                                   => Promise<IpcResult>;
  onMetaHarnessProgress: (cb: (progress: Record<string, unknown>) => void)  => (() => void);

  // ─── Passive Optimizer ──────────────────────────────────────────────────
  passiveOptimizerStatus: ()                                                => Promise<IpcResult>;
  passiveOptimizerTraces: (agentId: string)                                 => Promise<IpcResult>;

  // ─── Email ────────────────────────────────────────────────────────────────
  emailListAccounts:   ()                                                     => Promise<IpcResult>;
  emailAddAccount:     (config: Record<string, unknown>)                      => Promise<IpcResult>;
  emailRemoveAccount:  (accountId: string)                                    => Promise<IpcResult>;
  emailTestConnection: (accountId: string)                                    => Promise<IpcResult>;
  emailListFolders:    (accountId: string)                                     => Promise<IpcResult>;
  emailListEmails:     (accountId: string, folder: string, options?: Record<string, unknown>) => Promise<IpcResult>;
  emailGetEmail:       (accountId: string, folder: string, uid: string)        => Promise<IpcResult>;
  emailSend:           (accountId: string, message: Record<string, unknown>)    => Promise<IpcResult>;
  emailTriage:         (accountId: string, folder: string, uids: string[])     => Promise<IpcResult>;
  emailMarkRead:       (accountId: string, folder: string, uids: string[])     => Promise<IpcResult>;
  emailMarkUnread:     (accountId: string, folder: string, uids: string[])     => Promise<IpcResult>;
  emailMove:           (accountId: string, folder: string, uid: string, target: string) => Promise<IpcResult>;
  emailDelete:         (accountId: string, folder: string, uids: string[])     => Promise<IpcResult>;

  // ─── Calendar ──────────────────────────────────────────────────────────────
  calendarListAccounts:   ()                                                     => Promise<IpcResult>;
  calendarAddAccount:     (config: Record<string, unknown>)                      => Promise<IpcResult>;
  calendarRemoveAccount:  (accountId: string)                                    => Promise<IpcResult>;
  calendarTestConnection: (accountId: string)                                    => Promise<IpcResult>;
  calendarListCalendars:  (accountId: string)                                    => Promise<IpcResult>;
  calendarListEvents:     (accountId: string, from: string, to: string)         => Promise<IpcResult>;
  calendarCreateEvent:    (accountId: string, event: Record<string, unknown>)    => Promise<IpcResult>;

  // ─── Graphify Knowledge Graph ────────────────────────────────────────────
  graphifyBuild:    (backend?: 'ollama' | 'openai' | 'anthropic' | 'none') => Promise<IpcResult>;
  graphifyStatus:   ()                                                      => Promise<IpcResult>;
  graphifyStop:     ()                                                      => Promise<IpcResult>;
  graphifyRebuild:  (backend?: 'ollama' | 'openai' | 'anthropic' | 'none')                                                      => Promise<IpcResult>;
  graphifyInstall:  ()                                                      => Promise<IpcResult>;
  graphifyQuery:    (query: string, dfs?: boolean, budget?: number)        => Promise<IpcResult>;
  graphifyPath:     (from: string, to: string)                             => Promise<IpcResult>;
  graphifyExplain:  (entity: string)                                       => Promise<IpcResult>;
  graphifyGodNodes: (topN?: number)                                         => Promise<IpcResult>;
  graphifyNeighbors:(nodeId: string)                                        => Promise<IpcResult>;
  graphifyStats:    ()                                                      => Promise<IpcResult>;
  onGraphifyBuildProgress: (cb: (data: { line: string }) => void)           => () => void;
  onGraphifyStartupStatus: (cb: (status: { installed: boolean; graphBuilt: boolean; serverRunning: boolean; nodeCount: number; edgeCount: number; godNodes: string[]; lastBuiltAt: number | null; graphPath: string | null }) => void) => () => void;

  // ─── LlamaCpp ────────────────────────────────────────────────────────────
  setLlamaCppConfig: (config: { binaryPath: string; args?: string[]; cwd?: string; contextSize?: number; mode?: string; baseUrl?: string; apiKey?: string; modelsDir?: string; flashAttention?: boolean; parallelSlots?: number }) => Promise<IpcResult>;
  llamacppListModels: ()                                                     => Promise<IpcResult>;

  // ─── Session Persistence ─────────────────────────────────────────────────
  sessionList:      (limit?: number, offset?: number)                        => Promise<IpcResult>;
  sessionLoad:      (sessionId: string)                                      => Promise<IpcResult>;
  sessionDelete:    (sessionId: string)                                      => Promise<IpcResult>;
  sessionGetHistory: (sessionId: string)                                     => Promise<IpcResult>;

  // ─── AutoResearch (Karpathy propose→eval→commit/revert loop) ───────────────
  autoresearchStart:          (config: Record<string, unknown>) => Promise<IpcResult>;
  autoresearchStop:           ()                                => Promise<IpcResult>;
  autoresearchStatus:         ()                                => Promise<IpcResult>;
  autoresearchHistory:        ()                                => Promise<IpcResult>;
  autoresearchReadProgramMd:  (workspacePath: string)          => Promise<IpcResult>;
  autoresearchWriteProgramMd: (workspacePath: string, content: string) => Promise<IpcResult>;
  onAutoresearchProgress:     (cb: (p: Record<string, unknown>) => void) => (() => void);

  // ─── TMux / Terminal ────────────────────────────────────────────────────
  launchTmuxTerminal: (sessionName?: string, terminalType?: string)            => Promise<IpcResult>;
  launchCLIAgent:     (opts: Record<string, unknown>)                          => Promise<IpcResult>;
  tmuxSaveConfig:    (config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => Promise<IpcResult>;
  tmuxLoadConfig:     ()                                                         => Promise<IpcResult>;
  tmuxApplyConfig:    (config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => Promise<IpcResult>;
  terminalSavePrefs:  (prefs: { emulator: string; ghosttyConfig?: Record<string, string> }) => Promise<IpcResult>;
  terminalLoadPrefs:  ()                                                         => Promise<IpcResult>;
  getTMuxSessions:    ()                                                         => Promise<IpcResult>;
  attachTMuxSession:  (sessionName: string)                                     => Promise<IpcResult>;
  killTMuxSession:   (sessionName: string)                                     => Promise<IpcResult>;

  // ─── Ticket System ───────────────────────────────────────────────────────
  ticketList:           (filter?: Record<string, string>)                       => Promise<IpcResult>;
  ticketCreate:         (options: Record<string, unknown>)                       => Promise<IpcResult>;
  ticketUpdate:         (id: string, updates: Record<string, unknown>)           => Promise<IpcResult>;
  ticketDelete:         (id: string)                                             => Promise<IpcResult>;
  ticketDeleteBulk:     (ticketIds: string[])                                    => Promise<IpcResult>;
  ticketAddSubtask:     (ticketId: string, content: string)                      => Promise<IpcResult>;
  ticketToggleSubtask:  (ticketId: string, subtaskId: string)                    => Promise<IpcResult>;
  ticketAddNote:        (ticketId: string, note: string)                         => Promise<IpcResult>;
  ticketStats:          ()                                                        => Promise<IpcResult>;
  ticketExport:         ()                                                        => Promise<IpcResult>;
  ticketImportTasks:    (tasks: Array<Record<string, unknown>>)                  => Promise<IpcResult>;
  ticketImportSpec:     (tasks: Array<Record<string, unknown>>)                  => Promise<IpcResult>;
  ticketLabels:         ()                                                        => Promise<IpcResult>;
  ticketPruneImported:  ()                                                        => Promise<IpcResult & { removed?: number }>;
  ticketExecute:        (ticketId: string, options?: Record<string, unknown>)    => Promise<IpcResult>;
  ticketComplete:       (ticketId: string, options?: Record<string, unknown>)   => Promise<IpcResult>;
  ticketResume:         (ticketId: string)                                        => Promise<IpcResult>;
  ticketResearch:       (ticketId: string)                                        => Promise<IpcResult>;
  ticketBreakdown:      (ticketId: string, options?: Record<string, unknown>)    => Promise<IpcResult>;
  ticketRunGroup:       (options: Record<string, unknown>)                        => Promise<IpcResult>;
  ticketRunWithContext: (ticketId: string, options: Record<string, unknown>)      => Promise<IpcResult>;
  ticketResearchGroup:  (options: Record<string, unknown>)                        => Promise<IpcResult>;
  ticketClearCompleted: ()                                                        => Promise<IpcResult>;
  ticketSessionList:    (projectPath?: string)                                    => Promise<IpcResult>;
  ticketSessionGet:     (sessionId: string)                                        => Promise<IpcResult>;
  ticketSessionTasks:   (sessionId: string)                                        => Promise<IpcResult>;
  ticketTasks:          (ticketId: string)                                         => Promise<IpcResult>;
  taskSyncToTicket:     (sessionId: string, ticketId: string)                       => Promise<IpcResult>;

  // ─── HermesAgent ────────────────────────────────────────────────────────
  hermesagentSend:             (message: string)                           => Promise<IpcResult>;
  hermesagentAbort:            ()                                           => Promise<IpcResult>;
  hermesagentNewSession:       ()                                           => Promise<IpcResult>;
  hermesagentGetConfig:        ()                                           => Promise<IpcResult>;
  hermesagentSetConfig:        (config: Record<string, unknown>)            => Promise<IpcResult>;
  hermesagentStatus:           ()                                           => Promise<IpcResult>;
  hermesagentToolPresets:      ()                                           => Promise<IpcResult>;
  hermesagentListSessions:     (cwd?: string)                               => Promise<IpcResult>;
  hermesagentResumeSession:   (opts: { sessionId: string })                 => Promise<IpcResult>;
  hermesagentSendOptimized:   (opts: Record<string, unknown>)              => Promise<IpcResult>;
  hermesagentSetModelTier:    (tier: string)                                => Promise<IpcResult>;
  hermesagentSetAutoApprove:  (enabled: boolean)                            => Promise<IpcResult>;
  hermesagentSetGstack:       (directive: string)                           => Promise<IpcResult>;
  hermesagentSaveSession:     (payload: { sessionId: string; entries: unknown[] }) => Promise<IpcResult>;
  hermesagentLoadSession:     (sessionId: string)                           => Promise<IpcResult>;
  hermesagentListVibeSessions: ()                                           => Promise<IpcResult>;
  onHermesagentEvent:   (cb: (data: unknown) => void)                       => (() => void);
  onHermesagentStatus:  (cb: (data: unknown) => void)                       => (() => void);
  onHermesagentError:   (cb: (data: unknown) => void)                       => (() => void);
  onHermesagentRaw:     (cb: (data: string) => void)                         => (() => void);
  onHermesagentStderr:  (cb: (data: string) => void)                         => (() => void);

  // ─── Provider Management (non-orchestrator) ───────────────────────────────
  providersAdd:     (providerIdOrConfig: string | ProviderConfig, config?: Record<string, unknown>)    => Promise<IpcResult>;
  providersRemove:  (providerId: string)                                    => Promise<IpcResult>;
  providersHealth:  (providerId?: string)                                   => Promise<IpcResult>;
  providersUpdateConfig: (config: Record<string, unknown>)                  => Promise<IpcResult>;
  providersList:    ()                                                       => Promise<IpcResult>;
  getPersonaRoutes: ()                                                       => Promise<IpcResult>;
  personaAdd:       (personaConfig: PersonaMapping | Record<string, unknown>) => Promise<IpcResult>;

  // ─── Execution Sandbox ─────────────────────────────────────────────────────
  sandboxStatus:     (forceRefresh?: boolean) => Promise<{
    available: string[];
    preferred: string;
    resolved: string;
    config: { backend: string; allowNetworkInAgent: boolean; containerImage: string };
    details: Record<string, { available: boolean; reason?: string }>;
  }>;
  sandboxGetConfig:  () => Promise<{ backend: string; allowNetworkInAgent: boolean; containerImage: string }>;
  sandboxSetConfig:  (config: Record<string, unknown>) => Promise<{
    config: { backend: string; allowNetworkInAgent: boolean; containerImage: string };
    resolved: string;
  }>;
  reportCrash:       (input: { code?: string; component?: string; message: string; stack?: string }) => Promise<{ success: boolean; logPath?: string; error?: string }>;

  // ─── MCP Servers ───────────────────────────────────────────────────────────
  mcpListServers:    () => Promise<unknown[]>;
  mcpUpsertServer:   (cfg: Record<string, unknown>) => Promise<{ success: boolean; server?: unknown; statuses?: unknown[]; error?: string }>;
  mcpRemoveServer:   (id: string) => Promise<{ success: boolean; statuses?: unknown[]; error?: string }>;
  mcpConnect:        (id: string) => Promise<unknown>;
  mcpDisconnect:     (id: string) => Promise<{ success: boolean; statuses?: unknown[]; error?: string }>;
  mcpApprovePin:     (serverId: string, toolName: string) => Promise<unknown>;
  mcpSetToolEnabled: (serverId: string, toolName: string, enabled: boolean) => Promise<unknown>;
  mcpElicitationResponse: (requestId: string, response: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }) => Promise<{ success: boolean; error?: string }>;
  onMcpElicitationRequest: (cb: (req: { requestId: string; serverId: string; message: string; requestedSchema?: Record<string, unknown> }) => void) => () => void;
  onMcpServersUpdated: (cb: (statuses: unknown[]) => void) => () => void;
  mcpAuditLog:       () => Promise<unknown[]>;

  // ─── Checkpoints, Arena & Remote SSH Workspaces ────────────────────────────
  checkpointCreate:  (cwd: string, meta?: { sessionId?: string; turnIndex?: number; label?: string }) => Promise<{
    id: string;
    cwd: string;
    treeHash: string;
    turnIndex: number;
    label: string;
    createdAt: number;
    sessionId?: string;
  }>;
  checkpointList:    (cwd?: string) => Promise<Array<{ id: string; cwd: string; treeHash: string; turnIndex: number; label: string; createdAt: number; sessionId?: string }>>;
  checkpointDiff:    (cwd: string, checkpointId: string) => Promise<{ success: boolean; diff: string; error?: string }>;
  checkpointRestore: (cwd: string, checkpointId: string) => Promise<{ success: boolean; error?: string }>;

  arenaCreate:       (repoCwd: string, contenders: Array<{ id: string; label: string; engine: string; model?: string }>) => Promise<{
    id: string;
    repoCwd: string;
    baseCommit: string;
    createdAt: number;
    contenders: Array<{ id: string; label: string; engine: string; model?: string; worktreePath: string; status: 'ready' | 'running' | 'done' | 'error' }>;
  }>;
  arenaList:         () => Promise<Array<{
    id: string;
    repoCwd: string;
    baseCommit: string;
    createdAt: number;
    contenders: Array<{ id: string; label: string; engine: string; model?: string; worktreePath: string; status: 'ready' | 'running' | 'done' | 'error' }>;
  }>>;
  arenaDiffs:        (arenaId: string) => Promise<Array<{ id: string; label: string; engine: string; model?: string; worktreePath: string; changedFiles: string[]; diff: string }>>;
  arenaApplyWinner:  (arenaId: string, contenderId: string) => Promise<{ success: boolean; error?: string }>;
  arenaCleanup:      (arenaId: string) => Promise<{ success: boolean; error?: string }>;

  sshListProfiles:   () => Promise<Array<{ id: string; name: string; host: string; user?: string; port?: number; remotePath: string }>>;
  sshUpsertProfile:  (profile: { id: string; name: string; host: string; user?: string; port?: number; remotePath: string }) => Promise<{
    success: boolean;
    profile?: { id: string; name: string; host: string; user?: string; port?: number; remotePath: string };
    profiles?: Array<{ id: string; name: string; host: string; user?: string; port?: number; remotePath: string }>;
    error?: string;
  }>;
  sshRemoveProfile:  (id: string) => Promise<{
    success: boolean;
    removed?: boolean;
    profiles?: Array<{ id: string; name: string; host: string; user?: string; port?: number; remotePath: string }>;
    error?: string;
  }>;
  sshTest:           (id: string) => Promise<{ success: boolean; ok: boolean; output: string; stdout: string; stderr: string; exitCode: number; remoteCwd?: string; error?: string }>;
  sshExec:           (id: string, command: string, timeoutMs?: number) => Promise<{ success: boolean; ok: boolean; output: string; stdout: string; stderr: string; exitCode: number; error?: string }>;
  sshDisconnect:     (id: string) => Promise<{ success: boolean; ok: boolean; error?: string }>;

  // ─── ComfyUI Media Studio & FFmpeg Editing ─────────────────────────────────
  mediaGetConfig:         () => Promise<{ success: boolean; config?: MediaComfyConfig; colabNotebookUrl?: string; localProcess?: MediaLocalProcessStatus; error?: string }>;
  mediaSaveConfig:        (patch: Partial<MediaComfyConfig> & { apiKey?: string; clearApiKey?: boolean }) => Promise<{ success: boolean; config?: MediaComfyConfig; error?: string }>;
  mediaApplyColabConnect: (rawConnect: string) => Promise<{ success: boolean; config?: MediaComfyConfig; preset?: string; health?: MediaComfyHealth; error?: string }>;
  mediaHealth:            () => Promise<{ success: boolean; health?: MediaComfyHealth; ffmpeg?: { ffmpeg: boolean; ffprobe: boolean; ffmpegVersion?: string }; localProcess?: MediaLocalProcessStatus; error?: string }>;
  mediaInventory:         () => Promise<{ success: boolean; inventory?: MediaComfyInventory; error?: string }>;
  mediaFreeVram:          () => Promise<{ success: boolean; error?: string }>;
  mediaCancelJob:         (jobId?: string) => Promise<{ success: boolean; error?: string }>;
  mediaJobStatus:         (jobId: string) => Promise<{ success: boolean; job?: { jobId: string; status: 'running' | 'completed' | 'failed' | 'cancelled' | 'not_found'; promptId?: string; outputs?: MediaSavedOutput[]; error?: string; updatedAt: number }; error?: string }>;
  mediaStartLocal:        (dir?: string, pythonPath?: string) => Promise<{ success: boolean; status?: MediaLocalProcessStatus; error?: string }>;
  mediaStopLocal:         () => Promise<{ success: boolean; status?: MediaLocalProcessStatus; error?: string }>;
  mediaRunBuiltin:        (payload: Record<string, unknown>) => Promise<{ success: boolean; jobId?: string; promptId?: string; outputs?: MediaSavedOutput[]; cancelled?: boolean; error?: string }>;
  mediaInspectWorkflow:   (rawJson: string) => Promise<{ success: boolean; nodeCount?: number; params?: MediaWorkflowParam[]; error?: string }>;
  mediaBuildBuiltinGraph: (payload: Record<string, unknown>) => Promise<{ success: boolean; json?: string; nodeCount?: number; params?: MediaWorkflowParam[]; error?: string }>;
  mediaRunCustomWorkflow: (payload: Record<string, unknown>) => Promise<{ success: boolean; jobId?: string; promptId?: string; outputs?: MediaSavedOutput[]; cancelled?: boolean; error?: string }>;
  mediaEmbedShow:         (bounds: { x: number; y: number; width: number; height: number }) => Promise<{ success: boolean; status?: MediaEmbedStatus; needsOriginApproval?: boolean; pendingOrigin?: string; error?: string }>;
  mediaEmbedBounds:       (bounds: { x: number; y: number; width: number; height: number }) => Promise<{ success: boolean; status?: MediaEmbedStatus; error?: string }>;
  mediaEmbedHide:         () => Promise<{ success: boolean; status?: MediaEmbedStatus; error?: string }>;
  mediaEmbedReload:       () => Promise<{ success: boolean; status?: MediaEmbedStatus; needsOriginApproval?: boolean; pendingOrigin?: string; error?: string }>;
  mediaEmbedStatus:       () => Promise<{ success: boolean; status?: MediaEmbedStatus; error?: string }>;
  mediaEmbedApproveOrigin:(origin: string) => Promise<{ success: boolean; status?: MediaEmbedStatus; error?: string }>;
  mediaListGallery:       (workspaceRoot: string, subdir?: string) => Promise<{ success: boolean; items?: MediaGalleryItemInfo[]; outputDir?: string; error?: string }>;
  mediaReadAsset:         (filePath: string, workspaceRoot?: string) => Promise<{ success: boolean; filePath?: string; filename?: string; mediaType?: 'image' | 'video'; mimeType?: string; sizeBytes?: number; dataUrl?: string; metadata?: { prompt?: Record<string, unknown>; workflow?: Record<string, unknown> }; error?: string }>;
  mediaDeleteAsset:       (filePath: string, workspaceRoot?: string) => Promise<{ success: boolean; error?: string }>;
  mediaProbe:             (filePath: string, workspaceRoot: string) => Promise<{ success: boolean; info?: MediaProbeData; error?: string }>;
  mediaExtractFrame:      (payload: Record<string, unknown>) => Promise<{ success: boolean; outputPath?: string; relativePath?: string; sizeBytes?: number; error?: string }>;
  mediaTrimVideo:         (payload: Record<string, unknown>) => Promise<{ success: boolean; outputPath?: string; relativePath?: string; sizeBytes?: number; error?: string }>;
  mediaConcatVideos:      (payload: Record<string, unknown>) => Promise<{ success: boolean; outputPath?: string; relativePath?: string; sizeBytes?: number; error?: string }>;
  mediaTransformVideo:    (payload: Record<string, unknown>) => Promise<{ success: boolean; outputPath?: string; relativePath?: string; sizeBytes?: number; error?: string }>;
  mediaEditImageBasic:    (payload: Record<string, unknown>) => Promise<{ success: boolean; outputPath?: string; relativePath?: string; sizeBytes?: number; error?: string }>;
  onMediaProgress:        (cb: (ev: MediaProgressEvent) => void) => () => void;

}

export interface DirEntry {
  name: string;
  isDirectory: boolean;
  path: string;
  size?: number;
}

export interface FileStat {
  size: number;
  isFile: boolean;
  isDirectory: boolean;
  modified: string;
  created: string;
}

export interface ShellResult {
  success: boolean;
  stdout?: string;
  stderr?: string;
  code?: number;
  error?: string;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface DialogOptions {
  properties?: string[];
  filters?: { name: string; extensions: string[] }[];
  title?: string;
  defaultPath?: string;
}

export interface BinaryAnalysisResult {
  success: boolean;
  method?: 'ghidra' | 'objdump' | 'fallback';
  disassembly?: string;
  headers?: string;
  analysis?: string;
  functions?: string[];
  strings?: string[];
  error?: string;
}

export interface OllamaMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  tool_calls?: Array<{ function: { name: string; arguments: Record<string, string> } }>;
  tool_name?: string;
}

export interface OllamaShowResult {
  success: boolean;
  modelInfo?: {
    family: string;
    families?: string[];
    parameterSize: string;
    quantization: string;
    contextLength: number;
    supportsTools: boolean;
    supportsThinking?: boolean;
    toolDetectionSource?: string;
    recommendedTemperature?: number;
    recommendedMaxTokens?: number;
    recommendedContextBudget?: number;
    template: string;
  };
  error?: string;
}

export interface GameStats {
  xp: number;
  totalXpEarned: number;
  achievements: Array<{ id: string; name: string; description: string; icon: string; unlocked: boolean; unlockedAt?: number }>;
  quests: Array<{ id: string; name: string; description: string; xpReward: number; completed: boolean; daily: boolean }>;
  streak: number;
  lastActiveDate: string;
  solvedChallenges: string[];
  unlockedSkills: string[];
  usedProviders: string[];
  actionsCount: { codeWritten: number; bugsFixed: number; aiInteractions: number; binariesAnalyzed: number; exploitsBuilt: number; terminalCommands: number; filesOpened: number; ctfToolsUsed: number; };
}

export interface AppConfig {
  anthropicApiKey?: string;
  openaiApiKey?: string;
  ollamaUrl?: string;
  defaultProvider?: string;
  defaultModel?: string;
  ghidraHome?: string;
  theme?: string;
  prefix?: string;
  keyBindings?: Array<{ key: string; action: string }>;
  [key: string]: unknown;
}

export interface CallGraphNode {
  name:    string;
  address: string;
  calls:   string[];
  size:    number;
}

// ─── Memory Types ───────────────────────────────────────────────────────────────

export type MemoryCategory = 'preference' | 'project' | 'personal' | 'instruction' | 'correction' | 'general';

export interface MemoryEntryInfo {
  id: string;
  type?: MemoryCategory;
  category?: MemoryCategory;
  content: string;
  createdAt: string;
  lastReferencedAt: string;
  referenceCount: number;
  sourceSessionId?: string;
  pinned: boolean;
}

// ─── Custom Persona Types ─────────────────────────────────────────────────────────

export interface CustomPersonaConfig {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  color: string;
  temperature: number;
  topP: number;
  maxIterations: number;
  defaultModel?: string;
  tools: string[];
  thinkingBudget: number;
  maxTokens?: number;
  skills?: string[];
  createdAt: string;
  updatedAt: string;
}

// ─── Orchestrator Types ──────────────────────────────────────────────────────

export interface OrchestratorStateResponse {
  success: boolean;
  state?: {
    activeEngine: 'legacy' | 'pi' | 'mythos';
    activeAgent: string;
    activeSession: string | null;
    cwd?: string;
    compactionMode?: 'deterministic' | 'hybrid' | 'model';
    isRunning: boolean;
    currentIteration: number;
    maxIterations: number;
    loadedExtensions: string[];
    loadedSkills: string[];
    availableModels: Array<{ name: string; capabilities: { supportsTools: boolean; supportsThinking: boolean; contextLength: number; family: string; parameterSize: string; quantization: string } }>;
    modelAssignments: Array<{ agentId: string; provider: string; modelName: string; reason: string }>;
    enabledProviders: string[];
    agentModelOverrides: Record<string, { provider: string; model: string }>;
    agentThinkingOverrides: Record<string, number>;
    defaultProvider: string;
    defaultModel: string;
    maxContextBudget: number;
    localModelMode: boolean;
    ollamaParallelSlots?: number;
    contextUsage?: number;
    contextLimit?: number;
    ralphLoopEnabled?: boolean;
    ultraworkEnabled?: boolean;
    gstackEnabled?: boolean;
    dualModelEnabled?: boolean;
    tierModel1?: string;
    tierProvider1?: string;
    tierModel2?: string;
    tierProvider2?: string;
    singleGpuParallelEnabled?: boolean;
    ollamaMaxLoadedModels?: number;
    detectedGpuCount?: number;
    kvCacheType?: string;
    autoApprove?: boolean;
    pathJailOverride?: boolean;
    secretRedactionEnabled?: boolean;
    maxIterOverride?: number;
    agentTimeoutOverrides?: Record<string, number>;
    temperatureOverride?: number;
    maxTokensOverride?: number;
    useFullSystemPrompt?: boolean;
    mythosLoopCount?: number;
  };
  error?: string;
}

export interface OrchestratorAgentInfo {
  id: string;
  name: string;
  description: string;
  mode: string;
  tools: string[];
  maxIterations: number;
}

export interface OrchestratorSessionInfo {
  id: string;
  name?: string;
  cwd: string;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
}

export interface OrchestratorSessionContext {
  messages: Array<{
    id: string;
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    toolCalls?: Array<{ id: string; function: { name: string; arguments: Record<string, unknown> } }>;
    toolName?: string;
    agentId?: string;
    timestamp: number;
  }>;
  agentId: string;
  model: { provider: string; modelId: string } | null;
  /** Persisted task list recovered from session custom entries (task_state) */
  tasks?: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' | 'aborted'; priority?: 'high' | 'medium' | 'low' }>;
}

export interface OrchestratorModelsResponse {
  success: boolean;
  models?: ProviderModelData[];
  assignments?: Array<{ agentId: string; provider: string; modelName: string; reason: string }>;
  error?: string;
}

export interface ProviderModelData {
  id: string;
  name: string;
  displayName: string;
  provider: string;
  supportsTools: boolean;
  supportsThinking: boolean;
  contextLength: number;
  family: string;
  isFree: boolean;
  metadata: Record<string, string>;
}

export interface OrchestratorStreamData {
  type: string;
  requestId: string;
  [key: string]: unknown;
}

// ─── Provider Types ──────────────────────────────────────────────────────────

export type ProviderId =
  | 'ollama'
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'openrouter'
  | 'llamacpp'
  | 'local_endpoint';

export type LocalEndpointProtocol = 'llamacpp' | 'ollama';

export interface LocalEndpointConfig {
  id: string;
  name: string;
  protocol: LocalEndpointProtocol;
  baseUrl: string;
  apiKey?: string;
  enabled: boolean;
  contextSize?: number;
  defaultModel?: string;
}

export interface LocalEndpointInfo {
  id: string;
  name: string;
  protocol: LocalEndpointProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  enabled: boolean;
  contextSize?: number;
  defaultModel?: string;
}

export interface LocalEndpointTestResult {
  success: boolean;
  online?: boolean;
  latencyMs?: number;
  normalizedUrl?: string;
  detectedProtocol?: LocalEndpointProtocol;
  detectedBackendLabel?: string;
  models?: Array<{
    id: string;
    displayName: string;
    provider: string;
    contextLength: number;
    supportsTools: boolean;
    supportsThinking: boolean;
    endpointId?: string;
    endpointName?: string;
  }>;
  error?: string;
}

export interface ProviderInfo {
  id: ProviderId;
  displayName: string;
  enabled: boolean;
  isConfigured: boolean;
  modelCount: number;
  hasApiKey?: boolean;
  baseUrl?: string;
  googleAccountCount?: number;
  googleUseAntigravity?: boolean;
  /** llamacpp-specific fields returned when pid === 'llamacpp' */
  llamacppMode?: 'binary' | 'server';
  llamacppBinaryPath?: string;
  llamacppContextSize?: number;
  llamacppModelsDir?: string;
  llamacppArgs?: string[];
  /** Named multi-device local endpoints returned when pid === 'local_endpoint' */
  localEndpoints?: LocalEndpointInfo[];
}

export interface OrchestratorProvidersResponse {
  success: boolean;
  providers?: ProviderInfo[];
  capabilities?: { colabSafeConfigure?: boolean };
  error?: string;
}

export interface ProviderConfigUpdate {
  enabled?: boolean;
  apiKey?: string;
  baseUrl?: string;
  google?: {
    useAntigravity?: boolean;
    endpointStyle?: 'antigravity' | 'gemini-cli';
    endpointOverride?: string;
    geminiApiKey?: string;
  };
  llamacpp?: {
    mode?: 'binary' | 'server';
    baseUrl?: string;
    binaryPath?: string;
    args?: string[];
    cwd?: string;
    contextSize?: number;
    modelsDir?: string;
    flashAttention?: boolean;
  };
  localEndpoints?: LocalEndpointConfig[];
}

export interface ProviderSettingsData {
  providers: Record<string, {
    id: string;
    enabled: boolean;
    apiKey?: string;
    baseUrl?: string;
    google?: {
      accounts: Array<{
        email: string;
        refreshToken: string;
        projectId: string;
        managedProjectId?: string;
        healthy: boolean;
      }>;
      endpointStyle: string;
      useAntigravity: boolean;
      geminiApiKey?: string;
      endpointOverride?: string;
    };
  }>;
  agentModelOverrides: Record<string, { provider: string; model: string }>;
  agentThinkingOverrides: Record<string, number>;
  defaultProvider: string;
  defaultModel: string;
  maxContextBudget: number;
  localModelMode: boolean;
  ollamaParallelSlots?: number;
  gpuPool?: GPUPoolConfig;
  graphifyBackend?: 'ollama' | 'openai' | 'anthropic' | 'none';
}

export interface GoogleAccountInfo {
  email: string;
  projectId: string;
  managedProjectId?: string;
  healthy: boolean;
  rateLimits?: Array<{
    family: string;
    backoffUntil: number;
    consecutiveHits: number;
    lastReason?: string;
  }>;
}


// ─── Benchmark Types ─────────────────────────────────────────────────────────

export type BenchmarkCategory =
  | 'code_generation'
  | 'bug_fixing'
  | 'tool_use'
  | 'instruction_following'
  | 'code_explanation'
  | 'security_reasoning';

export interface BenchmarkMetricsData {
  ttftMs: number;
  totalLatencyMs: number;
  tokensPerSecond: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
}

export interface BenchmarkTaskResultData {
  taskId: string;
  category: string;
  modelId: string;
  provider: string;
  response: string;
  score: number;
  maxScore: number;
  scoreDetails: Record<string, unknown>;
  metrics: BenchmarkMetricsData;
  error?: string;
}

export interface BenchmarkModelResultData {
  modelId: string;
  provider: string;
  displayName: string;
  isLocal: boolean;
  overallScore: number;
  categoryScores: Record<string, number>;
  avgTtftMs: number;
  avgTokensPerSecond: number;
  totalLatencyMs: number;
  estimatedTotalCostUsd: number | null;
  taskResults: BenchmarkTaskResultData[];
  completedAt: string;
}

export interface BenchmarkRunData {
  id: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  modelResults: BenchmarkModelResultData[];
  error?: string;
}

export interface BenchmarkProgressData {
  runId: string;
  status: string;
  currentModel: string;
  currentTask: string;
  completedTasks: number;
  totalTasks: number;
  completedModels: number;
  totalModels: number;
}

// ─── Security Types ───────────────────────────────────────────────────────────────

export interface SecurityAtlasTechnique {
  id:              string;
  name:            string;
  description?:    string;
  subTechniques?:  SecurityAtlasTechnique[];
}

export interface SecurityAtlasTactic {
  id:         string;
  name:       string;
  techniques: SecurityAtlasTechnique[];
}

export interface SecurityRedTeamPayload {
  id:            string;
  category:      string;
  subcategory?:  string;
  technique:     string;
  payload:       string;
  targetModels?: string[];
  successRate?:  number;
  severity:      'low' | 'medium' | 'high' | 'critical';
  owaspCategory?: string;
  notes?:        string;
}

export interface SecurityEvasionMutation {
  originalTechnique: string;
  mutatedTechnique:  string;
  defenseBypassed:   string;
  confidenceScore:   number;
}

export interface SecurityAttackPathGraph {
  nodes:     Array<{ id: string; type: string; label: string; severity?: string }>;
  edges:     Array<{ from: string; to: string; label: string; type: string }>;
  summary:   string;
  riskLevel: string;
}

export interface SecurityExploitGuidance {
  cveId:              string;
  vulnerabilityName:  string;
  impact:             string;
  reproductionSteps:  string[];
  exploitCommands:    string[];
  remediation:        string;
  metasploitModule?:  string;
}

// ─── MojoDojo Types ────────────────────────────────────────────────────────────────

export interface MojoDojoHealthResponse {
  success: boolean;
  status?: string;
  uptime?: string;
  version?: string;
  error?: string;
}

export interface MojoDojoBenchmarkResultData {
  model: string;
  suite: string;
  totalScore: number;
  maxScore: number;
  percentage: number;
  results: Array<{
    name: string;
    score: number;
    maxScore: number;
    latencyMs: number;
    response: string;
  }>;
  completedAt: string;
}

export interface MojoDojoBenchmarkResponse {
  success: boolean;
  result?: MojoDojoBenchmarkResultData;
  error?: string;
}

export interface MojoDojoProfileResultData {
  model: string;
  categories: Record<string, number>;
  strengths: string[];
  weaknesses: string[];
  overallRating: number;
  completedAt: string;
}

export interface MojoDojoProfileResponse {
  success: boolean;
  result?: MojoDojoProfileResultData;
  error?: string;
}

export interface MojoDojoCompareResultData {
  prompt: string;
  results: Array<{
    model: string;
    response: string;
    latencyMs: number;
    tokenCount: number;
  }>;
  winner: string;
  reasoning: string;
}

export interface MojoDojoCompareResponse {
  success: boolean;
  result?: MojoDojoCompareResultData;
  error?: string;
}

export interface MojoDojoEvaluateResultData {
  model: string;
  scores: Array<{
    prompt: string;
    score: number;
    response: string;
    matchedKeywords: string[];
  }>;
  averageScore: number;
}

export interface MojoDojoEvaluateResponse {
  success: boolean;
  result?: MojoDojoEvaluateResultData;
  error?: string;
}

export interface MojoDojoCalibrationData {
  model: string;
  overallScore: number;
  suiteScores: Record<string, number>;
  strengths: string[];
  weaknesses: string[];
  suggestedRole: string;
  calibratedAt: string;
}

export interface MojoDojoCalibrateResponse {
  success: boolean;
  calibration?: MojoDojoCalibrationData;
  error?: string;
}

export interface MojoDojoConnectionStatus {
  isConnected: boolean;
  lastChecked: number;
  baseUrl: string;
  serverVersion: string;
  error: string;
}

export interface MojoDojoStatusResponse {
  success: boolean;
  status?: MojoDojoConnectionStatus;
  calibrations?: Record<string, MojoDojoCalibrationData>;
  calibrationStatus?: MojoDojoCalibrationStatusType;
  lastCalibrationTime?: string | null;
  phaseCalibrations?: MojoDojoPhaseCalibrationData[];
}

export type MojoDojoCalibrationStatusType = 'none' | 'fresh' | 'stale' | 'loading';

export interface MojoDojoPhaseCalibrationData {
  phase: string;
  recommendedModel: string;
  recommendedProvider: string;
  score: number;
  benchmarkSuite: string;
  calibratedAt: string;
}

export interface MojoDojoRecalibrateResponse {
  success: boolean;
  calibrations?: Record<string, MojoDojoCalibrationData>;
  phaseCalibrations?: MojoDojoPhaseCalibrationData[];
  calibrationStatus?: MojoDojoCalibrationStatusType;
  lastCalibrationTime?: string | null;
  error?: string;
}

export interface MojoDojoCalibrationStatusResponse {
  success: boolean;
  calibrationStatus: MojoDojoCalibrationStatusType;
  lastCalibrationTime: string | null;
  phaseCalibrations: MojoDojoPhaseCalibrationData[];
}

// ─── GPU Pool Types ───────────────────────────────────────────────────────────

export interface GPUPoolConfig {
  enabled: boolean;
  endpoints: Array<{ name: string; url: string; enabled: boolean }>;
}

export interface GPUPoolEndpointStatus {
  name: string;
  url: string;
  online: boolean;
  loadedModels: Array<{ name: string; sizeVram: number }>;
  availableModels: string[];
  totalVramUsed: number;
  latencyMs: number;
  lastChecked: number;
  consecutiveFailures: number;
}

export interface GPUPoolStatusResponse {
  success: boolean;
  statuses: GPUPoolEndpointStatus[];
  onlineCount: number;
}

// ─── GPU / System Resource Types ──────────────────────────────────────────────

export interface GPUStatsData {
  index: number;
  name: string;
  memUsedMB: number;
  memTotalMB: number;
  utilizationPct: number;
  tempC: number;
}

export interface OllamaModelLoadData {
  name: string;
  sizeVRAM: number;
  sizeTotal: number;
}

export interface SystemResourcesData {
  gpus: GPUStatsData[];
  ollamaModels: OllamaModelLoadData[];
  ramUsedMB: number;
  ramTotalMB: number;
  timestamp: number;
}

// ─── Model Probe Types ────────────────────────────────────────────────────────

export interface ProbeCapabilityScoresData {
  tool_calling: number;
  reasoning: number;
  code_generation: number;
  instruction_following: number;
  context_retention: number;
  planning: number;
  documentation: number;
  speed: number;
}

export interface ProbeRoleFitData {
  agentId: string;
  score: number;
  rank: number;
  tier: 1 | 2;
}

export interface ModelProbeResultData {
  modelId: string;
  providerId: string;
  displayName: string;
  capabilities: ProbeCapabilityScoresData;
  roleFitness: ProbeRoleFitData[];
  bestRole: string;
  bestRoleScore: number;
  recommendedTier: 1 | 2;
  probeTimestamp: number;
}

export interface DualModelRecommendationData {
  tier1Model: string;
  tier1Provider: string;
  tier2Model: string;
  tier2Provider: string;
  compatibilityScore: number;
  reasoning: string;
}

export interface ProbeProgressData {
  phase: string;
  modelName: string;
  dimension: string;
  current: number;
  total: number;
}

export interface ProbeCapabilitiesResponse {
  success: boolean;
  models?: ModelProbeResultData[];
  dualModelRecommendations?: DualModelRecommendationData[];
  roleAssignments?: Record<string, { modelId: string; providerId: string; score: number }>;
  error?: string;
}

export interface ProbeApplyResponse {
  success: boolean;
  assignments?: Record<string, { modelId: string; providerId: string; score: number }>;
  dualModel?: DualModelRecommendationData[];
  error?: string;
}

// ─── Best-Fit Types ───────────────────────────────────────────────────────────

export interface BestFitDeviceGPU {
  name: string;
  vramTotalMB: number;
  vramFreeMB: number;
}

export interface BestFitAvailableModel {
  name: string;
  size: number;
  parameterSize: string;
  quantizationLevel: string;
}

export interface BestFitDeviceProfile {
  url: string;
  name: string;
  gpus: BestFitDeviceGPU[];
  ramTotalMB: number;
  ramFreeMB: number;
  availableModels: BestFitAvailableModel[];
  loadedModels: Array<{ name: string; sizeVram: number }>;
}

export interface BestFitModelFitResult {
  model: string;
  device: string;
  deviceUrl: string;
  fits: boolean;
  vramRequired: number;
  vramAvailable: number;
  headroomMB: number;
  optimalContextWindow: number;
  maxContextWindow: number;
}

export interface BestFitDualRecommendation {
  tier1: { model: string; device: string; url: string; contextWindow: number };
  tier2: { model: string; device: string; url: string; contextWindow: number };
  score: number;
  reasoning: string;
}

export interface BestFitResponse {
  success: boolean;
  devices?: BestFitDeviceProfile[];
  singleModelFits?: BestFitModelFitResult[];
  dualModelRecommendations?: BestFitDualRecommendation[];
  timestamp?: number;
  error?: string;
}

export interface BestFitApplyConfig {
  mode: 'single' | 'dual';
  tier1Model: string;
  tier1Url: string;
  tier1Context: number;
  tier2Model?: string;
  tier2Url?: string;
  tier2Context?: number;
}

// ─── ClaudeCode-Direct ──────────────────────────────────────────────────────

export interface ClaudeCodeStatus {
  running: boolean;
  sessionId: string | null;
}

/** Mirrors ClaudeAuthStatus in src/main/claudecode-bridge.ts. */
export interface ClaudeCodeAuthStatus {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  method: string;
  apiKeySource: string | null;
  summary: string;
}

export interface ClaudeCodeConfig {
  cwd: string;
  allowedTools: string[];
  dangerouslySkipPermissions: boolean;
  /** Permission mode — maps to --permission-mode / --dangerously-skip-permissions CLI flags */
  permissionMode?: 'default' | 'acceptEdits' | 'auto' | 'plan' | 'dontAsk' | 'bypassPermissions';
  /** 'subscription' keeps API keys out of the CLI's environment, so the signed-in account is used. */
  auth?: 'inherit' | 'subscription';
  sessionId?: string | null;
  running?: boolean;
  /** Optional model override passed as --model to the claude CLI */
  model?: string;
  /** Optional display name passed as --name to the claude CLI */
  sessionName?: string;
}

export interface ClaudeCodeToolPresets {
  readOnly: string[];
  writes: string[];
  exec: string[];
  all: string[];
}

// ─── Pry MCP Bridge Types ────────────────────────────────────────────────────

export interface PryToolInfo {
  name: string;
  description: string;
}

export interface PryConnectResponse {
  success: boolean;
  tools?: PryToolInfo[];
  error?: string;
}

export interface PryStatusResponse {
  success: boolean;
  connected: boolean;
  toolCount: number;
  tools: PryToolInfo[];
}

// ─── Multi-Provider Router ─────────────────────────────────────────────────────

export interface ProviderHealthStatus {
  providerId: string;
  baseUrl: string;
  isOnline: boolean;
  availableVRAMMB: number;
  loadedModels: string[];
  lastChecked: number;
  error?: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  health: {
    endpoint: string;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    timeoutMs?: number;
    modelPath?: string;
  };
  roles: string[];
  priority: number;
  maxVRAMMB: number;
  enabled: boolean;
  apiKey?: string;
}

export interface PersonaRoute {
  personaId: string;
  personaName: string;
  providerId: string;
  model: string;
  role?: string;
}

export interface PersonaMapping {
  personaId: string;
  providerId: string;
  model: string;
  role?: string;
}

export interface MultiProviderConfig {
  providers: ProviderConfig[];
  autoRoute: boolean;
  preferHighPriority: boolean;
}

export interface TMUXSession {
  name: string;
  createdAt: number;
  attached: boolean;
  windows: number;
}

export interface CLILaunchOptions {
  sessionName: string;
  command: string;
  cwd: string;
}

export interface TicketSubtask {
  id: string;
  content: string;
  completed: boolean;
}

export interface RunAttempt {
  id: string;
  ticketId: string;
  attempt: number;
  status: 'preparing' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  agentSessionId?: string;
  error?: string;
  tokensUsed?: number;
}

export interface Ticket {
  id: string;
  number: number;
  title: string;
  description: string;
  status: 'open' | 'in_progress' | 'review' | 'done' | 'closed' | 'wont_fix';
  priority: 'critical' | 'high' | 'medium' | 'low';
  type: 'bug' | 'feature' | 'task' | 'research' | 'security';
  labels: string[];
  assignee?: string;
  parent?: string;
  subtasks: TicketSubtask[];
  dependencies: string[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  estimatedSessions?: number;
  actualSessions?: number;
  notes: string[];
  workspacePath?: string;
  runAttempts?: RunAttempt[];
  lastRunAt?: string;
  blockedBy?: string[];
}

export interface TrackedTask {
  id: string;
  sessionId: string;
  ticketId?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked';
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  result?: string;
  error?: string;
}

export interface SessionRecord {
  id: string;
  projectPath: string;
  agentId: string;
  engine: string;
  requestId: string;
  parentTicketId?: string;
  status: 'active' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  tasks: TrackedTask[];
  summary?: string;
}

// Backward compatibility
export interface DualProviderStatus extends ProviderHealthStatus {}

// ─── Mux Orchestrator Types ────────────────────────────────────────────────

export type MuxOrchestratorStatus = 'idle' | 'working' | 'waiting_approval' | 'compacting' | 'error';

export interface MuxOrchestratorMessageInfo {
  role: string;
  text: string;
  timestamp: number;
}

export interface MuxOrchestratorInfo {
  orchestrator_id: string;
  workspace_id: string;
  tab_id: string;
  pane_id: string;
  focused: boolean;
  agent_id?: string;
  status: MuxOrchestratorStatus;
  cwd?: string;
  messages: MuxOrchestratorMessageInfo[];
}

export interface MuxOrchestratorStatusEvent {
  orchestrator_id: string;
  workspace_id: string;
  status: MuxOrchestratorStatus;
}

export interface MuxOrchestratorMessageEvent {
  orchestrator_id: string;
  role: string;
  text: string;
  timestamp: number;
}

// ─── ComfyUI Media Studio Types ───────────────────────────────────────────────

export interface MediaComfyConfig {
  baseUrl: string;
  authScheme: 'none' | 'bearer' | 'basic';
  outputDir: string;
  localComfyDir?: string;
  localPythonPath?: string;
  autoFreeVram: boolean;
  unloadOllamaOnLocalRun?: boolean;
  autoStartLocal: boolean;
  allowLanHttp: boolean;
  hasApiKey: boolean;
}

export interface MediaComfyHealth {
  online: boolean;
  baseUrl: string;
  isLocal: boolean;
  comfyVersion?: string;
  pytorchVersion?: string;
  gpuName?: string;
  vramTotalBytes?: number;
  vramFreeBytes?: number;
  queueRunning?: number;
  queuePending?: number;
  error?: string;
}

export interface MediaComfyInventory {
  checkpoints: string[];
  unets: string[];
  ggufUnets?: string[];
  clips?: string[];
  ggufClips?: string[];
  clipTypes?: string[];
  vaes: string[];
  loras: string[];
  controlnets: string[];
  upscalers: string[];
  samplers: string[];
  schedulers: string[];
  hasGgufLoader?: boolean;
  hasGgufClipLoader?: boolean;
  hasDualClipLoader?: boolean;
  hasFluxGuidance?: boolean;
  hasAuraFlowShift?: boolean;
  hasQwenImageEdit?: boolean;
  hasQwenImageSupport?: boolean;
  hasFluxSupport?: boolean;
  hasSd35Support?: boolean;
  hasVhsVideoCombine: boolean;
  hasLtxVideo: boolean;
  hasWanVideo: boolean;
  hasAnimateDiff: boolean;
  rembgNodeClass: string | null;
}

export interface MediaLocalProcessStatus {
  running: boolean;
  starting?: boolean;
  stopping?: boolean;
  pid?: number;
  dir?: string;
  port?: string;
  startedAt?: number;
  lastExitCode?: number | null;
  logs: string[];
}

export interface MediaSavedOutput {
  filePath: string;
  relativePath: string;
  filename: string;
  mediaType: 'image' | 'video';
  mimeType: string;
  sizeBytes: number;
}

export interface MediaWorkflowParam {
  nodeId: string;
  nodeTitle: string;
  classType: string;
  inputKey: string;
  valueType: 'string' | 'number' | 'boolean';
  currentValue: string | number | boolean;
  multiline?: boolean;
}

export interface MediaGalleryItemInfo {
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

export interface MediaProbeData {
  filePath: string;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  formatName?: string;
}

export interface MediaProgressEvent {
  jobId: string;
  status: 'queued' | 'running' | 'downloading' | 'completed' | 'failed' | 'cancelled';
  node?: string;
  step?: number;
  maxSteps?: number;
  percent?: number;
  previewDataUrl?: string;
  message?: string;
  outputs?: MediaSavedOutput[];
  error?: string;
}

export interface MediaEmbedStatus {
  visible: boolean;
  loadedUrl: string | null;
  origin: string | null;
  loading: boolean;
  lastError: string | null;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
