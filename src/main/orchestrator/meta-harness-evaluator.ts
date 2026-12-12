// Meta-Harness Variant Evaluator
// Runs a harness variant against a task suite in isolation, captures full traces,
// and returns scored evaluation results.
// Follows the same sub-agent isolation pattern as AgentLoop.runSubAgent()
// (SessionManager.inMemory() for ephemeral sessions).

import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { AgentDefinition, BenchmarkTask, BenchmarkScorer, OrchestratorStreamEvent } from './types';
import { getAgent } from './agents';
import type {
  HarnessVariant,
  VariantEvaluation,
  MetaHarnessTaskResult,
  MetaHarnessConfig,
  MetaHarnessTaskSuite,
} from './meta-harness-types';
import { TraceCollector } from './meta-harness-trace';
import { scoreResponse, BENCHMARK_TASKS } from './benchmark';
import { AgentLoop } from './agent-loop';
import { enterNestedEngineSession, leaveNestedEngineSession } from './tools/ide-engines';
import { ToolRegistry } from './tool-registry';
import { SessionManager } from './session-manager';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';

// Default task suite uses the built-in benchmark tasks
const DEFAULT_SUITE: MetaHarnessTaskSuite = {
  id: 'builtin',
  name: 'Built-in Benchmark Suite',
  description: 'Standard Vibe benchmark tasks across 6 categories',
  tasks: BENCHMARK_TASKS,
  categoryWeights: {
    code_generation: 1.0,
    bug_fixing: 1.0,
    tool_use: 1.0,
    instruction_following: 1.0,
    code_explanation: 1.0,
    security_reasoning: 1.0,
  },
};

export function getDefaultTaskSuite(): MetaHarnessTaskSuite {
  return DEFAULT_SUITE;
}

export class VariantEvaluator {
  private readonly window: BrowserWindow;
  private readonly toolRegistry: ToolRegistry;
  private readonly modelManager: ModelManager;
  private readonly providerRegistry: ProviderRegistry;
  private readonly skillRegistry: SkillRegistry;
  private readonly templateRegistry: PromptTemplateRegistry;
  private readonly traceCollector: TraceCollector;
  private readonly cwd: string;

  constructor(opts: {
    window: BrowserWindow;
    toolRegistry: ToolRegistry;
    modelManager: ModelManager;
    providerRegistry: ProviderRegistry;
    skillRegistry: SkillRegistry;
    templateRegistry: PromptTemplateRegistry;
    traceCollector: TraceCollector;
    cwd: string;
  }) {
    this.window = opts.window;
    this.toolRegistry = opts.toolRegistry;
    this.modelManager = opts.modelManager;
    this.providerRegistry = opts.providerRegistry;
    this.skillRegistry = opts.skillRegistry;
    this.templateRegistry = opts.templateRegistry;
    this.traceCollector = opts.traceCollector;
    this.cwd = opts.cwd;
  }

  /**
   * Evaluate a variant against an entire task suite.
   * Runs each task in sequence (isolation safety), captures traces, scores results.
   */
  async evaluate(
    variant: HarnessVariant,
    suite: MetaHarnessTaskSuite,
    config: MetaHarnessConfig,
    signal?: AbortSignal,
    onTaskComplete?: (taskId: string, result: MetaHarnessTaskResult) => void,
  ): Promise<VariantEvaluation> {
    const startedAt = new Date().toISOString();
    const taskResults: MetaHarnessTaskResult[] = [];
    let totalTokens = 0;
    let totalLatencyMs = 0;

    for (const task of suite.tasks) {
      if (signal?.aborted) break;

      const result = await this.runTask(variant, task, config, signal);
      taskResults.push(result);
      totalLatencyMs += result.metrics.totalLatencyMs;
      totalTokens += result.metrics.outputTokens;

      if (onTaskComplete) {
        onTaskComplete(task.id, result);
      }
    }

    // Aggregate scores by category
    const categoryScores = this.aggregateCategoryScores(taskResults, suite.categoryWeights);
    const overallScore = this.computeOverallScore(categoryScores, suite.categoryWeights);

    return {
      variantId: variant.id,
      suiteId: suite.id,
      startedAt,
      completedAt: new Date().toISOString(),
      overallScore,
      categoryScores,
      taskResults,
      totalTokens,
      totalLatencyMs,
    };
  }

