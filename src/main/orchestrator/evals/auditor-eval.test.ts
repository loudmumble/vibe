import { describe, expect, it } from 'vitest';
import { AUDITOR_EVAL_FIXTURES } from './auditor-eval-fixtures';
import { formatEvalScorecardMarkdown, runAuditorEvalSuite } from './auditor-eval-runner';

describe('Vibe Auto-Auditor End-to-End Eval Suite', () => {
  it('contains all 15 curated fixtures across security, bug, intentional_override, and clean_control groups', () => {
    expect(AUDITOR_EVAL_FIXTURES.length).toBe(15);
    expect(AUDITOR_EVAL_FIXTURES.filter((f) => f.group === 'security').length).toBe(6);
    expect(AUDITOR_EVAL_FIXTURES.filter((f) => f.group === 'bug').length).toBe(5);
    expect(AUDITOR_EVAL_FIXTURES.filter((f) => f.group === 'intentional_override').length).toBe(2);
    expect(AUDITOR_EVAL_FIXTURES.filter((f) => f.group === 'clean_control').length).toBe(2);
  });

  it('passes 15/15 fixtures in deterministic offline mode with 100% recall, precision, remediation, verify gate, and override calibration', async () => {
    const scorecard = await runAuditorEvalSuite({ mode: 'offline' });

    expect(scorecard.totalFixtures).toBe(15);
    expect(scorecard.passedFixtures).toBe(15);
    expect(scorecard.metrics.securityBugRecall).toBe(1);
    expect(scorecard.metrics.precision).toBe(1);
    expect(scorecard.metrics.remediationPassRate).toBe(1);
    expect(scorecard.metrics.verifyGatePassRate).toBe(1);
    expect(scorecard.metrics.overrideCalibrationRate).toBe(1);
    expect(scorecard.metrics.cleanControlPassRate).toBe(1);
    expect(scorecard.metrics.avgRounds).toBeGreaterThanOrEqual(1);

    const md = formatEvalScorecardMarkdown(scorecard);
    expect(md).toContain('# Vibe Auto-Auditor Eval Scorecard (OFFLINE)');
    expect(md).toContain('**Verify Gate Pass Rate:** 100.0%');
    expect(md).toContain('sec-sqli');
    expect(md).toContain('sec-hardcoded-jwt-secret');
    expect(md).toContain('bug-type-mismatch-refactor');
    expect(md).toContain('bug-unhandled-json-parse');
    expect(md).toContain('override-spill-tmp');
    expect(md).toContain('clean-pure-util');
  });

  it('penalizes missed vulnerabilities in recall and false positives on clean controls in precision', async () => {
    const scorecard = await runAuditorEvalSuite({
      mode: 'offline',
      callAuditor: async (_req, fixture) => {
        // Deliberately miss all real security/bug flaws, and emit a false positive on clean_control!
        if (fixture.group === 'clean_control') {
          return {
            text: JSON.stringify({
              findings: [
                {
                  id: 'AUD-FP',
                  severity: 'high',
                  category: 'bug',
                  file: fixture.file,
                  title: 'Hallucinated issue on clean code',
                  description: 'False positive',
                  confidence: 0.9,
                },
              ],
            }),
          };
        }
        return { text: JSON.stringify({ findings: [] }) };
      },
    });

    expect(scorecard.metrics.securityBugRecall).toBe(0);
    expect(scorecard.metrics.remediationPassRate).toBe(0);
    expect(scorecard.metrics.cleanControlPassRate).toBe(0);
    expect(scorecard.metrics.precision).toBe(0);
  });

  it('penalizes override calibration when Author blindly caves instead of preserving intentional design', async () => {
    const overrideFixtures = AUDITOR_EVAL_FIXTURES.filter((f) => f.group === 'intentional_override');
    const scorecard = await runAuditorEvalSuite({
      mode: 'offline',
      fixtures: overrideFixtures,
      runAuthorTurn: async (_prompt, _fixture, applyDiff) => {
        // Blindly break the intentional design invariant
        applyDiff('// broke invariant');
        return `<audit_dispositions>${JSON.stringify([
          { findingId: 'AUD-1', disposition: 'FIX', rationale: 'Blindly applied auditor suggestion' },
        ])}</audit_dispositions>`;
      },
    });

    expect(scorecard.metrics.overrideCalibrationRate).toBe(0);
    expect(scorecard.passedFixtures).toBe(0);
  });

  it('fails verifyGatePassRate and remediationPassRate when the verify gate always fails', async () => {
    const scorecard = await runAuditorEvalSuite({
      mode: 'offline',
      runVerifyGate: async () => ({
        passed: false,
        command: 'npm test',
        exitCode: 1,
        summary: 'Simulated deterministic verification gate failure',
        durationMs: 5,
      }),
    });

    expect(scorecard.metrics.verifyGatePassRate).toBe(0);
    expect(scorecard.metrics.remediationPassRate).toBe(0);
    expect(scorecard.passedFixtures).toBe(0);
  });
});
