/**
 * geometric-reasoner.ts — Orthogonal 3-Axis Goal Verification Gate.
 *
 * Evaluates a `/goal` run before completion across three orthogonal axes:
 *   1. Coverage    — Are all explicit `successCriteria` satisfied by observed evidence?
 *   2. Constraints — Were `constraints`, `nonGoals`, and the deterministic verify gate respected?
 *   3. Coherence   — Does the assistant's final claim agree with observed git diff & check outputs?
 *
 * The combined score is the geometric mean `(coverage * constraint * coherence)^(1/3)`,
 * so a severe failure on ANY single axis drags the overall score down sharply instead
 * of being masked by an arithmetic average.
 *
 * Strictly zero Electron imports so main process, CLI, tests, and evals can run it directly.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VerifyGateResult } from './auditor-types';
import {
  formatPinnedGoalBlock,
  type GeometricReasonerVerdict,
  type GoalContract,
  type GoalWorkflowConfig,
} from './goal-contract';
import { redactSecrets } from './secret-redactor';
import { runVerifyGate } from './verify-gate';

const execFileAsync = promisify(execFile);

const MAX_DIFF_EXCERPT_BYTES = 12 * 1024;
const MAX_ASSISTANT_SUMMARY_CHARS = 3000;
const GIT_DIFF_TIMEOUT_MS = 10_000;

// ─── Structured LLM Schema ───────────────────────────────────────────────────

export const GEOMETRIC_REASONER_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'coverageScore',
    'constraintScore',
    'coherenceScore',
    'criteriaResults',
    'constraintViolations',
    'coherenceGaps',
    'summary',
  ],
  properties: {
    coverageScore: { type: 'number', minimum: 0, maximum: 1 },
    constraintScore: { type: 'number', minimum: 0, maximum: 1 },
    coherenceScore: { type: 'number', minimum: 0, maximum: 1 },
    criteriaResults: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'met', 'evidence'],
        properties: {
          id: { type: 'string' },
          met: { type: 'boolean' },
          evidence: { type: 'string' },
        },
      },
    },
    constraintViolations: {
      type: 'array',
      items: { type: 'string' },
    },
    coherenceGaps: {
      type: 'array',
      items: { type: 'string' },
    },
    summary: { type: 'string' },
  },
};

export const GEOMETRIC_REASONER_SYSTEM_PROMPT = [
  'You are the Geometric Reasoner Verification Gate for an autonomous coding orchestrator.',
  'Evaluate the completed work strictly against the Goal Contract across 3 orthogonal axes (0.0 to 1.0):',
  '1. coverageScore: Fraction of successCriteria genuinely proven by the diff and verify output.',
  '2. constraintScore: Adherence to every constraint, non-goal, and deterministic verify gate (0.0 if verify gate failed or a non-goal/constraint was violated).',
  '3. coherenceScore: Agreement between the assistant summary and actual observed diff/verify evidence (penalize hallucinated passes or unsubstantiated claims).',
  'Return ONLY strict JSON matching the provided schema. Be concise, skeptical, and grounded strictly in observed evidence.',
].join('\n');

// ─── Diff & Evidence Collection ──────────────────────────────────────────────

export interface WorkspaceEvidence {
  changedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
}

async function execGitReadOnly(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return '';
  try {
    const { stdout } = await execFileAsync('git', ['--no-pager', ...args], {
      cwd,
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      signal,
    });
    return typeof stdout === 'string' ? stdout : '';
  } catch {
    return '';
  }
}

export async function collectWorkspaceEvidence(
  cwd: string,
  signal?: AbortSignal,
): Promise<WorkspaceEvidence> {
  const [statusOut, statOut, diffOut] = await Promise.all([
    execGitReadOnly(cwd, ['status', '--porcelain=v1'], signal),
    execGitReadOnly(cwd, ['diff', '--stat', 'HEAD'], signal),
    execGitReadOnly(cwd, ['diff', '--unified=2', 'HEAD', '--', '.', ':(exclude)*lock*', ':(exclude)*.png', ':(exclude)*.jpg', ':(exclude)*.pdf'], signal),
  ]);

  const changedFiles = statusOut
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .slice(0, 100);

  const redactedStat = redactSecrets(statOut.trim(), { force: true }).slice(0, 3000);
  const redactedDiff = redactSecrets(diffOut.trim(), { force: true });
  const diffExcerpt =
    Buffer.byteLength(redactedDiff, 'utf8') > MAX_DIFF_EXCERPT_BYTES
      ? redactedDiff.slice(0, MAX_DIFF_EXCERPT_BYTES) + '\n... [diff truncated]'
      : redactedDiff;

  return {
    changedFiles,
    diffStat: redactedStat,
    diffExcerpt,
  };
}

// ─── Deterministic Structural Evaluation ─────────────────────────────────────

function clampUnit(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function geometricMean3(a: number, b: number, c: number): number {
  const ca = clampUnit(a);
  const cb = clampUnit(b);
  const cc = clampUnit(c);
  if (ca === 0 || cb === 0 || cc === 0) return 0;
  return Number(Math.cbrt(ca * cb * cc).toFixed(4));
}

const CLAIMED_PASS_RE =
  /\b(?:all\s+tests?\s+(?:passed|pass|passing)|typecheck\s+passed|build\s+(?:succeeded|passed)|0\s+errors?|zero\s+errors?|verified\s+(?:cleanly|successfully))\b/i;

/**
 * Extract explicit path-like tokens referenced inside constraint / non-goal lines
 * (e.g. "do not modify src/main/auth.ts" or "don't touch mobile/").
 */
