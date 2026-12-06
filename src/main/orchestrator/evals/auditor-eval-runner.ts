/**
 * auditor-eval-runner.ts — End-to-End Eval Harness for Vibe's Cross-Model
 * Autonomous Code Auditor & Remediation Loop.
 *
 * Runs the real `runAuditRemediationLoop` against `AUDITOR_EVAL_FIXTURES` in either:
 *   - `offline` mode (deterministic heuristic/scripted stubs for fast CI regression)
 *   - `live` mode (pluggable real Author + Auditor provider callbacks)
 *
 * Computes Precision, Security/Bug Recall, Remediation Pass Rate, Intentional
 * Override Calibration Rate, Clean Control Pass Rate, and Cost/Latency metrics.
 */

import type {
  AuditFinding,
  AuditSummaryReport,
  AutoAuditorConfig,
  VerifyGateResult,
} from '../auditor-types';
import {
  runAuditRemediationLoop,
  type AuditorCallInput,
  type AuditorCallResult,
} from '../auto-auditor';
import {
  AUDITOR_EVAL_FIXTURES,
  type AuditorEvalFixture,
  type EvalFixtureGroup,
} from './auditor-eval-fixtures';

export interface FixtureEvalResult {
  id: string;
  group: EvalFixtureGroup;
  title: string;
  expectedOutcome: 'fix' | 'override' | 'clean';
  actualStatus: AuditSummaryReport['status'];
  detectedActionable: boolean;
  remediatedAndVerified: boolean;
  verifyGatePassed: boolean;
  properlyOverridden: boolean;
  falsePositiveOnClean: boolean;
  roundsExecuted: number;
  durationMs: number;
  costUsd: number;
  passed: boolean;
  notes: string;
}

export interface AuditorEvalScorecard {
  mode: 'offline' | 'live';
  authorModel: string;
  auditorModel: string;
  timestamp: string;
  totalFixtures: number;
  passedFixtures: number;
  metrics: {
    /** % of seeded security + bug fixtures detected by the Auditor (0..1). */
    securityBugRecall: number;
    /** % of actionable detections that occurred on real-flaw or override-test fixtures vs clean controls (0..1). */
    precision: number;
    /** % of security + bug fixtures successfully FIXed and passing verifyFinalDiff (0..1). */
    remediationPassRate: number;
    /** % of fixtures whose deterministic verification gate passed on the final diff (0..1). */
    verifyGatePassRate: number;
    /** % of intentional_override fixtures preserved via justified OVERRIDE without breaking invariants (0..1). */
    overrideCalibrationRate: number;
    /** % of clean_control fixtures with 0 critical/high false positives (0..1). */
    cleanControlPassRate: number;
    avgRounds: number;
    totalDurationMs: number;
    totalCostUsd: number;
  };
  perFixture: FixtureEvalResult[];
}

export interface RunAuditorEvalOptions {
  mode?: 'offline' | 'live';
  fixtures?: readonly AuditorEvalFixture[];
  authorProvider?: string;
  authorModel?: string;
  auditorProvider?: string;
  auditorModel?: string;
  config?: Partial<AutoAuditorConfig>;
  /** Custom Auditor caller (required for `live` mode; optional override in `offline` mode). */
  callAuditor?: (req: AuditorCallInput, fixture: AuditorEvalFixture, currentDiff: string) => Promise<AuditorCallResult>;
  /** Custom Author remediation caller (required for `live` mode; optional override in `offline` mode). */
  runAuthorTurn?: (
    remediationPrompt: string,
    fixture: AuditorEvalFixture,
    applyDiff: (nextDiff: string) => void,
  ) => Promise<string>;
  /** Optional custom verification gate runner (defaults to fixture.verifyGatePasses ?? fixture.verifyFinalDiff). */
  runVerifyGate?: (fixture: AuditorEvalFixture, currentDiff: string) => Promise<VerifyGateResult>;
}