  /**
   * Run a single task with the variant's configuration in an isolated session.
   */
  private async runTask(
    variant: HarnessVariant,
    task: BenchmarkTask,
    config: MetaHarnessConfig,
    signal?: AbortSignal,
  ): Promise<MetaHarnessTaskResult> {
    const taskStart = Date.now();
    let response = '';
    let error: string | undefined;

    // Create trace file
    const traceHeader = {
      variantId: variant.id,
      taskId: task.id,
      agentId: variant.agentId,
      model: variant.model ?? 'default',
      startedAt: new Date().toISOString(),
    };
    const tracePath = this.traceCollector.startTrace(traceHeader);

    // Create ephemeral session (same pattern as AgentLoop.runSubAgent)
    const session = SessionManager.inMemory();

    // Capture streaming output via emitCallback so evaluator events never leak to live chat UI.
    let capturedText = '';
    const emitCallback = (evt: OrchestratorStreamEvent) => {
      const raw = evt as unknown as Record<string, unknown>;
      if (evt.type === 'text' && typeof raw.accumulated === 'string') {
        capturedText = raw.accumulated;
      } else if (evt.type === 'tool_call_start') {
        const tc = raw.toolCall as Record<string, unknown> | undefined;
        this.traceCollector.appendEntry(tracePath, {
          timestamp: Date.now(),
          type: 'tool_call',
          toolId: String(tc?.toolId ?? raw.toolId ?? ''),
          toolArgs: (tc?.input ?? raw.args) as Record<string, unknown> | undefined,
        });
      } else if (evt.type === 'tool_call_end') {
        const tc = raw.toolCall as Record<string, unknown> | undefined;
        const output = typeof tc?.output === 'string'
          ? tc.output
          : (typeof raw.output === 'string' ? raw.output : '');
        const success = tc?.status !== undefined
          ? tc.status === 'success' || tc.status === 'completed'
          : raw.state === 'success';
        this.traceCollector.appendEntry(tracePath, {
          timestamp: Date.now(),
          type: 'tool_result',
          toolId: String(tc?.toolId ?? raw.toolId ?? ''),
          toolOutput: output.slice(0, 5000),
          toolSuccess: success,
        });
      }
    };

    // Create an isolated AgentLoop for this evaluation
    const evalLoop = new AgentLoop({
      window: this.window,
      toolRegistry: this.toolRegistry,
      sessionManager: session,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      skillRegistry: this.skillRegistry,
      templateRegistry: this.templateRegistry,
      cwd: this.cwd,
      emitCallback,
    });

    // Temporarily apply variant parameters & tool allowlist onto the target agent definition
    // for this sequential evaluation task, restoring the original values in finally.
    const agent = getAgent(variant.agentId);
    const savedAgentConfig = {
      temperature: agent.temperature,
      topP: agent.topP,
      maxIterations: agent.maxIterations,
      thinkingBudget: agent.thinkingBudget,
      maxTokens: agent.maxTokens,
      tools: [...agent.tools],
    };

    const taskAbort = new AbortController();
    const timeout = setTimeout(() => taskAbort.abort(), config.evaluationTimeoutMs);
    const onParentAbort = () => taskAbort.abort();
    if (signal) {
      if (signal.aborted) taskAbort.abort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      agent.temperature = variant.temperature;
      agent.topP = variant.topP;
      agent.maxIterations = variant.maxIterations;
      agent.thinkingBudget = variant.thinkingBudget;
      agent.maxTokens = variant.maxTokens;
      agent.tools = [...variant.tools] as AgentDefinition['tools'];

      const requestId = crypto.randomUUID().slice(0, 12);

      // Record the task prompt in the trace
      this.traceCollector.appendEntry(tracePath, {
        timestamp: Date.now(),
        type: 'message',
        role: 'user',
        content: task.prompt,
      });

      const nestedSessionId = session.getSessionId();
      enterNestedEngineSession(nestedSessionId);
      try {
        await evalLoop.run({
          requestId,
          agentId: variant.agentId,
          userMessage: task.prompt,
          signal: taskAbort.signal,
          timeoutMs: config.evaluationTimeoutMs,
          maxIterOverride: variant.maxIterations,
          systemPromptOverride: variant.systemPrompt,
          autoApprove: true,
        });
      } finally {
        leaveNestedEngineSession(nestedSessionId);
      }

      // Extract response from the session
      const ctx = session.buildSessionContext();
      const lastAssistant = [...ctx.messages].reverse().find((m) => m.role === 'assistant');
      response = lastAssistant?.content ?? capturedText;

      // Record the response in the trace
      this.traceCollector.appendEntry(tracePath, {
        timestamp: Date.now(),
        type: 'message',
        role: 'assistant',
        content: response,
      });
    } catch (err: unknown) {
      error = err instanceof Error ? err.message : String(err);
      this.traceCollector.appendEntry(tracePath, {
        timestamp: Date.now(),
        type: 'system',
        content: 'Error: ' + error,
      });
    } finally {
      clearTimeout(timeout);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
      agent.temperature = savedAgentConfig.temperature;
      agent.topP = savedAgentConfig.topP;
      agent.maxIterations = savedAgentConfig.maxIterations;
      agent.thinkingBudget = savedAgentConfig.thinkingBudget;
      agent.maxTokens = savedAgentConfig.maxTokens;
      agent.tools = savedAgentConfig.tools;
    }

    const totalLatencyMs = Date.now() - taskStart;

    // Score the response
    let score = 0;
    let maxScore = 1;
    if (response && task.scorer) {
      try {
        const scoreResult = await scoreResponse(response, task.scorer as BenchmarkScorer);
        score = scoreResult.score;
        maxScore = scoreResult.maxScore;
      } catch (scoreErr: unknown) {
        log.error('[MetaHarness] Scoring failed for task ' + task.id + ':', scoreErr);
      }
    }

    // Finalize the trace
    this.traceCollector.finalizeTrace(tracePath, new Date().toISOString(), score, maxScore, error);

    return {
      taskId: task.id,
      category: task.category,
      score,
      maxScore,
      response: response.slice(0, 2000),
      metrics: {
        ttftMs: 0,
        totalLatencyMs,
        tokensPerSecond: 0,
        outputTokens: Math.ceil(response.length / 3),
      },
      error,
      tracePath,
    };
  }

  /**
   * Aggregate task scores by category.
   */
  private aggregateCategoryScores(
    results: MetaHarnessTaskResult[],
    _weights: Record<string, number>,
  ): Record<string, number> {
    const byCategory = new Map<string, { total: number; count: number }>();

    for (const r of results) {
      const cat = r.category;
      const current = byCategory.get(cat) ?? { total: 0, count: 0 };
      current.total += r.maxScore > 0 ? r.score / r.maxScore : 0;
      current.count++;
      byCategory.set(cat, current);
    }

    const scores: Record<string, number> = {};
    for (const [cat, { total, count }] of byCategory) {
      scores[cat] = count > 0 ? total / count : 0;
    }

    return scores;
  }

  /**
   * Compute weighted overall score from category scores.
   */
  private computeOverallScore(
    categoryScores: Record<string, number>,
    weights: Record<string, number>,
  ): number {
    let weightedSum = 0;
    let totalWeight = 0;

    for (const [cat, score] of Object.entries(categoryScores)) {
      const weight = weights[cat] ?? 1.0;
      weightedSum += score * weight;
      totalWeight += weight;
    }

    return totalWeight > 0 ? weightedSum / totalWeight : 0;
  }
}
