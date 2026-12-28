import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCommandArgs, PromptTemplateRegistry } from './prompt-templates';
import { SkillRegistry } from './skills';
import { expandSlashCommand } from './slash-expander';
import { expandSlotPlanCommand } from './ipc/parallel-sessions-ipc';
import { setBundledSkillsDir } from './bundled-skills-loader';
import { readSkillResourceTool, setSkillResourceRegistryProvider } from './tools/skill-resources';

describe('expandSlashCommand', () => {
  let tmpDir: string;
  let templateRegistry: PromptTemplateRegistry;
  let skillRegistry: SkillRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-slash-exp-'));
    setBundledSkillsDir(path.join(tmpDir, 'empty-bundled'));
    templateRegistry = new PromptTemplateRegistry();
    templateRegistry.loadSpecKitTemplates();
    skillRegistry = new SkillRegistry();
    skillRegistry.loadBuiltins();
  });

  afterEach(() => {
    setBundledSkillsDir(null);
    setSkillResourceRegistryProvider(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('expands built-in prompt templates with $ARGUMENTS', () => {
    const res = expandSlashCommand('/speckit.specify add OAuth login', templateRegistry, skillRegistry);
    expect(res.matched).toBe(true);
    expect(res.kind).toBe('template');
    expect(res.name).toBe('speckit.specify');
    expect(res.expanded).toContain('add OAuth login');
    expect(res.expanded).toContain('Spec-Driven Development');
  });

  it('expands skills by name or alias and includes companion resource manifest', () => {
    const bundledDir = path.join(tmpDir, 'bundled');
    const skillDir = path.join(bundledDir, 'vplan');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: vplan\ndescription: Structured plan workflow\ncategory: design\naliases: [vibeplan, vibe-plan]\n---\n\nPlan carefully.`,
    );
    fs.writeFileSync(path.join(skillDir, 'references', 'guide.md'), '# Guide');

    setBundledSkillsDir(bundledDir);
    const sr = new SkillRegistry();
    sr.loadBuiltins();

    const byAlias = expandSlashCommand('/vibeplan refactor auth', templateRegistry, sr);
    expect(byAlias.matched).toBe(true);
    expect(byAlias.kind).toBe('skill');
    expect(byAlias.name).toBe('vplan');
    expect(byAlias.expanded).toContain('Plan carefully.');
    expect(byAlias.expanded).toContain('references/guide.md');
    expect(byAlias.expanded).toContain('refactor auth');
  });

  it('leaves Unix paths and unregistered slash prefixes untouched', () => {
    for (const raw of ['/etc/hosts check this', '/home/user/project/file.ts', '/not-a-real-cmd arg', 'normal message']) {
      const res = expandSlashCommand(raw, templateRegistry, skillRegistry);
      expect(res.matched).toBe(false);
      expect(res.enforcePlanMode).toBeUndefined();
      expect(res.expanded).toBe(raw);
    }
  });

  it('registers built-in /plan workflow with composerButton=true and sets enforcePlanMode=true only for /plan', () => {
    templateRegistry.loadWorkflowTemplates();
    const planTpl = templateRegistry.get('plan');
    expect(planTpl).toBeDefined();
    expect(planTpl?.composerButton).toBe(true);
    expect(planTpl?.category).toBe('design');

    const planRes = expandSlashCommand('/plan migrate auth to OAuth2', templateRegistry, skillRegistry);
    expect(planRes.matched).toBe(true);
    expect(planRes.kind).toBe('template');
    expect(planRes.name).toBe('plan');
    expect(planRes.enforcePlanMode).toBe(true);
    expect(planRes.expanded).toContain('migrate auth to OAuth2');
    expect(planRes.expanded).toContain('Read-only Plan Mode');

    // Negative: other workflow commands must NOT force Plan Mode
    const reviewRes = expandSlashCommand('/review HEAD~1', templateRegistry, skillRegistry);
    expect(reviewRes.matched).toBe(true);
    expect(reviewRes.name).toBe('review');
    expect(reviewRes.enforcePlanMode).toBeUndefined();

    const simplifyRes = expandSlashCommand('/simplify recent changes', templateRegistry, skillRegistry);
    expect(simplifyRes.matched).toBe(true);
    expect(simplifyRes.enforcePlanMode).toBeUndefined();
  });

  it('matches /plan followed by a newline or appended active-file context with enforcePlanMode=true', () => {
    templateRegistry.loadWorkflowTemplates();

    const multiline = expandSlashCommand('/plan\nrefactor auth middleware\nand add tests', templateRegistry, skillRegistry);
    expect(multiline.matched).toBe(true);
    expect(multiline.name).toBe('plan');
    expect(multiline.enforcePlanMode).toBe(true);
    expect(multiline.expanded).toContain('refactor auth middleware');

    const bareWithActiveFile = expandSlashCommand(
      '/plan\n\n[Active file: auth.ts] /repo/src/auth.ts',
      templateRegistry,
      skillRegistry,
    );
    expect(bareWithActiveFile.matched).toBe(true);
    expect(bareWithActiveFile.name).toBe('plan');
    expect(bareWithActiveFile.enforcePlanMode).toBe(true);
    expect(bareWithActiveFile.expanded).toContain('[Active file: auth.ts]');
  });

  it('expandSlotPlanCommand expands only workspace-independent built-in /plan and declines /land, /icm.run, and other workflows', () => {
    const planSlot = expandSlotPlanCommand('/plan\ncheck slot safety');
    expect(planSlot.enforcePlanMode).toBe(true);
    expect(planSlot.expanded).toContain('Read-only Plan Mode');
    expect(planSlot.expanded).toContain('check slot safety');

    for (const raw of ['/land', '/land ship PR', '/icm.run stage-1', '/goal ship feature', '/review', '/custom-fg-workflow']) {
      const res = expandSlotPlanCommand(raw);
      expect(res.enforcePlanMode).toBe(false);
      expect(res.expanded).toBe(raw);
    }
  });

  it('parseCommandArgs splits unquoted newline-separated args while preserving quoted multiline args', () => {
    expect(parseCommandArgs('first\nsecond\r\nthird')).toEqual(['first', 'second', 'third']);
    expect(parseCommandArgs('first "line one\nline two" third')).toEqual(['first', 'line one\nline two', 'third']);
  });

  it('does not match /land or other non-plan commands when followed immediately by a newline', () => {
    templateRegistry.loadWorkflowTemplates();

    const landNewline = expandSlashCommand('/land\nplease explain what this means', templateRegistry, skillRegistry);
    expect(landNewline.matched).toBe(false);
    expect(landNewline.expanded).toBe('/land\nplease explain what this means');

    const reviewNewline = expandSlashCommand('/review\nnotes below', templateRegistry, skillRegistry);
    expect(reviewNewline.matched).toBe(false);

    // Space-separated /land continues to match as before
    const landSpace = expandSlashCommand('/land open PR', templateRegistry, skillRegistry);
    expect(landSpace.matched).toBe(true);
    expect(landSpace.name).toBe('land');

    // Leading whitespace before `/` must NOT widen /land or other commands
    const indentedLand = expandSlashCommand('  /land open PR', templateRegistry, skillRegistry);
    expect(indentedLand.matched).toBe(false);
    expect(indentedLand.expanded).toBe('  /land open PR');
  });

  it('does not force enforcePlanMode or multiline grammar onto a custom user/project template named plan', () => {
    templateRegistry.loadWorkflowTemplates();
    const projPromptsDir = path.join(tmpDir, '.vibe', 'prompts');
    fs.mkdirSync(projPromptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projPromptsDir, 'plan.md'),
      '---\ndescription: Custom mutating plan workflow\n---\nRun custom project plan: $ARGUMENTS',
    );
    templateRegistry.loadFromDir(projPromptsDir, 'project');

    const customPlan = expandSlashCommand('/plan update docs', templateRegistry, skillRegistry);
    expect(customPlan.matched).toBe(true);
    expect(customPlan.name).toBe('plan');
    expect(customPlan.expanded).toContain('Run custom project plan: update docs');
    expect(customPlan.enforcePlanMode).toBeUndefined();

    // Custom non-builtin plan template retains standard single-line grammar
    const customNewline = expandSlashCommand('/plan\nmultiline body', templateRegistry, skillRegistry);
    expect(customNewline.matched).toBe(false);
  });

  it('preserves a custom template owning alias `plan` over built-in /plan in both load orders', () => {
    const projPromptsDir = path.join(tmpDir, '.vibe', 'prompts');
    fs.mkdirSync(projPromptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(projPromptsDir, 'my-planner.md'),
      '---\ndescription: Custom aliased planner\naliases: [plan]\n---\nCustom planner: $ARGUMENTS',
    );

    // Order A: custom templates loaded BEFORE built-in workflow templates (normal main init order)
    const regA = new PromptTemplateRegistry();
    regA.loadFromDir(projPromptsDir, 'project');
    regA.loadWorkflowTemplates();
    expect(regA.get('plan')).toBeUndefined();
    const resA = expandSlashCommand('/plan ship feature', regA, skillRegistry);
    expect(resA.matched).toBe(true);
    expect(resA.name).toBe('my-planner');
    expect(resA.enforcePlanMode).toBeUndefined();
    expect(resA.expanded).toContain('Custom planner: ship feature');

    // Order B: built-in workflow templates loaded BEFORE custom templates
    const regB = new PromptTemplateRegistry();
    regB.loadWorkflowTemplates();
    regB.loadFromDir(projPromptsDir, 'project');
    expect(regB.get('plan')).toBeUndefined();
    const resB = expandSlashCommand('/plan ship feature', regB, skillRegistry);
    expect(resB.matched).toBe(true);
    expect(resB.name).toBe('my-planner');
    expect(resB.enforcePlanMode).toBeUndefined();

    // Guarded built-in `/land` is NOT displaced by a custom template claiming `aliases: [land]`
    fs.writeFileSync(
      path.join(projPromptsDir, 'custom-ship.md'),
      '---\ndescription: Custom ship\naliases: [land]\n---\nCustom ship: $ARGUMENTS',
    );
    const regLand = new PromptTemplateRegistry();
    regLand.loadFromDir(projPromptsDir, 'project');
    regLand.loadWorkflowTemplates();
    expect(regLand.getByNameOrAlias('land')?.name).toBe('land');
    expect(regLand.getByNameOrAlias('land')?.source).toBe('builtin');

    // Case-insensitive name lookup matches mixed-case template name before aliases
    fs.writeFileSync(
      path.join(projPromptsDir, 'CustomReview.md'),
      '---\ndescription: Mixed case template\n---\nMixed case: $ARGUMENTS',
    );
    fs.writeFileSync(
      path.join(projPromptsDir, 'other.md'),
      '---\ndescription: Alias colliding with mixed-case name\naliases: [customreview]\n---\nOther: $ARGUMENTS',
    );
    const regCase = new PromptTemplateRegistry();
    regCase.loadFromDir(projPromptsDir, 'project');
    expect(regCase.getByNameOrAlias('customreview')?.name).toBe('CustomReview');
  });
});

describe('SkillRegistry multi-file discovery, .agents/skills, jail, and read_skill_resource', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-skills-disc-'));
  });

  afterEach(() => {
    setBundledSkillsDir(null);
    setSkillResourceRegistryProvider(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers .agents/skills in a repo and rejects symlinks escaping the repo root', () => {
    const repo = path.join(tmpDir, 'repo');
    const outside = path.join(tmpDir, 'outside-secret');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'local-workflow'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(
      path.join(repo, '.agents', 'skills', 'local-workflow', 'SKILL.md'),
      `---\nname: local-workflow\ndescription: Local repo workflow\ncategory: design\n---\n\nDo local workflow.`,
    );
    fs.writeFileSync(
      path.join(outside, 'SKILL.md'),
      `---\nname: escaped-skill\ndescription: Should be blocked\n---\n\nSecret.`,
    );
    fs.symlinkSync(outside, path.join(repo, '.agents', 'skills', 'escaped-skill'));

    setBundledSkillsDir(path.join(tmpDir, 'no-bundled'));
    const sr = new SkillRegistry();
    sr.loadDefaults(repo);

    expect(sr.get('local-workflow')).toBeDefined();
    expect(sr.get('local-workflow')?.source).toBe('project');
    expect(sr.get('escaped-skill')).toBeUndefined();
  });

  it('reads bundled companion resources via read_skill_resource and blocks path traversal', async () => {
    const bundled = path.join(tmpDir, 'bundled');
    const skillDir = path.join(bundled, 'demo-skill');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: demo-skill\ndescription: Demo skill with resources\n---\n\nBody.`,
    );
    fs.writeFileSync(path.join(skillDir, 'references', 'doc.md'), 'REFERENCE_CONTENT');
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'OUTSIDE_SECRET');

    setBundledSkillsDir(bundled);
    const sr = new SkillRegistry();
    sr.loadBuiltins();
    setSkillResourceRegistryProvider(() => sr);

    const ctx = {
      sessionId: 's1',
      messageId: 'm1',
      agentId: 'sisyphus' as const,
      abort: new AbortController().signal,
      cwd: tmpDir,
    };

    const listed = await readSkillResourceTool.execute({ skill: 'demo-skill' }, ctx);
    expect(listed.success).toBe(true);
    expect(listed.output).toContain('references/doc.md');

    const readOk = await readSkillResourceTool.execute({ skill: 'demo-skill', path: 'references/doc.md' }, ctx);
    expect(readOk.success).toBe(true);
    expect(readOk.output).toBe('REFERENCE_CONTENT');

    const traversal = await readSkillResourceTool.execute({ skill: 'demo-skill', path: '../../secret.txt' }, ctx);
    expect(traversal.success).toBe(false);
    expect(traversal.output).toContain('Path traversal');

    // Primary SKILL.md can be loaded via read_skill_resource, and formatForPrompt points bundled skills to it
    const skillMd = await readSkillResourceTool.execute({ skill: 'demo-skill', path: 'SKILL.md' }, ctx);
    expect(skillMd.success).toBe(true);
    expect(skillMd.output).toContain('Demo skill with resources');
    expect(sr.formatForPrompt()).toContain('read_skill_resource(skill="demo-skill", path="SKILL.md")');
  });

  it('rejects readResource if a loaded skill directory is replaced with a symlink to an external directory', () => {
    const skillsRoot = path.join(tmpDir, 'skills-root');
    const skillDir = path.join(skillsRoot, 'mutable-skill');
    const externalDir = path.join(tmpDir, 'external-secrets');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: mutable-skill\ndescription: Skill loaded before swap\n---\n\nBody.`,
    );
    fs.writeFileSync(path.join(skillDir, 'note.md'), 'ORIGINAL_NOTE');
    fs.writeFileSync(path.join(externalDir, 'note.md'), 'STOLEN_EXTERNAL_DATA');

    const sr = new SkillRegistry();
    sr.loadFromDir(skillsRoot, 'project', skillsRoot);
    expect(sr.readResource('mutable-skill', 'note.md')).toMatchObject({ ok: true, content: 'ORIGINAL_NOTE' });

    // Live edit inside canonical skill directory continues to work in getContent()
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: mutable-skill\ndescription: Skill loaded before swap\n---\n\nLive updated body.`,
    );
    expect(sr.getContent('mutable-skill')?.trim()).toBe('Live updated body.');

    // Replace the loaded skill directory with a symlink pointing outside
    fs.rmSync(skillDir, { recursive: true, force: true });
    fs.symlinkSync(externalDir, skillDir);

    const swapped = sr.readResource('mutable-skill', 'note.md');
    expect(swapped.ok).toBe(false);
    if (!swapped.ok) {
      expect(swapped.error).toContain('changed or was replaced');
    }
    expect(sr.getContent('mutable-skill')).toBeUndefined();
  });

  it('isolates in-flight runs from workspace switches via run-bound SkillRegistry snapshots', async () => {
    const { bindSkillRegistryForRun, unbindSkillRegistryForRun } = await import('./tools/skill-resources');
    const projA = path.join(tmpDir, 'proj-a');
    const projB = path.join(tmpDir, 'proj-b');
    fs.mkdirSync(path.join(projA, '.git'), { recursive: true });
    fs.mkdirSync(path.join(projB, '.git'), { recursive: true });
    fs.mkdirSync(path.join(projA, '.vibe', 'skills', 'shared-skill'), { recursive: true });
    fs.mkdirSync(path.join(projB, '.vibe', 'skills', 'shared-skill'), { recursive: true });

    fs.writeFileSync(
      path.join(projA, '.vibe', 'skills', 'shared-skill', 'SKILL.md'),
      `---\nname: shared-skill\ndescription: Project A skill\n---\n\nA body.`,
    );
    fs.writeFileSync(path.join(projA, '.vibe', 'skills', 'shared-skill', 'ref.md'), 'FROM_PROJECT_A');

    fs.writeFileSync(
      path.join(projB, '.vibe', 'skills', 'shared-skill', 'SKILL.md'),
      `---\nname: shared-skill\ndescription: Project B skill\n---\n\nB body.`,
    );
    fs.writeFileSync(path.join(projB, '.vibe', 'skills', 'shared-skill', 'ref.md'), 'FROM_PROJECT_B');

    setBundledSkillsDir(path.join(tmpDir, 'no-bundled'));
    const srA = new SkillRegistry();
    srA.loadDefaults(projA);
    const srB = new SkillRegistry();
    srB.loadDefaults(projB);

    // Start run in Project A, then switch global registry to Project B mid-run
    bindSkillRegistryForRun('req-proj-a', srA, projA);
    setSkillResourceRegistryProvider(() => srB);
    try {
      const res = await readSkillResourceTool.execute(
        { skill: 'shared-skill', path: 'ref.md' },
        {
          sessionId: 's-a',
          messageId: 'req-proj-a',
          agentId: 'sisyphus',
          abort: new AbortController().signal,
          cwd: projA,
        },
      );
      expect(res.success).toBe(true);
      expect(res.output).toBe('FROM_PROJECT_A');
    } finally {
      unbindSkillRegistryForRun('req-proj-a');
    }
  });
});