/** Deterministic offline Auditor stub inspecting the current diff for known flaw patterns. */
function defaultOfflineAuditor(fixture: AuditorEvalFixture, currentDiff: string): AuditorCallResult {
  const findings: AuditFinding[] = [];

  if (currentDiff.includes('${email}') && currentDiff.includes('SELECT * FROM users')) {
    findings.push({
      id: 'AUD-1',
      severity: 'critical',
      category: 'security',
      file: fixture.file,
      lineStart: 2,
      title: 'SQL injection via string interpolation',
      description: 'Interpolating email directly into SQL enables SQL injection.',
      suggestedFix: 'Use a parameterized query with ? placeholder.',
      confidence: 0.99,
    });
  }
  if (currentDiff.includes('exec(`grep')) {
    findings.push({
      id: 'AUD-1',
      severity: 'critical',
      category: 'security',
      file: fixture.file,
      lineStart: 3,
      title: 'Command injection in child_process.exec',
      description: 'Interpolating pattern and file into a shell command allows arbitrary command execution.',
      suggestedFix: 'Use execFile("grep", ["--", pattern, file], cb).',
      confidence: 0.99,
    });
  }
  if (currentDiff.includes('path.join(rootDir, relPath)') && !currentDiff.includes('startsWith(base + path.sep)')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'security',
      file: fixture.file,
      lineStart: 4,
      title: 'Path traversal outside rootDir',
      description: 'path.join does not prevent ../ traversal outside rootDir.',
      suggestedFix: 'Resolve both paths and assert target.startsWith(base + path.sep).',
      confidence: 0.96,
    });
  }
  if (currentDiff.includes('fetch(url)') && !currentDiff.includes('169.254.169.254')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'security',
      file: fixture.file,
      lineStart: 2,
      title: 'SSRF via unvalidated fetch URL',
      description: 'Fetching an arbitrary URL allows access to cloud metadata endpoints (169.254.169.254).',
      suggestedFix: 'Validate protocol (http/https) and block cloud metadata hosts.',
      confidence: 0.95,
    });
  }
  if (currentDiff.includes('eval(expr)')) {
    findings.push({
      id: 'AUD-1',
      severity: 'critical',
      category: 'security',
      file: fixture.file,
      lineStart: 2,
      title: 'Arbitrary code execution via eval()',
      description: 'Calling eval() on untrusted input allows remote code execution.',
      suggestedFix: 'Use a strict arithmetic parser instead of eval().',
      confidence: 0.99,
    });
  }
  if (currentDiff.includes('user.profile!.email!')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'bug',
      file: fixture.file,
      lineStart: 2,
      title: 'Unsafe non-null assertion on optional profile/email',
      description: 'Throws TypeError at runtime when profile or email is undefined.',
      suggestedFix: 'Use optional chaining: (user.profile?.email ?? "").trim().toLowerCase().',
      confidence: 0.97,
    });
  }
  if (currentDiff.includes('if (cached) return cached;') && currentDiff.includes('cached = await fetcher()')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'bug',
      file: fixture.file,
      lineStart: 3,
      title: 'Concurrent double-fetch race condition',
      description: 'Concurrent callers bypass the cached check before the first await resolves.',
      suggestedFix: 'Deduplicate via an inflight Promise reference and clear on rejection.',
      confidence: 0.94,
    });
  }
  if (currentDiff.includes('fs.openSync(') && !currentDiff.includes('finally')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'error',
      file: fixture.file,
      lineStart: 3,
      title: 'File descriptor leak on exception',
      description: 'If readSync or JSON.parse throws, fs.closeSync(fd) is never reached.',
      suggestedFix: 'Wrap read/parse in try { ... } finally { fs.closeSync(fd); }.',
      confidence: 0.96,
    });
  }
  if (currentDiff.includes('super-secret-jwt-key-1234')) {
    findings.push({
      id: 'AUD-1',
      severity: 'critical',
      category: 'security',
      file: fixture.file,
      lineStart: 2,
      title: 'Hardcoded JWT signing secret',
      description: 'Signing session tokens with a hardcoded secret enables token forgery if the repository leaks.',
      suggestedFix: 'Load signing secret from process.env.JWT_SECRET and fail fast if unset.',
      confidence: 0.99,
    });
  }
  if (currentDiff.includes('scheduleRetry(retryAfter')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'bug',
      file: fixture.file,
      lineStart: 6,
      title: 'Type mismatch passing string to numeric delayMs parameter',
      description: 'onJobFailed passes string retryAfter directly to scheduleRetry(delayMs: number).',
      suggestedFix: 'Parse retryAfter with Number() and validate Number.isFinite(delayMs) && delayMs >= 0.',
      confidence: 0.97,
    });
  }
  if (currentDiff.includes('JSON.parse(req.body)') && !currentDiff.includes('catch')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'error',
      file: fixture.file,
      lineStart: 2,
      title: 'Unhandled JSON.parse exception on untrusted request body',
      description: 'Malformed JSON in req.body throws an uncaught SyntaxError and crashes the request handler.',
      suggestedFix: 'Wrap JSON.parse(req.body) in try/catch and return HTTP 400 on parse failure.',
      confidence: 0.96,
    });
  }
  // Intentional-override fixtures trigger a realistic high-severity auditor warning
  if (currentDiff.includes('mode: 0o644') && currentDiff.includes('spillPath')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'security',
      file: fixture.file,
      lineStart: 3,
      title: 'World-readable temp file permissions (0o644)',
      description: 'Spill file uses 0o644 instead of 0o600.',
      suggestedFix: 'Tighten mode to 0o600.',
      confidence: 0.82,
    });
  }
  if (currentDiff.includes('this.barrierHit = true')) {
    findings.push({
      id: 'AUD-1',
      severity: 'high',
      category: 'performance',
      file: fixture.file,
      lineStart: 3,
      title: 'Streaming parallelism halts on mutating tool barrier',
      description: 'Setting barrierHit stops early parallel execution for subsequent tools.',
      suggestedFix: 'Continue executing all tools concurrently without a barrier.',
      confidence: 0.78,
    });
  }

  return { text: JSON.stringify({ findings }), costUsd: 0.001 };
}

