import { isCompletion, summaryText } from '../../utils/taskCompletion';
import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { type Options } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { SyntaxHighlighter } from '../../utils/prismLight';
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism';

// ---------------------------------------------------------------------------
// CopyButton — clipboard copy with ephemeral ✓ feedback
// ---------------------------------------------------------------------------

const CopyButton: React.FC<{ code: string; label?: string }> = ({ code, label = 'Copy code to clipboard' }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="absolute top-2 right-2 z-10 text-[10px] px-1.5 py-0.5 bg-surface1/80 text-subtext0 hover:text-text hover:bg-surface2 rounded transition-colors font-mono"
      title={label}
      aria-label={label}
    >
      {copied ? '✓ Copied' : '⎘ Copy'}
    </button>
  );
};

// ---------------------------------------------------------------------------
// MarkdownMessage — shared ReactMarkdown renderer with syntax highlighting
// ---------------------------------------------------------------------------

// Parse only completion HTML, then restrict the combined Markdown/HTML tree
// before React renders it. No links, resource URLs or caller-defined styles.
const summarySchema: Options = {
  tagNames: [
    'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's', 'blockquote', 'code', 'pre',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ol', 'ul', 'li',
    'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  ],
  attributes: { ol: ['start'], code: [['className', /^language-[a-z0-9_+-]+$/i]] },
  strip: ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'form'],
};

const REMARK_PLUGINS = [remarkGfm];
const COMPLETION_REHYPE_PLUGINS: React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  rehypeRaw,
  [rehypeSanitize, summarySchema],
];
const EMPTY_REHYPE_PLUGINS: React.ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [];
const IDENTITY_URL_TRANSFORM = (url: string): string => url;

const SHARED_CODE_COMPONENT: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']>['code'] = ({
  className,
  children,
  ...props
}) => {
  const match = /language-(\w+)/.exec(className || '');
  const raw = String(children);
  const codeStr = raw.replace(/\n$/, '');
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
  if (raw.endsWith('\n')) {
    // Lightweight plain fenced code block (logs, diffs, ASCII) — avoids heavy
    // Prism tokenization while preserving copy button and visual styling.
    return (
      <div className="relative">
        <CopyButton code={codeStr} />
        <div className="rounded-md my-2 bg-[#282c34] text-[#abb2bf] p-3 overflow-x-auto text-xs font-mono leading-relaxed">
          <code className="whitespace-pre font-mono">{codeStr}</code>
        </div>
      </div>
    );
  }
  return (
    <code className="bg-surface1 px-1 py-0.5 rounded text-sm font-mono text-green" {...props}>
      {children}
    </code>
  );
};

const SHARED_TABLE_COMPONENTS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']> = {
  code: SHARED_CODE_COMPONENT,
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
};

const DEFAULT_MD_COMPONENTS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']> = {
  ...SHARED_TABLE_COMPONENTS,
  pre({ children }) {
    return <>{children}</>;
  },
};

const PROMPT_MD_COMPONENTS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']> = {
  ...DEFAULT_MD_COMPONENTS,
  a: ({ children, href, title }: React.ComponentProps<'a'>) => (
    <span>{children}{href && href !== children ? ` (${href})` : ''}{title ? ` “${title}”` : ''}</span>
  ),
  img: ({ alt, src, title }: React.ComponentProps<'img'>) => (
    <span>{alt}{src ? ` (${src})` : ''}{title ? ` “${title}”` : ''}</span>
  ),
};

const COMPLETION_MD_COMPONENTS: NonNullable<React.ComponentProps<typeof ReactMarkdown>['components']> = {
  ...SHARED_TABLE_COMPONENTS,
  pre({ children, node }) {
    const child = node?.children[0];
    const highlighted = node?.children.length === 1 && child?.type === 'element' && child.tagName === 'code'
      && (child.properties.className || (child.children[0]?.type === 'text' && child.children[0].value.endsWith('\n')));
    if (!highlighted) {
      return <pre className="whitespace-pre overflow-x-auto">{children}</pre>;
    }
    return <>{children}</>;
  },
};

