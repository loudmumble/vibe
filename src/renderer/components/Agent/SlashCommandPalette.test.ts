import { describe, it, expect } from 'vitest';
import {
  buildSlashCommandItems,
  extractSlashQuery,
  filterSlashCommands,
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
});
