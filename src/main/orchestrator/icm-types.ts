/**
 * icm-types.ts — Shared type-only definitions for ICM Architect workspace status,
 * stage runner contracts, context budgets, keep-out guards, templates,
 * offline link graph payloads, and IPC responses.
 *
 * Strictly zero Node/Electron imports so main, preload, renderer, and tests
 * all share the exact same contract without `unknown` casts.
 */

export type IcmCheckKind = 'human' | 'script' | 'model';
export type IcmCheckStatus = 'pass' | 'fail' | 'pending' | 'unknown';

export interface IcmStageBudget {
  l0Tokens: number;
  l1Tokens: number;
  l2Tokens: number;
  l3l4Tokens: number;
  estimatedTokens: number;
  budgetTokens: number;
  overBudget: boolean;
}

export interface IcmStageSummary {
  /** Stable identifier (normalized stage folder relative path, e.g. "01_research"). */
  id: string;
  /** Display name (stage folder basename or heading). */
  name: string;
  /** Optional numeric prefix parsed from folder name (e.g. 1 for "01_research"). */
  order: number | null;
  /** Relative path to the stage folder (POSIX separators). */
  stageDir: string;
  /** Relative path to the stage CONTEXT.md file (POSIX separators). */
  contextFile: string;
  /** Classified check mechanism from frontmatter or ## Check section. */
  checkKind: IcmCheckKind;
  /** Raw ## Check summary line. */
  checkSummary: string;
  /** Optional runnable command extracted for script checks. */
  checkCommand: string | null;
  /** Current parsed status from check.md beside output. */
  checkStatus: IcmCheckStatus;
  /** Failure reason or pass note from check.md line 1. */
  checkReason: string | null;
  /** Relative path to check.md if present. */
  checkFile: string | null;
  /** Declared stage output relative paths (POSIX separators). */
  declaredOutputs: string[];
  /** Existing stage output relative paths currently on disk. */
  existingOutputs: string[];
  /** Declared stage-scoped tools from frontmatter (null = inherit agent tools). */
  declaredTools: string[] | null;
  /** Missing declared inputs that do not exist on disk. */
  missingInputs: string[];
  /** Estimated context token budget breakdown for this stage. */
  budget: IcmStageBudget;
  /** Whether a pre-human-edit snapshot exists for this stage. */
  hasSnapshot: boolean;
}

export interface IcmLintWarning {
  code:
    | 'agents_md_too_long'
    | 'pointer_duplicated'
    | 'stage_missing_check'
    | 'stage_over_budget';
  severity: 'warn' | 'info';
  file: string;
  message: string;
}

export interface IcmTemplateEntry {
  /** Template name relative to _templates/ (POSIX separators). */
  name: string;
  /** Relative path from workspace root (e.g. "_templates/pilot-brief.md"). */
  relPath: string;
  /** Whether this template is a single file or a directory scaffold. */
  kind: 'file' | 'directory';
}

export interface IcmStageRunContext {
  /** Canonical workspace root this stage bundle was built for. */
  cwd: string;
  /** Relative path to the stage CONTEXT.md file. */
  contextFile: string;
  /** Relative path to the stage directory. */
  stageDir: string;
  /** Stage display name. */
  stageName: string;
  /** Tightly scoped L0 + L1 + L2 + declared Inputs prompt block. */
  promptBlock: string;
  /** Optional stage-declared tool allowlist (strictly narrows eligible tools). */
  allowedTools: string[] | null;
  /** Estimated context budget for this stage. */
  budget: IcmStageBudget;
  /** Declared output relative paths for snapshot/check wiring. */
  declaredOutputs: string[];
}

export interface IcmWorkspaceStatus {
  cwd: string;
  isIcmWorkspace: boolean;
  hasAgentsMd: boolean;
  hasContextMd: boolean;
  hasToolsDir: boolean;
  hasTemplatesDir: boolean;
  installedScripts: string[];
  stageContextFiles: string[];
  graphPath: string | null;
  /** Whether _meta/keep-out.txt exists in this workspace. */
  hasKeepOutFile?: boolean;
  /** Number of active rules parsed from _meta/keep-out.txt. */
  keepOutTermCount?: number;
  /** Parsed ICM stage contracts with budget and check.md gate status. */
  stages?: IcmStageSummary[];
  /** Catalog-drift and contract lint warnings. */
  lintWarnings?: IcmLintWarning[];
  /** Templates available under _templates/ for deterministic instantiation. */
  templates?: IcmTemplateEntry[];
}

export interface IcmGraphNode {
  id: string;
  label: string;
  kind: string;
  layer: string;
  description?: string;
  broken?: boolean;
}

export interface IcmGraphEdge {
  source: string;
  target: string;
  kind: string;
  broken?: boolean;
}

export interface IcmGraphData {
  /** Canonical workspace root from which this graph was generated. */
  cwd: string;
  nodes: IcmGraphNode[];
  links: IcmGraphEdge[];
  brokenCount: number;
  brokenLinks: string[];
  summary: string;
  sourceFile: string;
}

export interface IcmStatusIpcResult {
  success: boolean;
  status?: IcmWorkspaceStatus;
  error?: string;
}

export interface IcmGraphIpcResult {
  success: boolean;
  graph?: IcmGraphData;
  error?: string;
}

export interface IcmReadFileIpcResult {
  success: boolean;
  filePath?: string;
  content?: string;
  isBinary?: boolean;
  fileSize?: number;
  error?: string;
}

export interface IcmStageCheckIpcResult {
  success: boolean;
  status?: IcmCheckStatus;
  reason?: string;
  checkFile?: string;
  output?: string;
  keepOutViolations?: string[];
  error?: string;
}

export interface IcmInstantiateTemplateIpcResult {
  success: boolean;
  createdPaths?: string[];
  primaryFile?: string;
  error?: string;
}

export interface IcmStageDiffIpcResult {
  success: boolean;
  hasEdits?: boolean;
  editedFiles?: string[];
  unifiedDiff?: string;
  suggestedPrompt?: string;
  error?: string;
}

export interface IcmStageSnapshotIpcResult {
  success: boolean;
  fileCount?: number;
  error?: string;
}
