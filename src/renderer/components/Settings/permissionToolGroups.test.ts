import { describe, it, expect } from 'vitest';
import {
  classifyToolGroup,
  buildGroupedPermissionTools,
  setToolsInRiskySet,
} from './permissionToolGroups';

describe('permissionToolGroups', () => {
  const sampleAllTools = [
    'bash',
    'process_start',
    'write_file',
    'edit_file',
    'read_file',
    'glob',
    'git_commit',
    'git_status',
    'gdb_run',
    'hex_inspect',
    'email_send',
    'email_read',
    'browser_click',
    'delegate',
  ];

  const defaultRisky = new Set(['bash', 'write_file', 'edit_file', 'git_commit', 'gdb_run', 'email_send']);

  it('classifies tools into logical capability groups including unified bash shell', () => {
    expect(classifyToolGroup('bash')).toBe('shell');
    expect(classifyToolGroup('process_start')).toBe('shell');
    expect(classifyToolGroup('write_file')).toBe('files');
    expect(classifyToolGroup('git_commit')).toBe('git');
    expect(classifyToolGroup('browser_click')).toBe('browser');
    expect(classifyToolGroup('gdb_run')).toBe('security');
    expect(classifyToolGroup('email_send')).toBe('integrations');
    expect(classifyToolGroup('delegate')).toBe('other');
  });

  it('hides unchecked read-only tools by default while keeping all gated/default-gated tools visible', () => {
    const groups = buildGroupedPermissionTools({
      allTools: sampleAllTools,
      riskyTools: defaultRisky,
      defaultRiskyTools: defaultRisky,
      showReadOnly: false,
    });

    const shell = groups.find((g) => g.id === 'shell');
    expect(shell?.tools).toEqual(['bash']);
    expect(shell?.hiddenReadOnlyCount).toBe(1); // process_start

    const files = groups.find((g) => g.id === 'files');
    expect(files?.tools).toEqual(['edit_file', 'write_file']);
    expect(files?.hiddenReadOnlyCount).toBe(2); // read_file, glob

    // Browser and other have no gated tools, so they are cleanly omitted until showReadOnly is toggled
    expect(groups.find((g) => g.id === 'browser')).toBeUndefined();
    expect(groups.find((g) => g.id === 'other')).toBeUndefined();
  });

  it('reveals all tools per group when showReadOnly is true or when filtering by search query', () => {
    const allGroups = buildGroupedPermissionTools({
      allTools: sampleAllTools,
      riskyTools: defaultRisky,
      defaultRiskyTools: defaultRisky,
      showReadOnly: true,
    });
    expect(allGroups.find((g) => g.id === 'files')?.tools).toEqual([
      'edit_file',
      'write_file',
      'glob',
      'read_file',
    ]);
    expect(allGroups.find((g) => g.id === 'browser')?.tools).toEqual(['browser_click']);

    const searched = buildGroupedPermissionTools({
      allTools: sampleAllTools,
      riskyTools: defaultRisky,
      defaultRiskyTools: defaultRisky,
      showReadOnly: false,
      query: 'read_file',
    });
    expect(searched).toHaveLength(1);
    expect(searched[0].id).toBe('files');
    expect(searched[0].tools).toEqual(['read_file']);
  });

  it('supports bulk group-level gating and ungating without affecting other groups', () => {
    const gatedMore = setToolsInRiskySet(defaultRisky, ['process_start', 'bash'], true);
    expect(gatedMore).toContain('process_start');
    expect(gatedMore).toContain('write_file');

    const ungatedFiles = setToolsInRiskySet(new Set(gatedMore), ['write_file', 'edit_file'], false);
    expect(ungatedFiles).not.toContain('write_file');
    expect(ungatedFiles).not.toContain('edit_file');
    expect(ungatedFiles).toContain('bash');
  });
});
