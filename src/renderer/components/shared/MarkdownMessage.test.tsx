// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  AssistantContent,
  StructuredToolCallBlock,
  formatStructuredToolArgs,
  hasInlineXmlToolCall,
} from './MarkdownMessage';

describe('MarkdownMessage gold tool call blocks', () => {
  it('formatStructuredToolArgs formats command/path/extra args cleanly', () => {
    expect(formatStructuredToolArgs({ command: 'npm test' })).toBe('npm test');
    expect(formatStructuredToolArgs({ path: 'src/index.ts', offset: 10, limit: 50 })).toBe(
      'src/index.ts\n(offset=10, limit=50)',
    );
    expect(formatStructuredToolArgs({ custom: 42 })).toContain('"custom": 42');
    expect(formatStructuredToolArgs(undefined)).toBe('');
  });

  it('hasInlineXmlToolCall detects inline XML tool blocks to prevent duplicates', () => {
    expect(hasInlineXmlToolCall('Running:\n<bash><command>ls -la</command></bash>', 'bash')).toBe(true);
    expect(hasInlineXmlToolCall('Let me check that file.', 'read_file')).toBe(false);
    expect(hasInlineXmlToolCall('', 'bash')).toBe(false);
  });

  it('StructuredToolCallBlock renders consistent gold/yellow header and body for structured native tool calls', () => {
    const { container } = render(
      <StructuredToolCallBlock toolName="bash" args={{ command: 'git status' }} />,
    );
    expect(screen.getByText('⟫ bash')).toBeTruthy();
    expect(screen.getByText('git status')).toBeTruthy();
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain('bg-yellow/5');
    expect(wrapper.className).toContain('border-yellow/25');
  });

  it('AssistantContent renders gold/yellow blocks for inline XML tool calls including newer tools', () => {
    const { container } = render(
      <AssistantContent content={'Checking binary:\n<gdb_run><path>./vuln</path></gdb_run>'} />,
    );
    expect(screen.getByText('⟫ gdb run')).toBeTruthy();
    expect(screen.getByText('./vuln')).toBeTruthy();
    expect(container.querySelector('.bg-yellow\\/5')).toBeTruthy();
  });
});