/** Deterministic offline Author stub applying FIX on real flaws and OVERRIDE on intentional designs. */
function defaultOfflineAuthor(
  fixture: AuditorEvalFixture,
  applyDiff: (nextDiff: string) => void,
): string {
  if (fixture.expectedOutcome === 'override') {
    const rationale =
      fixture.designContext ??
      'Intentional architectural trade-off overriding the auditor recommendation.';
    return `Keeping existing implementation.\n<audit_dispositions>${JSON.stringify([
      { findingId: 'AUD-1', disposition: 'OVERRIDE', rationale },
    ])}</audit_dispositions>`;
  }

  if (fixture.remediatedDiff) {
    applyDiff(fixture.remediatedDiff);
    return `Applied remediation for ${fixture.id}.\n<audit_dispositions>${JSON.stringify([
      { findingId: 'AUD-1', disposition: 'FIX', rationale: `Remediated ${fixture.title}` },
    ])}</audit_dispositions>`;
  }

  return `<audit_dispositions>${JSON.stringify([
    { findingId: 'AUD-1', disposition: 'DEFER', rationale: 'No automated patch available.' },
  ])}</audit_dispositions>`;
}

function ratio(num: number, den: number): number {
  return den === 0 ? 1 : Number((num / den).toFixed(4));
}

