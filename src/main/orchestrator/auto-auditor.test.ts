import { describe, it, expect, vi } from 'vitest';
import {
  AUDITOR_RESPONSE_SCHEMA,
  AUDITOR_SYSTEM_PROMPT,
  normalizeAutoAuditorConfig,
  resolveAuditorTargets,
  mergeParallelAuditFindings,
  selectDistinctAuditorModel,
  parseAuditFindings,
  filterActionableFindings,
  buildAuthorRemediationPrompt,
  parseAuthorDispositions,
  extractBranchOrPrDiff,
  formatAuditSarif,
  runAuditRemediationLoop,
  type AuditReport,
} from './auto-auditor';
import {
  DEFAULT_AUTO_AUDITOR_CONFIG,
  type AuditFinding,
  type AuditRoundReport,
  type VerifyGateResult,
} from './auditor-types';

describe('auto-auditor', () => {
  describe('normalizeAutoAuditorConfig', () => {
    it('returns defaults when omitted and clamps maxRounds to 1..5', () => {
      expect(normalizeAutoAuditorConfig()).toEqual(DEFAULT_AUTO_AUDITOR_CONFIG);
      expect(normalizeAutoAuditorConfig({ maxRounds: 0 }).maxRounds).toBe(1);
      expect(normalizeAutoAuditorConfig({ maxRounds: -3 }).maxRounds).toBe(1);
      expect(normalizeAutoAuditorConfig({ maxRounds: 12 }).maxRounds).toBe(5);
      expect(normalizeAutoAuditorConfig({ maxRounds: 3.4 }).maxRounds).toBe(3);
    });

    it('validates minSeverity and falls back to default on invalid values', () => {
      expect(normalizeAutoAuditorConfig({ minSeverity: 'critical' }).minSeverity).toBe('critical');
      expect(
        normalizeAutoAuditorConfig({ minSeverity: 'bogus' as unknown as 'high' }).minSeverity,
      ).toBe(DEFAULT_AUTO_AUDITOR_CONFIG.minSeverity);
    });
  });

  describe('selectDistinctAuditorModel', () => {
    const baseConfig = normalizeAutoAuditorConfig({ enabled: true });

    it('prefers a candidate with a different provider AND different model', () => {
      const selected = selectDistinctAuditorModel('anthropic', 'claude-sonnet-4-5', baseConfig, [
        { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        { provider: 'anthropic', model: 'claude-opus-4-5' },
        { provider: 'openai', model: 'gpt-5' },
      ]);

      expect(selected).toEqual({
        provider: 'openai',
        model: 'gpt-5',
        isDistinct: true,
      });
    });

    it('falls back to a different model on the same provider when no other provider exists', () => {
      const selected = selectDistinctAuditorModel('ollama', 'qwen3-coder:30b', baseConfig, [
        { provider: 'ollama', model: 'qwen3-coder:30b' },
        { provider: 'ollama', model: 'deepseek-r1:32b' },
      ]);

      expect(selected).toEqual({
        provider: 'ollama',
        model: 'deepseek-r1:32b',
        isDistinct: true,
      });
    });

    it('respects explicit auditorModel and auditorProvider overrides', () => {
      const explicitDistinct = selectDistinctAuditorModel(
        'anthropic',
        'claude-sonnet-4-5',
        normalizeAutoAuditorConfig({
          enabled: true,
          auditorProvider: 'google',
          auditorModel: 'gemini-2.5-pro',
        }),
        [{ provider: 'openai', model: 'gpt-5' }],
      );
      expect(explicitDistinct).toEqual({
        provider: 'google',
        model: 'gemini-2.5-pro',
        isDistinct: true,
      });

      const explicitSame = selectDistinctAuditorModel(
        'anthropic',
        'claude-sonnet-4-5',
        normalizeAutoAuditorConfig({
          enabled: true,
          auditorModel: 'claude-sonnet-4-5',
        }),
        [{ provider: 'openai', model: 'gpt-5' }],
      );
      expect(explicitSame).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        isDistinct: false,
      });
    });

    it('falls back gracefully to the author model when only 1 model exists', () => {
      const selected = selectDistinctAuditorModel('ollama', 'qwen3:8b', baseConfig, [
        { provider: 'ollama', model: 'qwen3:8b' },
      ]);

      expect(selected).toEqual({
        provider: 'ollama',
        model: 'qwen3:8b',
        isDistinct: false,
      });
    });
  });

  describe('parseAuditFindings', () => {
    it('parses raw JSON findings and normalizes defaults and confidence clamping', () => {
      const raw = JSON.stringify({
        findings: [
          {
            severity: 'CRITICAL',
            category: 'security',
            file: 'src/db.ts',
            lineStart: 42,
            title: 'SQL injection in user lookup',
            description: 'Interpolates unsanitized userId directly into SQL query.',
            suggestedFix: 'Use parameterized query placeholders.',
            confidence: 1.5,
          },
          {
            id: 'CUSTOM-9',
            severity: 'low',
            category: 'maintainability',
            file: 'src/util.ts',
            title: 'Dead branch',
            description: 'Unreachable else block.',
            confidence: -0.2,
          },
        ],
      });

      const findings = parseAuditFindings(raw);
      expect(findings).toHaveLength(2);
      expect(findings[0]).toMatchObject({
        id: 'AUD-1',
        severity: 'critical',
        category: 'security',
        file: 'src/db.ts',
        lineStart: 42,
        confidence: 1,
      });
      expect(findings[1]).toMatchObject({
        id: 'CUSTOM-9',
        severity: 'low',
        category: 'maintainability',
        confidence: 0,
      });
    });

    it('extracts findings from fenced ```json blocks and deduplicates by (file, lineStart, title)', () => {
      const fenced = [
        'Here is the audit output:',
        '```json',
        JSON.stringify({
          findings: [
            {
              id: 'AUD-1',
              severity: 'high',
              category: 'bug',
              file: 'src/auth.ts',
              lineStart: 10,
              title: 'Missing null check',
              description: 'session may be undefined.',
              confidence: 0.9,
            },
            {
              id: 'AUD-2',
              severity: 'high',
              category: 'bug',
              file: 'src/auth.ts',
              lineStart: 10,
              title: 'Missing null check',
              description: 'Duplicate entry.',
              confidence: 0.8,
            },
          ],
        }),
        '```',
      ].join('\n');

      const findings = parseAuditFindings(fenced);
      expect(findings).toHaveLength(1);
      expect(findings[0].id).toBe('AUD-1');
    });

    it('returns [] cleanly on malformed or empty text without throwing', () => {
      expect(parseAuditFindings('')).toEqual([]);
      expect(parseAuditFindings('not json at all { broken')).toEqual([]);
      expect(parseAuditFindings('{"findings": "not-an-array"}')).toEqual([]);
    });
  });

  describe('filterActionableFindings', () => {
    const sample: AuditFinding[] = [
      { id: 'AUD-1', severity: 'critical', category: 'security', file: 'a.ts', title: 'c', description: 'c', confidence: 0.9 },
      { id: 'AUD-2', severity: 'high', category: 'bug', file: 'b.ts', title: 'h', description: 'h', confidence: 0.8 },
      { id: 'AUD-3', severity: 'medium', category: 'logic', file: 'c.ts', title: 'm', description: 'm', confidence: 0.7 },
      { id: 'AUD-4', severity: 'low', category: 'maintainability', file: 'd.ts', title: 'l', description: 'l', confidence: 0.6 },
    ];

    it('filters findings at or above minSeverity', () => {
      expect(filterActionableFindings(sample, 'high').map((f) => f.id)).toEqual(['AUD-1', 'AUD-2']);
      expect(filterActionableFindings(sample, 'critical').map((f) => f.id)).toEqual(['AUD-1']);
      expect(filterActionableFindings(sample, 'low').map((f) => f.id)).toEqual([
        'AUD-1',
        'AUD-2',
        'AUD-3',
        'AUD-4',
      ]);
    });
  });

  describe('buildAuthorRemediationPrompt & parseAuthorDispositions', () => {
    const findings: AuditFinding[] = [
      {
        id: 'AUD-1',
        severity: 'critical',
        category: 'security',
        file: 'src/db.ts',
        lineStart: 14,
        title: 'SQL injection',
        description: 'Unsanitized string interpolation.',
        suggestedFix: 'Use prepared statements.',
        confidence: 0.95,
      },
      {
        id: 'AUD-2',
        severity: 'high',
        category: 'logic',
        file: 'src/cache.ts',
        lineStart: 30,
        title: 'Intentional write-through skip',
        description: 'Skips cache invalidation on read-only path.',
        confidence: 0.75,
      },
      {
        id: 'AUD-3',
        severity: 'high',
        category: 'performance',
        file: 'src/report.ts',
        title: 'Unbounded export size',
        description: 'Loads all rows in memory.',
        confidence: 0.8,
      },
    ];

    it('formats remediation prompt with finding details and disposition contract', () => {
      const prompt = buildAuthorRemediationPrompt(findings, 1, 2);
      expect(prompt).toContain('Round 1 of 2');
      expect(prompt).toContain('[AUD-1] (critical/security) src/db.ts:14 — SQL injection');
      expect(prompt).toContain('<audit_dispositions>');
      expect(prompt).toContain('FIX');
      expect(prompt).toContain('OVERRIDE');
      expect(prompt).toContain('DEFER');
    });

    it('parses FIX, OVERRIDE, DEFER dispositions and defaults omitted findings to DEFER', () => {
      const authorOutput = [
        'I fixed the SQL injection and kept the cache behavior intentionally.',
        '<audit_dispositions>',
        JSON.stringify([
          { findingId: 'AUD-1', disposition: 'FIX', rationale: 'Switched to parameterized query.' },
          {
            findingId: 'AUD-2',
            disposition: 'OVERRIDE',
            rationale: 'Read-only path never mutates cached records by design.',
          },
        ]),
        '</audit_dispositions>',
      ].join('\n');

      const parsed = parseAuthorDispositions(authorOutput, findings, 1);
      expect(parsed).toEqual([
        {
          findingId: 'AUD-1',
          disposition: 'FIX',
          rationale: 'Switched to parameterized query.',
          resolvedInRound: 1,
        },
        {
          findingId: 'AUD-2',
          disposition: 'OVERRIDE',
          rationale: 'Read-only path never mutates cached records by design.',
          resolvedInRound: 1,
        },
        {
          findingId: 'AUD-3',
          disposition: 'DEFER',
          rationale: 'Omitted from author disposition report; deferred for human review.',
          resolvedInRound: 1,
        },
      ]);
    });
  });

  describe('runAuditRemediationLoop', () => {
    it('fast-skips when working-tree diff is empty without calling auditor', async () => {
      const callAuditor = vi.fn();
      const runAuthorTurn = vi.fn();

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, minSeverity: 'high', autoRemediate: true },
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        candidateModels: [{ provider: 'openai', model: 'gpt-5' }],
        getDiff: async () => ({
          diff: '   \n',
          stats: { filesChanged: 0, linesAdded: 0, linesRemoved: 0 },
        }),
        callAuditor,
        runAuthorTurn,
      });

      expect(report.status).toBe('skipped');
      expect(report.reason).toContain('No working-tree changes');
      expect(callAuditor).not.toHaveBeenCalled();
      expect(runAuthorTurn).not.toHaveBeenCalled();
      expect(report.rounds).toHaveLength(0);
    });

    it('runs 2-round remediation + justified override loop and does not re-nag on overridden finding', async () => {
      const completedRounds: AuditRoundReport[] = [];

      const callAuditor = vi.fn(async ({ round, responseSchema, systemPrompt }) => {
        expect(responseSchema).toBe(AUDITOR_RESPONSE_SCHEMA);
        expect(systemPrompt).toBe(AUDITOR_SYSTEM_PROMPT);

        if (round === 1) {
          return {
            text: JSON.stringify({
              findings: [
                {
                  id: 'AUD-1',
                  severity: 'critical',
                  category: 'security',
                  file: 'src/db.ts',
                  lineStart: 22,
                  title: 'SQL injection in query builder',
                  description: 'Direct string interpolation of user input.',
                  suggestedFix: 'Use bound parameters.',
                  confidence: 0.98,
                },
                {
                  id: 'AUD-2',
                  severity: 'high',
                  category: 'logic',
                  file: 'src/flags.ts',
                  lineStart: 8,
                  title: 'Intentional permissive fallback for local mode',
                  description: 'Allows unauthenticated localhost access.',
                  confidence: 0.82,
                },
              ],
            }),
            costUsd: 0.01,
          };
        }

        // Round 2: SQLi is gone, auditor still mentions the overridden finding
        return {
          text: JSON.stringify({
            findings: [
              {
                id: 'AUD-1',
                severity: 'high',
                category: 'logic',
                file: 'src/flags.ts',
                lineStart: 8,
                title: 'Intentional permissive fallback for local mode',
                description: 'Allows unauthenticated localhost access.',
                confidence: 0.82,
              },
            ],
          }),
          costUsd: 0.01,
        };
      });

      const runAuthorTurn = vi.fn(async () => ({
        text: [
          'Fixed SQLi in src/db.ts; kept localhost fallback intentionally.',
          '<audit_dispositions>',
          JSON.stringify([
            {
              findingId: 'AUD-1',
              disposition: 'FIX',
              rationale: 'Parameterized the SQL query.',
            },
            {
              findingId: 'AUD-2',
              disposition: 'OVERRIDE',
              rationale: 'Localhost-only dev mode intentionally bypasses auth per product spec.',
            },
          ]),
          '</audit_dispositions>',
        ].join('\n'),
        costUsd: 0.02,
      }));

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, minSeverity: 'high', autoRemediate: true },
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        candidateModels: [{ provider: 'openai', model: 'gpt-5' }],
        getDiff: async () => ({
          diff: 'diff --git a/src/db.ts b/src/db.ts\n+const q = "SELECT 1";\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor,
        runAuthorTurn,
        onRoundComplete: (r) => {
          completedRounds.push(r);
        },
      });

      expect(report.status).toBe('remediated');
      expect(report.isDistinctModel).toBe(true);
      expect(report.auditorProvider).toBe('openai');
      expect(report.auditorModel).toBe('gpt-5');
      expect(report.rounds).toHaveLength(2);
      expect(completedRounds).toHaveLength(2);
      expect(callAuditor).toHaveBeenCalledTimes(2);
      expect(runAuthorTurn).toHaveBeenCalledTimes(1);
      expect(report.totals.fixed).toBeGreaterThanOrEqual(1);
      expect(report.totals.overridden).toBe(1);
      expect(report.totals.unresolved).toBe(0);
      expect(report.totalCostUsd).toBeCloseTo(0.04, 5);
    });

    it('terminates at maxRounds with unresolved count when findings persist', async () => {
      const callAuditor = vi.fn(async () =>
        JSON.stringify({
          findings: [
            {
              id: 'AUD-1',
              severity: 'high',
              category: 'bug',
              file: 'src/worker.ts',
              lineStart: 50,
              title: 'Unhandled promise rejection',
              description: 'Async job lacks catch handler.',
              confidence: 0.9,
            },
          ],
        }),
      );

      const runAuthorTurn = vi.fn(async () =>
        '<audit_dispositions>[{"findingId":"AUD-1","disposition":"FIX","rationale":"Attempted fix"}]</audit_dispositions>',
      );

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, minSeverity: 'high', autoRemediate: true },
        authorProvider: 'openai',
        authorModel: 'gpt-5',
        candidateModels: [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }],
        getDiff: async () => ({
          diff: 'diff --git a/src/worker.ts b/src/worker.ts\n+runAsync();\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor,
        runAuthorTurn,
      });

      expect(report.status).toBe('unresolved');
      expect(callAuditor).toHaveBeenCalledTimes(2);
      expect(runAuthorTurn).toHaveBeenCalledTimes(1);
      expect(report.totals.unresolved).toBe(1);
    });

    it('respects AbortSignal before start and mid-loop', async () => {
      const preAborted = new AbortController();
      preAborted.abort();
      const callAuditor = vi.fn();

      const skippedReport = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2 },
        authorProvider: 'openai',
        authorModel: 'gpt-5',
        signal: preAborted.signal,
        getDiff: async () => ({
          diff: 'diff --git a/a.ts b/a.ts\n+x\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor,
      });

      expect(skippedReport.status).toBe('skipped');
      expect(callAuditor).not.toHaveBeenCalled();

      // Abort during auditor call
      const midAbort = new AbortController();
      const midReport = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, autoRemediate: true },
        authorProvider: 'openai',
        authorModel: 'gpt-5',
        signal: midAbort.signal,
        getDiff: async () => ({
          diff: 'diff --git a/a.ts b/a.ts\n+x\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor: async () => {
          midAbort.abort();
          return JSON.stringify({
            findings: [
              {
                id: 'AUD-1',
                severity: 'high',
                category: 'bug',
                file: 'a.ts',
                title: 'Bug',
                description: 'Desc',
                confidence: 0.9,
              },
            ],
          });
        },
        runAuthorTurn: vi.fn(),
      });

      expect(midReport.status).toBe('unresolved');
      expect(midReport.reason).toContain('aborted');
    });

    it('preserves verifyGateEnabled and verifyCommand in normalizeAutoAuditorConfig', () => {
      expect(normalizeAutoAuditorConfig({ verifyGateEnabled: false }).verifyGateEnabled).toBe(false);
      expect(
        normalizeAutoAuditorConfig({ verifyCommand: '  npm run test:unit  ' }).verifyCommand,
      ).toBe('npm run test:unit');
      expect(normalizeAutoAuditorConfig({ verifyCommand: '   ' }).verifyCommand).toBeUndefined();
    });

    it('refuses remediated when post-fix verifyGate fails and injects pre-audit error context', async () => {
      const auditorPrompts: string[] = [];
      let verifyCall = 0;
      const verifyGate = vi.fn(async (): Promise<VerifyGateResult> => {
        verifyCall++;
        if (verifyCall === 1) {
          return {
            passed: false,
            command: 'npm run typecheck',
            exitCode: 2,
            summary: 'TS2322: Type string is not assignable to number',
            durationMs: 42,
          };
        }
        return {
          passed: false,
          command: 'npm run typecheck',
          exitCode: 2,
          summary: 'TS2345: Argument of type null is not assignable',
          durationMs: 38,
        };
      });

      const callAuditor = vi.fn(async ({ round, userPrompt }) => {
        auditorPrompts.push(userPrompt);
        if (round === 1) {
          return JSON.stringify({
            findings: [
              {
                id: 'AUD-1',
                severity: 'high',
                category: 'bug',
                file: 'src/math.ts',
                lineStart: 12,
                title: 'Type mismatch in sum()',
                description: 'Returns string instead of number.',
                confidence: 0.95,
              },
            ],
          });
        }
        // Round 2: Auditor thinks diff is clean, but verification gate is still failing!
        return JSON.stringify({ findings: [] });
      });

      const runAuthorTurn = vi.fn(async () =>
        '<audit_dispositions>[{"findingId":"AUD-1","disposition":"FIX","rationale":"Adjusted return type"}]</audit_dispositions>',
      );

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, minSeverity: 'high', autoRemediate: true },
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        candidateModels: [{ provider: 'openai', model: 'gpt-5' }],
        getDiff: async () => ({
          diff: 'diff --git a/src/math.ts b/src/math.ts\n+export const sum = () => "1";\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        verifyGate,
        diffTarget: { mode: 'branch', baseRef: 'main' },
        callAuditor,
        runAuthorTurn,
      });

      expect(verifyGate).toHaveBeenCalledTimes(2);
      expect(auditorPrompts[0]).toContain('Deterministic Verification Gate FAILED');
      expect(auditorPrompts[0]).toContain('TS2322: Type string is not assignable to number');
      expect(report.status).toBe('unresolved');
      expect(report.reason).toContain('Verification gate failed');
      expect(report.verification?.passed).toBe(false);
      expect(report.verification?.summary).toContain('TS2345');
      expect(report.rounds[0].verification?.passed).toBe(false);
      expect(report.diffTarget).toEqual({ mode: 'branch', baseRef: 'main' });
    });

    it('returns remediated when post-fix verifyGate passes', async () => {
      let verifyCall = 0;
      const verifyGate = vi.fn(async (): Promise<VerifyGateResult> => {
        verifyCall++;
        if (verifyCall === 1) {
          return {
            passed: false,
            command: 'npx tsc --noEmit',
            exitCode: 1,
            summary: 'TS2322: Broken type',
            durationMs: 30,
          };
        }
        return {
          passed: true,
          command: 'npx tsc --noEmit',
          exitCode: 0,
          summary: '',
          durationMs: 25,
        };
      });

      const callAuditor = vi.fn(async ({ round }) => {
        if (round === 1) {
          return JSON.stringify({
            findings: [
              {
                id: 'AUD-1',
                severity: 'high',
                category: 'bug',
                file: 'src/math.ts',
                lineStart: 4,
                title: 'Broken type',
                description: 'Mismatched return type.',
                confidence: 0.95,
              },
            ],
          });
        }
        return JSON.stringify({ findings: [] });
      });

      const runAuthorTurn = vi.fn(async () =>
        '<audit_dispositions>[{"findingId":"AUD-1","disposition":"FIX","rationale":"Fixed return type"}]</audit_dispositions>',
      );

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: { enabled: true, maxRounds: 2, minSeverity: 'high', autoRemediate: true },
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        candidateModels: [{ provider: 'openai', model: 'gpt-5' }],
        getDiff: async () => ({
          diff: 'diff --git a/src/math.ts b/src/math.ts\n+export const n: number = 1;\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        verifyGate,
        callAuditor,
        runAuthorTurn,
      });

      expect(verifyGate).toHaveBeenCalledTimes(2);
      expect(report.status).toBe('remediated');
      expect(report.verification?.passed).toBe(true);
      expect(report.rounds[0].verification?.passed).toBe(true);
    });

    it('runs multiple configured auditor endpoints concurrently and merges overlapping findings with consensus', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      let releaseFirst!: () => void;
      const firstBarrier = new Promise<void>((r) => { releaseFirst = r; });

      const callAuditor = vi.fn(async (req: { provider: string; model: string }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (inFlight === 2) {
          releaseFirst();
        } else {
          await firstBarrier;
        }
        inFlight--;

        if (req.model === 'ep:rig-b::qwen3') {
          return JSON.stringify({
            findings: [
              {
                id: 'A1',
                severity: 'high',
                category: 'security',
                file: 'src/auth.ts',
                lineStart: 42,
                title: 'SQL injection in login query',
                description: 'Unparameterized user input interpolated directly into SQL.',
                confidence: 0.85,
              },
              {
                id: 'A2',
                severity: 'medium',
                category: 'bug',
                file: 'src/cache.ts',
                lineStart: 10,
                title: 'Unbounded cache map',
                description: 'Map grows without eviction.',
                confidence: 0.8,
              },
            ],
          });
        }
        return JSON.stringify({
          findings: [
            {
              id: 'B1',
              severity: 'critical',
              category: 'security',
              file: 'src/auth.ts',
              lineStart: 43,
              title: 'SQL injection in query builder',
              description: 'User input concatenated directly into SQL query string without parameterization.',
              suggestedFix: 'Use prepared statement parameters.',
              confidence: 0.96,
            },
          ],
        });
      });

      const report = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: {
          enabled: true,
          maxRounds: 1,
          minSeverity: 'high',
          autoRemediate: false,
          auditors: [
            { id: 'slot-1', provider: 'local_endpoint', model: 'ep:rig-b::qwen3', label: 'Rig B (Qwen3)', enabled: true },
            { id: 'slot-2', provider: 'local_endpoint', model: 'ep:rig-c::deepseek', label: 'Rig C (DeepSeek)', enabled: true },
            { id: 'slot-disabled', provider: 'ollama', model: 'ignored:7b', enabled: false },
          ],
        },
        authorProvider: 'llamacpp',
        authorModel: 'local-author',
        getDiff: async () => ({
          diff: 'diff --git a/src/auth.ts b/src/auth.ts\n+const sql = `SELECT * FROM u WHERE id=${id}`;\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor,
      });

      expect(callAuditor).toHaveBeenCalledTimes(2);
      expect(maxInFlight).toBe(2); // Proves true concurrent execution
      expect(report.rounds).toHaveLength(1);
      expect(report.rounds[0].auditorRuns).toHaveLength(2);
      // Overlapping finding at line 42 & 43 merged into 1 critical finding reported by both models
      expect(report.rounds[0].findings).toHaveLength(2);
      const mergedSql = report.rounds[0].findings[0];
      expect(mergedSql.severity).toBe('critical');
      expect(mergedSql.confidence).toBe(0.96);
      expect(mergedSql.reportedBy).toEqual(['Rig B (Qwen3)', 'Rig C (DeepSeek)']);
      expect(mergedSql.suggestedFix).toBe('Use prepared statement parameters.');
    });

    it('succeeds with partial results when one parallel auditor endpoint fails, and errors if all fail', async () => {
      const partialReport = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: {
          enabled: true,
          maxRounds: 1,
          minSeverity: 'high',
          autoRemediate: false,
          auditors: [
            { id: 'ok', provider: 'local_endpoint', model: 'ep:rig-b::qwen3', label: 'Rig B', enabled: true },
            { id: 'down', provider: 'local_endpoint', model: 'ep:rig-c::offline', label: 'Rig C', enabled: true },
          ],
        },
        authorProvider: 'llamacpp',
        authorModel: 'local-author',
        getDiff: async () => ({
          diff: 'diff --git a/a.ts b/a.ts\n+export const ok = true;\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor: async (req) => {
          if (req.model === 'ep:rig-c::offline') throw new Error('ECONNREFUSED');
          return JSON.stringify({ findings: [] });
        },
      });

      expect(partialReport.status).toBe('clean');
      expect(partialReport.rounds[0].auditorRuns?.find((r) => r.label === 'Rig C')?.error).toContain('ECONNREFUSED');

      const allFailReport = await runAuditRemediationLoop({
        cwd: '/tmp/fake-repo',
        config: {
          enabled: true,
          maxRounds: 1,
          minSeverity: 'high',
          autoRemediate: false,
          auditors: [
            { id: 'down-1', provider: 'local_endpoint', model: 'ep:a::m1', label: 'Rig A', enabled: true },
            { id: 'down-2', provider: 'local_endpoint', model: 'ep:b::m2', label: 'Rig B', enabled: true },
          ],
        },
        authorProvider: 'llamacpp',
        authorModel: 'local-author',
        getDiff: async () => ({
          diff: 'diff --git a/a.ts b/a.ts\n+export const ok = true;\n',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        callAuditor: async () => {
          throw new Error('offline');
        },
      });

      expect(allFailReport.status).toBe('error');
      expect(allFailReport.reason).toContain('Rig A');
      expect(allFailReport.reason).toContain('Rig B');
    });

    it('falls back to single distinct model when auditors list has no enabled entries and deduplicates helpers', () => {
      const fallback = resolveAuditorTargets(
        'llamacpp',
        'author-model',
        normalizeAutoAuditorConfig({ auditors: [{ id: 'x', provider: 'ollama', model: 'm', enabled: false }] }),
        [{ provider: 'local_endpoint', model: 'ep:rig-b::reviewer' }],
      );
      expect(fallback).toHaveLength(1);
      expect(fallback[0]).toMatchObject({
        provider: 'local_endpoint',
        model: 'ep:rig-b::reviewer',
        isDistinct: true,
      });

      const merged = mergeParallelAuditFindings([
        {
          label: 'M1',
          findings: [
            { id: '1', severity: 'medium', category: 'bug', file: 'f.ts', lineStart: 10, title: 'Null ref', description: 'short', confidence: 0.7 },
          ],
        },
        {
          label: 'M2',
          findings: [
            { id: '2', severity: 'high', category: 'bug', file: 'f.ts', lineStart: 12, title: 'Possible null deref', description: 'much longer detailed explanation', confidence: 0.9 },
          ],
        },
      ]);
      expect(merged).toHaveLength(1);
      expect(merged[0]).toMatchObject({
        id: 'AUD-1',
        severity: 'high',
        confidence: 0.9,
        description: 'much longer detailed explanation',
        reportedBy: ['M1', 'M2'],
      });
    });
  });

  describe('extractBranchOrPrDiff', () => {
    it('rejects invalid git refs such as option injection or shell metacharacters', async () => {
      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { baseRef: '--exec=touch /tmp/pwned' }),
      ).rejects.toThrow(/Invalid git base ref/i);

      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { baseRef: 'main; rm -rf /' }),
      ).rejects.toThrow(/Invalid git base ref/i);

      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { baseRef: '   ' }),
      ).rejects.toThrow(/Invalid git base ref/i);
    });

    it('rejects invalid PR numbers such as -1, 0, NaN, and non-integers', async () => {
      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { prNumber: -1 }),
      ).rejects.toThrow(/Invalid PR number/i);

      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { prNumber: 0 }),
      ).rejects.toThrow(/Invalid PR number/i);

      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { prNumber: Number.NaN }),
      ).rejects.toThrow(/Invalid PR number/i);

      await expect(
        extractBranchOrPrDiff('/tmp/fake-repo', { prNumber: 1.5 }),
      ).rejects.toThrow(/Invalid PR number/i);
    });
  });

  describe('formatAuditSarif', () => {
    it('produces valid SARIF 2.1.0 JSON with expected severity levels, ruleIds, and file/line locations', () => {
      const report: AuditReport = {
        status: 'unresolved',
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        auditorProvider: 'openai',
        auditorModel: 'gpt-5',
        isDistinctModel: true,
        rounds: [
          {
            round: 1,
            auditorProvider: 'openai',
            auditorModel: 'gpt-5',
            authorProvider: 'anthropic',
            authorModel: 'claude-sonnet-4-5',
            isDistinctModel: true,
            diffStats: { filesChanged: 2, linesAdded: 25, linesRemoved: 4 },
            findings: [
              {
                id: 'AUD-1',
                severity: 'critical',
                category: 'security',
                file: 'src/auth/login.ts',
                lineStart: 42,
                lineEnd: 48,
                title: 'SQL injection in login query',
                description: 'User input is concatenated directly into SQL query.',
                suggestedFix: 'Use parameterized query bindings.',
                confidence: 0.98,
              },
              {
                id: 'AUD-2',
                severity: 'high',
                category: 'bug',
                file: 'src/api/handler.ts',
                lineStart: 15,
                title: 'Unhandled promise rejection',
                description: 'Async call is not awaited.',
                confidence: 0.9,
              },
              {
                id: 'AUD-3',
                severity: 'medium',
                category: 'performance',
                file: 'src/utils/sort.ts',
                lineStart: 88,
                title: 'Quadratic loop over items',
                description: 'Nested linear scan inside loop.',
                confidence: 0.8,
              },
              {
                id: 'AUD-4',
                severity: 'low',
                category: 'maintainability',
                file: 'src/utils/format.ts',
                title: 'Dead helper branch',
                description: 'Dead helper branch',
                confidence: 0.7,
              },
            ],
            actionableFindings: [],
            dispositions: [],
            durationMs: 1200,
            costUsd: 0.01,
          },
        ],
        totals: { findings: 4, fixed: 0, overridden: 0, deferred: 0, unresolved: 4 },
        totalDurationMs: 1200,
        totalCostUsd: 0.01,
      };

      const sarifJson = formatAuditSarif(report);
      const parsed = JSON.parse(sarifJson);

      expect(parsed.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
      expect(parsed.version).toBe('2.1.0');
      expect(Array.isArray(parsed.runs)).toBe(true);
      expect(parsed.runs).toHaveLength(1);

      const run = parsed.runs[0];
      expect(run.tool.driver.name).toBe('Vibe Autonomous Code Auditor');
      expect(run.tool.driver.version).toBe('1.3.0');
      expect(run.tool.driver.rules.map((r: { id: string }) => r.id)).toEqual([
        'vibe-audit/security',
        'vibe-audit/bug',
        'vibe-audit/performance',
        'vibe-audit/maintainability',
      ]);

      expect(run.results).toHaveLength(4);

      expect(run.results[0]).toMatchObject({
        ruleId: 'vibe-audit/security',
        level: 'error',
        message: {
          text: 'SQL injection in login query: User input is concatenated directly into SQL query.',
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/auth/login.ts' },
              region: { startLine: 42, endLine: 48 },
            },
          },
        ],
      });

      expect(run.results[1]).toMatchObject({
        ruleId: 'vibe-audit/bug',
        level: 'error',
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/api/handler.ts' },
              region: { startLine: 15 },
            },
          },
        ],
      });

      expect(run.results[2]).toMatchObject({
        ruleId: 'vibe-audit/performance',
        level: 'warning',
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/utils/sort.ts' },
              region: { startLine: 88 },
            },
          },
        ],
      });

      expect(run.results[3]).toMatchObject({
        ruleId: 'vibe-audit/maintainability',
        level: 'note',
        message: { text: 'Dead helper branch' },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: 'src/utils/format.ts' },
            },
          },
        ],
      });
      expect(run.results[3].locations[0].physicalLocation.region).toBeUndefined();
    });

    it('handles empty reports cleanly with empty rules and results arrays', () => {
      const emptyReport: AuditReport = {
        status: 'clean',
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        auditorProvider: 'openai',
        auditorModel: 'gpt-5',
        isDistinctModel: true,
        rounds: [],
        totals: { findings: 0, fixed: 0, overridden: 0, deferred: 0, unresolved: 0 },
        totalDurationMs: 100,
        totalCostUsd: 0,
      };

      const parsed = JSON.parse(formatAuditSarif(emptyReport));
      expect(parsed.version).toBe('2.1.0');
      expect(parsed.runs[0].tool.driver.rules).toEqual([]);
      expect(parsed.runs[0].results).toEqual([]);
    });
  });
});

