// ─── Meta-Harness Self-Improvement Framework Types ──────────────────────────
//
// Based on Stanford IRIS Lab paper (arxiv 2603.28052): automated optimization
// of agent scaffolding (prompts, tools, parameters) via an outer optimization
// loop with full trace analysis.

import type { AgentId, BenchmarkTask } from './types';

// ─── Mutation Types ─────────────────────────────────────────────────────────

export type MutationType =
  | 'prompt_patch'
  | 'prompt_append'
  | 'prompt_section_replace'
  | 'param_change'
  | 'tool_add'
  | 'tool_remove'
  | 'preamble_inject';

export interface HarnessMutation {
  type: MutationType;
  description: string;
  /** prompt_patch: text to find in system prompt */
  search?: string;
  /** prompt_patch: replacement text */
  replace?: string;
  /** prompt_append / preamble_inject: text to add */
  content?: string;
  /** prompt_section_replace: markdown heading to locate */
  sectionHeader?: string;
  /** prompt_section_replace: new body for the section */
  sectionBody?: string;
  /** param_change: which parameter to change */
  paramName?: 'temperature' | 'topP' | 'maxIterations' | 'thinkingBudget' | 'maxTokens';
  /** param_change: new value */
  paramValue?: number;
  /** tool_add / tool_remove: tool identifier */
  toolId?: string;
}

// ─── Variant Types ──────────────────────────────────────────────────────────

export interface HarnessVariant {
  id: string;
  parentId: string | null;
  agentId: AgentId;
  generation: number;
  createdAt: string;

  // Harness configuration snapshot
  systemPrompt: string;
  temperature: number;
  topP: number;
  maxIterations: number;
  thinkingBudget: number;
  maxTokens: number;
  tools: string[];
  model?: string;
  preamble?: string;

  // Provenance
  mutations: HarnessMutation[];
  mutationRationale: string;
}

// ─── Trace Types ────────────────────────────────────────────────────────────

export interface TraceHeader {
  variantId: string;
  taskId: string;
  agentId: AgentId;
  model: string;
  startedAt: string;
  completedAt?: string;
  score?: number;
  maxScore?: number;
  error?: string;
}

export interface TraceEntry {
  timestamp: number;
  type: 'message' | 'tool_call' | 'tool_result' | 'system';
  role?: string;
  content?: string;
  toolId?: string;
  toolArgs?: Record<string, unknown>;
  toolOutput?: string;
  toolSuccess?: boolean;
  durationMs?: number;
}

export interface ExecutionTrace {
  header: TraceHeader;
  entries: TraceEntry[];
  /** Estimated token count for the full trace */
  estimatedTokens: number;
  /** File path where the trace JSONL is stored */
  filePath: string;
}

// ─── Evaluation Types ───────────────────────────────────────────────────────

export interface MetaHarnessTaskSuite {
  id: string;
  name: string;
  description: string;
  tasks: BenchmarkTask[];
  categoryWeights: Record<string, number>;
}

export interface MetaHarnessTaskResult {
  taskId: string;
  category: string;
  score: number;
  maxScore: number;
  response: string;
  metrics: {
    ttftMs: number;
    totalLatencyMs: number;
    tokensPerSecond: number;
    outputTokens: number;
  };
  error?: string;
  tracePath: string;
}

export interface VariantEvaluation {
  variantId: string;
  suiteId: string;
  startedAt: string;
  completedAt: string;
  overallScore: number;
  categoryScores: Record<string, number>;
  taskResults: MetaHarnessTaskResult[];
  totalTokens: number;
  totalLatencyMs: number;
}

// ─── Iteration Types ────────────────────────────────────────────────────────

export interface MetaHarnessIteration {
  iterationNumber: number;
  startedAt: string;
  completedAt: string;
  baseVariantId: string;
  candidateVariantIds: string[];
  evaluations: VariantEvaluation[];
  bestVariantId: string;
  bestScore: number;
  scoreImprovement: number;
  proposerDiagnosis: string;
}

// ─── Proposer Types ─────────────────────────────────────────────────────────

export interface ProposerCandidate {
  rationale: string;
  mutations: HarnessMutation[];
  expectedImpact: string;
  riskAssessment: string;
}

export interface ProposerOutput {
  diagnosis: string;
  hypotheses: string[];
  candidates: ProposerCandidate[];
}

export interface ProposerContext {
  currentVariant: HarnessVariant;
  evaluation: VariantEvaluation;
  traces: ExecutionTrace[];
  iterationHistory: MetaHarnessIteration[];
  candidatesPerIteration: number;
}

// ─── Run Configuration ──────────────────────────────────────────────────────

export interface MetaHarnessConfig {
  targetAgentId: AgentId;
  maxIterations: number;
  candidatesPerIteration: number;
  convergenceEpsilon: number;
  convergencePatience: number;
  proposerModel?: string;
  evaluationModel?: string;
  evaluationTimeoutMs: number;
  taskSuiteId: string;
  /** Approval mode inherited by inner proposer/evaluator loops (defaults to destructiveReqConfirm when omitted). */
  approvalMode?: import('./providers/types').ApprovalMode;
  /** Whether inner proposer/evaluator loops follow the live Auto-approve tools toggle. */
  approvalFollowsToggle?: boolean;
}

export const DEFAULT_META_HARNESS_CONFIG: Omit<MetaHarnessConfig, 'targetAgentId' | 'taskSuiteId'> = {
  maxIterations: 20,
  candidatesPerIteration: 3,
  convergenceEpsilon: 0.02,
  convergencePatience: 3,
  evaluationTimeoutMs: 120_000,
};

// ─── Run State ──────────────────────────────────────────────────────────────

export type MetaHarnessRunStatus =
  | 'configuring'
  | 'running'
  | 'converged'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface MetaHarnessRun {
  id: string;
  agentId: AgentId;
  status: MetaHarnessRunStatus;
  startedAt: string;
  completedAt?: string;

  config: MetaHarnessConfig;
  iterations: MetaHarnessIteration[];
  currentIteration: number;

  seedVariantId: string;
  bestVariantId: string;
  bestScore: number;
  scoreHistory: number[];

  convergenceReason?: 'score_plateau' | 'search_exhausted' | 'max_iterations';
  error?: string;
}

// ─── IPC Progress ───────────────────────────────────────────────────────────

export type MetaHarnessPhase =
  | 'initializing'
  | 'evaluating_baseline'
  | 'proposing'
  | 'generating'
  | 'evaluating_candidates'
  | 'selecting'
  | 'converged'
  | 'idle';

export interface MetaHarnessProgress {
  runId: string;
  status: MetaHarnessRunStatus;
  currentIteration: number;
  maxIterations: number;
  phase: MetaHarnessPhase;
  currentVariant?: string;
  currentTask?: string;
  completedEvals: number;
  totalEvals: number;
  bestScore: number;
  scoreHistory: number[];
}

// ─── Applied Variant Tracking ───────────────────────────────────────────────

export interface AppliedVariant {
  agentId: AgentId;
  variantId: string;
  runId: string;
  appliedAt: string;
  originalPrompt: string;
  originalTemperature: number;
  originalTopP: number;
  originalMaxIterations: number;
  originalThinkingBudget: number;
  originalMaxTokens: number;
  originalTools: string[];
  originalPreamble?: string;
  originalModel?: string;
}