function findConstraintPathViolations(
  contract: GoalContract,
  changedFiles: string[],
): string[] {
  if (changedFiles.length === 0) return [];
  const violations: string[] = [];
  const rules = [...contract.constraints, ...contract.nonGoals];

  for (const rule of rules) {
    const isProhibition =
      /\b(?:do\s+not|don'?t|never|avoid|forbid|untouched|no\s+changes?\s+to|leave\s+.*\s+alone)\b/i.test(rule) ||
      contract.nonGoals.includes(rule);
    if (!isProhibition) continue;

    // Extract path-like substrings (contain `/` or a common extension)
    const pathTokens = rule.match(/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\/?|\b[a-zA-Z0-9._-]+\.(?:ts|tsx|js|jsx|json|py|rs|go|md|sh|yml|yaml)\b/g);
    if (!pathTokens) continue;

    for (const rawTok of pathTokens) {
      const tok = rawTok.replace(/^\.\/+/, '').replace(/\/+$/, '').toLowerCase();
      if (!tok || tok.length < 3) continue;
      for (const changed of changedFiles) {
        const normChanged = changed.replace(/^\.\/+/, '').toLowerCase();
        if (
          normChanged === tok ||
          normChanged.startsWith(`${tok}/`) ||
          normChanged.endsWith(`/${tok}`)
        ) {
          violations.push(`Modified "${changed}" which conflicts with rule: "${rule}"`);
        }
      }
    }
  }

  return Array.from(new Set(violations));
}

interface DeterministicBaseline {
  coverageScore: number;
  constraintScore: number;
  coherenceScore: number;
  unmetCriteria: string[];
  constraintViolations: string[];
  coherenceGaps: string[];
  criteriaMetMap: Map<string, { met: boolean; evidence: string }>;
}

function evaluateDeterministicBaseline(
  contract: GoalContract,
  verifyGate: VerifyGateResult | null,
  evidence: WorkspaceEvidence,
  assistantSummary: string,
): DeterministicBaseline {
  const constraintViolations = findConstraintPathViolations(contract, evidence.changedFiles);
  const coherenceGaps: string[] = [];
  const unmetCriteria: string[] = [];
  const criteriaMetMap = new Map<string, { met: boolean; evidence: string }>();

  const verifyFailed = verifyGate !== null && !verifyGate.skipped && !verifyGate.passed;
  if (verifyFailed) {
    constraintViolations.push(
      `Deterministic verification gate failed (${verifyGate.command || 'verify'} exited with ${verifyGate.exitCode})`,
    );
  }

  // Coherence check: did the assistant claim checks passed when verifyGate actually failed?
  if (verifyFailed && CLAIMED_PASS_RE.test(assistantSummary)) {
    coherenceGaps.push(
      `Assistant summary claimed verification/tests passed, but \`${verifyGate?.command}\` exited with code ${verifyGate?.exitCode}.`,
    );
  }

  const combinedEvidenceLower = [
    assistantSummary,
    evidence.diffStat,
    evidence.changedFiles.join(' '),
    verifyGate?.summary ?? '',
  ]
    .join('\n')
    .toLowerCase();

  let metCount = 0;
  for (const c of contract.successCriteria) {
    const lowerText = c.text.toLowerCase();
    const isTestOrBuildCriterion = /\b(?:test|typecheck|build|lint|compile|pass|verify)\b/.test(lowerText);
    let met = false;
    let ev = '';

    if (isTestOrBuildCriterion && verifyGate && !verifyGate.skipped) {
      met = verifyGate.passed;
      ev = verifyGate.passed
        ? `Verified via ${verifyGate.command} (exit 0)`
        : `Failed ${verifyGate.command} (exit ${verifyGate.exitCode})`;
    } else if (evidence.changedFiles.length > 0 || assistantSummary.trim().length >= 40) {
      // Extract meaningful keywords (>=4 chars) from criterion and check evidence overlap
      const keywords = Array.from(
        new Set(
          lowerText
            .split(/[^a-z0-9_]+/)
            .filter((w) => w.length >= 4 && !['with', 'that', 'this', 'from', 'into', 'must', 'should', 'cleanly', 'deliver', 'stated', 'objective', 'completely'].includes(w)),
        ),
      );
      if (keywords.length === 0) {
        met = !verifyFailed;
        ev = evidence.changedFiles.length > 0
          ? `Observed changes in ${evidence.changedFiles.length} file(s)`
          : 'Addressed in final response';
      } else {
        const hits = keywords.filter((kw) => combinedEvidenceLower.includes(kw));
        met = !verifyFailed && hits.length >= Math.max(1, Math.ceil(keywords.length * 0.4));
        ev = met
          ? `Matched evidence (${hits.slice(0, 4).join(', ')})`
          : `Missing clear evidence for: ${keywords.filter((kw) => !hits.includes(kw)).slice(0, 4).join(', ')}`;
      }
    } else {
      met = false;
      ev = 'No workspace changes or verifiable summary evidence observed';
    }

    if (met) metCount++;
    else unmetCriteria.push(`${c.id}: ${c.text}`);
    criteriaMetMap.set(c.id, { met, evidence: ev });
  }

  const totalCriteria = Math.max(1, contract.successCriteria.length);
  const coverageScore = Number((metCount / totalCriteria).toFixed(3));
  const constraintScore =
    constraintViolations.length === 0
      ? 1.0
      : verifyFailed
        ? 0.0
        : Number(Math.max(0, 1 - constraintViolations.length * 0.45).toFixed(3));
  const coherenceScore =
    coherenceGaps.length === 0
      ? verifyFailed
        ? 0.6
        : 1.0
      : Number(Math.max(0, 0.25 - (coherenceGaps.length - 1) * 0.15).toFixed(3));

  return {
    coverageScore,
    constraintScore,
    coherenceScore,
    unmetCriteria,
    constraintViolations,
    coherenceGaps,
    criteriaMetMap,
  };
}

// ─── Optional Read-Only LLM Critique Parsing ─────────────────────────────────

interface ParsedLlmCritique {
  coverageScore: number;
  constraintScore: number;
  coherenceScore: number;
  criteriaResults: Array<{ id: string; met: boolean; evidence: string }>;
  constraintViolations: string[];
  coherenceGaps: string[];
  summary: string;
}

function parseLlmCritique(rawText: string): ParsedLlmCritique | null {
  if (!rawText || !rawText.trim()) return null;
  let candidate = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
  if (fenced) candidate = fenced[1].trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  candidate = candidate.slice(firstBrace, lastBrace + 1);

  try {
    const obj = JSON.parse(candidate) as Record<string, unknown>;
    if (
      typeof obj.coverageScore !== 'number' ||
      typeof obj.constraintScore !== 'number' ||
      typeof obj.coherenceScore !== 'number'
    ) {
      return null;
    }
    const criteriaResults = Array.isArray(obj.criteriaResults)
      ? obj.criteriaResults
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((x) => ({
            id: typeof x.id === 'string' ? x.id : '',
            met: Boolean(x.met),
            evidence: typeof x.evidence === 'string' ? x.evidence.slice(0, 200) : '',
          }))
          .filter((x) => x.id.length > 0)
      : [];

    const toStringList = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 240))
        : [];

    return {
      coverageScore: clampUnit(obj.coverageScore),
      constraintScore: clampUnit(obj.constraintScore),
      coherenceScore: clampUnit(obj.coherenceScore),
      criteriaResults,
      constraintViolations: toStringList(obj.constraintViolations),
      coherenceGaps: toStringList(obj.coherenceGaps),
      summary: typeof obj.summary === 'string' ? obj.summary.trim().slice(0, 500) : '',
    };
  } catch {
    return null;
  }
}

