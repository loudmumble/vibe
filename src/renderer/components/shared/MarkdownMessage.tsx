import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SyntaxHighlighter } from '../../utils/prismLight';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';

// ---------------------------------------------------------------------------
// CopyButton — clipboard copy with ephemeral ✓ feedback
// ---------------------------------------------------------------------------

const CopyButton: React.FC<{ code: string }> = ({ code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <button
      onClick={handleCopy}
      className="absolute top-2 right-2 z-10 text-[10px] px-1.5 py-0.5 bg-surface1/80 text-subtext0 hover:text-text hover:bg-surface2 rounded transition-colors font-mono"
      title="Copy code to clipboard"
    >
      {copied ? '✓ Copied' : '⎘ Copy'}
    </button>
  );
};

// ---------------------------------------------------------------------------
// MarkdownMessage — shared ReactMarkdown renderer with syntax highlighting
// ---------------------------------------------------------------------------

export const MarkdownMessage: React.FC<{ content: string }> = React.memo(({ content }) => (
  <div className="prose prose-invert prose-sm max-w-none select-text">
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code({ className, children, ...props }) {
          const match = /language-(\w+)/.exec(className || '');
          const codeStr = String(children).replace(/\n$/, '');
          if (match) {
            return (
              <div className="relative">
                <CopyButton code={codeStr} />
                <SyntaxHighlighter
                  style={oneDark}
                  language={match[1]}
                  PreTag="div"
                  className="rounded-md my-2"
                >
                  {codeStr}
                </SyntaxHighlighter>
              </div>
            );
          }
          return (
            <code className="bg-surface1 px-1 py-0.5 rounded text-sm font-mono text-green-400" {...props}>
              {children}
            </code>
          );
        },
        pre({ children }) {
          return <>{children}</>;
        },
        table({ children }) {
          return (
            <div className="overflow-x-auto my-2">
              <table className="min-w-full border border-[var(--border-primary)] text-xs">
                {children}
              </table>
            </div>
          );
        },
        thead({ children }) {
          return <thead className="bg-[var(--bg-tertiary)]">{children}</thead>;
        },
        th({ children }) {
          return (
            <th className="px-2 py-1 text-left text-[var(--text-secondary)] border-b border-[var(--border-primary)] font-medium whitespace-nowrap">
              {children}
            </th>
          );
        },
        td({ children }) {
          return (
            <td className="px-2 py-1 border-b border-[var(--border-primary)]/50 text-[var(--text-primary)]">
              {children}
            </td>
          );
        },
        tr({ children }) {
          return <tr className="even:bg-[var(--bg-tertiary)]/30">{children}</tr>;
        },
      }}
    >
      {content}
    </ReactMarkdown>
  </div>
));
MarkdownMessage.displayName = 'MarkdownMessage';

// ---------------------------------------------------------------------------
// AssistantContent — renders assistant messages with styled gold blocks for
// XML-format tool calls emitted by local models (bash, read_file, etc.)
// ---------------------------------------------------------------------------

const TOOL_NAMES = [
  'bash', 'shell_execute',
  'read_file', 'write_file', 'edit_file',
  'list_dir', 'glob', 'search_code', 'search',
  'delegate', 'binary_analyze', 'decompile',
  'semantic_search', 'find_files', 'grep',
];

const TOOL_NAMES_PAT = TOOL_NAMES.join('|');

// Extract the primary human-readable argument from an XML tool body
function extractPrimaryArg(body: string): string {
  const argTags = ['command', 'cmd', 'path', 'task', 'content', 'query', 'pattern', 'input'];
  for (const tag of argTags) {
    const m = body.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));
    if (m) return m[1].trim();
  }
  return body.replace(/<[^>]+>/g, '').trim();
}

const ToolCallBlock: React.FC<{ toolName: string; body: string }> = ({ toolName, body }) => {
  const [copied, setCopied] = useState(false);
  const primaryArg = extractPrimaryArg(body) || body.trim();
  const label = toolName.replace(/_/g, ' ');

  const handleCopy = () => {
    navigator.clipboard.writeText(primaryArg).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <div className="my-1.5 rounded border border-yellow/25 bg-yellow/5 overflow-hidden font-mono text-xs">
      <div className="flex items-center justify-between px-2 py-0.5 bg-yellow/10 border-b border-yellow/20">
        <span className="text-[9px] font-bold text-yellow/80 uppercase tracking-widest">⟫ {label}</span>
        <button
          onClick={handleCopy}
          className="text-[9px] text-yellow/50 hover:text-yellow px-1 py-0.5 rounded transition-colors"
          title="Copy"
        >
          {copied ? '✓' : '⎘'}
        </button>
      </div>
      <pre className="px-2 py-1.5 text-yellow/90 whitespace-pre-wrap break-all leading-relaxed m-0 bg-transparent">
        {primaryArg}
      </pre>
    </div>
  );
};

export const AssistantContent: React.FC<{ content: string }> = ({ content }) => {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;

  // \1 backreference ensures close tag matches open tag
  const re = new RegExp(`<(${TOOL_NAMES_PAT})([^>]*)>([\\s\\S]*?)<\\/\\1>`, 'g');
  let match: RegExpExecArray | null;

  while ((match = re.exec(content)) !== null) {
    const textBefore = content.slice(lastIndex, match.index).trim();
    if (textBefore) {
      parts.push(<MarkdownMessage key={`txt-${lastIndex}`} content={textBefore} />);
    }
    parts.push(
      <ToolCallBlock key={`tool-${match.index}`} toolName={match[1]} body={match[3]} />
    );
    lastIndex = match.index + match[0].length;
  }

  const tail = content.slice(lastIndex).trim();
  if (tail) {
    parts.push(<MarkdownMessage key={`txt-${lastIndex}`} content={tail} />);
  }

  if (parts.length === 0) return <MarkdownMessage content={content} />;
  return <>{parts}</>;
};

export default MarkdownMessage;
