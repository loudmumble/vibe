/**
 * auditor-types.ts — shared contract for Vibe's Cross-Model Autonomous Code
 * Auditor & Remediation Loop ("Vibe Auditor").
 *
 * Zero Electron imports so main, engine, CLI, tests, and evals all share the
 * exact same types.
 */

export type AuditSeverity = 'critical' | 'high' | 'medium' | 'low';

export type AuditCategory =
  | 'security'
  | 'bug'
  | 'error'
  | 'logic'
  | 'performance'
  | 'maintainability';

export type AuditDisposition = 'FIX' | 'OVERRIDE' | 'DEFER';

export const SEVERITY_RANK: Readonly<Record<AuditSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  category: AuditCategory;
  file: string;
  lineStart?: number;
  lineEnd?: number;
  title: string;
  description: string;
  suggestedFix?: string;
  confidence: number; // 0..1
  /** Auditor model/endpoint labels that reported this finding (for parallel multi-model consensus). */
  reportedBy?: string[];
}

export interface AuditDispositionRecord {
  findingId: string;
  disposition: AuditDisposition;
  rationale: string;
  resolvedInRound?: number;
}

export interface VerifyGateResult {
  passed: boolean;
  skipped?: boolean;
  command: string;
  exitCode: number;
  summary: string;
  durationMs: number;
}

export interface AuditorSlotConfig {
  id: string;
  provider: string;
  model: string;
  label?: string;
  enabled: boolean;
}

export interface AuditorRunSummary {
  provider: string;
  model: string;
  label?: string;
  durationMs: number;
  findingsCount: number;
  costUsd?: number;
  error?: string;
}

export interface AutoAuditorConfig {
  enabled: boolean;
  auditorProvider?: string;
  auditorModel?: string;
  /** Optional list of parallel auditor models/endpoints executed concurrently per round. */
  auditors?: AuditorSlotConfig[];
  minSeverity: AuditSeverity;
  maxRounds: number;
  autoRemediate: boolean;
  /** Run deterministic build/typecheck/test verification gate before & after remediation (default true). */
  verifyGateEnabled?: boolean;
  /** Optional custom verification command override (blank = auto-detect). */
  verifyCommand?: string;
}

export const DEFAULT_AUTO_AUDITOR_CONFIG: AutoAuditorConfig = {
  enabled: false,
  minSeverity: 'high',
  maxRounds: 2,
  autoRemediate: true,
  verifyGateEnabled: true,
};

export interface AuditDiffStats {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface AuditRoundReport {
  round: number;
  auditorProvider: string;
  auditorModel: string;
  authorProvider: string;
  authorModel: string;
  isDistinctModel: boolean;
  diffStats: AuditDiffStats;
  findings: AuditFinding[];
  actionableFindings: AuditFinding[];
  dispositions: AuditDispositionRecord[];
  /** Per-model telemetry when one or more auditors ran in this round. */
  auditorRuns?: AuditorRunSummary[];
  verification?: VerifyGateResult;
  durationMs: number;
  costUsd?: number;
}

export interface AuditSummaryReport {
  status: 'clean' | 'remediated' | 'overridden' | 'unresolved' | 'skipped' | 'error';
  reason?: string;
  authorProvider: string;
  authorModel: string;
  auditorProvider: string;
  auditorModel: string;
  isDistinctModel: boolean;
  diffTarget?: { mode: 'working_tree' | 'branch' | 'pr'; baseRef?: string; prNumber?: number };
  verification?: VerifyGateResult;
  rounds: AuditRoundReport[];
  totals: {
    findings: number;
    fixed: number;
    overridden: number;
    deferred: number;
    unresolved: number;
  };
  totalDurationMs: number;
  totalCostUsd: number;
}
