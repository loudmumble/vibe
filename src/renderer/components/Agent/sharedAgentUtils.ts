// ---------------------------------------------------------------------------
// sharedAgentUtils.ts
// Shared types, constants, and utility functions used by both
// ClassicAgentPanel and OrchestratorPanel.
// ---------------------------------------------------------------------------

import { useEditorStore } from '../../stores/editorStore';
import { useAIStore } from '../../stores/aiStore';
import type { ThinkingStatus } from './ThinkingIndicator';

// ---------------------------------------------------------------------------
// Anthropic API content block types (avoids `any`)
// ---------------------------------------------------------------------------

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, string>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
}

/** Image block (vision input) — rides outgoing user messages only; never appears in responses. */
export interface ImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

/** Intermediate block accumulated during SSE streaming */
export interface StreamBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, string>;
  partial_json?: string;
}

/** Shape of a parsed SSE event from the Anthropic streaming API */
export interface SSEEvent {
  type: string;
  index?: number;
  content_block?: { type: string; id?: string; name?: string; text?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string;
  };
}

/** A single entry in the Anthropic messages array we send to the API */
export interface HistoryMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

// ---------------------------------------------------------------------------
// Component-level types
// ---------------------------------------------------------------------------

export interface AgentMsg {
  id: string;
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result';
  content: string;
  rawContent?: ContentBlock[];   // Raw Anthropic content array for history reconstruction
  toolName?: string;
  toolInput?: Record<string, string>;
  toolId?: string;
  isError?: boolean;
  ts: number;
}

/** Derives the current thinking status from the classic-mode message list. */
export function getClassicThinkingStatus(msgs: AgentMsg[]): ThinkingStatus {
  const last = msgs[msgs.length - 1];
  if (!last || last.role === 'user') return 'thinking';
  if (last.role === 'tool_call')    return 'tool_running';
  if (last.role === 'tool_result')  return 'thinking';
  if (last.role === 'assistant')    return 'generating';
  return 'thinking';
}

export interface PendingConfirmation {
  toolName: string;
  toolInput: Record<string, string>;
  resolve: (approved: boolean) => void;
}

// ---------------------------------------------------------------------------
// Tool definitions sent to the Anthropic/OpenAI API (full mode)
// ---------------------------------------------------------------------------

