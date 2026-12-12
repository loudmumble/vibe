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
import { PARALLEL_SAFE_TOOLS, PLAN_MODE_ALLOWED_TOOLS } from './tool-pipeline';
import type { ProviderRegistry } from './providers/registry';

function createMockProviderRegistry(
  settingsOverride: Record<string, unknown> = {},
  configuredIds: string[] = ['openai', 'ollama', 'anthropic'],
): ProviderRegistry {
  const settings = {
    defaultProvider: 'ollama',
    defaultModel: 'qwen3-coder:32b',
    autoAuditorConfig: {},
    ...settingsOverride,
  };
  const configured = new Set(configuredIds);
  return {
    getSettings: () => settings,
    getProvider: (id: string) => (id === 'openai' || id === 'ollama' || id === 'anthropic' ? ({ id } as unknown) : undefined),
    isProviderConfigured: (id: string) => configured.has(id),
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

  it('prefers configured Auto-Auditor reviewer model and fails closed rather than silently substituting an unconfigured explicit provider', () => {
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

    // Explicit auditorProvider that is disabled/unconfigured must NOT silently leak to defaultProvider
    const disabledAuditor = createMockProviderRegistry(
      { autoAuditorConfig: { auditorProvider: 'anthropic', auditorModel: 'claude-sonnet-4-5' } },
      ['ollama'],
    );
    expect(() => resolveFreshReviewerModel(disabledAuditor)).toThrow(/Refusing to silently send/);

    // Configured explicit auditorProvider differing from defaultProvider with missing model must fail closed
    const missingModelAuditor = createMockProviderRegistry(
      { autoAuditorConfig: { auditorProvider: 'anthropic', auditorModel: '' } },
      ['ollama', 'anthropic'],
    );
    expect(() => resolveFreshReviewerModel(missingModelAuditor)).toThrow(/no reviewer model configured/i);

    // run_fresh_review must not be in PARALLEL_SAFE_TOOLS or PLAN_MODE_ALLOWED_TOOLS
    expect(PARALLEL_SAFE_TOOLS.has('run_fresh_review')).toBe(false);
    expect(PLAN_MODE_ALLOWED_TOOLS.has('run_fresh_review')).toBe(false);
  });

  it('redacts secrets in git diff and assembled userPrompt (pushbacks/fixes), includes untracked files, and rejects invalid scopes/refs', async () => {
    const fakeKey = 'sk-proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    const pushbackKey = 'ghp_' + 'abcdef1234567890abcdef1234567890abcd';
    fs.writeFileSync(path.join(tmpRepo, 'app.ts'), `export const apiKey = "${fakeKey}";\n`);

    const collected = await collectFreshReviewDiff(tmpRepo);
    expect(collected.redacted).toBe(true);
    expect(collected.diff).not.toContain(fakeKey);

    // Invalid non-blank scope must reject instead of falling back to default
    await expect(collectFreshReviewDiff(tmpRepo, '--output=/tmp/evil')).rejects.toThrow(/Invalid git review scope/);
    // Missing git ref must propagate error instead of returning an empty zero-findings diff
    await expect(collectFreshReviewDiff(tmpRepo, 'nonexistent-ref-xyz..HEAD')).rejects.toThrow();

    const pr = createMockProviderRegistry({
      autoAuditorConfig: { auditorProvider: 'openai', auditorModel: 'gpt-5' },
    });

    const result = await runFreshReview(
      {
        cwd: tmpRepo,
        pushbacks: [`minor style nit: token ${pushbackKey} was test-only`],
        fixes: [{ commit: 'abc1234', finding: 'Fixed null deref' }],
      },
      {
        providerRegistry: pr,
        callReviewer: async (req) => {
          expect(req.providerId).toBe('openai');
          expect(req.model).toBe('gpt-5');
          expect(req.userPrompt).not.toContain(fakeKey);
          expect(req.userPrompt).not.toContain(pushbackKey);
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

    // Untracked-only workspace (including filenames starting with `..` like `..notes.md`) must NOT be treated as empty
    execFileSync('git', ['checkout', '--', 'app.ts'], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, 'brand-new.ts'), 'export const fresh = 42;\n');
    fs.writeFileSync(path.join(tmpRepo, '..notes.md'), 'dotdot filename allowed\n');
    const untrackedCollected = await collectFreshReviewDiff(tmpRepo);
    expect(untrackedCollected.diff).toContain('brand-new.ts');
    expect(untrackedCollected.diff).toContain('+export const fresh = 42;');
    expect(untrackedCollected.diff).toContain('..notes.md');
  });

  it('builds prompts, parses raw JSON containing embedded code fences first, and rejects empty {} reports', () => {
    const { systemPrompt, userPrompt } = buildFreshReviewPrompts('main...HEAD', 'diff --git a/a b/a', [], []);
    expect(systemPrompt).toContain('zero prior implementer bias');
    expect(userPrompt).toContain('Leave `fixChecks` as an empty array');

    const withEmbeddedFence = JSON.stringify({
      blocker: [],
      major: [
        {
          title: 'Example with fence',
          file: 'a.ts',
          line: 1,
          detail: 'See:\n```json\n{"not":"the report"}\n```',
          suggestion: 'Fix it',
          repro: null,
        },
      ],
      minor: [],
      serializedState: null,
      upgradeRisk: 'Schema v2 migration',
      fixChecks: [],
    });
    const parsed = parseFreshReviewResponse(withEmbeddedFence);
    expect(parsed.upgradeRisk).toBe('Schema v2 migration');
    expect(parsed.major).toHaveLength(1);
    expect(parsed.major[0]?.title).toBe('Example with fence');

    expect(() => parseFreshReviewResponse('{}')).toThrow(/missing required report arrays/);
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

  it('land_side_branch_pr blocks non-/land runs, unattended runs, protected branches, invalid base_branch, and secrets, while recognizing derived-signal runs by requestId', async () => {
    const parentAc = new AbortController();
    const derivedAc = new AbortController();
    const baseCtx = {
      sessionId: 's-land',
      messageId: 'land-req-1',
      agentId: 'sisyphus' as const,
      abort: derivedAc.signal, // Simulates AgentLoop passing a derived child AbortController
      cwd: tmpRepo,
    };

    // 1. Unauthorized run (not /land) -> blocked
    const unauth = await landSideBranchPrTool.execute({}, baseCtx);
    expect(unauth.success).toBe(false);
    expect(unauth.error).toContain('Not authorized');

    // 2. Authorized /land run keyed by parent signal + requestId -> recognized even with derived signal
    beginLandAuthorization(parentAc.signal, 'land-req-1');
    try {
      const onMain = await landSideBranchPrTool.execute({}, baseCtx);
      expect(onMain.success).toBe(false);
      expect(onMain.error).toContain('Protected branch');

      // 3. Unattended run even with authorized signal/requestId -> blocked
      const unattended = await landSideBranchPrTool.execute({}, { ...baseCtx, unattended: true });
      expect(unattended.success).toBe(false);
      expect(unattended.error).toContain('Unattended');

      // 4. Switch to a side branch with a local bare origin remote
      const bareRemote = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-land-remote-'));
      try {
        execFileSync('git', ['init', '--bare'], { cwd: bareRemote });
        execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: tmpRepo });
        execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: tmpRepo });

        execFileSync('git', ['checkout', '-b', 'feat/side-test'], { cwd: tmpRepo });
        const badBase = await landSideBranchPrTool.execute({ base_branch: 'bad base!' }, baseCtx);
        expect(badBase.success).toBe(false);
        expect(badBase.error).toContain('Invalid base_branch');

        // Git-invalid `.lock` ref component must be rejected by git check-ref-format
        const lockBase = await landSideBranchPrTool.execute({ base_branch: 'release/foo.lock' }, baseCtx);
        expect(lockBase.success).toBe(false);
        expect(lockBase.error).toContain('Invalid base_branch');

        // Clean side-branch commit pushes exact OID to bare remote
        fs.writeFileSync(path.join(tmpRepo, 'clean.ts'), 'export const ok = 1;\n');
        execFileSync('git', ['add', 'clean.ts'], { cwd: tmpRepo });
        execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add clean file'], { cwd: tmpRepo });
        const expectedOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf-8' }).trim();
        const pushedClean = await landSideBranchPrTool.execute({ create_pr: false }, baseCtx);
        expect(pushedClean.success).toBe(true);
        expect(pushedClean.metadata?.commitOid).toBe(expectedOid);
        const remoteOid = execFileSync('git', ['rev-parse', 'refs/heads/feat/side-test'], { cwd: bareRemote, encoding: 'utf-8' }).trim();
        expect(remoteOid).toBe(expectedOid);

        // 5. Commit a secret on a fresh side branch -> pre-push secret scan must block before push
        execFileSync('git', ['checkout', '-b', 'feat/secret-test', 'main'], { cwd: tmpRepo });
        const leaked = 'sk-proj-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4';
        fs.writeFileSync(path.join(tmpRepo, 'leak.ts'), `export const k = "${leaked}";\n`);
        execFileSync('git', ['add', 'leak.ts'], { cwd: tmpRepo });
        execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add leak'], { cwd: tmpRepo });
        const blockedSecret = await landSideBranchPrTool.execute({ create_pr: false }, baseCtx);
        expect(blockedSecret.success).toBe(false);
        expect(blockedSecret.error).toContain('Secret');

        // Confirm nothing was pushed to bare remote for feat/secret-test
        const refs = execFileSync('git', ['for-each-ref', 'refs/heads/feat/secret-test'], { cwd: bareRemote, encoding: 'utf-8' });
        expect(refs.trim()).toBe('');
      } finally {
        fs.rmSync(bareRemote, { recursive: true, force: true });
      }
    } finally {
      endLandAuthorization(parentAc.signal, 'land-req-1');
    }

    expect(isProtectedLandBranch('main')).toBe(true);
    expect(isProtectedLandBranch('master')).toBe(true);
    expect(isProtectedLandBranch('release/v1.0')).toBe(true);
    expect(isProtectedLandBranch('feat/my-side-branch')).toBe(false);
  });

  it('feedback-triage render.mjs generates CSP-safe report.html (with embedded local media) and complete report.md under Node', () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-triage-render-'));
    try {
      const mediaDir = path.join(workDir, 'media');
      fs.mkdirSync(mediaDir, { recursive: true });
      // Minimal valid 1x1 PNG
      fs.writeFileSync(
        path.join(mediaDir, 'shot.png'),
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
      );

      const reportJson = path.join(workDir, 'report.json');
      fs.writeFileSync(
        reportJson,
        JSON.stringify({
          source: { url: 'https://github.com/example/repo/issues/1', label: 'GitHub issue #1' },
          reporter: { name: 'alice', avatarUrl: '' },
          classification: { type: 'bug', reproduced: true },
          goal: 'I want builds to pass.',
          proposal: 'Reporter suggested caching artifacts.',
          recommendation: { action: 'Apply small fix', confidence: 'high', why: 'Root cause confirmed.' },
          claims: [{ claim: 'Fails on Node 22', verdict: 'true', evidence: 'Verified locally.\n\n![repro](media/shot.png)' }],
          experiments: [],
          openQuestions: [{ question: 'Should we backport?', recommendation: 'No, next minor is enough.' }],
          replies: [{ decision: 'If merged', text: 'Fixed in PR.' }],
          notes: 'Checked CI logs on Linux.',
          unverified: 'Did not test Windows ARM64.',
        }),
      );

      const renderScript = path.resolve(process.cwd(), 'resources', 'skills', 'feedback-triage', 'render.mjs');
      execFileSync(process.execPath, [renderScript, reportJson], { cwd: workDir });

      const html = fs.readFileSync(path.join(workDir, 'report.html'), 'utf-8');
      const md = fs.readFileSync(path.join(workDir, 'report.md'), 'utf-8');
      expect(html).toContain("Content-Security-Policy");
      expect(html).toContain('media-src data:;');
      expect(html).toContain('data:image/png;base64,');
      expect(html).toContain('GitHub issue #1');
      expect(md).toContain('Apply small fix');
      expect(md).toContain('Reporter suggested caching artifacts.');
      expect(md).toContain('Should we backport?');
      expect(md).toContain('Checked CI logs on Linux.');
      expect(md).toContain('Did not test Windows ARM64.');
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});
