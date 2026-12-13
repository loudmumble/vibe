/**
 * goal-types.ts — Pure zero-import types for Vibe's Compaction-Pinned `/goal`
 * Contract and 3-Axis Geometric Reasoner Verification Gate.
 *
 * Safe to import from renderer (`tsconfig.json`), main process, CLI, and mobile
 * without pulling any Node.js or main-process runtime modules into browser bundles.
 */

export type GoalPhase =
  | 'kickoff'
  | 'research'
  | 'plan'
  | 'execute'
  | 'verify'
  | 'completed';

export type GoalGateStrictness = 'strict' | 'balanced' | 'advisory';

export interface GoalCriterion {
  id: string;
  text: string;
  met: boolean;
  evidence?: string;
}

export interface GoalChecklistItem {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface GeometricReasonerVerdict {
  status: 'pass' | 'revise' | 'advisory_warn' | 'error';
  /** Coverage of goal successCriteria backed by concrete evidence (0..1). */
  coverageScore: number;
  /** Adherence to goal constraints, non-goals, and deterministic verify gate (0..1). */
  constraintScore: number;
  /** Coherence between final summary claims and actual observed diff/verify output (0..1). */
  coherenceScore: number;
  /** Geometric mean of the three orthogonal verification axes (0..1). */
  overallScore: number;
  verifyGatePassed?: boolean;
  verifyGateCommand?: string;
  verifyGateSummary?: string;
  unmetCriteria: string[];
  constraintViolations: string[];
  coherenceGaps: string[];
  summary: string;
  round: number;
  maxRounds: number;
  evaluatedAt: number;
  usedLlmCritique: boolean;
}

export interface GoalContract {
  id: string;
  objective: string;
  successCriteria: GoalCriterion[];
  constraints: string[];
  nonGoals: string[];
  phase: GoalPhase;
  checklist: GoalChecklistItem[];
  icmKickoff?: boolean;
  createdAt: number;
  updatedAt: number;
  lastVerdict?: GeometricReasonerVerdict;
}

export interface GoalWorkflowConfig {
  /** Prepend the active `/goal` contract verbatim into every compaction summary. */
  pinGoalInCompaction: boolean;
  /** Automatically inject a deterministic repo/ICM/pinned-context bundle before execution. */
  autoEnrichContext: boolean;
  /** Include optional ICM Architect kickoff instructions for multi-module `/goal` runs. */
  icmKickoffEnabled: boolean;
  /** Restrict `/goal` execution to deterministic file/diff/LSP/ICM tools + unified bash runner. */
  strictDeterministicTools: boolean;
  /** Run the Geometric Reasoner verification gate before a `/goal` run finalizes. */
  geometricGateEnabled: boolean;
  /** Run deterministic build/typecheck/test verification before Geometric Reasoner scoring. */
  deterministicVerifyFirst: boolean;
  /** Maximum automatic remediation retries when the Geometric Reasoner gate requests revisions (0..5). */
  maxRemediationRetries: number;
  /** Gate enforcement policy: strict (>=0.85 + all criteria), balanced (>=0.70), or advisory (report only). */
  gateStrictness: GoalGateStrictness;
  /** Optional explicit verification shell command (blank = auto-detect via verify-gate). */
  verifyCommand: string;
}