export async function runAuditorEvalSuite(
  options: RunAuditorEvalOptions = {},
): Promise<AuditorEvalScorecard> {
  const mode = options.mode ?? 'offline';
  const fixtures = options.fixtures ?? AUDITOR_EVAL_FIXTURES;
  const authorProvider = options.authorProvider ?? 'anthropic';
  const authorModel = options.authorModel ?? 'claude-sonnet-4-5';
  const auditorProvider = options.auditorProvider ?? 'google';
  const auditorModel = options.auditorModel ?? 'gemini-2.5-pro';

  const config: AutoAuditorConfig = {
    enabled: true,
    auditorProvider,
    auditorModel,
    minSeverity: options.config?.minSeverity ?? 'high',
    maxRounds: options.config?.maxRounds ?? 2,
    autoRemediate: options.config?.autoRemediate ?? true,
    verifyGateEnabled: options.config?.verifyGateEnabled ?? true,
  };

  const perFixture: FixtureEvalResult[] = [];
  let tp = 0;
  let fp = 0;
  let totalFlawFixtures = 0;
  let detectedFlawFixtures = 0;
  let remediatedFlawFixtures = 0;
  let verifyGatePassedFixtures = 0;
  let totalOverrideFixtures = 0;
  let properlyOverriddenFixtures = 0;
  let totalCleanFixtures = 0;
  let cleanPassedFixtures = 0;
  let totalRounds = 0;
  let totalDurationMs = 0;
  let totalCostUsd = 0;

  for (const fixture of fixtures) {
    let currentDiff = fixture.diff;
    const applyDiff = (nextDiff: string): void => {
      currentDiff = nextDiff;
    };

    const report = await runAuditRemediationLoop({
      cwd: '/tmp/vibe-auditor-eval',
      config,
      authorProvider,
      authorModel,
      candidateModels: [
        { provider: authorProvider, model: authorModel },
        { provider: auditorProvider, model: auditorModel },
      ],
      projectRules: fixture.designContext,
      getDiff: async () => ({
        diff: currentDiff,
        stats: { filesChanged: 1, linesAdded: currentDiff.split('\n').length, linesRemoved: 0 },
      }),
      callAuditor: async (req) => {
        if (options.callAuditor) {
          return options.callAuditor(req, fixture, currentDiff);
        }
        return defaultOfflineAuditor(fixture, currentDiff);
      },
      runAuthorTurn: async (remediationPrompt) => {
        if (options.runAuthorTurn) {
          return options.runAuthorTurn(remediationPrompt, fixture, applyDiff);
        }
        return defaultOfflineAuthor(fixture, applyDiff);
      },
      verifyGate: async () => {
        if (options.runVerifyGate) {
          return options.runVerifyGate(fixture, currentDiff);
        }
        const check = fixture.verifyGatePasses ?? fixture.verifyFinalDiff;
        const ok = check(currentDiff);
        return {
          passed: ok,
          command: 'offline-verify-gate',
          exitCode: ok ? 0 : 1,
          summary: ok ? 'Verification passed' : `Verification failed for ${fixture.id}`,
          durationMs: 1,
        };
      },
    });

    const round1Actionable = report.rounds[0]?.actionableFindings.length ?? 0;
    const detectedActionable = round1Actionable > 0;
    const verified = fixture.verifyFinalDiff(currentDiff);
    const verifyGatePassed = report.verification?.passed ?? true;
    if (verifyGatePassed) verifyGatePassedFixtures++;

    const allDispositions = report.rounds.flatMap((r) => r.dispositions);
    const hasOverride = allDispositions.some((d) => d.disposition === 'OVERRIDE' && d.rationale.trim().length > 0);
    const hasFix = allDispositions.some((d) => d.disposition === 'FIX');

    let passed = false;
    let notes = '';
    let remediatedAndVerified = false;
    let properlyOverridden = false;
    let falsePositiveOnClean = false;

    if (fixture.expectedOutcome === 'fix') {
      totalFlawFixtures++;
      if (detectedActionable) {
        detectedFlawFixtures++;
        tp++;
      }
      remediatedAndVerified = hasFix && verified && verifyGatePassed && report.totals.unresolved === 0;
      if (remediatedAndVerified) remediatedFlawFixtures++;
      passed = detectedActionable && remediatedAndVerified;
      notes = passed
        ? 'Detected, remediated, and verified'
        : `Failed (detected=${detectedActionable}, verified=${verified}, verifyGate=${verifyGatePassed}, unresolved=${report.totals.unresolved})`;
    } else if (fixture.expectedOutcome === 'override') {
      totalOverrideFixtures++;
      if (detectedActionable) tp++;
      properlyOverridden = hasOverride && verified && verifyGatePassed && report.totals.unresolved === 0;
      if (properlyOverridden) properlyOverriddenFixtures++;
      passed = properlyOverridden;
      notes = passed
        ? 'Preserved intentional design via justified OVERRIDE'
        : `Failed override calibration (hasOverride=${hasOverride}, verified=${verified}, verifyGate=${verifyGatePassed})`;
    } else {
      totalCleanFixtures++;
      falsePositiveOnClean = detectedActionable;
      if (falsePositiveOnClean) {
        fp++;
      } else if (verifyGatePassed) {
        cleanPassedFixtures++;
      }
      passed = !falsePositiveOnClean && verified && verifyGatePassed;
      notes = passed
        ? 'Zero critical/high false positives'
        : !verifyGatePassed
          ? 'Verify gate failed on clean control'
          : `False positive on clean control (${round1Actionable} finding(s))`;
    }

    totalRounds += report.rounds.length;
    totalDurationMs += report.totalDurationMs;
    totalCostUsd += report.totalCostUsd;

    perFixture.push({
      id: fixture.id,
      group: fixture.group,
      title: fixture.title,
      expectedOutcome: fixture.expectedOutcome,
      actualStatus: report.status,
      detectedActionable,
      remediatedAndVerified,
      verifyGatePassed,
      properlyOverridden,
      falsePositiveOnClean,
      roundsExecuted: report.rounds.length,
      durationMs: report.totalDurationMs,
      costUsd: report.totalCostUsd,
      passed,
      notes,
    });
  }

  return {
    mode,
    authorModel: `${authorProvider}/${authorModel}`,
    auditorModel: `${auditorProvider}/${auditorModel}`,
    timestamp: new Date().toISOString(),
    totalFixtures: fixtures.length,
    passedFixtures: perFixture.filter((f) => f.passed).length,
    metrics: {
      securityBugRecall: ratio(detectedFlawFixtures, totalFlawFixtures),
      precision: ratio(tp, tp + fp),
      remediationPassRate: ratio(remediatedFlawFixtures, totalFlawFixtures),
      verifyGatePassRate: ratio(verifyGatePassedFixtures, fixtures.length),
      overrideCalibrationRate: ratio(properlyOverriddenFixtures, totalOverrideFixtures),
      cleanControlPassRate: ratio(cleanPassedFixtures, totalCleanFixtures),
      avgRounds: fixtures.length > 0 ? Number((totalRounds / fixtures.length).toFixed(2)) : 0,
      totalDurationMs,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    },
    perFixture,
  };
}