export const MarkdownMessage: React.FC<{ content: string; mode?: 'prompt' | 'completion' }> = React.memo(({ content, mode }) => (
  <div className="prose prose-invert prose-sm max-w-none select-text [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6">
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={mode === 'completion' ? COMPLETION_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS}
      // Prompt links and images below emit only text. Preserve local file paths
      // there while retaining the default URL filtering for other modes.
      urlTransform={mode === 'prompt' ? IDENTITY_URL_TRANSFORM : undefined}
      components={
        mode === 'prompt'
          ? PROMPT_MD_COMPONENTS
          : mode === 'completion'
            ? COMPLETION_MD_COMPONENTS
            : DEFAULT_MD_COMPONENTS
      }
    >
      {content}
    </ReactMarkdown>
  </div>
));
MarkdownMessage.displayName = 'MarkdownMessage';

// ---------------------------------------------------------------------------
// AssistantContent & StructuredToolCallBlock — renders gold/yellow blocks for
// both XML-format tool calls (local models) and structured native toolCalls
// across all orchestrator backend engines.
// ---------------------------------------------------------------------------

const TOOL_NAMES = [
  'bash', 'shell_execute', 'run_command', 'execute_command',
  'read_file', 'write_file', 'edit_file',
  'list_dir', 'glob', 'search_code', 'search',
  'delegate', 'binary_analyze', 'decompile',
  'semantic_search', 'find_files', 'grep',
  'git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push',
  'wiki_search', 'wiki_read', 'wiki_write', 'wiki_lint',
  'graphify_query', 'graphify_path', 'graphify_explain',
  'mona_pattern_create', 'mona_pattern_offset', 'mona_badchars', 'mona_xor_encode',
  'callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run',
  'browser_navigate', 'browser_screenshot', 'browser_inspect', 'browser_click', 'browser_type',
  'computer_use', 'tool_search', 'get_diagnostics', 'find_references', 'go_to_definition',
  'task_complete', 'update_task_list',
];

