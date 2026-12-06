/**
 * update_task_list — lets the agent report its task list through a tool call.
 *
 * The task drawer, ticket import and session task tracking all read the agent's
 * task list. Agents used to report it only as a `<task_list>` block in their
 * reply text. With native tool calling (llama.cpp's OpenAI-style tools, cloud
 * APIs) a model often answers with tool calls and no text at all, so the list
 * never arrived. This tool carries the same list in a tool call.
 *
 * The engines (Pi, Pi-Legacy, OpenMythos) read the list from the call's
 * arguments with the same parser they use for reply text, so both ways of
 * reporting it produce identical task_update events. A `<task_list>` block in
 * the text keeps working as before.
 *
 * No dependency on agent-loop here (agent-loop imports the tool registry,
 * which imports this file); the engines do the parsing.
 */

import type { ToolDefinition, ToolCallRef } from '../types';

export const UPDATE_TASK_LIST_TOOL_ID = 'update_task_list';

/** Agents that never track tasks (same set getAgentSystemPrompt skips). */
const NO_TASK_LIST_AGENTS: ReadonlySet<string> = new Set(['compaction', 'title', 'looker']);

/** Whether an engine should offer update_task_list to this agent. */
export function offersTaskListTool(agentId: string): boolean {
  return !NO_TASK_LIST_AGENTS.has(agentId);
}

/** Added to the system prompt wherever the tool is offered. */
export const TASK_LIST_TOOL_PROMPT = `<task_list_tool>
When you work through tool calls, report your task list with the \`update_task_list\` tool
instead of (or as well as) a <task_list> block in text: call it when you first plan the work
and again whenever a step changes status, always with the FULL list, one task per line:
- [ ] pending step
- [>] step in progress (only one at a time)
- [x] completed step
</task_list_tool>`;

const STATUS_MARK: Readonly<Record<string, string>> = {
  completed: 'x', complete: 'x', done: 'x', finished: 'x',
  in_progress: '>', 'in-progress': '>', inprogress: '>', active: '>', doing: '>', current: '>',
  pending: ' ', todo: ' ', open: ' ', not_started: ' ',
};

function itemToLine(item: unknown): string | null {
  if (typeof item === 'string') {
    const t = item.trim();
    if (!t) return null;
    // Already "- [x] …" or "<task …>" — keep; otherwise a bare title is pending.
    return /^([-*]\s+\[|<task[\s>])/.test(t) ? t : `- [ ] ${t}`;
  }
  if (item && typeof item === 'object') {
    const o = item as Record<string, unknown>;
    const content = [o.content, o.title, o.task, o.text, o.name, o.description]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (!content) return null;
    const status = typeof o.status === 'string' ? o.status.trim().toLowerCase() : '';
    const mark = STATUS_MARK[status] ?? (o.completed === true || o.done === true ? 'x' : ' ');
    return `- [${mark}] ${content.trim()}`;
  }
  return null;
}

/**
 * The task list text carried by update_task_list arguments, in a form
 * AgentLoop.parseTaskList reads. Accepts the documented string form and the
 * shapes models produce instead (an array of strings or of {content, status}).
 */
export function taskListTextFromArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  const raw = args.tasks ?? args.task_list ?? args.list ?? args.items;
  if (Array.isArray(raw)) {
    return raw.map(itemToLine).filter((l): l is string => l !== null).join('\n');
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    // A JSON array passed as a string.
    if (text.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed.map(itemToLine).filter((l): l is string => l !== null).join('\n');
      } catch (_e: unknown) {
        // Not JSON after all — treat as the line format below.
      }
    }
    if (text.includes('<task')) return text.includes('<task_list>') ? text : `<task_list>\n${text}\n</task_list>`;
    // Line format: the parser wants each "- [ ]" at the start of its line.
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      .map((l) => (/^[-*]\s+\[/.test(l) || /^\d+\.\s/.test(l) ? l : `- [ ] ${l}`))
      .join('\n');
  }
  return '';
}

/** Task list text from the last update_task_list call in a batch, or null if there is none. */
export function taskListTextFromToolCalls(toolCalls: ReadonlyArray<ToolCallRef>): string | null {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i];
    if (tc.function.name !== UPDATE_TASK_LIST_TOOL_ID) continue;
    const args = typeof tc.function.arguments === 'string'
      ? safeParseObject(tc.function.arguments)
      : tc.function.arguments;
    const text = taskListTextFromArgs(args);
    if (text) return text;
  }
  return null;
}

function safeParseObject(s: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch (_e: unknown) {
    return undefined;
  }
}

const TASK_LINE = /^(?:[-*]\s+\[[ xX→>✓✔]\]\s+\S|<task\s+status=)/m;

export const updateTaskListTool: ToolDefinition = {
  id: UPDATE_TASK_LIST_TOOL_ID,
  description:
    'Show your current task list in the IDE (task drawer and tickets). Call it when you plan multi-step work ' +
    'and every time a step changes status. Always pass the FULL list, one task per line: ' +
    '"- [ ] pending", "- [>] in progress", "- [x] done". It only updates the display; it does not run anything.',
  parameters: [
    {
      name: 'tasks',
      type: 'string',
      description: 'The full task list, one task per line, e.g. "- [x] Read the code\\n- [>] Fix the bug\\n- [ ] Run the tests".',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>) => {
    const text = taskListTextFromArgs(args);
    const count = text.split('\n').filter((l) => TASK_LINE.test(l)).length;
    if (count === 0) {
      return {
        success: false,
        output: 'No tasks found. Pass the FULL list in "tasks", one task per line: "- [ ] pending", "- [>] in progress", "- [x] done".',
      };
    }
    return { success: true, output: `Task list updated (${count} task${count === 1 ? '' : 's'}).` };
  },
};
