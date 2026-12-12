import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PromptTemplateRegistry } from './prompt-templates';
import { SkillRegistry } from './skills';
import { expandSlashCommand } from './slash-expander';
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
      expect(res.expanded).toBe(raw);
    }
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
  });
});
