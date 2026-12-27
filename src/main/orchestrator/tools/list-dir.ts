import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/**
 * Format file size in human-readable form.
 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export const listDirTool: ToolDefinition = {
  id: 'list_dir',
  description:
    'List the contents of a directory. Returns entries with name, type (file/directory), size, ' +
    'and last modified date. Directories are listed first, followed by files.',
  parameters: [
    { name: 'path', type: 'string', description: 'Absolute or relative path to the directory (use "." for the project root, never "/")', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPath = args.path as string | undefined;
    if (!rawPath) {
      return { success: false, output: 'Missing required parameter: path' };
    }

    const dirPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(dirPath, ctx)) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    // Check existence
    if (!fs.existsSync(dirPath)) {
      return { success: false, output: `Directory not found: ${dirPath}` };
    }

    // Check it's a directory
    let stat: fs.Stats;
    try {
      stat = fs.statSync(dirPath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Cannot stat path: ${msg}` };
    }

    if (!stat.isDirectory()) {
      return { success: false, output: `Not a directory: ${dirPath}. Use read_file to read files.` };
    }

    // Read directory entries
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('EACCES') || msg.includes('EPERM')) {
        return { success: false, output: `Permission denied reading directory: ${dirPath}` };
      }
      return { success: false, output: `Failed to read directory: ${msg}` };
    }

    if (entries.length === 0) {
      return {
        success: true,
        output: `${dirPath} (empty directory)`,
        metadata: { entryCount: 0, path: dirPath },
      };
    }

    // Sort dirents first (directories before files, then alphabetically) so we
    // only call statSync on the displayed subset rather than thousands of entries.
    const sortedEntries = [...entries].sort((a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    let dirCount = 0;
    for (const e of sortedEntries) {
      if (e.isDirectory()) dirCount++;
    }
    const totalEntries = sortedEntries.length;
    const fileCount = totalEntries - dirCount;

    // Cap output to prevent context bloat on huge directories (e.g. user home dirs)
    const MAX_DISPLAY = 80;
    const visibleDirents = sortedEntries.slice(0, MAX_DISPLAY);
    const truncated = totalEntries > MAX_DISPLAY;

    interface EntryInfo {
      name: string;
      isDirectory: boolean;
      size: number;
      modified: string;
    }

    const displayEntries: EntryInfo[] = visibleDirents.map((entry) => {
      const fullPath = path.join(dirPath, entry.name);
      let size = 0;
      let modified = '';

      try {
        const entryStat = fs.statSync(fullPath);
        size = entryStat.size;
        modified = entryStat.mtime.toISOString().slice(0, 19).replace('T', ' ');
      } catch (_statErr: unknown) {
        // Broken symlink or permission issue — include with defaults
        modified = '(unknown)';
      }

      return {
        name: entry.name,
        isDirectory: entry.isDirectory(),
        size,
        modified,
      };
    });

    // Format output
    const lines = displayEntries.map((e) => {
      const typeIndicator = e.isDirectory ? '📁' : '📄';
      const sizeStr = e.isDirectory ? '       ' : formatSize(e.size).padStart(7);
      return `${typeIndicator} ${sizeStr}  ${e.modified}  ${e.name}${e.isDirectory ? '/' : ''}`;
    });

    const header = `${dirPath} (${totalEntries} entries)\n`;
    const divider = '─'.repeat(80) + '\n';
    const truncNote = truncated
      ? `\n\n[Showing ${MAX_DISPLAY} of ${totalEntries} entries. This directory is very large — ` +
        `navigate to a specific subdirectory instead of browsing from the root.]`
      : '';

    return {
      success: true,
      output: header + divider + lines.join('\n') + truncNote,
      metadata: {
        entryCount: totalEntries,
        dirCount,
        fileCount,
        path: dirPath,
      },
    };
  },
};