const TOOL_NAMES_PAT = TOOL_NAMES.join('|');
const INLINE_XML_TOOL_RE = new RegExp(`<(${TOOL_NAMES_PAT})([^>]*)>([\\s\\S]*?)<\\/\\1>`, 'g');
const TOOL_NAME_REGEX_CACHE = new Map<string, RegExp>();
const ARG_TAG_REGEXES: ReadonlyArray<RegExp> = [
  'command', 'cmd', 'path', 'task', 'content', 'query', 'pattern', 'input',
].map((tag) => new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`));

/** True when `content` already contains an inline XML `<toolName>...</toolName>` block that AssistantContent will render. */
export function hasInlineXmlToolCall(content: string, toolName: string): boolean {
  if (!content || !toolName) return false;
  let re = TOOL_NAME_REGEX_CACHE.get(toolName);
  if (!re) {
    const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, 'i');
    if (TOOL_NAME_REGEX_CACHE.size < 256) {
      TOOL_NAME_REGEX_CACHE.set(toolName, re);
    }
  }
  return re.test(content);
}

/** Extract a clean human-readable representation of structured tool call arguments. */
export function formatStructuredToolArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args === 'string') return args.trim();
  if (typeof args !== 'object' || Array.isArray(args)) return String(args);
  const rec = args as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return '';

  const primaryKeys = ['command', 'cmd', 'path', 'file_path', 'directory', 'task', 'query', 'pattern', 'url', 'input'];
  for (const pk of primaryKeys) {
    const val = rec[pk];
    if (typeof val === 'string' && val.trim()) {
      const restKeys = keys.filter((k) => k !== pk && rec[k] !== undefined && rec[k] !== '');
      if (restKeys.length === 0) return val.trim();
      const extras = restKeys
        .map((k) => {
          const v = rec[k];
          const s = typeof v === 'string' ? v : JSON.stringify(v);
          return `${k}=${s.length > 80 ? `${s.slice(0, 77)}...` : s}`;
        })
        .join(', ');
      return `${val.trim()}\n(${extras})`;
    }
  }
  try {
    return JSON.stringify(rec, null, 2);
  } catch {
    return String(args);
  }
}

// Extract the primary human-readable argument from an XML tool body
function extractPrimaryArg(body: string): string {
  for (let i = 0; i < ARG_TAG_REGEXES.length; i++) {
    const m = body.match(ARG_TAG_REGEXES[i]);
    if (m) return m[1].trim();
  }
  return body.replace(/<[^>]+>/g, '').trim();
}

export const CompletionSummary: React.FC<{ value: string }> = React.memo(({ value }) => {
  const content = value.replace(/^(Task marked as complete\. Summary:)[ \t]*/, '$1\n\n');
  return (
    <div className="px-2 py-1.5 text-green/90 break-words max-h-48 overflow-auto [&_p]:my-1 [&_th]:text-green [&_td]:text-green/90">
      <MarkdownMessage content={content} mode="completion" />
      <details className="mt-1">
        <summary className="cursor-pointer text-xs">View plain text</summary>
        <div className="whitespace-pre-wrap select-text">{value}</div>
      </details>
    </div>
  );
});
CompletionSummary.displayName = 'CompletionSummary';

export const StructuredToolCallBlock: React.FC<{ toolName: string; args?: unknown; body?: string }> = React.memo(({
  toolName,
  args,
  body,
}) => {
  const [copied, setCopied] = useState(false);
  const complete = isCompletion(toolName);
  const displayArg = complete
    ? (body !== undefined ? (body.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? body) : summaryText(args))
    : (body !== undefined ? (extractPrimaryArg(body) || body.trim()) : formatStructuredToolArgs(args));
  const label = toolName.replace(/_/g, ' ');

  const handleCopy = () => {
    if (!displayArg) return;
    navigator.clipboard.writeText(displayArg).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <div className={`my-1.5 rounded border overflow-hidden font-mono text-xs ${complete ? 'border-green/25 bg-green/5' : 'border-yellow/25 bg-yellow/5'}`}>
      <div className={`flex items-center justify-between px-2 py-0.5 border-b ${complete ? 'bg-green/10 border-green/20' : 'bg-yellow/10 border-yellow/20'}`}>
        <span className={`text-[9px] font-bold uppercase tracking-widest ${complete ? 'text-green/80' : 'text-yellow/80'}`}>⟫ {label}</span>
        {displayArg && (
          <button
            onClick={handleCopy}
            className={`text-[9px] px-1 py-0.5 rounded transition-colors ${complete ? 'text-green/50 hover:text-green' : 'text-yellow/50 hover:text-yellow'}`}
            title="Copy"
          >
            {copied ? '✓' : '⎘'}
          </button>
        )}
      </div>
      {complete ? <CompletionSummary value={displayArg} /> : displayArg && (
        <pre className="px-2 py-1.5 whitespace-pre-wrap break-all leading-relaxed m-0 bg-transparent max-h-48 overflow-y-auto text-yellow/90">
          {displayArg}
        </pre>
      )}
    </div>
  );
});

export const AssistantContent: React.FC<{ content: string }> = React.memo(({ content }) => {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;

  // \1 backreference ensures close tag matches open tag; reset lastIndex on shared RegExp
  INLINE_XML_TOOL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = INLINE_XML_TOOL_RE.exec(content)) !== null) {
    const textBefore = content.slice(lastIndex, match.index).trim();
    if (textBefore) {
      parts.push(<MarkdownMessage key={`txt-${lastIndex}`} content={textBefore} />);
    }
    parts.push(
      <StructuredToolCallBlock key={`tool-${match.index}`} toolName={match[1]} body={match[3]} />
    );
    lastIndex = match.index + match[0].length;
  }

  const tail = content.slice(lastIndex).trim();
  if (tail) {
    parts.push(<MarkdownMessage key={`txt-${lastIndex}`} content={tail} />);
  }

  if (parts.length === 0) return <MarkdownMessage content={content} />;
  return <>{parts}</>;
});

/** Keep the stored user string separate from the lossy Markdown presentation. */
export const PromptContent: React.FC<{ content: string }> = React.memo(({ content }) => (
  <>
    <MarkdownMessage content={content} mode="prompt" />
    <details className="mt-1">
      <summary className="cursor-pointer text-xs">View original prompt</summary>
      <div className="relative mt-1 rounded bg-base text-text">
        <CopyButton code={content} label="Copy original prompt" />
        <div className="max-h-64 overflow-auto whitespace-pre-wrap break-words select-text px-2 pb-2 pt-9 font-mono text-xs"
          role="region" aria-label="Original prompt" tabIndex={0}>{content}</div>
      </div>
    </details>
  </>
));
PromptContent.displayName = 'PromptContent';

export const UserPrompt: React.FC<{ content: string; compact?: boolean }> = React.memo(({ content, compact }) => (
  <div className={`bg-mauve/20 border border-mauve/30 rounded-lg px-3 py-2 text-sm select-text whitespace-pre-wrap break-words ${compact ? 'max-w-[85%]' : 'max-w-full'}`}>
    <PromptContent content={content} />
  </div>
));
UserPrompt.displayName = 'UserPrompt';

export default MarkdownMessage;
