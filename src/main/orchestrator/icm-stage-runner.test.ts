import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildIcmStageContextBundle,
  captureStageOutputSnapshot,
  checkPriorStagesGate,
  collectStageSummariesForGate,
  computeStageHumanEditDiff,
  instantiateIcmTemplate,
  parseCheckMdContent,
  parseIcmStageContract,
  readStageCheckStatus,
  runIcmStageCheck,
  writeStageCheckResult,
} from './icm-stage-runner';
import { buildHarnessPromptContext, buildStageAllowedToolSet, narrowToolsForIcmStage } from './harness-middleware';
import { executeSingleToolCall } from './tool-pipeline';
import { ToolRegistry } from './tool-registry';
import { icmInstantiateTemplateTool, icmStageCheckTool, inspectIcmWorkspace } from './tools/icm-tools';
import type { ToolContext } from './types';

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    agentId: 'build',
    sessionId: 'test-icm-stage-session',
    messageId: 'test-icm-stage-msg',
    abort: new AbortController().signal,
  };
}

function seedBasicIcmWorkspace(root: string): void {
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Workspace\nRead CONTEXT.md to route.\n', 'utf-8');
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n', 'utf-8');
  fs.writeFileSync(path.join(root, 'CONTEXT.md'), '# Root Router\n- 01_research\n- 02_script\n', 'utf-8');

  fs.mkdirSync(path.join(root, '_shared'), { recursive: true });
  fs.writeFileSync(path.join(root, '_shared', 'voice.md'), '# Voice\nDirect and concise.\n', 'utf-8');

  fs.mkdirSync(path.join(root, '01_research', 'output'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '01_research', 'CONTEXT.md'),
    [
      '---',
      'tools: [read_file, write_file]',
      'max_context_tokens: 8000',
      '---',
      '# 01_research - gather facts',
      '',
      '## Inputs',
      '- Reference: `../_shared/voice.md`',
      'Do NOT load: `../02_script/CONTEXT.md`, unrelated folders.',
      '',
      '## Process',
      '1. Gather notes.',
      '',
      '## Outputs',
      '- `research.md` -> `output/`',
      '',
      '## Check',
      'A person reads the research brief and verifies sources.',
      '',
    ].join('\n'),
    'utf-8',
  );
  fs.writeFileSync(path.join(root, '01_research', 'output', 'research.md'), '# Research\nInitial agent draft.\n', 'utf-8');

  fs.mkdirSync(path.join(root, '02_script', 'output'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '02_script', 'CONTEXT.md'),
    [
      '---',
      'tools:',
      '  - read_file',
      '  - write_file',
      '  - bash',
      'max_context_tokens: 8000',
      '---',
      '# 02_script - write script',
      '',
      '## Inputs',
      '- Working: `../01_research/output/research.md`',
      '- Reference: `../_shared/voice.md`',
      '',
      '## Process',
      '1. Draft the script.',
      '',
      '## Outputs',
      '- `script_draft.md` -> `output/`',
      '',
      '## Check',
      'Run `python3 -c "print(\'ok\')"` to verify structure.',
      '',
    ].join('\n'),
    'utf-8',
  );
}