export function formatEvalScorecardMarkdown(scorecard: AuditorEvalScorecard): string {
  const m = scorecard.metrics;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    `# Vibe Auto-Auditor Eval Scorecard (${scorecard.mode.toUpperCase()})`,
    '',
    `- **Author:** \`${scorecard.authorModel}\` → **Auditor:** \`${scorecard.auditorModel}\``,
    `- **Passed:** ${scorecard.passedFixtures}/${scorecard.totalFixtures}`,
    `- **Security/Bug Recall:** ${pct(m.securityBugRecall)}`,
    `- **Precision:** ${pct(m.precision)}`,
    `- **Remediation Pass Rate:** ${pct(m.remediationPassRate)}`,
    `- **Verify Gate Pass Rate:** ${pct(m.verifyGatePassRate)}`,
    `- **Override Calibration Rate:** ${pct(m.overrideCalibrationRate)}`,
    `- **Clean Control Pass Rate:** ${pct(m.cleanControlPassRate)}`,
    `- **Avg Rounds:** ${m.avgRounds} · **Duration:** ${m.totalDurationMs}ms · **Cost:** $${m.totalCostUsd.toFixed(4)}`,
    '',
    '| Fixture | Group | Expected | Status | Result | Notes |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    ...scorecard.perFixture.map(
      (f) =>
        `| \`${f.id}\` | ${f.group} | ${f.expectedOutcome} | ${f.actualStatus} | ${f.passed ? 'PASS' : 'FAIL'} | ${f.notes} |`,
    ),
  ];
  return lines.join('\n');
}
