// @vitest-environment jsdom
import React from 'react';
import { ChatTranscript } from './useChatSession';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  AssistantContent,
  UserPrompt,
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

it('renders raw saved prompts inside the mauve user bubble', () => {
  const content = 'Run `pwd`\n\n```bash\necho ok\n```\n\n```\na\nb\n```';
  const { container } = render(<UserPrompt content={content} />);
  const bubble = container.firstElementChild!;
  expect(bubble.classList.contains('bg-mauve/20')).toBe(true);
  expect(Array.from(bubble.querySelectorAll('code'), el => el.textContent)).toEqual(['pwd', 'echo ok', 'a\nb']);
});

it('renders structured and inline completion summaries in green', () => {
  const { container } = render(<>
    <StructuredToolCallBlock toolName="task_complete" args={{ summary: 'Saved' }} />
    <AssistantContent content="<task_complete><summary>Finished</summary></task_complete>" />
  </>);
  expect(Array.from(container.querySelectorAll('pre'), el => el.textContent)).toEqual(['Saved', 'Finished']);
  expect(container.querySelectorAll('pre[class*="text-green"]')).toHaveLength(2);
  expect(container.querySelector('[class*="yellow"]')).toBeNull();
});

it('keeps execution gold and returned text green in restored chat entries', () => {
  const { container } = render(<ChatTranscript entries={[
    { id: '1', role: 'user', text: 'Try `pwd`\n\n```sh\npwd\n```' },
    { id: '2', role: 'tool', tool: { id: '2', name: 'bash', args: 'pwd', result: '/tmp', status: 'done' } },
    { id: '3', role: 'tool', tool: { id: '3', name: 'task_complete', args: { summary: 'Done' }, result: 'Done', status: 'done' } },
  ]} />);
  expect(container.querySelectorAll('.bg-mauve code')).toHaveLength(2);
  const blocks = container.querySelectorAll('pre');
  expect(Array.from(blocks, el => el.className.includes('text-green'))).toEqual([false, true, true, true]);
  expect(blocks[0].className).toContain('text-yellow');
});
