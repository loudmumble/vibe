import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GOAL_WORKFLOW_CONFIG,
  buildAutoEnrichmentBundle,
  formatPinnedGoalBlock,
  isGoalStrictAllowedTool,
  normalizeGoalWorkflowConfig,
  parseGoalCommand,
  stripPinnedGoalBlocks,
} from './goal-contract';
import {
  geometricMean3,
  runGoalVerificationLoop,
} from './geometric-reasoner';
import { SessionManager } from './session-manager';
import { ContextCompactor, isSyntheticHarnessMessage } from './compaction';
import { buildHarnessPromptContext } from './harness-middleware';
import type { ProviderRegistry } from './providers/registry';
import type { ModelManager } from './model-manager';

describe('Goal Workflow, Compaction Pinning & Geometric Reasoner Gate', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-goal-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE & NEGATIVE: parses /goal commands, sections, flags, status/clear, and rejects empty/non-goal inputs', () => {
    const parsed = parseGoalCommand(
      `/goal --icm Refactor session cache\nCriteria:\n- Add LRU eviction\n- Keep unit tests green\nConstraints:\n- Do not modify src/main/auth.ts\nNon-goals:\n- Rewriting UI theme`,
    );
    expect(parsed.matched).toBe(true);
    if (!parsed.matched || parsed.action !== 'start') return;
    expect(parsed.contract.icmKickoff).toBe(true);
    expect(parsed.contract.phase).toBe('kickoff');
    expect(parsed.contract.objective).toBe('Refactor session cache');
    expect(parsed.contract.successCriteria.map((c) => c.text)).toEqual([
      'Add LRU eviction',
      'Keep unit tests green',
    ]);
    expect(parsed.contract.constraints).toEqual(['Do not modify src/main/auth.ts']);
    expect(parsed.contract.nonGoals).toEqual(['Rewriting UI theme']);

    expect(parseGoalCommand('/goal clear')).toEqual({ matched: true, action: 'clear' });
    expect(parseGoalCommand('/goal status')).toEqual({ matched: true, action: 'status' });

    // Negative: empty or flag-only returns help, non-goal or filesystem path does not match
    const help = parseGoalCommand('/goal');
    expect(help.matched).toBe(true);
    expect(help.matched && help.action).toBe('help');

    const flagOnly = parseGoalCommand('/goal --icm');
    expect(flagOnly.matched).toBe(true);
    expect(flagOnly.matched && flagOnly.action).toBe('help');

    expect(parseGoalCommand('/goal/something/path')).toEqual({ matched: false });
    expect(parseGoalCommand('normal user prompt')).toEqual({ matched: false });
  });

  it('bounds pinned goal contract to <= 1800 UTF-8 bytes, force-redacts secrets, and strips prior copies cleanly', () => {
    const parsed = parseGoalCommand(
      `/goal Migrate billing API with key OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 and ${'x'.repeat(2500)}\nConstraints:\n- Never leak ghp_1234567890abcdef1234567890abcdef1234`,
    );
    expect(parsed.matched && parsed.action === 'start').toBe(true);
    if (!parsed.matched || parsed.action !== 'start') return;

    const block = formatPinnedGoalBlock(parsed.contract);
    expect(block.startsWith('<pinned_goal_contract>')).toBe(true);
    expect(block.endsWith('</pinned_goal_contract>')).toBe(true);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(1800);
    expect(block).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(block).not.toContain('ghp_1234567890abcdef1234567890abcdef1234');

    const doubled = `${block}\n\nSummary body here`;
    expect(stripPinnedGoalBlocks(doubled)).toBe('Summary body here');
  });

  it('persists GoalContract on SessionManager branch and pins it verbatim (without duplication) across deterministic compactions', async () => {
    const sessionDir = path.join(tmpDir, 'sessions');
    const sm = SessionManager.create(tmpDir, sessionDir);

    const parsed = parseGoalCommand('/goal Build zero-drift compaction\nCriteria:\n- Preserve contract verbatim');
    expect(parsed.matched && parsed.action === 'start').toBe(true);
    if (!parsed.matched || parsed.action !== 'start') return;

    sm.setGoalContract(parsed.contract);
    expect(sm.getGoalContract()?.id).toBe(parsed.contract.id);

    // Populate enough turns to trigger deterministic overflow compaction
    for (let i = 0; i < 8; i++) {
      sm.appendMessage({
        id: `u-${i}`,
        role: 'user',
        content: `Turn ${i}: ${'detail '.repeat(120)}`,
        timestamp: Date.now() + i,
      });
      sm.appendMessage({
        id: `a-${i}`,
        role: 'assistant',
        content: `Worked on step ${i}: ${'output '.repeat(120)}`,
        timestamp: Date.now() + i,
      });
    }

    const fakeRegistry = {
      getSettings: () => ({
        compactionMode: 'deterministic',
        goalWorkflowConfig: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, pinGoalInCompaction: true },
      }),
      getProvider: () => undefined,
    } as unknown as ProviderRegistry;
    const fakeModelManager = {
      getAssignment: () => null,
    } as unknown as ModelManager;

    const emitted: Array<{ type: string; summary?: string }> = [];
    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: fakeModelManager,
      providerRegistry: fakeRegistry,
      emit: (ev) => emitted.push(ev as { type: string; summary?: string }),
    });

    const first = await compactor.forceCompact('req-1', 1000, new AbortController().signal, 'build');
    expect(first.compacted).toBe(true);
    const firstSummary = emitted.find((e) => e.type === 'compaction')?.summary ?? '';
    expect(firstSummary).toContain('<pinned_goal_contract>');
    expect(firstSummary).toContain('Build zero-drift compaction');
    expect(firstSummary.match(/<pinned_goal_contract>/g)?.length).toBe(1);

    // Trigger a second compaction and verify the pinned contract is NEVER duplicated
    for (let i = 8; i < 14; i++) {
      sm.appendMessage({ id: `u-${i}`, role: 'user', content: `More work ${i} ${'a'.repeat(500)}`, timestamp: Date.now() + i });
      sm.appendMessage({ id: `a-${i}`, role: 'assistant', content: `Done ${i} ${'b'.repeat(500)}`, timestamp: Date.now() + i });
    }
    const second = await compactor.forceCompact('req-2', 1000, new AbortController().signal, 'build');
    expect(second.compacted).toBe(true);
    const compactions = emitted.filter((e) => e.type === 'compaction');
    const secondSummary = compactions[compactions.length - 1]?.summary ?? '';
    expect(secondSummary.match(/<pinned_goal_contract>/g)?.length).toBe(1);

    // Clearing the goal removes it from future compactions
    sm.setGoalContract(null);
    expect(sm.getGoalContract()).toBeNull();
  });

  it('builds bounded deterministic auto-enrichment and enforces strict tool filtering in buildHarnessPromptContext', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'demo-app', scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' } }),
    );
    const parsed = parseGoalCommand('/goal Tighten API validation');
    if (!parsed.matched || parsed.action !== 'start') throw new Error('expected start');

    const bundle = buildAutoEnrichmentBundle(tmpDir, parsed.contract, DEFAULT_GOAL_WORKFLOW_CONFIG);
    expect(bundle).not.toBeNull();
    expect(bundle).toContain('<goal_context_enrichment>');
    expect(bundle).toContain('demo-app');
    expect(Buffer.byteLength(bundle!, 'utf8')).toBeLessThanOrEqual(4096);

    // Disabled enrichment returns null
    expect(
      buildAutoEnrichmentBundle(tmpDir, parsed.contract, {
        ...DEFAULT_GOAL_WORKFLOW_CONFIG,
        autoEnrichContext: false,
      }),
    ).toBeNull();

    const sampleTools = [
      { id: 'read_file', description: 'Read file' },
      { id: 'edit_file', description: 'Edit file' },
      { id: 'bash', description: 'Unified bash runner' },
      { id: 'email_send', description: 'Send email' },
      { id: 'comfyui_generate_image', description: 'Generate image' },
    ];
    const strictCtx = buildHarnessPromptContext({
      cwd: tmpDir,
      sessionId: 'goal-strict-1',
      allTools: sampleTools,
      goalContract: parsed.contract,
      goalWorkflowConfig: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, strictDeterministicTools: true },
    });
    const allKeptIds = [...strictCtx.activeTools, ...strictCtx.deferredTools].map((t) => t.id);
    expect(allKeptIds).toEqual(['read_file', 'edit_file', 'bash']);
    expect(isGoalStrictAllowedTool('email_send')).toBe(false);
    expect(strictCtx.supplementaryBlocks.join('\n')).toContain('<pinned_goal_contract>');
    expect(strictCtx.supplementaryBlocks.join('\n')).toContain('<goal_execution_protocol>');
  });

  it('POSITIVE: Geometric Reasoner passes when verify gate passes, criteria are covered, and constraints hold', async () => {
    const parsed = parseGoalCommand(
      '/goal Add health endpoint\nCriteria:\n- Add health route handler\n- Typecheck and tests pass\nConstraints:\n- Do not modify src/main/auth.ts',
    );
    if (!parsed.matched || parsed.action !== 'start') throw new Error('expected start');

    const res = await runGoalVerificationLoop({
      cwd: tmpDir,
      contract: parsed.contract,
      config: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, gateStrictness: 'strict', maxRemediationRetries: 2 },
      assistantSummary: 'Added health route handler in src/routes/health.ts and ran typecheck and tests cleanly.',
      verifyGate: async () => ({
        passed: true,
        command: 'npm run typecheck',
        exitCode: 0,
        summary: '0 errors',
        durationMs: 120,
      }),
      collectEvidence: async () => ({
        changedFiles: ['src/routes/health.ts'],
        diffStat: 'src/routes/health.ts | 24 ++++++++++++++++++++++++',
        diffExcerpt: '+export function healthRoute() { return { ok: true }; }',
      }),
    });

    expect(res.verdict.status).toBe('pass');
    expect(res.verdict.overallScore).toBeGreaterThanOrEqual(0.85);
    expect(res.contract.phase).toBe('completed');
    expect(res.roundsRun).toBe(1);
    expect(geometricMean3(1, 1, 1)).toBe(1);
    expect(geometricMean3(1, 0, 1)).toBe(0);
  });

  it('NEGATIVE: catches hallucinated pass on failing verify gate, triggers remediation, and passes after real fix', async () => {
    const parsed = parseGoalCommand(
      '/goal Fix parser bug\nCriteria:\n- Fix parser edge case\n- Tests pass cleanly',
    );
    if (!parsed.matched || parsed.action !== 'start') throw new Error('expected start');

    let attempt = 0;
    const remediationPrompts: string[] = [];

    const res = await runGoalVerificationLoop({
      cwd: tmpDir,
      contract: parsed.contract,
      config: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, gateStrictness: 'balanced', maxRemediationRetries: 2 },
      assistantSummary: 'Fixed parser edge case. All tests passed with 0 errors!',
      verifyGate: async () => {
        attempt++;
        if (attempt === 1) {
          return {
            passed: false,
            command: 'npm test',
            exitCode: 1,
            summary: 'FAIL parser.test.ts: expected 2 to be 3',
            durationMs: 200,
          };
        }
        return {
          passed: true,
          command: 'npm test',
          exitCode: 0,
          summary: 'PASS parser.test.ts',
          durationMs: 150,
        };
      },
      collectEvidence: async () => ({
        changedFiles: ['src/parser.ts'],
        diffStat: 'src/parser.ts | 4 ++--',
        diffExcerpt: '+return count + 1;',
      }),
      runAuthorTurn: async (prompt) => {
        remediationPrompts.push(prompt);
        return 'Fixed off-by-one bug in parser.ts and re-ran npm test (PASS).';
      },
    });

    expect(remediationPrompts).toHaveLength(1);
    expect(isSyntheticHarnessMessage(remediationPrompts[0])).toBe(true);
    expect(remediationPrompts[0]).toContain('Coherence gap');
    expect(res.roundsRun).toBe(2);
    expect(res.verdict.status).toBe('pass');
    expect(res.contract.phase).toBe('completed');
  });

  it('NEGATIVE: blocks forbidden path violations even if an optimistic LLM critique claims 1.0, and handles malformed LLM JSON', async () => {
    const parsed = parseGoalCommand(
      '/goal Update UI labels\nCriteria:\n- Update labels\nConstraints:\n- Do not modify src/main/auth.ts',
    );
    if (!parsed.matched || parsed.action !== 'start') throw new Error('expected start');

    const res = await runGoalVerificationLoop({
      cwd: tmpDir,
      contract: parsed.contract,
      config: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, gateStrictness: 'balanced', maxRemediationRetries: 0 },
      assistantSummary: 'Updated labels and auth file.',
      verifyGate: async () => ({
        passed: true,
        command: 'npm run typecheck',
        exitCode: 0,
        summary: 'ok',
        durationMs: 50,
      }),
      collectEvidence: async () => ({
        changedFiles: ['src/main/auth.ts', 'src/renderer/labels.ts'],
        diffStat: 'src/main/auth.ts | 2 +-',
        diffExcerpt: '',
      }),
      callReasonerLlm: async () =>
        JSON.stringify({
          coverageScore: 1,
          constraintScore: 1,
          coherenceScore: 1,
          criteriaResults: [{ id: 'C1', met: true, evidence: 'looks great' }],
          constraintViolations: [],
          coherenceGaps: [],
          summary: 'Optimistic pass',
        }),
    });

    expect(res.verdict.status).toBe('revise');
    expect(res.verdict.constraintViolations.some((v) => v.includes('src/main/auth.ts'))).toBe(true);
    expect(res.verdict.constraintScore).toBeLessThan(0.6);

    // Malformed LLM output falls back cleanly to deterministic evaluation without throwing
    const advisory = await runGoalVerificationLoop({
      cwd: tmpDir,
      contract: parsed.contract,
      config: { ...DEFAULT_GOAL_WORKFLOW_CONFIG, gateStrictness: 'advisory', maxRemediationRetries: 3 },
      assistantSummary: 'Updated labels.',
      verifyGate: async () => ({
        passed: true,
        command: 'npm run typecheck',
        exitCode: 0,
        summary: 'ok',
        durationMs: 20,
      }),
      collectEvidence: async () => ({
        changedFiles: ['src/main/auth.ts'],
        diffStat: '',
        diffExcerpt: '',
      }),
      callReasonerLlm: async () => 'NOT VALID JSON {{{',
    });
    expect(advisory.roundsRun).toBe(1);
    expect(advisory.verdict.status).toBe('advisory_warn');
    expect(advisory.verdict.usedLlmCritique).toBe(false);
  });

  it('normalizes GoalWorkflowConfig bounds and invalid inputs safely', () => {
    const normalized = normalizeGoalWorkflowConfig({
      maxRemediationRetries: 99,
      gateStrictness: 'invalid' as unknown as 'strict',
      verifyCommand: 'npm test\nrm -rf /',
    });
    expect(normalized.maxRemediationRetries).toBe(5);
    expect(normalized.gateStrictness).toBe('balanced');
    expect(normalized.verifyCommand).not.toContain('\n');

    expect(normalizeGoalWorkflowConfig({ maxRemediationRetries: -4 }).maxRemediationRetries).toBe(0);
  });
});
