import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildFreshReviewPrompts,
  collectFreshReviewDiff,
  parseFreshReviewResponse,
  resolveFreshReviewerModel,
  runFreshReview,
} from './fresh-review-runner';
import {
  beginLandAuthorization,
  endLandAuthorization,
  isProtectedLandBranch,
  landSideBranchPrTool,
  writeHandoffDocTool,
} from './tools/workflow-tools';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { expandSlashCommand } from './slash-expander';
import type { ProviderRegistry } from './providers/registry';

function createMockProviderRegistry(settingsOverride: Record<string, unknown> = {}): ProviderRegistry {
  const settings = {
    defaultProvider: 'ollama',
    defaultModel: 'qwen3-coder:32b',
    autoAuditorConfig: {},
    ...settingsOverride,
  };
  return {
    getSettings: () => settings,
    getProvider: (id: string) => (id === 'openai' || id === 'ollama' || id === 'anthropic' ? ({ id } as unknown) : undefined),
  } as unknown as ProviderRegistry;
}

describe('Bundled skills (icm-architect + AgentsInTheCloud)', () => {
  it('loads all bundled skills cleanly including vplan aliases and disableModelInvocation flags', () => {
    const sr = new SkillRegistry();
    sr.loadBuiltins();

    const expected = [
      'icm-architect',
      'grilling',
      'grill-with-docs',
      'domain-modeling',
      'vplan',
      'codebase-design',
      'improve-codebase-architecture',
      'show-me',
      'wait-what',
      'handoff',
      'feedback-triage',
      'upstream-pr',
    ];
    for (const name of expected) {
      expect(sr.get(name), `Expected bundled skill "${name}" to load`).toBeDefined();
    }

    expect(sr.getByNameOrAlias('vibeplan')?.name).toBe('vplan');
    expect(sr.getByNameOrAlias('vibe-plan')?.name).toBe('vplan');
    expect(sr.getByNameOrAlias('icm')?.name).toBe('icm-architect');
    expect(sr.get('wait-what')?.disableModelInvocation).toBe(true);
    expect(sr.get('handoff')?.disableModelInvocation).toBe(true);
    expect(sr.get('icm-architect')?.resources).toContain('references/core.md');
    expect(sr.get('domain-modeling')?.resources).toContain('ADR-FORMAT.md');
    expect(sr.get('feedback-triage')?.resources).toContain('render.mjs');

    // User-only skills are excluded from model auto-invocation XML, but still expand on explicit slash command
    const xml = sr.formatForPrompt();
    expect(xml).not.toContain('<name>wait-what</name>');
    expect(xml).not.toContain('<name>handoff</name>');
    expect(xml).toContain('<name>vplan</name>');

    const pt = new PromptTemplateRegistry();
    pt.loadSpecKitTemplates();
    pt.loadIcmTemplates();
    pt.loadWorkflowTemplates();

    expect(expandSlashCommand('/wait-what', pt, sr).matched).toBe(true);
    expect(expandSlashCommand('/vibe-plan build auth', pt, sr).name).toBe('vplan');
    expect(expandSlashCommand('/review', pt, sr).name).toBe('review');
    expect(expandSlashCommand('/land', pt, sr).name).toBe('land');
  });
});

describe('Fresh-Agent Review Engine', () => {
  let tmpRepo: string;

  beforeEach(() => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-fresh-review-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.email', 'test@vibe.local'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.name', 'Vibe Test'], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, 'app.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpRepo });
  });

  afterEach(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  it('prefers Auto-Auditor reviewer model when configured and falls back to default model', () => {
    const withAuditor = createMockProviderRegistry({
      autoAuditorConfig: { auditorProvider: 'anthropic', auditorModel: 'claude-sonnet-4-5' },
    });
    expect(resolveFreshReviewerModel(withAuditor)).toEqual({
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
    });

    const withoutAuditor = createMockProviderRegistry();
    expect(resolveFreshReviewerModel(withoutAuditor)).toEqual({
      providerId: 'ollama',
      model: 'qwen3-coder:32b',
    });
  });

  it('redacts secrets in git diff before sending to reviewer and parses structured response', async () => {
    const fakeKey = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    fs.writeFileSync(path.join(tmpRepo, 'app.ts'), `export const apiKey = "${fakeKey}";\n`);

    const collected = await collectFreshReviewDiff(tmpRepo);
    expect(collected.redacted).toBe(true);
    expect(collected.diff).not.toContain(fakeKey);

    const pr = createMockProviderRegistry({
      autoAuditorConfig: { auditorProvider: 'openai', auditorModel: 'gpt-5' },
    });

    const result = await runFreshReview(
      {
        cwd: tmpRepo,
        pushbacks: ['minor style nit: intentional'],
        fixes: [{ commit: 'abc1234', finding: 'Fixed null deref' }],
      },
      {
        providerRegistry: pr,
        callReviewer: async (req) => {
          expect(req.providerId).toBe('openai');
          expect(req.model).toBe('gpt-5');
          expect(req.userPrompt).not.toContain(fakeKey);
          expect(req.userPrompt).toContain('minor style nit: intentional');
          expect(req.userPrompt).toContain('abc1234: Fixed null deref');
          return '```json\n' + JSON.stringify({
            blocker: [
              {
                title: 'Hardcoded secret in source',
                file: 'app.ts',
                line: 1,
                detail: 'API key committed directly',
                suggestion: 'Load from environment',
                repro: { kind: 'steps', detail: 'Inspect app.ts line 1', hit: true },
              },
            ],
            major: [],
            minor: [],
            serializedState: null,
            upgradeRisk: null,
            fixChecks: [{ commit: 'abc1234', verdict: 'resolved', reproStillHits: false, note: 'Verified' }],
          }) + '\n```';
        },
      },
    );

    expect(result.reviewerProvider).toBe('openai');
    expect(result.report.blocker).toHaveLength(1);
    expect(result.report.blocker[0]?.repro?.hit).toBe(true);
    expect(result.report.fixChecks[0]?.verdict).toBe('resolved');
  });

  it('builds prompts and parses minimal valid review responses', () => {
    const { systemPrompt, userPrompt } = buildFreshReviewPrompts('main...HEAD', 'diff --git a/a b/a', [], []);
    expect(systemPrompt).toContain('zero prior implementer bias');
    expect(userPrompt).toContain('Leave `fixChecks` as an empty array');
    const parsed = parseFreshReviewResponse('{"blocker":[],"major":[],"minor":[],"serializedState":null,"upgradeRisk":"Schema v2 migration","fixChecks":[]}');
    expect(parsed.upgradeRisk).toBe('Schema v2 migration');
  });
});

