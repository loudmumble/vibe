import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { unifiedDiff } from './diff-utils';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { checkWriteAgainstKeepOut } from '../icm-keepout';

export const editFileTool: ToolDefinition = {
  id: 'edit_file',
  description:
    'Apply a text replacement to an existing file. Finds the first occurrence of oldText and ' +
    'replaces it with newText. The file must already exist. If oldText is not found, the edit fails.',
  parameters: [
    { name: 'path', type: 'string', description: 'Absolute or relative path to the file', required: true },
    { name: 'oldText', type: 'string', description: 'The exact text to find and replace (first occurrence)', required: true },
    { name: 'newText', type: 'string', description: 'The replacement text', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPath = args.path as string | undefined;
    const oldText = args.oldText as string | undefined;
    const newText = args.newText as string | undefined;

    if (!rawPath) {
      return { success: false, output: 'Missing required parameter: path' };
    }
    if (oldText === undefined || oldText === null) {
      return { success: false, output: 'Missing required parameter: oldText' };
    }
    if (String(oldText).length === 0) {
      return { success: false, output: 'Invalid parameter: oldText must not be empty. Provide the exact text to replace, or use write_file.' };
    }
    if (newText === undefined || newText === null) {
      return { success: false, output: 'Missing required parameter: newText' };
    }

    const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(filePath, ctx, 'write')) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    // File must exist
    if (!fs.existsSync(filePath)) {
      return { success: false, output: `File not found: ${filePath}. Use write_file to create new files.` };
    }

    // Read current content
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Failed to read file: ${msg}` };
    }

    // Find oldText
    const idx = content.indexOf(String(oldText));
    if (idx === -1) {
      // Provide context to help the agent fix their edit
      const lines = content.split('\n');
      const preview = lines.length <= 20
        ? content
        : lines.slice(0, 10).join('\n') + `\n...(${lines.length - 20} lines omitted)...\n` + lines.slice(-10).join('\n');
      return {
        success: false,
        output: `oldText not found in ${filePath}.\n\nSearched for:\n${String(oldText).slice(0, 200)}\n\nFile preview:\n${preview}`,
      };
    }

    // Count occurrences for metadata
    let occurrences = 0;
    let searchIdx = 0;
    const oldStr = String(oldText);
    while (searchIdx < content.length) {
      const found = content.indexOf(oldStr, searchIdx);
      if (found === -1) break;
      occurrences++;
      searchIdx = found + oldStr.length;
    }

    // Replace first occurrence only
    const updated = content.slice(0, idx) + String(newText) + content.slice(idx + oldStr.length);

    // Automatic ICM _meta/keep-out.txt leak guard on publishable text/markdown artifacts
    const keepOutCheck = checkWriteAgainstKeepOut(ctx.cwd, filePath, updated);
    if (!keepOutCheck.allowed) {
      return { success: false, output: keepOutCheck.reason, error: 'Keep-out violation' };
    }

    // Write back
    try {
      fs.writeFileSync(filePath, updated, 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Failed to write file: ${msg}` };
    }

    // Programmatic verification: read back and confirm edit was applied
    try {
      const readBack = fs.readFileSync(filePath, 'utf-8');
      if (readBack !== updated) {
        return { success: false, output: `Verification failed: file content does not match expected edit result` };
      }
    } catch (_err: unknown) {
      // Verification read failed, but write succeeded
    }

    // Generate proper unified diff between old and new content
    const diff = unifiedDiff(
      content,
      updated,
      `a/${rawPath}`,
      `b/${rawPath}`,
    );

    const multiNote = occurrences > 1
      ? `\n\nNote: ${occurrences} occurrences found, only the first was replaced.`
      : '';

    return {
      success: true,
      output: `Successfully edited ${filePath}\n\n${diff}${multiNote}`,
      diff: diff || undefined,
      metadata: { occurrences, replacedAt: idx },
    };
  },
};
