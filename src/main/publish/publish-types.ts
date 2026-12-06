/**
 * publish-types — shared types for the sanitized GitLab→GitHub publish feature.
 * No Node imports (safe to import from the renderer).
 *
 * Honest capability framing (surfaced in the UI, not just here):
 *   - The DETERMINISTIC guarantee = allowlist (include/exclude) + forbidden-marker
 *     gate + mandatory dry-run preview. Same inputs → same output, every time.
 *   - "Auto-detect" only PROPOSES an allowlist from a fixed ruleset and emits
 *     heuristic secret WARNINGS. It is an assistant, never the safety guarantee.
 *     Files it can't categorize are returned as `uncategorized` for the dev to
 *     decide — nothing is silently published.
 */

export interface PublishConfig {
  /** Target public repo, "owner/name". */
  githubRepo: string;
  /** Allowlist: a file is published iff it matches an include rule and NO exclude rule.
   *  Rules ending in "/" are path prefixes; otherwise exact tracked-path matches. */
  include: string[];
  exclude: string[];
  /** Defense-in-depth deny gate: if any assembled file contains one of these
   *  (case-insensitive substring), the publish ABORTS. */
  forbiddenMarkers: string[];
}

export const EMPTY_CONFIG: PublishConfig = { githubRepo: '', include: [], exclude: [], forbiddenMarkers: [] };

export interface MarkerViolation { file: string; marker: string; }
export interface SecretWarning { file: string; line: number; kind: string; }
export interface TopDirStat { dir: string; count: number; bytes: number; }

export interface PreviewResult {
  version: string;
  tag: string;
  fileCount: number;
  totalBytes: number;
  byTopDir: TopDirStat[];
  /** True only if zero forbidden-marker violations. Publish is blocked when false. */
  gatePassed: boolean;
  violations: MarkerViolation[];
  /** Heuristic, review-only. Does NOT block publish; surfaced for human judgement. */
  secretWarnings: SecretWarning[];
}

export interface DetectResult {
  proposed: PublishConfig;
  secretWarnings: SecretWarning[];
  /** Tracked files matched by neither include nor exclude rules — the dev must
   *  explicitly decide. Honest non-surprise: unknowns are never auto-included. */
  uncategorized: string[];
}

export interface PublishRunResult {
  success: boolean;
  tag?: string;
  pushedTo?: string;
  /** True when the tag already existed on GitHub (idempotent no-op). */
  skipped?: boolean;
  error?: string;
  /** The preview that gated this run (always present so the UI can show what shipped). */
  preview?: PreviewResult;
}

/** A repo explicitly enrolled in the publish pipeline (deterministic scoping).
 *  Publish refuses to run on a repo that isn't imported. */
export interface RegistryEntry {
  path: string;        // absolute, resolved repo path
  githubRepo: string;  // owner/name (may be empty until configured)
  importedAt: string;  // ISO timestamp
}

export type IpcOk<T> = { success: true } & T;
export type IpcErr = { success: false; error: string };
export type IpcResult<T> = IpcOk<T> | IpcErr;