describe('ICM Stage Runner, Scoping, Lint, Templates & Context Debugging (Phases 1, 2, 4, 5)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-icm-stage-'));
    seedBasicIcmWorkspace(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Phase 1 POSITIVE: parses stage frontmatter, inputs (skipping Do NOT load), arrow outputs, and check kinds', () => {
    const c1 = parseIcmStageContract(tmpDir, '01_research/CONTEXT.md');
    expect(c1).not.toBeNull();
    expect(c1!.order).toBe(1);
    expect(c1!.frontmatter.tools).toEqual(['read_file', 'write_file']);
    expect(c1!.frontmatter.maxContextTokens).toBe(8000);
    expect(c1!.inputs).toEqual(['_shared/voice.md']);
    // Must NOT include files listed on "Do NOT load:" line!
    expect(c1!.inputs).not.toContain('02_script/CONTEXT.md');
    expect(c1!.outputs).toEqual(['01_research/output/research.md']);
    expect(c1!.checkKind).toBe('human');

    const c2 = parseIcmStageContract(tmpDir, '02_script/CONTEXT.md');
    expect(c2).not.toBeNull();
    expect(c2!.checkKind).toBe('script');
    expect(c2!.checkCommand).toContain('python3 -c');
    expect(c2!.frontmatter.tools).toEqual(['read_file', 'write_file', 'bash']);
  });

  it('Phase 1 POSITIVE & NEGATIVE: enforces check.md Stop-and-Check hard-stop gate and refuses agent self-approval of human checks', async () => {
    // Initially stage 01 is pending -> stage 02 must be blocked
    let status = inspectIcmWorkspace(tmpDir);
    let gate = checkPriorStagesGate(status.stages!, '02_script/CONTEXT.md');
    expect(gate.allowed).toBe(false);

    // NEGATIVE: Agent calling icm_stage_check(mode="pass") on a human checkpoint must be refused
    const selfApprove = await icmStageCheckTool.execute(
      { stage_context: '01_research/CONTEXT.md', mode: 'pass' },
      makeCtx(tmpDir),
    );
    expect(selfApprove.success).toBe(false);
    expect(selfApprove.error).toMatch(/human checkpoint cannot be self-approved/i);

    // NEGATIVE: Agent calling icm_stage_check(mode="pass") on a script checkpoint must ALSO be refused
    const scriptSelfApprove = await icmStageCheckTool.execute(
      { stage_context: '02_script/CONTEXT.md', mode: 'pass' },
      makeCtx(tmpDir),
    );
    expect(scriptSelfApprove.success).toBe(false);
    expect(scriptSelfApprove.error).toMatch(/script checkpoint cannot be self-approved/i);

    // Record fail: on stage 01 -> stage 02 remains hard-stopped with the exact failure reason
    const failRes = await runIcmStageCheck({
      cwd: tmpDir,
      contextRelPath: '01_research/CONTEXT.md',
      mode: 'fail',
      reason: 'Missing primary citation',
    });
    expect(failRes.success).toBe(false);
    expect(failRes.status).toBe('fail');
    expect(readStageCheckStatus(tmpDir, '01_research')).toMatchObject({
      status: 'fail',
      reason: 'Missing primary citation',
    });

    status = inspectIcmWorkspace(tmpDir);
    gate = checkPriorStagesGate(status.stages!, '02_script/CONTEXT.md');
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) expect(gate.reason).toContain('Missing primary citation');

    // Desktop human approves stage 01 -> writes "pass" with SHA-256 fingerprint -> stage 02 is now unlocked!
    const passRes = await runIcmStageCheck({
      cwd: tmpDir,
      contextRelPath: '01_research/CONTEXT.md',
      mode: 'pass',
      reason: 'Verified citations',
    });
    expect(passRes.success).toBe(true);
    expect(parseCheckMdContent('pass: Verified citations\n')).toEqual({
      status: 'pass',
      reason: 'Verified citations',
      fingerprint: null,
    });

    status = inspectIcmWorkspace(tmpDir);
    gate = checkPriorStagesGate(status.stages!, '02_script/CONTEXT.md');
    expect(gate.allowed).toBe(true);

    // NEGATIVE: Editing stage 01 output after passing invalidates the fingerprint-bound pass!
    fs.writeFileSync(path.join(tmpDir, '01_research', 'output', 'research.md'), '# Research\nTampered after pass.\n', 'utf-8');
    status = inspectIcmWorkspace(tmpDir);
    const stage1 = status.stages?.find((s) => s.stageDir === '01_research');
    expect(stage1?.checkStatus).toBe('pending');
    gate = checkPriorStagesGate(status.stages!, '02_script/CONTEXT.md');
    expect(gate.allowed).toBe(false);
  });

  it('Phase 1 + 3 NEGATIVE: runIcmStageCheck blocks human pass and writes fail when stage output leaks _meta/keep-out.txt', async () => {
    fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'PrivateDonorName\n', 'utf-8');
    fs.writeFileSync(
      path.join(tmpDir, '01_research', 'output', 'research.md'),
      '# Research\nFunded by PrivateDonorName.\n',
      'utf-8',
    );

    const res = await runIcmStageCheck({
      cwd: tmpDir,
      contextRelPath: '01_research/CONTEXT.md',
      mode: 'pass',
    });
    expect(res.success).toBe(false);
    expect(res.status).toBe('fail');
    expect(res.keepOutViolations?.length).toBeGreaterThan(0);
    expect(readStageCheckStatus(tmpDir, '01_research').status).toBe('fail');
  });

  it('Phase 1 NEGATIVE: writeStageCheckResult refuses to overwrite a symlink check.md', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-outside-chk-'));
    try {
      const target = path.join(outsideDir, 'victim.md');
      fs.writeFileSync(target, 'original', 'utf-8');
      fs.symlinkSync(target, path.join(tmpDir, '01_research', 'output', 'check.md'));

      const res = writeStageCheckResult(tmpDir, '01_research', 'pass');
      expect(res.ok).toBe(false);
      expect(fs.readFileSync(target, 'utf-8')).toBe('original');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('Phase 2 POSITIVE & NEGATIVE: stage context bundle scopes strictly to L0/L1/L2/Inputs and tool narrowing never widens permissions', () => {
    // Drop an unrelated secret rule file in .vibe/rules/ that should NOT be loaded into the stage context
    fs.mkdirSync(path.join(tmpDir, '.vibe', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.vibe', 'rules', 'unrelated.md'), 'UNRELATED_GLOBAL_RULE_MARKER', 'utf-8');

    const bundle = buildIcmStageContextBundle(tmpDir, '01_research/CONTEXT.md');
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;

    expect(bundle.context.promptBlock).toContain('Direct and concise.');
    expect(bundle.context.promptBlock).toContain('01_research - gather facts');
    expect(bundle.context.promptBlock).not.toContain('UNRELATED_GLOBAL_RULE_MARKER');
    expect(bundle.context.budget.overBudget).toBe(false);

    const allTools = [
      { id: 'read_file', description: 'read' },
      { id: 'write_file', description: 'write' },
      { id: 'bash', description: 'bash' },
      { id: 'git_push', description: 'push' },
      { id: 'task_complete', description: 'done' },
    ];

    // Normal mode: narrowed to stage's [read_file, write_file] + task_complete (no bash, no git_push)
    const scoped = buildHarnessPromptContext({
      cwd: tmpDir,
      sessionId: 'icm-s1',
      allTools,
      icmStageContext: bundle.context,
    });
    expect(scoped.activeTools.map((t) => t.id).sort()).toEqual(['read_file', 'task_complete', 'write_file']);
    expect(scoped.supplementaryBlocks.join('\n')).not.toContain('UNRELATED_GLOBAL_RULE_MARKER');

    // NEGATIVE: Stage declaring write_file/bash under planMode=true MUST NEVER widen past Plan Mode!
    const planScoped = buildHarnessPromptContext({
      cwd: tmpDir,
      sessionId: 'icm-s2',
      allTools,
      planMode: true,
      icmStageContext: { ...bundle.context, allowedTools: ['read_file', 'write_file', 'bash'] },
    });
    const planToolIds = planScoped.activeTools.map((t) => t.id);
    expect(planToolIds).toContain('read_file');
    expect(planToolIds).not.toContain('write_file');
    expect(planToolIds).not.toContain('bash');

    // Direct helper check: unknown/unlisted tools are ignored
    expect(narrowToolsForIcmStage([{ id: 'read_file' }], ['bash', 'read_file'])).toEqual([{ id: 'read_file' }]);
  });

  it('Phase 4 POSITIVE & NEGATIVE: catalog-drift lint detects bloated AGENTS.md, duplicated CLAUDE.md, missing Check, and over-budget stages', () => {
    // Baseline clean workspace should have 0 lint warnings
    const cleanStatus = inspectIcmWorkspace(tmpDir);
    expect(cleanStatus.lintWarnings).toEqual([]);

    // Now introduce all 4 catalog/budget drift violations
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), Array.from({ length: 70 }, (_, i) => `Line ${i + 1}: rule content`).join('\n'), 'utf-8');
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), Array.from({ length: 10 }, (_, i) => `Duplicate rule ${i}`).join('\n'), 'utf-8');
    fs.mkdirSync(path.join(tmpDir, '03_bloated'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '03_bloated', 'huge.md'), 'x'.repeat(40_000), 'utf-8');
    fs.writeFileSync(
      path.join(tmpDir, '03_bloated', 'CONTEXT.md'),
      '---\nmax_context_tokens: 2000\n---\n# 03_bloated\n\n## Inputs\n- Working: `huge.md`\n',
      'utf-8',
    );

    const drifted = inspectIcmWorkspace(tmpDir);
    const codes = new Set(drifted.lintWarnings?.map((w) => w.code));
    expect(codes.has('agents_md_too_long')).toBe(true);
    expect(codes.has('pointer_duplicated')).toBe(true);
    expect(codes.has('stage_missing_check')).toBe(true);
    expect(codes.has('stage_over_budget')).toBe(true);
  });

  it('Phase 4 POSITIVE & NEGATIVE: _templates/ instantiation copies safely, substitutes placeholders, and blocks traversal/overwrites/symlinks', async () => {
    fs.mkdirSync(path.join(tmpDir, '_templates', 'stage-kit', 'output'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '_templates', 'stage-kit', 'CONTEXT.md'),
      '# {{name}} ({{date}})\n\n## Check\nHuman review.\n',
      'utf-8',
    );
    fs.writeFileSync(path.join(tmpDir, '_templates', 'note.md'), '# {{name}}\n', 'utf-8');

    const status = inspectIcmWorkspace(tmpDir);
    expect(status.templates?.map((t) => `${t.name}:${t.kind}`)).toEqual(['note.md:file', 'stage-kit:directory']);

    // POSITIVE: instantiate directory template
    const dirRes = instantiateIcmTemplate({
      cwd: tmpDir,
      templateName: 'stage-kit',
      destinationRelPath: '03_edit',
      instanceName: '03_edit - polish',
    });
    expect(dirRes.ok).toBe(true);
    if (dirRes.ok) {
      expect(dirRes.primaryFile).toBe('03_edit/CONTEXT.md');
      const created = fs.readFileSync(path.join(tmpDir, '03_edit', 'CONTEXT.md'), 'utf-8');
      expect(created).toContain('# 03_edit - polish (');
    }

    // POSITIVE: tool invocation works for single file template
    const toolRes = await icmInstantiateTemplateTool.execute(
      { template_name: 'note.md', destination: 'notes/new-note.md', instance_name: 'Kickoff Note' },
      makeCtx(tmpDir),
    );
    expect(toolRes.success).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'notes', 'new-note.md'), 'utf-8')).toBe('# Kickoff Note\n');

    // NEGATIVE: refuses overwriting existing target
    const overwrite = instantiateIcmTemplate({
      cwd: tmpDir,
      templateName: 'note.md',
      destinationRelPath: 'notes/new-note.md',
    });
    expect(overwrite.ok).toBe(false);

    // NEGATIVE: refuses path traversal and reserved folders
    expect(instantiateIcmTemplate({ cwd: tmpDir, templateName: '../AGENTS.md', destinationRelPath: 'x.md' }).ok).toBe(false);
    expect(instantiateIcmTemplate({ cwd: tmpDir, templateName: 'note.md', destinationRelPath: '../escape.md' }).ok).toBe(false);
    expect(instantiateIcmTemplate({ cwd: tmpDir, templateName: 'note.md', destinationRelPath: '_meta/hack.md' }).ok).toBe(false);
    expect(instantiateIcmTemplate({ cwd: tmpDir, templateName: 'note.md', destinationRelPath: '.git/hooks/pre-commit' }).ok).toBe(false);
  });

  it('Phase 5 POSITIVE: captures pre-edit snapshot, diffs human edits, redacts secrets, and builds L2/L3 Debug Context prompt', () => {
    const snap = captureStageOutputSnapshot(tmpDir, '01_research/CONTEXT.md');
    expect(snap.ok).toBe(true);
    if (snap.ok) expect(snap.fileCount).toBe(1);

    // Before human edits -> hasEdits is false
    const beforeDiff = computeStageHumanEditDiff(tmpDir, '01_research/CONTEXT.md');
    expect(beforeDiff.ok).toBe(true);
    if (beforeDiff.ok) expect(beforeDiff.hasEdits).toBe(false);

    // Human edits stage output (even accidentally pasting an API key that must be redacted in prompt!)
    fs.writeFileSync(
      path.join(tmpDir, '01_research', 'output', 'research.md'),
      '# Research\nTighter human-edited bullet list.\nOPENAI_API_KEY=sk-1234567890abcdefghijklmnop\n',
      'utf-8',
    );

    const afterDiff = computeStageHumanEditDiff(tmpDir, '01_research/CONTEXT.md');
    expect(afterDiff.ok).toBe(true);
    if (!afterDiff.ok) return;

    expect(afterDiff.hasEdits).toBe(true);
    expect(afterDiff.editedFiles).toEqual(['01_research/output/research.md']);
    expect(afterDiff.suggestedPrompt).toContain('01_research/CONTEXT.md');
    expect(afterDiff.suggestedPrompt).toContain('_shared/voice.md');
    expect(afterDiff.suggestedPrompt).toContain('Tighter human-edited bullet list.');
    expect(afterDiff.suggestedPrompt).not.toContain('sk-1234567890abcdefghijklmnop');
  });

  it('NEGATIVE: collectStageSummariesForGate enforces prior-stage gate even for deep stages outside shallow discovery', () => {
    // Depth > 2 (a/b/c/01_first & a/b/c/02_second) is not returned by inspectIcmWorkspace's depth-2 scan
    fs.mkdirSync(path.join(tmpDir, 'a', 'b', 'c', '01_first'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'a', 'b', 'c', '01_first', 'CONTEXT.md'), '# 01_first\n\n## Check\nHuman review.\n', 'utf-8');
    fs.mkdirSync(path.join(tmpDir, 'a', 'b', 'c', '02_second'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'a', 'b', 'c', '02_second', 'CONTEXT.md'), '# 02_second\n\n## Check\nHuman review.\n', 'utf-8');

    const shallow = inspectIcmWorkspace(tmpDir).stages ?? [];
    expect(shallow.some((s) => s.contextFile === 'a/b/c/02_second/CONTEXT.md')).toBe(false);

    const gateStages = collectStageSummariesForGate(tmpDir, shallow, 'a/b/c/02_second/CONTEXT.md');
    const gate = checkPriorStagesGate(gateStages, 'a/b/c/02_second/CONTEXT.md');
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) {
      expect(gate.blockedBy.contextFile).toBe('a/b/c/01_first/CONTEXT.md');
    }
  });

  it('NEGATIVE: executeSingleToolCall enforces stageAllowedTools at dispatch time', async () => {
    const registry = new ToolRegistry();
    let executed = false;
    registry.register({
      id: 'bash',
      description: 'shell',
      parameters: [],
      execute: async () => {
        executed = true;
        return { success: true, output: 'ran' };
      },
    });
    registry.register({
      id: 'read_file',
      description: 'read',
      parameters: [],
      execute: async () => ({ success: true, output: 'ok' }),
    });

    const stageAllowed = buildStageAllowedToolSet(['read_file']);
    const blocked = await executeSingleToolCall({
      toolCall: { id: 'tc-1', function: { name: 'bash', arguments: '{}' } },
      toolRegistry: registry,
      toolCtx: makeCtx(tmpDir),
      requestId: 'req-1',
      cwd: tmpDir,
      approvalMode: 'autoApproveAll',
      stageAllowedTools: stageAllowed,
    });
    expect(blocked.denied).toBe(true);
    expect(blocked.result.error).toBe('IcmStageToolDenied');
    expect(executed).toBe(false);

    const allowed = await executeSingleToolCall({
      toolCall: { id: 'tc-2', function: { name: 'read_file', arguments: '{}' } },
      toolRegistry: registry,
      toolCtx: makeCtx(tmpDir),
      requestId: 'req-2',
      cwd: tmpDir,
      approvalMode: 'autoApproveAll',
      stageAllowedTools: stageAllowed,
    });
    expect(allowed.denied).toBe(false);
    expect(allowed.result.success).toBe(true);
  });

  it('NEGATIVE: instantiateIcmTemplate rejects intermediate symlink components, blocks keep-out leaks, and leaves no partial directory on failure', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-tpl-outside-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'secret.md'), 'Leaked outside file\n', 'utf-8');
      fs.mkdirSync(path.join(tmpDir, '_templates'), { recursive: true });
      fs.symlinkSync(outsideDir, path.join(tmpDir, '_templates', 'linked_sub'));

      // Intermediate symlink component must be rejected
      const symRes = instantiateIcmTemplate({
        cwd: tmpDir,
        templateName: 'linked_sub/secret.md',
        destinationRelPath: 'copied.md',
      });
      expect(symRes.ok).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'copied.md'))).toBe(false);

      // Multi-file directory template where file #2 violates _meta/keep-out.txt (or {{name}} injects it):
      // MUST fail BEFORE creating destination directory (zero partial tree!)
      fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'ForbiddenClient\n', 'utf-8');
      fs.mkdirSync(path.join(tmpDir, '_templates', 'multi-stage'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '_templates', 'multi-stage', 'CONTEXT.md'), '# Clean {{name}}\n', 'utf-8');
      fs.writeFileSync(path.join(tmpDir, '_templates', 'multi-stage', 'draft.md'), 'Contains ForbiddenClient.\n', 'utf-8');

      const keepOutFail = instantiateIcmTemplate({
        cwd: tmpDir,
        templateName: 'multi-stage',
        destinationRelPath: '04_leaked',
      });
      expect(keepOutFail.ok).toBe(false);
      if (!keepOutFail.ok) expect(keepOutFail.error).toMatch(/_meta\/keep-out\.txt/i);
      // Destination directory must NOT exist at all (zero partial tree!)
      expect(fs.existsSync(path.join(tmpDir, '04_leaked'))).toBe(false);

      // Clean template with forbidden phrase passed in {{name}} substitution must also be blocked!
      fs.writeFileSync(path.join(tmpDir, '_templates', 'clean.md'), '# Report for {{name}}\n', 'utf-8');
      const subFail = instantiateIcmTemplate({
        cwd: tmpDir,
        templateName: 'clean.md',
        destinationRelPath: 'report.md',
        instanceName: 'ForbiddenClient',
      });
      expect(subFail.ok).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'report.md'))).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
