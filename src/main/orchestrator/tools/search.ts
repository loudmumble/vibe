import { execFileSync } from 'child_process';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/** Default max results */
const DEFAULT_MAX_RESULTS = 100;

/** Absolute cap on results */
const MAX_RESULTS_CAP = 500;

export const searchCodeTool: ToolDefinition = {
  id: 'search_code',
  description:
    'Search for text patterns in files using grep. Returns matching lines with file paths and line numbers. ' +
    'Supports basic regex. Use filePattern to filter by file type (e.g. "*.ts", "*.py").',
  parameters: [
    { name: 'query', type: 'string', description: 'Search query (text or basic regex)', required: true },
    { name: 'directory', type: 'string', description: 'Directory to search in (default: session cwd)', required: false },
    { name: 'filePattern', type: 'string', description: 'Glob pattern to filter files (e.g. "*.ts")', required: false },
    { name: 'maxResults', type: 'number', description: 'Maximum number of matching lines (default: 100, max: 500)', required: false, default: 100 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const query = args.query as string | undefined;
    if (!query) {
      return { success: false, output: 'Missing required parameter: query' };
    }

    const rawDir = args.directory as string | undefined;
    const dir = rawDir
      ? (path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir))
      : ctx.cwd;
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(dir, ctx)) {
      return { success: false, output: pathDeniedMessage(String(rawDir ?? '.'), ctx, 'directory') };
    }

    const filePattern = args.filePattern as string | undefined;
    const maxResults = Math.min(
      Math.max(Number(args.maxResults) || DEFAULT_MAX_RESULTS, 1),
      MAX_RESULTS_CAP,
    );

    // Build grep args as array — no shell interpolation
    const grepArgs = ['-rn'];
    if (filePattern) grepArgs.push(`--include=${filePattern}`);
    grepArgs.push(
      '--exclude-dir=node_modules',
      '--exclude-dir=.git',
      '--exclude-dir=dist',
      '--exclude-dir=build',
      '--',
      query,
      dir,
    );

    try {
      const result = execFileSync('grep', grepArgs, {
        encoding: 'utf-8',
        maxBuffer: 2 * 1024 * 1024,
        cwd: dir,
        timeout: 15000,
      });

      const trimmed = result.trim();
      if (!trimmed) {
        return {
          success: true,
          output: `No matches found for "${query}" in ${dir}`,
          metadata: { matchCount: 0 },
        };
      }

      // Apply maxResults limit in JS (replaces shell `| head -N`)
      const allLines = trimmed.split('\n');
      const limited = allLines.slice(0, maxResults);
      const matchCount = limited.length;
      const capped = allLines.length > maxResults
        ? `\n\n[Results capped at ${maxResults}. Use a more specific query or filePattern to narrow results.]`
        : '';

      return {
        success: true,
        output: limited.join('\n') + capped,
        metadata: { matchCount },
      };
    } catch (err: unknown) {
      if (err instanceof Error) {
        const execErr = err as Error & { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer };

        // grep returns exit code 1 when no matches found — that's not an error
        if (execErr.status === 1) {
          return {
            success: true,
            output: `No matches found for "${query}" in ${dir}`,
            metadata: { matchCount: 0 },
          };
        }

        // Timeout — usually means the directory tree is too large for grep to scan
        if (execErr.message?.includes('ETIMEDOUT') || execErr.message?.includes('timed out')) {
          return {
            success: false,
            output: `Search timed out — the directory "${dir}" is too large to scan. ` +
              `Narrow your search by specifying a subdirectory (e.g. "src/", "lib/") or use a more specific filePattern.`,
          };
        }

        // grep binary not found on the system
        if (execErr.message?.includes('ENOENT')) {
          return {
            success: false,
            output: 'grep is not installed on this system. Install it with your package manager (e.g. apt install grep).',
          };
        }

        // Exit code 2 = grep error (bad regex, etc.)
        const stderr = String(execErr.stderr || execErr.message).trim();
        return { success: false, output: `grep failed: ${stderr}` };
      }

      return { success: false, output: `Search failed: ${String(err)}` };
    }
  },
};
