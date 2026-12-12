/**
 * icm-types.ts — Shared type-only definitions for ICM Architect workspace status,
 * offline link graph payloads, and IPC responses.
 *
 * Strictly zero Node/Electron imports so main, preload, renderer, and tests
 * all share the exact same contract without `unknown` casts.
 */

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
