/**
 * delegate — Tool that lets orchestrator agents delegate tasks to sub-agents.
 *
 * This is the mechanism that powers the OMO multi-agent workflow:
 * Sisyphus/Atlas call `delegate` to spawn metis, junior, momus, oracle,
 * explore, librarian, etc. as child agent loops.
 */

import type { ToolDefinition, ToolResult, ToolContext } from '../types';

/** Agents that are designed to receive delegated tasks from orchestrators.
 *  Prevents models from hallucinating invalid IDs (e.g. "build", "coder",
 *  "daedalus") or delegating to hidden/utility agents. */
const DELEGATABLE_AGENTS = new Set([
  'explore',     // Fast codebase search
  'librarian',   // External docs research
  'oracle',      // Architecture / debugging advisor
  'metis',       // Software engineer / implementer
  'momus',       // Code / plan reviewer
  'junior',      // Focused task executor
  'prometheus',  // Strategic planner
  'manus',       // Deep web research
  'verifier',    // Adversarial tester
  'looker',      // Terminal observer
]);

export const delegateTool: ToolDefinition = {
  id: 'delegate',
  description:
    'Delegate a task to a specialist sub-agent. The sub-agent runs autonomously with its own tool access and returns its result. Use this for orchestration — sending implementation to metis/junior, research to explore/librarian, review to momus, architecture advice to oracle.',
  parameters: [
    {
      name: 'agent_id',
      type: 'string',
      description:
        'The agent to delegate to. Options: explore (fast codebase search), librarian (external docs research), oracle (architecture/debugging advisor), metis (software engineer/implementer), momus (code/plan reviewer), junior (focused task executor), prometheus (strategic planner), manus (deep web research).',
      required: true,
    },
    {
      name: 'task',
      type: 'string',
      description:
        'The complete task prompt for the sub-agent. Must be self-contained — include all context, file paths, requirements, and constraints. Use the 6-section delegation format (TASK, EXPECTED OUTCOME, REQUIRED TOOLS, MUST DO, MUST NOT DO, CONTEXT) for implementation tasks.',
      required: true,
    },
  ],
  execute: async (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> => {
    const agentId = String(args.agent_id ?? '').trim();
    const task = String(args.task ?? '').trim();

    if (!agentId) {
      return {
        success: false,
        output: 'Missing required parameter: agent_id. Specify which agent to delegate to (e.g. "explore", "metis", "oracle").',
      };
    }

    if (!task) {
      return {
        success: false,
        output: 'Missing required parameter: task. Provide the complete task description for the sub-agent.',
      };
    }

    if (!DELEGATABLE_AGENTS.has(agentId)) {
      return {
        success: false,
        output: `Agent "${agentId}" is not available for delegation. Valid agents: ${[...DELEGATABLE_AGENTS].join(', ')}.`,
      };
    }

    if (!ctx.onDelegate) {
      return {
        success: false,
        output: 'Delegation is not available in this context. The delegate tool requires the orchestrator agent loop to be running.',
      };
    }

    try {
      const result = await ctx.onDelegate(agentId, task);
      return {
        success: true,
        output: result || '[Sub-agent completed but returned no output]',
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Delegation to "${agentId}" failed: ${message}`,
      };
    }
  },
};

export const resumeSubagentTool: ToolDefinition = {
  id: 'resume_subagent',
  description:
    'Resume a previously interrupted or completed sub-agent session from ~/.vibe/sessions/subagents/ by ID, preserving its prior conversation history and optionally giving a follow-up instruction.',
  parameters: [
    {
      name: 'subagent_id',
      type: 'string',
      description: 'The sub-agent run ID to resume (e.g. "sub_a1b2c3d4e5")',
      required: true,
    },
    {
      name: 'follow_up',
      type: 'string',
      description: 'Optional follow-up instruction (defaults to continuing the interrupted task)',
      required: false,
    },
  ],
  execute: async (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> => {
    const subagentId = String(args.subagent_id ?? '').trim();
    const followUp = typeof args.follow_up === 'string' && args.follow_up.trim()
      ? args.follow_up.trim()
      : undefined;

    if (!subagentId) {
      return { success: false, output: 'Missing required parameter: subagent_id.' };
    }
    if (!ctx.onResumeSubAgent) {
      return {
        success: false,
        output: 'Sub-agent resumption is not available in this execution context.',
      };
    }

    try {
      const result = await ctx.onResumeSubAgent(subagentId, followUp);
      return {
        success: true,
        output: result || '[Resumed sub-agent completed with no output]',
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: `Failed to resume sub-agent "${subagentId}": ${message}`,
      };
    }
  },
};
