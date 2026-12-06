import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/** Maximum files to return */
const MAX_RESULTS = 200;

/**
 * Simple recursive glob matcher. Supports *, **, and ? wildcards.
 * We implement this natively to avoid external dependencies.
 */
function globMatch(pattern: string, str: string): boolean {
  // Convert glob pattern to regex
  let regexStr = '^';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // ** matches any path segment(s)
        if (pattern[i + 2] === '/' || pattern[i + 2] === undefined) {
          regexStr += '.*';
          i += pattern[i + 2] === '/' ? 3 : 2;
          continue;
        }
      }
      // * matches anything except /
      regexStr += '[^/]*';
      i++;
    } else if (c === '?') {
      regexStr += '[^/]';
      i++;
    } else if (c === '.') {
      regexStr += '\\.';
      i++;
    } else if (c === '{') {
      // Simple brace expansion {a,b,c}
      const closeIdx = pattern.indexOf('}', i);
      if (closeIdx !== -1) {
        const options = pattern.slice(i + 1, closeIdx).split(',');
        regexStr += '(' + options.map(opt => opt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')';
        i = closeIdx + 1;
      } else {
        regexStr += '\\{';
        i++;
      }
    } else {
      // Escape regex special characters
      regexStr += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }
  regexStr += '$';

  try {
    const regex = new RegExp(regexStr);
    return regex.test(str);
  } catch (_regexErr: unknown) {
    return false;
  }
}

/**
 * Recursively walk a directory tree, collecting files that match the pattern.
 */
function walkAndMatch(
  baseDir: string,
  pattern: string,
  results: string[],
  rootDir: string,
  maxDepth: number = 20,
  currentDepth: number = 0,
): void {
  if (currentDepth > maxDepth || results.length >= MAX_RESULTS) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch (_readErr: unknown) {
    // Permission denied or deleted while walking — skip
    return;
  }

  // Skip common junk directories
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.next', '.cache']);

  for (const entry of entries) {
    if (results.length >= MAX_RESULTS) break;

    const fullPath = path.join(baseDir, entry.name);

    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walkAndMatch(fullPath, pattern, results, rootDir, maxDepth, currentDepth + 1);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const relativePath = path.relative(rootDir, fullPath);
      if (globMatch(pattern, entry.name) || globMatch(pattern, relativePath)) {
        results.push(fullPath);
      }
    }
  }
}

export const globTool: ToolDefinition = {
  id: 'glob',
  description:
    'Find files matching a glob pattern (e.g. "*.ts", "**/*.py", "src/**/*.{js,ts}"). ' +
    'Returns up to 200 matching file paths sorted by name. Skips node_modules, .git, dist.',
  parameters: [
    { name: 'pattern', type: 'string', description: 'Glob pattern to match files (e.g. "**/*.ts")', required: true },
    { name: 'path', type: 'string', description: 'Base directory to search from (default: session cwd)', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const pattern = args.pattern as string | undefined;
    if (!pattern) {
      return { success: false, output: 'Missing required parameter: pattern' };
    }

    const rawPath = args.path as string | undefined;
    const basePath = rawPath
      ? (path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath))
      : ctx.cwd;
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(basePath, ctx)) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    if (!fs.existsSync(basePath)) {
      return { success: false, output: `Directory not found: ${basePath}` };
    }

    const results: string[] = [];
    walkAndMatch(basePath, pattern, results, basePath);

    // Sort alphabetically
    results.sort();

    if (results.length === 0) {
      return {
        success: true,
        output: `No files found matching "${pattern}" in ${basePath}`,
        metadata: { matchCount: 0 },
      };
    }

    const capped = results.length >= MAX_RESULTS
      ? `\n\n[Results capped at ${MAX_RESULTS}. Use a more specific pattern to narrow results.]`
      : '';

    return {
      success: true,
      output: `Found ${results.length} file(s):\n\n${results.join('\n')}${capped}`,
      metadata: { matchCount: results.length },
    };
  },
};
