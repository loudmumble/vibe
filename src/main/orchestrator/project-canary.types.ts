/**
 * project-canary.types — shared type surface for the project-canary feature.
 *
 * Pure types only (no logic, no internal paths/names), so this file is safe to
 * ship in public builds. The real governance logic lives in the gitignored/
 * excluded `project-canary.internal.ts`; the published `project-canary.ts`
 * facade no-ops when that internal module is absent.
 */

export interface SeedsProject {
  id: string;
  name?: string;
  status?: string;
  path?: string;
  repo?: string;
  git_remote_name?: string;
  no_local_folder?: boolean;
  current_state?: string;
  next_action?: string;
  ui_spec?: Record<string, unknown>;
}

export interface SeedsDirective {
  id: string;
  text: string;
  category?: string;
  severity?: string;
}

export interface SeedsConventions {
  site_projects?: {
    rule: string;
    applies_to: string[];
    canary_note: string;
  };
}

export interface SeedsData {
  version?: string;
  projects: SeedsProject[];
  directives: SeedsDirective[];
  session_protocol?: {
    start?: string[];
    during?: string[];
    end?: string[];
  };
  conventions?: SeedsConventions;
}

export interface DriftIssue {
  projectId: string;
  type: 'missing' | 'mismatch' | 'no-git';
  message: string;
}

export interface CanaryResult {
  allowed: boolean;
  reason?: string;
  projectId?: string;
  projectName?: string;
  projectStatus?: string;
}

/** The functions the facade delegates to when the internal module is present. */
export interface CanaryImpl {
  loadSeeds(): SeedsData | null;
  detectDrift(seeds: SeedsData): DriftIssue[];
  generateBootContext(seeds: SeedsData): string;
  checkToolUse(toolId: string, args: Record<string, unknown>, cwd: string): CanaryResult;
  checkMessageForRenames(message: string): string[];
}