export const AGENT_TOOLS = [
  {
    name: 'read_file',
    description: 'Read the contents of a file from the filesystem. Use absolute paths.',
    input_schema: {
      type: 'object' as const,
      properties: { path: { type: 'string', description: 'Absolute path to read' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file, creating it and parent directories if needed.',
    input_schema: {
      type: 'object' as const,
      properties: {
        path:    { type: 'string', description: 'Absolute path to write' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description: 'Execute a shell command. Returns stdout and stderr. 30-second timeout.',
    input_schema: {
      type: 'object' as const,
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd:     { type: 'string', description: 'Working directory (optional)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'search_code',
    description: 'Search for a pattern across files in a directory using grep.',
    input_schema: {
      type: 'object' as const,
      properties: {
        query:        { type: 'string', description: 'Search pattern' },
        directory:    { type: 'string', description: 'Directory to search' },
        file_pattern: { type: 'string', description: 'File glob e.g. *.py or *.c' },
      },
      required: ['query'],
    },
  },
  {
    name: 'analyze_binary',
    description: 'Analyze a binary: file type, security flags (checksec), strings, imports.',
    input_schema: {
      type: 'object' as const,
      properties: { path: { type: 'string', description: 'Path to binary' } },
      required: ['path'],
    },
  },
];

// ---------------------------------------------------------------------------
// System prompts
// ---------------------------------------------------------------------------

export const FULL_SYSTEM_PROMPT = `You are an expert security researcher and exploit developer embedded in Vibe — an AI-powered security IDE.

You have access to tools that let you operate autonomously:
- read_file / write_file: Read and write files on the local filesystem
- run_command: Execute shell commands (bash, python3, gdb, ROPgadget, pwntools, etc.)
- search_code: grep across a codebase
- analyze_binary: file + checksec + nm + strings on a binary

When helping with security tasks:
- Prefer concrete, runnable solutions over theory
- Write complete, working pwntools exploits — not pseudocode
- For binary exploitation: analyze_binary first, find offset with cyclic pattern, then build the actual exploit
- Always run your exploit to verify it works before claiming done
- Comment every section of an exploit script explaining the why
- Use run_command to compile C source, run pwntools scripts, test payloads

Be concise. Show your reasoning. When you write code, write the complete file.`;

/** Compact prompt for local models WITHOUT native tool support — uses JSON format for tool invocation */
export const LOCAL_SYSTEM_PROMPT = [
  'You are Vibe, a security AI assistant. Be concise. Write working code.',
  '',
  'You have tools. To use a tool, output a JSON block on its own line:',
  '```tool',
  '{"tool": "read_file", "args": {"path": "/absolute/path"}}',
  '```',
  '',
  'Available tools:',
  '- read_file: Read file contents. Args: {"path": string}',
  '- write_file: Write to a file. Args: {"path": string, "content": string}',
  '- run_command: Run shell command (30s timeout). Args: {"command": string, "cwd"?: string}',
  '- search_code: Grep files. Args: {"query": string, "directory"?: string, "file_pattern"?: string}',
  '- analyze_binary: Analyze a binary (file type, checksec, strings, imports). Args: {"path": string}',
  '',
  'After a tool result, continue with your analysis. You may call multiple tools in sequence.',
  'Always explain what you are doing.',
].join('\n');

/** System prompt for Ollama models WITH native tool support — no tool format instructions needed */
export const LOCAL_NATIVE_TOOLS_PROMPT = `You are Vibe, an expert security researcher and exploit developer. Be concise.

You have tool access for autonomous operation: reading/writing files, running commands, searching code, and analyzing binaries.

When helping with security tasks:
- Prefer concrete, runnable solutions over theory
- Write complete, working exploits — not pseudocode
- For binary exploitation: analyze the binary first, find the offset, then build the exploit
- Always verify your work by running the exploit
- Comment every section explaining the why

Use your tools whenever you need to interact with the filesystem or run commands.`;

// ---------------------------------------------------------------------------
// Tool definitions in Ollama/OpenAI format for native tool calling
// ---------------------------------------------------------------------------

export const OLLAMA_TOOL_DEFINITIONS = AGENT_TOOLS.map(tool => ({
  type: 'function' as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: {
      type: tool.input_schema.type,
      properties: tool.input_schema.properties,
      required: tool.input_schema.required,
    },
  },
}));

export const EXAMPLE_TASKS = [
  { icon: '\u{1F480}', text: 'Analyze /tmp/vuln and write a working pwntools exploit' },
  { icon: '\u{1F50D}', text: 'Search my project for SQL injection vulnerabilities' },
  { icon: '\u{1F511}', text: 'Write a script to brute-force a Caesar cipher and save to /tmp/solve.py' },
  { icon: '\u26D3\uFE0F', text: 'Use ROPgadget on /tmp/binary and build a ret2libc chain' },
];

// ---------------------------------------------------------------------------
// @ mention resolver — injects live context into the user prompt
// ---------------------------------------------------------------------------

export const resolveAtMentions = (text: string): string => {
  let resolved = text;

  if (resolved.includes('@file')) {
    const { files, activeFileId } = useEditorStore.getState();
    const activeFile = files.find(f => f.id === activeFileId);
    if (activeFile) {
      resolved = resolved.replace(
        '@file',
        `\n\n[Context: ${activeFile.name}]\n\`\`\`${activeFile.language}\n${activeFile.content.slice(0, 8000)}\n\`\`\`\n`,
      );
    }
  }

  return resolved;
};

// ---------------------------------------------------------------------------
// Parse text-based tool calls from local model output.
// Supports BOTH formats:
//   1. JSON code block: ```tool\n{"tool": "name", "args": {...}}\n```
//   2. Legacy XML: <tool name="...">JSON</tool>
// ---------------------------------------------------------------------------

export interface ParsedToolCall {
  name: string;
  input: Record<string, string>;
}

export function parseTextToolCalls(text: string): { textWithoutTools: string; toolCalls: ParsedToolCall[] } {
  const toolCalls: ParsedToolCall[] = [];

  // Pattern 1: ```tool\n{"tool": "...", "args": {...}}\n```
  const jsonBlockRegex = /```tool\s*\n([\s\S]*?)\n```/g;
  let match: RegExpExecArray | null;

  while ((match = jsonBlockRegex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim()) as { tool?: string; args?: Record<string, string> };
      if (parsed.tool && parsed.args) {
        toolCalls.push({ name: parsed.tool, input: parsed.args });
      }
    } catch (_jsonErr: unknown) {
      // Malformed JSON in tool block — skip
      void _jsonErr;
    }
  }

  // Pattern 2: Legacy XML <tool name="...">JSON</tool>
  const xmlRegex = /<tool\s+name="([^"]+)">([\s\S]*?)<\/tool>/g;
  while ((match = xmlRegex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[2].trim()) as Record<string, string>;
      toolCalls.push({ name: match[1], input: parsed });
    } catch (_xmlErr: unknown) {
      // Malformed JSON in XML tool tag — skip
      void _xmlErr;
    }
  }

  // Remove both patterns from the text
  const textWithoutTools = text
    .replace(jsonBlockRegex, '')
    .replace(xmlRegex, '')
    .trim();

  return { textWithoutTools, toolCalls };
}

// ---------------------------------------------------------------------------
// History char budget for agent (token-aware sliding window)
// Cloud models: ~80k chars. Local models: reads from aiStore.contextBudget
// which auto-adjusts based on detected model context length.
// Default 24k chars (~6k tokens) for 8k context models,
// auto-scales up to 80k chars for 128k context models like Qwen3.
// ---------------------------------------------------------------------------

export const AGENT_CLOUD_HISTORY_BUDGET = 80000;

/** Get agent history budget based on store context budget (chars, not tokens) */
export function getAgentLocalHistoryBudget(): number {
  const budget = useAIStore.getState().contextBudget;
  // contextBudget is in tokens. Convert to chars (1 token ≈ 4 chars),
  // use ~75% of total for history (leave room for system prompt + response)
  return Math.max(12000, Math.floor(budget * 4 * 0.75));
}

export function trimAgentHistory(
  history: HistoryMessage[],
  isLocal: boolean,
): HistoryMessage[] {
  const budget = isLocal ? getAgentLocalHistoryBudget() : AGENT_CLOUD_HISTORY_BUDGET;
  let totalChars = 0;
  const result: HistoryMessage[] = [];

  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    const msgChars = typeof msg.content === 'string'
      ? msg.content.length
      : JSON.stringify(msg.content).length;
    if (totalChars + msgChars > budget && result.length > 0) break;
    totalChars += msgChars;
    result.unshift(msg);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Pasted image support (clipboard → base64) for vision-capable models.
// The whole backend provider layer already understands image content parts;
// these helpers turn a paste into that shape.
// ---------------------------------------------------------------------------

export interface PastedImage {
  id: string;
  dataUrl: string;    // full data: URL, used for the inline thumbnail preview
  mediaType: string;  // e.g. "image/png"
  data: string;       // base64 payload WITHOUT the data: prefix
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

function parseDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) return null;
  return { mediaType: m[1], data: m[2] };
}

/**
 * Extract pasted images from a clipboard DataTransfer. Falls back to the main
 * process native clipboard (clipboardReadImage) when the DOM paste event carried
 * no image item — e.g. images copied from apps that only populate the OS
 * clipboard. Returns [] when there is no image, so callers let the paste fall
 * through as normal text.
 */
export async function extractPastedImages(dt: DataTransfer | null): Promise<PastedImage[]> {
  const out: PastedImage[] = [];
  const items = dt?.items ? Array.from(dt.items) : [];
  for (const it of items) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const file = it.getAsFile();
      if (!file) continue;
      try {
        const dataUrl = await blobToDataUrl(file);
        const parsed = parseDataUrl(dataUrl);
        if (parsed) out.push({ id: Math.random().toString(36).slice(2, 10), dataUrl, mediaType: parsed.mediaType, data: parsed.data });
      } catch (err: unknown) { void err; /* unreadable clipboard image — skip */ }
    }
  }
  if (out.length === 0) {
    try {
      const res = await window.electronAPI.clipboardReadImage();
      if (res?.success && res.hasImage && res.dataUrl) {
        const parsed = parseDataUrl(res.dataUrl);
        if (parsed) out.push({ id: Math.random().toString(36).slice(2, 10), dataUrl: res.dataUrl, mediaType: parsed.mediaType, data: parsed.data });
      }
    } catch (err: unknown) { void err; /* native clipboard unavailable — ignore */ }
  }
  return out;
}

/** Map pasted images to the { media_type, data } shape the IPC/provider layer expects. */
export function toImagePayload(images: PastedImage[]): Array<{ media_type: string; data: string }> {
  return images.map((im) => ({ media_type: im.mediaType, data: im.data }));
}