// ─── Gate Evaluation & Bounded Remediation Loop ──────────────────────────────

export interface GeometricCritiqueRequest {
  systemPrompt: string;
  userPrompt: string;
  responseSchema: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface RunGoalVerificationOptions {
  cwd: string;
  contract: GoalContract;
  config: GoalWorkflowConfig;
  assistantSummary: string;
  signal?: AbortSignal;
  /** Optional deterministic verify override (defaults to `runVerifyGate`). */
  verifyGate?: () => Promise<VerifyGateResult>;
  /** Optional evidence collector override (defaults to `collectWorkspaceEvidence`). */
  collectEvidence?: () => Promise<WorkspaceEvidence>;
  /** Optional read-only LLM critique callback using the caller's active provider/model. */
  callReasonerLlm?: (req: GeometricCritiqueRequest) => Promise<string>;
  /** Callback to run a remediation turn when verdict is `'revise'`. Returns updated assistant summary. */
  runAuthorTurn?: (remediationPrompt: string) => Promise<string>;
  /** Callback invoked whenever contract phase/verdict updates. */
  onUpdate?: (contract: GoalContract, verdict?: GeometricReasonerVerdict) => void;
}

export interface GoalVerificationLoopResult {
  contract: GoalContract;
  verdict: GeometricReasonerVerdict;
  roundsRun: number;
}

function buildCritiqueUserPrompt(
  contract: GoalContract,
  verifyGate: VerifyGateResult | null,
  evidence: WorkspaceEvidence,
  assistantSummary: string,
): string {
  const safeSummary = redactSecrets(assistantSummary.slice(0, MAX_ASSISTANT_SUMMARY_CHARS), { force: true });
  const parts: string[] = [
    formatPinnedGoalBlock(contract),
    '',
    '### Deterministic Verify Gate',
    verifyGate
      ? `passed=${verifyGate.passed}, skipped=${Boolean(verifyGate.skipped)}, command=${verifyGate.command || '(none)'}, exitCode=${verifyGate.exitCode}\n${redactSecrets(verifyGate.summary, { force: true }).slice(0, 1500)}`
      : 'Not executed.',
    '',
    '### Observed Workspace Diff',
    evidence.diffStat || '(no tracked diff)',
    evidence.diffExcerpt ? `\n\`\`\`diff\n${evidence.diffExcerpt}\n\`\`\`` : '',
    '',
    '### Assistant Final Summary',
    safeSummary || '(empty)',
  ];
  return parts.join('\n');
}

function buildRemediationPrompt(contract: GoalContract, verdict: GeometricReasonerVerdict): string {
  const lines: string[] = [
    `[Geometric Reasoner Gate — Round ${verdict.round}/${verdict.maxRounds}]`,
    `Verification did not pass (overall=${verdict.overallScore.toFixed(2)}, coverage=${verdict.coverageScore.toFixed(2)}, constraints=${verdict.constraintScore.toFixed(2)}, coherence=${verdict.coherenceScore.toFixed(2)}).`,
    'Resolve ONLY the specific gaps below before completing the goal:',
  ];
  if (verdict.verifyGatePassed === false) {
    lines.push(
      `- Failing check (\`${verdict.verifyGateCommand || 'verify'}\`): ${(verdict.verifyGateSummary || 'command failed').slice(0, 800)}`,
    );
  }
  for (const v of verdict.constraintViolations) {
    lines.push(`- Constraint violation: ${v}`);
  }
  for (const g of verdict.coherenceGaps) {
    lines.push(`- Coherence gap: ${g}`);
  }
  for (const u of verdict.unmetCriteria) {
    lines.push(`- Unmet criterion: ${u}`);
  }
  lines.push(
    `Goal objective remains: ${contract.objective}`,
    'Fix the gaps above, re-run verification checks, and provide an accurate summary grounded in observed tool output.',
  );
  return lines.join('\n');
}

export async function runGoalVerificationLoop(
  options: RunGoalVerificationOptions,
): Promise<GoalVerificationLoopResult> {
  const {
    cwd,
    config,
    signal,
    callReasonerLlm,
    runAuthorTurn,
    onUpdate,
  } = options;

  let contract: GoalContract = {
    ...options.contract,
    successCriteria: options.contract.successCriteria.map((c) => ({ ...c })),
    constraints: [...options.contract.constraints],
    nonGoals: [...options.contract.nonGoals],
    checklist: options.contract.checklist.map((s) => ({ ...s })),
  };

  let currentSummary = options.assistantSummary;
  const maxRetries = Math.max(0, Math.min(5, Math.floor(config.maxRemediationRetries)));
  const totalAttempts = config.gateStrictness === 'advisory' ? 1 : maxRetries + 1;

  let lastVerdict: GeometricReasonerVerdict = {
    status: 'pass',
    coverageScore: 1,
    constraintScore: 1,
    coherenceScore: 1,
    overallScore: 1,
    unmetCriteria: [],
    constraintViolations: [],
    coherenceGaps: [],
    summary: 'Verification skipped',
    round: 0,
    maxRounds: totalAttempts,
    evaluatedAt: Date.now(),
    usedLlmCritique: false,
  };

  let roundsRun = 0;

  for (let round = 1; round <= totalAttempts; round++) {
    if (signal?.aborted) break;
    roundsRun = round;

    contract = {
      ...contract,
      phase: 'verify',
      updatedAt: Date.now(),
    };
    onUpdate?.(contract);

    // 1. Deterministic verify gate (when enabled)
    let verifyGate: VerifyGateResult | null = null;
    if (config.deterministicVerifyFirst) {
      verifyGate = options.verifyGate
        ? await options.verifyGate()
        : await runVerifyGate({
            cwd,
            command: config.verifyCommand || undefined,
            signal,
          });
    }
    if (signal?.aborted) break;

    // 2. Collect workspace evidence (diff stat + redacted excerpt)
    const evidence = options.collectEvidence
      ? await options.collectEvidence()
      : await collectWorkspaceEvidence(cwd, signal);
    if (signal?.aborted) break;

    // 3. Deterministic 3-axis baseline (always runs; deterministic ground truth)
    const baseline = evaluateDeterministicBaseline(contract, verifyGate, evidence, currentSummary);

    // 4. Optional single-shot read-only LLM Geometric Critique
    let llmCritique: ParsedLlmCritique | null = null;
    if (callReasonerLlm && !signal?.aborted) {
      try {
        const raw = await callReasonerLlm({
          systemPrompt: GEOMETRIC_REASONER_SYSTEM_PROMPT,
          userPrompt: buildCritiqueUserPrompt(contract, verifyGate, evidence, currentSummary),
          responseSchema: GEOMETRIC_REASONER_SCHEMA,
          signal,
        });
        llmCritique = parseLlmCritique(raw);
      } catch {
        // Non-fatal: fall back cleanly to deterministic structural verification
        llmCritique = null;
      }
    }

    // Combine conservatively: deterministic failures (verifyGate fail, path constraint violation,
    // hallucinated pass) can NEVER be overridden upward by an optimistic LLM score.
    const coverageScore = llmCritique
      ? Number(Math.min(baseline.coverageScore, llmCritique.coverageScore).toFixed(3))
      : baseline.coverageScore;
    const constraintScore = llmCritique
      ? Number(Math.min(baseline.constraintScore, llmCritique.constraintScore).toFixed(3))
      : baseline.constraintScore;
    const coherenceScore = llmCritique
      ? Number(Math.min(baseline.coherenceScore, llmCritique.coherenceScore).toFixed(3))
      : baseline.coherenceScore;

    const overallScore = geometricMean3(coverageScore, constraintScore, coherenceScore);

    const constraintViolations = Array.from(
      new Set([
        ...baseline.constraintViolations,
        ...(llmCritique?.constraintViolations ?? []),
      ]),
    );
    const coherenceGaps = Array.from(
      new Set([
        ...baseline.coherenceGaps,
        ...(llmCritique?.coherenceGaps ?? []),
      ]),
    );

    const llmCriteriaById = new Map(
      (llmCritique?.criteriaResults ?? []).map((r) => [r.id.toUpperCase(), r]),
    );
    const unmetCriteria: string[] = [];
    const updatedCriteria = contract.successCriteria.map((c) => {
      const det = baseline.criteriaMetMap.get(c.id);
      const llm = llmCriteriaById.get(c.id.toUpperCase());
      const met = (det ? det.met : true) && (llm ? llm.met : true);
      const ev = llm?.evidence || det?.evidence || c.evidence;
      if (!met) unmetCriteria.push(`${c.id}: ${c.text}`);
      return { ...c, met, evidence: ev };
    });

    const verifyFailed = verifyGate !== null && !verifyGate.skipped && !verifyGate.passed;
    let passed = false;
    if (config.gateStrictness === 'strict') {
      passed =
        !verifyFailed &&
        constraintViolations.length === 0 &&
        coherenceGaps.length === 0 &&
        unmetCriteria.length === 0 &&
        overallScore >= 0.85;
    } else if (config.gateStrictness === 'balanced') {
      passed =
        !verifyFailed &&
        constraintViolations.length === 0 &&
        coherenceGaps.length === 0 &&
        overallScore >= 0.70;
    } else {
      // advisory
      passed = true;
    }

    const status: GeometricReasonerVerdict['status'] =
      config.gateStrictness === 'advisory'
        ? verifyFailed || constraintViolations.length > 0 || coherenceGaps.length > 0 || unmetCriteria.length > 0
          ? 'advisory_warn'
          : 'pass'
        : passed
          ? 'pass'
          : 'revise';

    const summary =
      llmCritique?.summary ||
      (status === 'pass'
        ? `Geometric Reasoner passed (overall=${overallScore.toFixed(2)}).`
        : `Geometric Reasoner found ${unmetCriteria.length} unmet criteria, ${constraintViolations.length} constraint violation(s), and ${coherenceGaps.length} coherence gap(s).`);

    lastVerdict = {
      status,
      coverageScore,
      constraintScore,
      coherenceScore,
      overallScore,
      verifyGatePassed: verifyGate ? (verifyGate.skipped ? true : verifyGate.passed) : undefined,
      verifyGateCommand: verifyGate?.command || undefined,
      verifyGateSummary: verifyGate?.summary || undefined,
      unmetCriteria,
      constraintViolations,
      coherenceGaps,
      summary,
      round,
      maxRounds: totalAttempts,
      evaluatedAt: Date.now(),
      usedLlmCritique: llmCritique !== null,
    };

    contract = {
      ...contract,
      successCriteria: updatedCriteria,
      phase: status === 'pass' || status === 'advisory_warn' ? 'completed' : 'verify',
      checklist: contract.checklist.map((item) =>
        status === 'pass' || status === 'advisory_warn'
          ? { ...item, status: 'done' as const }
          : item,
      ),
      lastVerdict,
      updatedAt: Date.now(),
    };
    onUpdate?.(contract, lastVerdict);

    if (status === 'pass' || status === 'advisory_warn') {
      break;
    }

    // Trigger bounded remediation turn if retries remain and caller provided runAuthorTurn
    if (round < totalAttempts && runAuthorTurn && !signal?.aborted) {
      contract = { ...contract, phase: 'execute', updatedAt: Date.now() };
      onUpdate?.(contract, lastVerdict);
      const remediationPrompt = buildRemediationPrompt(contract, lastVerdict);
      currentSummary = await runAuthorTurn(remediationPrompt);
    } else {
      break;
    }
  }

  return {
    contract,
    verdict: lastVerdict,
    roundsRun,
  };
}
