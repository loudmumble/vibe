export const DEFAULT_PROGRAM_MD = `# AutoResearch Program

## Goal
Improve {metricName} by modifying {targetFiles}.

## Constraints
- Only modify the listed target files
- Each experiment must be a single focused change
- Do not break the evaluation command
- Prefer small, interpretable changes over large refactors

## Research Directions
- Optimizer tuning (learning rate, weight decay, schedule)
- Architecture modifications (depth, width, attention, normalization)
- Regularization (dropout, weight tying, label smoothing)
- Training loop improvements (gradient clipping, warmup, accumulation)

## Notes
Add your domain-specific directions here.
`;

export interface AutoResearchConfig {
  workspacePath: string;
  targetFiles: string[];
  evalCommand: string;
  metricName: string;
  metricDirection: 'lower' | 'higher';
  programMd: string;
  maxIterations: number;
  timeLimitPerEvalMs: number;
  agentId: string;
  /** Approval mode inherited by inner proposal loops (defaults to destructiveReqConfirm when omitted). */
  approvalMode?: import('./providers/types').ApprovalMode;
  /** Whether inner proposal loops follow the live Auto-approve tools toggle. */
  approvalFollowsToggle?: boolean;
}

export interface Experiment {
  id: string;
  iteration: number;
  timestamp: number;
  agentProposal: string;
  diff: string;
  metricBefore: number | null;
  metricAfter: number | null;
  improved: boolean;
  kept: boolean;
  evalOutput: string;
  durationMs: number;
  error?: string;
}

export type AutoResearchPhase =
  | 'idle'
  | 'starting'
  | 'baseline'
  | 'proposing'
  | 'evaluating'
  | 'committing'
  | 'reverting'
  | 'done'
  | 'error';

export interface AutoResearchProgress {
  phase: AutoResearchPhase;
  iteration: number;
  maxIterations: number;
  bestMetric: number | null;
  baselineMetric: number | null;
  currentExperiment: Experiment | null;
  message: string;
}

export interface AutoResearchState {
  runId?: string | null;
  resultBranch?: string | null;
  status: 'idle' | 'running' | 'stopped' | 'error';
  config: AutoResearchConfig | null;
  baselineMetric: number | null;
  bestMetric: number | null;
  iteration: number;
  experiments: Experiment[];
  startedAt: number | null;
  stoppedAt: number | null;
  lastError: string | null;
}
