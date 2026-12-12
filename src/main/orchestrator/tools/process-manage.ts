/**
 * process-manage.ts — Built-in tools for managing long-running background
 * processes (dev servers, test watchers, log tailers) within an agent session.
 */

import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../types';
import { bgProcessManager } from '../bg-process-manager';
import { checkHardenedShellFloor, checkUnattendedShippingGuard } from '../unattended-guard';

function resolveProcessCwd(rawCwd: unknown, ctx: ToolContext): string {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) return ctx.cwd;
  const resolved = path.resolve(ctx.cwd, rawCwd.trim());
  const rel = path.relative(ctx.cwd, resolved);
  if (!ctx.pathJailOverride && (rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new Error(`Working directory "${rawCwd}" is outside the workspace root.`);
  }
  return resolved;
}

export const processStartTool: ToolDefinition = {
  id: 'process_start',
  description:
    'Start a long-running background process (e.g. dev server, test watcher, log tailer) and return its process handle ID. Use process_output, process_input, and process_stop to interact with it.',
  parameters: [
    { name: 'command', type: 'string', description: 'Shell command to launch in the background', required: true },
    { name: 'cwd', type: 'string', description: 'Optional working directory (defaults to workspace root)', required: false },
    { name: 'label', type: 'string', description: 'Short human-readable label for this process', required: false },
  ],
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const command = String(args.command ?? '').trim();
    if (!command) return { success: false, output: 'Error: command is required' };

    const floor = checkHardenedShellFloor(command);
    if (floor.blocked) {
      return { success: false, output: `Blocked: ${floor.reason}` };
    }
    const ship = checkUnattendedShippingGuard('bash', { command }, ctx.unattended);
    if (ship.blocked) {
      return { success: false, output: `Blocked: ${ship.reason}` };
    }

    try {
      const cwd = resolveProcessCwd(args.cwd, ctx);
      const summary = bgProcessManager.start({
        sessionId: ctx.sessionId,
        command,
        cwd,
        env: ctx.env,
        label: typeof args.label === 'string' ? args.label : undefined,
      });
      return {
        success: true,
        output: `Started background process ${summary.id} (pid=${summary.pid ?? 'n/a'}, state=${summary.state}, label="${summary.label}", cwd="${summary.cwd}")`,
        metadata: { process: summary },
      };
    } catch (err: unknown) {
      return { success: false, output: `Failed to start background process: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
};

export const processOutputTool: ToolDefinition = {
  id: 'process_output',
  description: 'Read buffered stdout/stderr and current status of a managed background process.',
  parameters: [
    { name: 'id', type: 'string', description: 'Background process ID returned by process_start', required: true },
    { name: 'tailLines', type: 'number', description: 'Number of trailing lines to return (default 100)', required: false },
    { name: 'offset', type: 'number', description: 'Byte offset from a prior process_output call to read incremental output', required: false },
  ],
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const id = String(args.id ?? '').trim();
    if (!id) return { success: false, output: 'Error: id is required' };
    const tailLines = typeof args.tailLines === 'number' ? args.tailLines : 100;
    const offset = typeof args.offset === 'number' ? args.offset : undefined;

    const res = bgProcessManager.getOutput(id, { offset, tailLines });
    if (!res) return { success: false, output: `Background process not found: ${id}` };

    const header = `[${res.summary.id}] state=${res.summary.state} pid=${res.summary.pid ?? 'n/a'} exit=${res.summary.exitCode ?? '-'} nextOffset=${res.nextOffset}`;
    const body = res.output.trim() || '(no output yet)';
    return {
      success: true,
      output: `${header}\n${body}`,
      metadata: { summary: res.summary, nextOffset: res.nextOffset, truncated: res.truncated },
    };
  },
};

export const processInputTool: ToolDefinition = {
  id: 'process_input',
  description: 'Write text to the stdin of a running managed background process.',
  parameters: [
    { name: 'id', type: 'string', description: 'Background process ID returned by process_start', required: true },
    { name: 'input', type: 'string', description: 'Text to write to process stdin', required: true },
    { name: 'appendNewline', type: 'boolean', description: 'Append a trailing newline if not present (default true)', required: false },
  ],
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const id = String(args.id ?? '').trim();
    const input = typeof args.input === 'string' ? args.input : '';
    const appendNewline = args.appendNewline !== false;
    if (!id) return { success: false, output: 'Error: id is required' };
    const ok = bgProcessManager.sendInput(id, input, appendNewline);
    if (!ok) {
      return { success: false, output: `Unable to write stdin to process ${id} (not found or not running).` };
    }
    return { success: true, output: `Wrote ${input.length} char(s) to stdin of ${id}.` };
  },
};

export const processStopTool: ToolDefinition = {
  id: 'process_stop',
  description: 'Terminate a managed background process and its child process group.',
  parameters: [
    { name: 'id', type: 'string', description: 'Background process ID returned by process_start', required: true },
  ],
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const id = String(args.id ?? '').trim();
    if (!id) return { success: false, output: 'Error: id is required' };
    const summary = bgProcessManager.stop(id);
    if (!summary) return { success: false, output: `Background process not found: ${id}` };
    return {
      success: true,
      output: `Stopped background process ${summary.id} (${summary.label}).`,
      metadata: { process: summary },
    };
  },
};

export const processListTool: ToolDefinition = {
  id: 'process_list',
  description: 'List managed background processes started in the current session.',
  parameters: [
    { name: 'allSessions', type: 'boolean', description: 'Include processes from all sessions (default false)', required: false },
  ],
  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const list = bgProcessManager.list(args.allSessions === true ? undefined : ctx.sessionId);
    if (list.length === 0) {
      return { success: true, output: 'No managed background processes.' };
    }
    const lines = list.map(
      (p) =>
        `- ${p.id} [${p.state}] pid=${p.pid ?? 'n/a'} exit=${p.exitCode ?? '-'} label="${p.label}" cwd="${p.cwd}"`,
    );
    return {
      success: true,
      output: lines.join('\n'),
      metadata: { processes: list },
    };
  },
};

export const processManageTools: ToolDefinition[] = [
  processStartTool,
  processOutputTool,
  processInputTool,
  processStopTool,
  processListTool,
];
