import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { unifiedDiff } from './diff-utils';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { checkWriteAgainstKeepOut } from '../icm-keepout';

export const writeFileTool: ToolDefinition = {
  id: 'write_file',
  description:
    'Write content to a file at the given path. Creates parent directories if they do not exist. ' +
    'Overwrites the file if it already exists. Returns the number of bytes written.',
  parameters: [
    { name: 'path', type: 'string', description: 'Absolute or relative path to the file', required: true },
    { name: 'content', type: 'string', description: 'The content to write to the file', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPath = args.path as string | undefined;
    const content = args.content as string | undefined;

    if (!rawPath) {
      return { success: false, output: 'Missing required parameter: path' };
    }
    if (content === undefined || content === null) {
      return { success: false, output: 'Missing required parameter: content' };
    }

    const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(filePath, ctx, 'write')) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    // Automatic ICM _meta/keep-out.txt leak guard on publishable text/markdown artifacts
    const keepOutCheck = checkWriteAgainstKeepOut(ctx.cwd, filePath, String(content));
    if (!keepOutCheck.allowed) {
      return { success: false, output: keepOutCheck.reason, error: 'Keep-out violation' };
    }

    // Create parent directories
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, output: `Failed to create parent directory "${dir}": ${msg}` };
    }

    // Read existing content for diff generation (empty string if new file)
    let oldContent = '';
    try {
      if (fs.existsSync(filePath)) {
        oldContent = fs.readFileSync(filePath, 'utf-8');
      }
    } catch (_readErr: unknown) {
      // If we can't read the existing file, treat as new file for diff purposes
    }

    // Write file
    try {
      fs.writeFileSync(filePath, String(content), 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('EACCES') || msg.includes('EPERM')) {
        return { success: false, output: `Permission denied writing to "${filePath}": ${msg}` };
      }
      return { success: false, output: `Failed to write file: ${msg}` };
    }

    // Programmatic verification: read back and confirm content matches
    let verified = false;
    let bytesWritten: number;
    try {
      const readBack = fs.readFileSync(filePath, 'utf-8');
      bytesWritten = Buffer.byteLength(String(content), 'utf-8');
      verified = readBack === String(content);
      if (!verified) {
        return { success: false, output: `Verification failed: file content does not match written content (${bytesWritten} bytes written, ${Buffer.byteLength(readBack)} bytes read back)` };
      }
    } catch (_statErr: unknown) {
      bytesWritten = Buffer.byteLength(String(content), 'utf-8');
      verified = true;
    }

    // Generate unified diff between old and new content
    const diff = unifiedDiff(
      oldContent,
      String(content),
      `a/${rawPath}`,
      `b/${rawPath}`,
    );

    return {
      success: true,
      output: `Successfully wrote ${bytesWritten} bytes to ${filePath}`,
      diff: diff || undefined,
      metadata: { bytesWritten, path: filePath },
    };
  },
};
