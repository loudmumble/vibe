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
  expect(Array.from(container.querySelectorAll('p'), el => el.textContent)).toEqual(['Saved', 'Finished']);
  expect(container.querySelectorAll('div[class*="text-green"] p')).toHaveLength(2);
  expect(container.querySelector('[class*="yellow"]')).toBeNull();
});

it('keeps execution gold and returned text green in restored chat entries', () => {
  const { container } = render(<ChatTranscript entries={[
    { id: '1', role: 'user', text: 'Try `pwd`\n\n```sh\npwd\n```' },
    { id: '2', role: 'tool', tool: { id: '2', name: 'bash', args: 'pwd', result: '/tmp', status: 'done' } },
    { id: '3', role: 'tool', tool: { id: '3', name: 'task_complete', args: { summary: '1. First\n2. Second' }, result: 'Task marked as complete. Summary: 1. First\n2. Second', status: 'done' } },
  ]} />);
  expect(container.querySelectorAll('.bg-mauve code')).toHaveLength(2);
  expect(container.querySelectorAll('ol')).toHaveLength(2);
  expect(container.querySelectorAll('ol > li')).toHaveLength(4);
  const blocks = container.querySelectorAll('pre');
  expect(Array.from(blocks, el => el.className.includes('text-green'))).toEqual([false, true]);
  expect(blocks[0].className).toContain('text-yellow');
});

it('preserves numbered Markdown in serialized and XML completion summaries', () => {
  const summary = '1. Run `pwd`\n2. **Verify**';
  const { container } = render(<>
    <StructuredToolCallBlock toolName="task_complete" args={JSON.stringify({ summary })} />
    <AssistantContent content={`<task_complete><summary>${summary}</summary></task_complete>`} />
  </>);
  expect(container.querySelectorAll('ol > li')).toHaveLength(4);
  expect(container.querySelectorAll('ol code')).toHaveLength(2);
  expect(container.querySelectorAll('ol strong')).toHaveLength(2);
  expect(container.querySelectorAll('[class*="text-green"] ol')).toHaveLength(2);
});

it('allows formatting and tables only in completion HTML', () => {
  const summary = '<ol><li><em>First</em></li></ol>\n\n<table><tr><td>Ready</td></tr></table>';
  const { container, rerender } = render(<StructuredToolCallBlock toolName="task_complete" args={{ summary }} />);
  expect(container.querySelector('ol li em')?.textContent).toBe('First');
  expect(container.querySelector('table td')?.textContent).toBe('Ready');
  rerender(<UserPrompt content={summary} />);
  expect(container.querySelector('ol, table')).toBeNull();
});

it('removes active content, attributes and navigation from rich summaries', () => {
  const summary = '<strong style="color:red" onclick="noop()">Keep</strong> <a href="/local">label</a> <img src="/image">\n\n<script>discard</script>\n\n[link](/local)';
  const { container } = render(<StructuredToolCallBlock toolName="task_complete" args={{ summary }} />);
  expect(container.querySelector('strong')?.textContent).toBe('Keep');
  expect(container.querySelector('script, img, a, [style], [onclick], [href], [src]')).toBeNull();
  expect(container.querySelector('.prose')?.textContent).not.toContain('discard');
});

it('decodes only the outer summary envelope', () => {
  const summary = '{"summary":"Keep","details":"Keep too"}';
  const { container } = render(<StructuredToolCallBlock toolName="task_complete" args={{ summary }} />);
  expect(container.querySelector('p')?.textContent).toBe(summary);
});

it('keeps prompt list markers and suppresses navigation and image requests', () => {
  const content = '1. [First](/one)\n2. Second ![image](/two)';
  const { container } = render(<UserPrompt content={content} />);
  expect(container.querySelectorAll('ol > li')).toHaveLength(2);
  expect(container.querySelector('ol')?.parentElement?.className).toContain('[&_ol]:list-decimal');
  expect(container.textContent).toContain('First (/one)');
  expect(container.textContent).toContain('image (/two)');
  expect(container.querySelector('a, img')).toBeNull();
});

it('keeps assistant citations independent of inline execution blocks', () => {
  const { container, rerender } = render(<AssistantContent content="[Docs](/docs)" />);
  expect(container.querySelector('a')?.getAttribute('href')).toBe('/docs');
  rerender(<AssistantContent content="[Docs](/docs) <bash>pwd</bash>" />);
  expect(container.querySelector('a')?.getAttribute('href')).toBe('/docs');
});

it('keeps raw preformatted whitespace and provides inert summary sources', () => {
  const summary = '<pre>first\n  second</pre>\n\n[Docs](/docs)\n\n```sh\npwd\n```';
  const { container } = render(<StructuredToolCallBlock toolName="task_complete" args={{ summary }} />);
  expect(container.querySelector('pre')?.textContent).toBe('first\n  second');
  expect(container.querySelector('code')?.textContent).toBe('pwd');
  expect(container.querySelector('details')?.textContent).toContain('[Docs](/docs)');
  expect(container.querySelector('a')).toBeNull();
});

it('displays local prompt destinations as text without changing assistant URL filtering', () => {
  const content = '[source](file:///tmp/example.ts) ![preview](file:///tmp/preview.png)';
  const { container, rerender } = render(<UserPrompt content={content} />);
  expect(container.textContent).toContain('source (file:///tmp/example.ts)');
  expect(container.textContent).toContain('preview (file:///tmp/preview.png)');
  expect(container.querySelector('a, img, [src], [href]')).toBeNull();
  rerender(<AssistantContent content={content} />);
  expect(container.querySelector('[href^="file:"], [src^="file:"]')).toBeNull();
});

it('shows link and image titles as selectable text in both prompt layouts', () => {
  const text = '[Read](/file "Check first") ![Preview](/pic "Review later")';
  const { container } = render(<>
    <UserPrompt content={text} />
    <ChatTranscript entries={[{ id: 'saved', role: 'user', text }]} />
  </>);
  for (const layout of Array.from(container.children)) {
    expect(layout.textContent).toContain('Read (/file) “Check first”');
    expect(layout.textContent).toContain('Preview (/pic) “Review later”');
    expect(layout.querySelector('a, img')).toBeNull();
  }
});
