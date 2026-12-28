import { describe, it, expect } from 'vitest';
import {
  applyWorkflowPrefix,
  buildSlashCommandItems,
  detectActiveWorkflowPrefix,
  extractSlashQuery,
  filterSlashCommands,
  isProtectedPlanInput,
  stripWorkflowPrefix,
} from './SlashCommandPalette';

describe('SlashCommandPalette helpers', () => {
  const templates = [
    { name: 'speckit.specify', description: 'Spec workflow', source: 'builtin', category: 'speckit' as const },
    { name: 'simplify', description: 'Clean up code', source: 'builtin', category: 'review' as const, composerButton: true, hotkey: 'Alt+S' },
  ];
  const skills = [
    { name: 'vplan', description: 'Structured plan', source: 'builtin', category: 'design' as const, aliases: ['vibeplan', 'vibe-plan'] },
    { name: 'simplify', description: 'Duplicate skill should yield to template', source: 'user', category: 'custom' as const },
  ];

  it('merges templates and skills with templates winning on name collision', () => {
    const items = buildSlashCommandItems(templates, skills);
    expect(items.map((i) => i.name)).toEqual(['simplify', 'speckit.specify', 'vplan']);
    const simplify = items.find((i) => i.name === 'simplify');
    expect(simplify?.kind).toBe('template');
    expect(simplify?.composerButton).toBe(true);
  });

  it('extracts query only for leading slash token without spaces or path separators', () => {
    expect(extractSlashQuery('/')).toBe('');
    expect(extractSlashQuery('/vpl')).toBe('vpl');
    expect(extractSlashQuery('/speckit.sp')).toBe('speckit.sp');
    expect(extractSlashQuery('/vplan arg')).toBeNull();
    expect(extractSlashQuery('/etc/hosts')).toBeNull();
    expect(extractSlashQuery('hello')).toBeNull();
  });

  it('matches commands by name, alias, category, and description', () => {
    const items = buildSlashCommandItems(templates, skills);
    expect(filterSlashCommands(items, 'vibeplan')[0]?.name).toBe('vplan');
    expect(filterSlashCommands(items, 'spec')[0]?.name).toBe('speckit.specify');
    expect(filterSlashCommands(items, 'review')[0]?.name).toBe('simplify');
  });

  it('detects, applies, swaps, and strips quick workflow prefixes while preserving typed text', () => {
    const quick = ['plan', 'goal', 'review', 'simplify'];

    expect(detectActiveWorkflowPrefix('/plan refactor auth', quick)).toBe('plan');
    expect(detectActiveWorkflowPrefix('/PLAN', quick)).toBe('plan');
    expect(detectActiveWorkflowPrefix('/plan\nline 2', quick)).toBe('plan');
    expect(detectActiveWorkflowPrefix('/etc/hosts', quick)).toBeNull();
    expect(detectActiveWorkflowPrefix('/unknown foo', quick)).toBeNull();
    expect(detectActiveWorkflowPrefix('plain prompt', quick)).toBeNull();

    expect(applyWorkflowPrefix('', 'plan', quick)).toBe('/plan ');
    expect(applyWorkflowPrefix('refactor auth', 'plan', quick)).toBe('/plan refactor auth');
    expect(applyWorkflowPrefix('/goal refactor auth', 'plan', quick)).toBe('/plan refactor auth');
    expect(applyWorkflowPrefix('/goal ', 'review', quick)).toBe('/review ');

    expect(stripWorkflowPrefix('/plan refactor auth', quick)).toBe('refactor auth');
    expect(stripWorkflowPrefix('/plan ', quick)).toBe('');
    expect(stripWorkflowPrefix('plain prompt', quick)).toBe('plain prompt');
    expect(stripWorkflowPrefix('/etc/hosts', quick)).toBe('/etc/hosts');
  });

  it('resolves eligible workflow aliases to canonical names and strips alias tokens when replacing', () => {
    const eligibleSpecs = [
      { name: 'plan', aliases: ['p'] },
      { name: 'goal' },
      { name: 'vplan', aliases: ['vibeplan', 'vibe-plan'] },
      { name: 'review' },
    ];

    expect(detectActiveWorkflowPrefix('/vibeplan refactor auth', eligibleSpecs)).toBe('vplan');
    expect(detectActiveWorkflowPrefix('/VIBE-PLAN design api', eligibleSpecs)).toBe('vplan');
    // Immediate newline only matches commands whose main dispatcher supports multiline (/plan, /goal)
    expect(detectActiveWorkflowPrefix('/p\ndesign api', eligibleSpecs)).toBe('plan');
    expect(detectActiveWorkflowPrefix('/goal\nbuild feature', eligibleSpecs)).toBe('goal');
    expect(detectActiveWorkflowPrefix('/vibe-plan\ndesign api', eligibleSpecs)).toBeNull();
    expect(detectActiveWorkflowPrefix('/review\nnotes', eligibleSpecs)).toBeNull();
    expect(detectActiveWorkflowPrefix('/unlisted-alias foo', eligibleSpecs)).toBeNull();

    expect(stripWorkflowPrefix('/vibeplan refactor auth', eligibleSpecs)).toBe('refactor auth');
    expect(applyWorkflowPrefix('/vibeplan refactor auth', 'plan', eligibleSpecs)).toBe('/plan refactor auth');
    expect(applyWorkflowPrefix('/vibe-plan', 'review', eligibleSpecs)).toBe('/review ');

    expect(isProtectedPlanInput('/plan refactor auth', eligibleSpecs)).toBe(true);
    expect(isProtectedPlanInput('  /plan\nline 2', eligibleSpecs)).toBe(true);
    expect(isProtectedPlanInput('/p refactor auth', eligibleSpecs)).toBe(true);
    expect(isProtectedPlanInput('/review HEAD~1', eligibleSpecs)).toBe(false);

    // Custom project/user plan overrides do not inherit built-in read-only plan protection or multiline matching
    const customOverrideSpecs = [
      { name: 'plan', aliases: ['p'], source: 'project', kind: 'template' as const },
      { name: 'goal', source: 'builtin' },
    ];
    expect(isProtectedPlanInput('/plan mutate docs', customOverrideSpecs)).toBe(false);
    expect(isProtectedPlanInput('/p mutate docs', customOverrideSpecs)).toBe(false);
    expect(detectActiveWorkflowPrefix('/plan\nmultiline', customOverrideSpecs)).toBeNull();
    expect(detectActiveWorkflowPrefix('/plan mutate docs', customOverrideSpecs)).toBe('plan');

    // A custom template named something else that owns `plan` as an alias is also not built-in Plan Mode
    const customAliasedOwner = [
      { name: 'my-planner', aliases: ['plan'], source: 'project', kind: 'template' as const },
    ];
    expect(isProtectedPlanInput('/plan ship feature', customAliasedOwner)).toBe(false);
  });
});
