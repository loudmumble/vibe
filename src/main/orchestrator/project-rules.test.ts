import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadProjectRules, UNTRUSTED_WORKSPACE_RULES_BANNER } from './project-rules';

describe('UNTRUSTED_WORKSPACE_RULES_BANNER', () => {
  it('clearly documents advisory-only status and non-overridable security controls', () => {
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('Advisory only');
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('~/.vibe/permissions.json');
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('approval cards');
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('hard-blocked paths');
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('vibe-agent');
    expect(UNTRUSTED_WORKSPACE_RULES_BANNER).toContain('sandbox boundaries');
  });
});

describe('loadProjectRules', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-project-rules-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns empty result when cwd has no rule files or does not exist', () => {
    expect(loadProjectRules(tmpRoot)).toEqual({ combined: '', files: [] });
    expect(loadProjectRules(path.join(tmpRoot, 'does-not-exist'))).toEqual({
      combined: '',
      files: [],
    });
  });

  it('stops at cwd when not inside a git repository', () => {
    const parent = path.join(tmpRoot, 'parent');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });
    fs.writeFileSync(path.join(parent, 'CLAUDE.md'), 'PARENT_SHOULD_NOT_LOAD');
    fs.writeFileSync(path.join(child, 'CLAUDE.md'), 'CHILD_RULE');

    const res = loadProjectRules(child);
    expect(res.combined).toContain(UNTRUSTED_WORKSPACE_RULES_BANNER);
    expect(res.combined).toContain('CHILD_RULE');
    expect(res.combined).not.toContain('PARENT_SHOULD_NOT_LOAD');
    expect(res.files).toHaveLength(1);
  });

  it('walks from git repo root down to cwd collecting AGENTS.md, CLAUDE.md, and sorted .vibe/rules/*.md', () => {
    const repo = path.join(tmpRoot, 'repo');
    const sub = path.join(repo, 'packages', 'web');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.vibe', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(sub, '.vibe', 'rules'), { recursive: true });

    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'ROOT_AGENTS');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'ROOT_CLAUDE');
    fs.writeFileSync(path.join(repo, '.vibe', 'rules', '02-style.md'), 'ROOT_RULE_02');
    fs.writeFileSync(path.join(repo, '.vibe', 'rules', '01-arch.md'), 'ROOT_RULE_01');
    fs.writeFileSync(path.join(repo, '.vibe', 'rules', 'ignored.txt'), 'NOT_MARKDOWN');

    fs.writeFileSync(path.join(sub, 'AGENTS.md'), 'SUB_AGENTS');
    fs.writeFileSync(path.join(sub, '.vibe', 'rules', '10-web.md'), 'SUB_RULE_10');

    const res = loadProjectRules(sub);

    expect(res.combined.startsWith(UNTRUSTED_WORKSPACE_RULES_BANNER)).toBe(true);
    expect(res.combined).not.toContain('NOT_MARKDOWN');
    expect(res.files).toHaveLength(6);

    // Verify parent-to-child and sorted ordering
    const order = [
      res.combined.indexOf('ROOT_AGENTS'),
      res.combined.indexOf('ROOT_CLAUDE'),
      res.combined.indexOf('ROOT_RULE_01'),
      res.combined.indexOf('ROOT_RULE_02'),
      res.combined.indexOf('SUB_AGENTS'),
      res.combined.indexOf('SUB_RULE_10'),
    ];
    for (const idx of order) {
      expect(idx).toBeGreaterThan(-1);
    }
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).toBeGreaterThan(order[i - 1]);
    }
  });

  it('supports .git as a file (git worktrees / submodules)', () => {
    const repo = path.join(tmpRoot, 'worktree');
    const nested = path.join(repo, 'src');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: /some/other/path');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'WORKTREE_ROOT_RULE');

    const res = loadProjectRules(nested);
    expect(res.combined).toContain('WORKTREE_ROOT_RULE');
    expect(res.files).toHaveLength(1);
  });

  it('deduplicates symlinked rule files within the repo by realpath', () => {
    const repo = path.join(tmpRoot, 'dedup-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const claudePath = path.join(repo, 'CLAUDE.md');
    const agentsPath = path.join(repo, 'AGENTS.md');
    fs.writeFileSync(claudePath, 'SHARED_RULE_BODY');
    fs.symlinkSync(claudePath, agentsPath);

    const res = loadProjectRules(repo);
    expect(res.files).toHaveLength(1);
    const occurrences = res.combined.split('SHARED_RULE_BODY').length - 1;
    expect(occurrences).toBe(1);
  });

  it('ignores symlinks that escape the repository root', () => {
    const outsideFile = path.join(tmpRoot, 'secret-outside.md');
    fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE_CONTENT');

    const repo = path.join(tmpRoot, 'escape-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.vibe', 'rules'), { recursive: true });

    fs.symlinkSync(outsideFile, path.join(repo, 'CLAUDE.md'));
    fs.symlinkSync(outsideFile, path.join(repo, '.vibe', 'rules', '01-escape.md'));
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'SAFE_IN_REPO_RULE');

    const res = loadProjectRules(repo);
    expect(res.combined).toContain('SAFE_IN_REPO_RULE');
    expect(res.combined).not.toContain('SECRET_OUTSIDE_CONTENT');
    expect(res.files).toHaveLength(1);
  });

  it('skips empty and whitespace-only rule files', () => {
    const repo = path.join(tmpRoot, 'empty-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '   \n\t  ');

    const res = loadProjectRules(repo);
    expect(res).toEqual({ combined: '', files: [] });
  });

  it('truncates gracefully to maxChars while keeping the untrusted workspace banner intact', () => {
    const repo = path.join(tmpRoot, 'truncate-repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'A'.repeat(5000));

    const res = loadProjectRules(repo, { maxChars: 600 });
    expect(res.combined.startsWith(UNTRUSTED_WORKSPACE_RULES_BANNER)).toBe(true);
    expect(res.combined.length).toBeLessThanOrEqual(600);
    expect(res.combined).toContain('[...project rules truncated to fit budget]');
  });

  it('loads hierarchical CONTEXT.md alongside AGENTS.md and CLAUDE.md while enforcing repo-root jail', () => {
    const repo = path.join(tmpRoot, 'icm-repo');
    const stage = path.join(repo, 'stages', '01-intake');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(stage, { recursive: true });

    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'ROOT_AGENTS_L0');
    fs.writeFileSync(path.join(repo, 'CONTEXT.md'), 'ROOT_CONTEXT_L1');
    fs.writeFileSync(path.join(stage, 'CONTEXT.md'), 'STAGE_CONTEXT_L2');

    const res = loadProjectRules(stage);
    expect(res.combined.startsWith(UNTRUSTED_WORKSPACE_RULES_BANNER)).toBe(true);
    expect(res.files).toHaveLength(3);
    expect(res.combined.indexOf('ROOT_AGENTS_L0')).toBeLessThan(res.combined.indexOf('ROOT_CONTEXT_L1'));
    expect(res.combined.indexOf('ROOT_CONTEXT_L1')).toBeLessThan(res.combined.indexOf('STAGE_CONTEXT_L2'));
  });

  it('reserves character budget for AGENTS.md and .vibe/rules/*.md before adding a large root CONTEXT.md', () => {
    const repo = path.join(tmpRoot, 'budget-repo');
    const nested = path.join(repo, 'packages', 'core');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.vibe', 'rules'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });

    fs.writeFileSync(path.join(repo, 'CONTEXT.md'), 'HUGE_ROOT_CONTEXT '.repeat(800));
    fs.writeFileSync(path.join(repo, '.vibe', 'rules', '01-security.md'), 'CRITICAL_SECURITY_RULE');
    fs.writeFileSync(path.join(nested, 'AGENTS.md'), 'NESTED_AGENTS_RULE');

    const res = loadProjectRules(nested, { maxChars: 600 });
    expect(res.combined).toContain('CRITICAL_SECURITY_RULE');
    expect(res.combined).toContain('NESTED_AGENTS_RULE');
    expect(res.combined.length).toBeLessThanOrEqual(600);
  });

  it('reads all primary rules before CONTEXT.md so a symlinked root CONTEXT.md alias cannot skip a deeper AGENTS.md', () => {
    const repo = path.join(tmpRoot, 'alias-repo');
    const nested = path.join(repo, 'sub');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });

    fs.writeFileSync(path.join(nested, 'AGENTS.md'), 'DEEP_PRIMARY_RULE');
    fs.symlinkSync(path.join(nested, 'AGENTS.md'), path.join(repo, 'CONTEXT.md'));

    const res = loadProjectRules(nested, { maxChars: 450 });
    expect(res.combined).toContain('DEEP_PRIMARY_RULE');
    expect(res.files).toEqual([path.join(nested, 'AGENTS.md')]);
  });
});
