import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/** Maximum file size (bytes) before we refuse to read the whole thing */
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

/** Max characters of text returned in one read. Bounds bytes, not lines — the
 * failure mode is minified/long-line files where 800 lines = megabytes, which
 * can overflow the model context in a single tool result. */
const MAX_READ_OUTPUT_CHARS = 50000; // ~20K tokens (matches prior proven baseline)

/** Number of hex bytes per line in binary dump */
const HEX_BYTES_PER_LINE = 16;

/**
 * Detect if a buffer contains binary (non-text) content.
 * Checks for null bytes in the first 8KB.
 */
function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Produce a hex dump of a buffer (like xxd), limited to maxBytes.
 */
function hexDump(buf: Buffer, maxBytes: number = 1024): string {
  const lines: string[] = [];
  const len = Math.min(buf.length, maxBytes);

  for (let offset = 0; offset < len; offset += HEX_BYTES_PER_LINE) {
    const slice = buf.subarray(offset, Math.min(offset + HEX_BYTES_PER_LINE, len));
    const hex = Array.from(slice).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(slice).map(b => (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : '.').join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(HEX_BYTES_PER_LINE * 3 - 1)}  |${ascii}|`);
  }

  if (buf.length > maxBytes) {
    lines.push(`\n... (${buf.length} bytes total, showing first ${maxBytes})`);
  }

  return lines.join('\n');
}

export const readFileTool: ToolDefinition = {
  id: 'read_file',
  description:
    'Read the contents of a file at the given path. Returns file content with line numbers. ' +
    'For binary files, returns a hex dump. Supports offset (starting line) and limit (max lines).',
  parameters: [
    { name: 'path', type: 'string', description: 'Absolute or relative path to the file', required: true },
    { name: 'offset', type: 'number', description: 'Line number to start reading from (1-indexed, default 1)', required: false, default: 1 },
    { name: 'limit', type: 'number', description: 'Maximum number of lines to return (default: all)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPath = args.path as string | undefined;
    if (!rawPath) {
      return { success: false, output: 'Missing required parameter: path' };
    }

    const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(filePath, ctx)) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    const offset = Math.max(1, Number(args.offset) || 1);
    const limitArg = Number(args.limit);
    const limit = Math.max(1, isNaN(limitArg) || limitArg === 0 ? 800 : limitArg);
    const finalLimit = Math.min(limit, 2000);
    // Check existence
    if (!fs.existsSync(filePath)) {
      return { success: false, output: `File not found: ${filePath}` };
    }

    // Check if it's actually a file
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Cannot stat file: ${msg}` };
    }

    if (stat.isDirectory()) {
      return { success: false, output: `Path is a directory, not a file: ${filePath}. Use list_dir instead.` };
    }

    // Size check
    if (stat.size > MAX_FILE_SIZE) {
      return {
        success: false,
        output: `File too large: ${(stat.size / 1024 / 1024).toFixed(1)} MB (limit: ${MAX_FILE_SIZE / 1024 / 1024} MB). Use bash with head/tail to read portions.`,
      };
    }

    // Read raw buffer to detect binary
    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Failed to read file: ${msg}` };
    }

    // Binary file → hex dump
    if (isBinaryBuffer(buf)) {
      const dump = hexDump(buf, 4096);
      return {
        success: true,
        output: `[Binary file: ${filePath} (${stat.size} bytes)]\n\n${dump}`,
        metadata: { size: stat.size, binary: true },
      };
    }

    // Text file → line-numbered output with offset/limit
    let content: string;
    try {
      content = buf.toString('utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Encoding error: ${msg}` };
    }

    const allLines = content.split('\n');
    const totalLines = allLines.length;

    // Apply offset and limit (1-indexed offset)
    const startIdx = offset - 1;
    const selectedLines = allLines.slice(startIdx, startIdx + finalLimit);

    // Format with line numbers
    const numbered = selectedLines.map((line, i) => {
      const lineNum = startIdx + i + 1;
      return `${lineNum}: ${line}`;
    }).join('\n');

    // Cap output by characters (not lines): minified/long-line files can blow
    // the context window even within the line limit. Prefer the engine-supplied
    // remaining-context budget when available, never exceeding the fixed cap.
    const budget = ctx.contextBudgetChars && ctx.contextBudgetChars > 0
      ? Math.min(MAX_READ_OUTPUT_CHARS, ctx.contextBudgetChars)
      : MAX_READ_OUTPUT_CHARS;
    let body = numbered;
    let charCapped = false;
    if (body.length > budget) {
      body = body.slice(0, budget);
      charCapped = true;
    }

    let header = `[File: ${filePath}]\n`;
    if (startIdx > 0 || selectedLines.length < totalLines) {
      header += `[Showing lines ${offset}-${offset + selectedLines.length - 1} of ${totalLines} total]\n\n`;
    } else {
      header += '\n';
    }

    const footer = charCapped
      ? `\n\n[OUTPUT CAPPED at ${budget} chars${budget < MAX_READ_OUTPUT_CHARS ? ' (limited by remaining context)' : ''} (file is ${stat.size} bytes / ${totalLines} lines). This file has very long lines or is minified, or little context remains. Use offset/limit to read a specific line range, or bash 'sed -n'/'grep' to extract just what you need.]`
      : (selectedLines.length < (totalLines - startIdx)
          ? `\n\n[... ${totalLines - startIdx - selectedLines.length} more lines. Use offset=${offset + finalLimit} to continue reading.]`
          : `\n\n(End of file - total ${totalLines} lines)`);

    return {
      success: true,
      output: `${header}${body}${footer}`,
      metadata: { totalLines, shownLines: selectedLines.length, size: stat.size, binary: false, charCapped },
    };
  },
};
