import type { ToolDefinition, ToolContext } from '../types';

export const taskCompleteTool: ToolDefinition = {
  id: 'task_complete',
  description: 'Call this tool when you have fully completed the requested task or there is nothing left to do. Provide a final summary of what was accomplished.',
  parameters: [
    {
      name: 'summary',
      type: 'string',
      description: 'A detailed summary of the actions taken, files changed, and overall result.',
      required: true,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext) => {
    const summary = args.summary as string;
    return { success: true, output: `Task marked as complete. Summary: ${summary}`, terminate: true };
  },
};