describe('workflow-tools security: write_handoff_doc & land_side_branch_pr', () => {
  let tmpRepo: string;

  beforeEach(() => {
    tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-land-test-'));
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.email', 'test@vibe.local'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.name', 'Vibe Test'], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# test\n');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpRepo });
  });

  afterEach(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  it('write_handoff_doc redacts secrets and writes 0600 file in OS temp dir', async () => {
    const secret = 'ghp_' + '1234567890abcdef1234567890abcdef1234';
    const ctx = {
      sessionId: 's-handoff',
      messageId: 'm1',
      agentId: 'sisyphus' as const,
      abort: new AbortController().signal,
      cwd: tmpRepo,
    };

    const res = await writeHandoffDocTool.execute(
      { title: 'Auth Refactor!', content: `# Handoff\n\nToken was ${secret}\n` },
      ctx,
    );
    expect(res.success).toBe(true);
    const outPath = String(res.metadata?.filePath);
    expect(outPath.startsWith(os.tmpdir())).toBe(true);
    try {
      const text = fs.readFileSync(outPath, 'utf-8');
      expect(text).not.toContain(secret);
      expect(text).toContain('[REDACTED]');
      const mode = fs.statSync(outPath).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      fs.rmSync(outPath, { force: true });
    }
  });

  it('land_side_branch_pr blocks non-/land runs, unattended runs, and protected branches', async () => {
    const ac = new AbortController();
    const baseCtx = {
      sessionId: 's-land',
      messageId: 'm1',
      agentId: 'sisyphus' as const,
      abort: ac.signal,
      cwd: tmpRepo,
    };

    // 1. Unauthorized run (not /land) -> blocked
    const unauth = await landSideBranchPrTool.execute({}, baseCtx);
    expect(unauth.success).toBe(false);
    expect(unauth.error).toContain('Not authorized');

    // 2. Authorized /land run on main -> blocked
    beginLandAuthorization(ac.signal);
    try {
      const onMain = await landSideBranchPrTool.execute({}, baseCtx);
      expect(onMain.success).toBe(false);
      expect(onMain.error).toContain('Protected branch');

      // 3. Unattended run even with authorized signal -> blocked
      const unattended = await landSideBranchPrTool.execute({}, { ...baseCtx, unattended: true });
      expect(unattended.success).toBe(false);
      expect(unattended.error).toContain('Unattended');
    } finally {
      endLandAuthorization(ac.signal);
    }

    expect(isProtectedLandBranch('main')).toBe(true);
    expect(isProtectedLandBranch('master')).toBe(true);
    expect(isProtectedLandBranch('release/v1.0')).toBe(true);
    expect(isProtectedLandBranch('feat/my-side-branch')).toBe(false);
  });

  it('feedback-triage render.mjs generates CSP-safe report.html and report.md under Node', () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-triage-render-'));
    try {
      const reportJson = path.join(workDir, 'report.json');
      fs.writeFileSync(
        reportJson,
        JSON.stringify({
          source: { url: 'https://github.com/example/repo/issues/1', label: 'GitHub issue #1' },
          reporter: { name: 'alice', avatarUrl: '' },
          classification: { type: 'bug', reproduced: true },
          goal: 'I want builds to pass.',
          recommendation: { action: 'Apply small fix', confidence: 'high', why: 'Root cause confirmed.' },
          claims: [{ claim: 'Fails on Node 22', verdict: 'true', evidence: 'Verified locally.' }],
          experiments: [],
          replies: [{ decision: 'If merged', text: 'Fixed in PR.' }],
        }),
      );

      const renderScript = path.resolve(process.cwd(), 'resources', 'skills', 'feedback-triage', 'render.mjs');
      execFileSync(process.execPath, [renderScript, reportJson], { cwd: workDir });

      const html = fs.readFileSync(path.join(workDir, 'report.html'), 'utf-8');
      const md = fs.readFileSync(path.join(workDir, 'report.md'), 'utf-8');
      expect(html).toContain('Content-Security-Policy');
      expect(html).toContain('GitHub issue #1');
      expect(md).toContain('Apply small fix');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
