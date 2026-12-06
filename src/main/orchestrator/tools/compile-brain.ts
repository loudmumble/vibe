import { ToolDefinition, ToolContext, ToolResult } from '../types';
import { BrainCompiler } from '../brain-compiler';
import { MemoryStore } from '../memory-store';
import { TaskPersistence } from '../task-persistence';

export function createCompileBrainTool(memoryStore: MemoryStore): ToolDefinition {
  return {
    id: 'compile_brain',
    description: 'Compiles the OpenBrain structured memory and tasks into a readable Markdown Wiki graph for Obsidian/Grimoire.',
    parameters: [],
    execute: async (_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      try {
        const taskPersistence = new TaskPersistence(ctx.cwd);
        const compiler = new BrainCompiler(ctx.cwd, taskPersistence, memoryStore);
        compiler.compile();
        return {
          success: true,
          output: 'Successfully compiled the Hybrid Brain graph into the `brain` directory. You can now view it in Obsidian, Grimoire, or any Markdown viewer.'
        };
      } catch (e) {
        return {
          success: false,
          output: `Failed to compile brain graph: ${(e as Error).message}`
        };
      }
    }
  };
}
