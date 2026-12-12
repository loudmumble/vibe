// Meta-Harness Proposer Engine
// Part of the meta-harness self-improvement framework (user-requested feature)
// Feeds execution traces to the Daedalus agent and parses structured output
// into HarnessMutation arrays for variant generation.

import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { AgentLoop } from './agent-loop';
import { enterNestedEngineSession, leaveNestedEngineSession } from './tools/ide-engines';
import { ToolRegistry } from './tool-registry';
import { SessionManager } from './session-manager';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { TraceCollector } from './meta-harness-trace';
import type {
  HarnessMutation,
  HarnessVariant,
  ProposerOutput,
  ProposerCandidate,
  ProposerContext,
  MetaHarnessIteration,
  VariantEvaluation,
  ExecutionTrace,
  MutationType,
} from './meta-harness-types';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Maximum total characters of trace text to include in the proposer prompt */
const TRACE_BUDGET_CHARS = 500_000;

/** Valid mutation types for validation */
const VALID_MUTATION_TYPES: ReadonlySet<MutationType> = new Set([
  'prompt_patch',
  'prompt_append',
  'prompt_section_replace',
  'param_change',
  'tool_add',
  'tool_remove',
  'preamble_inject',
]);

// ─── ProposerEngine ─────────────────────────────────────────────────────────

export class ProposerEngine {
  private readonly window: BrowserWindow;
  private readonly toolRegistry: ToolRegistry;
  private readonly modelManager: ModelManager;
  private readonly providerRegistry: ProviderRegistry;
  private skillRegistry: SkillRegistry;
  private templateRegistry: PromptTemplateRegistry;
  private readonly traceCollector: TraceCollector;
  private cwd: string;

  constructor(
    window: BrowserWindow,
    toolRegistry: ToolRegistry,
    modelManager: ModelManager,
    providerRegistry: ProviderRegistry,
    skillRegistry: SkillRegistry,
    templateRegistry: PromptTemplateRegistry,
    traceCollector: TraceCollector,
    cwd: string,
  ) {
    this.window = window;
    this.toolRegistry = toolRegistry;
    this.modelManager = modelManager;
    this.providerRegistry = providerRegistry;
    this.skillRegistry = skillRegistry;
    this.templateRegistry = templateRegistry;
    this.traceCollector = traceCollector;
    this.cwd = cwd;
  }

  updateWorkspace(cwd: string, skillRegistry: SkillRegistry, templateRegistry: PromptTemplateRegistry): void {
    this.cwd = cwd;
    this.skillRegistry = skillRegistry;
    this.templateRegistry = templateRegistry;
  }

  // ─── Public API ─────────────────────────────────────────────────────────

  async propose(
    context: ProposerContext,
    signal?: AbortSignal,
    approvalPolicy?: { approvalMode?: import('./providers/types').ApprovalMode; approvalFollowsToggle?: boolean },
  ): Promise<ProposerOutput> {
    if (signal?.aborted) {
      return { diagnosis: 'Aborted before proposing.', hypotheses: [], candidates: [] };
    }

    const promptText = this.buildProposerMessage(context);

    try {
      const session = SessionManager.inMemory();
      const nestedSessionId = session.getSessionId();
      const subLoop = new AgentLoop({
        window: this.window,
        toolRegistry: this.toolRegistry,
        sessionManager: session,
        modelManager: this.modelManager,
        providerRegistry: this.providerRegistry,
        skillRegistry: this.skillRegistry,
        templateRegistry: this.templateRegistry,
        cwd: this.cwd,
        // Isolate proposer stream events from the live chat UI.
        emitCallback: () => {},
      });

      enterNestedEngineSession(nestedSessionId);
      try {
        await subLoop.run({
          requestId: crypto.randomUUID().slice(0, 12),
          agentId: 'daedalus',
          userMessage: promptText,
          signal,
          approvalMode: approvalPolicy?.approvalMode ?? 'destructiveReqConfirm',
          approvalFollowsToggle: approvalPolicy?.approvalFollowsToggle ?? false,
          maxIterOverride: 5,
          unattended: true,
        });
      } finally {
        leaveNestedEngineSession(nestedSessionId);
      }

      if (signal?.aborted) {
        return { diagnosis: 'Aborted during proposing.', hypotheses: [], candidates: [] };
      }

      // Extract the assistant response from the session
      const ctx = session.buildSessionContext();
      const lastAssistant = [...ctx.messages].reverse().find(m => m.role === 'assistant');
      const responseText = lastAssistant?.content ?? '';

      if (!responseText) {
        log.warn('[ProposerEngine] Daedalus returned empty response, using fallback');
        return this.buildFallbackOutput();
      }

      const parsed = this.parseProposerOutput(responseText);
      if (!parsed) {
        log.warn('[ProposerEngine] Failed to parse Daedalus output, using fallback');
        return this.buildFallbackOutput();
      }

      log.info(
        `[ProposerEngine] Daedalus proposed ${parsed.candidates.length} candidate(s): ${parsed.diagnosis.slice(0, 120)}`,
      );
      return parsed;
    } catch (err: unknown) {
      if (signal?.aborted) {
        return { diagnosis: 'Aborted during proposing.', hypotheses: [], candidates: [] };
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[ProposerEngine] Daedalus agent run failed: ' + msg);
      return this.buildFallbackOutput();
    }
  }

  // ─── Prompt Assembly ────────────────────────────────────────────────────

  private buildProposerMessage(context: ProposerContext): string {
    const { currentVariant, evaluation, traces, iterationHistory, candidatesPerIteration } = context;

    const variantConfig = {
      id: currentVariant.id,
      agentId: currentVariant.agentId,
      generation: currentVariant.generation,
      temperature: currentVariant.temperature,
      topP: currentVariant.topP,
      maxIterations: currentVariant.maxIterations,
      thinkingBudget: currentVariant.thinkingBudget,
      maxTokens: currentVariant.maxTokens,
      tools: currentVariant.tools,
      model: currentVariant.model,
      preamble: currentVariant.preamble,
      mutations: currentVariant.mutations,
      mutationRationale: currentVariant.mutationRationale,
    };

    // Build scores table
    const scoresTable = this.formatEvaluationScores(evaluation);

    // Build trace text with budget
    const traceText = this.buildBudgetedTraceText(traces);

    // Build iteration history
    const historyText = this.formatIterationHistory(iterationHistory);

    const parts: string[] = [
      '<current_variant>',
      JSON.stringify(variantConfig, null, 2),
      '</current_variant>',
      '',
      '<evaluation_results>',
      `Overall score: ${evaluation.overallScore.toFixed(4)}`,
      `Total tokens: ${evaluation.totalTokens}`,
      `Total latency: ${evaluation.totalLatencyMs}ms`,
      '',
      scoresTable,
      '</evaluation_results>',
      '',
      '<execution_traces>',
      traceText,
      '</execution_traces>',
      '',
      '<iteration_history>',
      historyText,
      '</iteration_history>',
      '',
      '<instructions>',
      `Generate exactly ${candidatesPerIteration} candidate variant(s).`,
      '',
      'Respond with a JSON object containing:',
      '- "diagnosis": a string summarizing the current variant\'s strengths and weaknesses',
      '- "hypotheses": an array of strings, each a testable hypothesis for improvement',
      '- "candidates": an array of candidate objects, each with:',
      '  - "rationale": why this mutation set should improve performance',
      '  - "mutations": array of HarnessMutation objects (type + fields)',
      '  - "expectedImpact": predicted effect on scores',
      '  - "riskAssessment": what could go wrong',
      '',
      'Valid mutation types: prompt_patch, prompt_append, prompt_section_replace, param_change, tool_add, tool_remove, preamble_inject',
      '',
      'Wrap your JSON response in a ```json code fence.',
      '</instructions>',
    ];

    return parts.join('\n');
  }

  // ─── Output Parsing ─────────────────────────────────────────────────────

  private parseProposerOutput(text: string): ProposerOutput | null {
    const jsonStr = this.extractJson(text);
    if (!jsonStr) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      log.warn('[ProposerEngine] JSON parse failed for proposer output');
      return null;
    }

    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;

    // Validate top-level structure
    if (typeof obj.diagnosis !== 'string') {
      log.warn('[ProposerEngine] Missing or invalid "diagnosis" field');
      return null;
    }
    if (!Array.isArray(obj.hypotheses)) {
      log.warn('[ProposerEngine] Missing or invalid "hypotheses" field');
      return null;
    }
    if (!Array.isArray(obj.candidates) || obj.candidates.length === 0) {
      log.warn('[ProposerEngine] Missing or empty "candidates" array');
      return null;
    }

    // Validate each hypothesis is a string
    for (const h of obj.hypotheses) {
      if (typeof h !== 'string') {
        log.warn('[ProposerEngine] Hypothesis entry is not a string');
        return null;
      }
    }

    // Validate each candidate
    const validatedCandidates: ProposerCandidate[] = [];
    for (const raw of obj.candidates) {
      const candidate = this.validateCandidate(raw);
      if (!candidate) return null;
      validatedCandidates.push(candidate);
    }

    return {
      diagnosis: obj.diagnosis,
      hypotheses: obj.hypotheses as string[],
      candidates: validatedCandidates,
    };
  }

  private validateCandidate(raw: unknown): ProposerCandidate | null {
    if (!raw || typeof raw !== 'object') {
      log.warn('[ProposerEngine] Candidate is not an object');
      return null;
    }

    const c = raw as Record<string, unknown>;

    if (typeof c.rationale !== 'string') {
      log.warn('[ProposerEngine] Candidate missing "rationale"');
      return null;
    }
    if (!Array.isArray(c.mutations)) {
      log.warn('[ProposerEngine] Candidate missing "mutations" array');
      return null;
    }
    if (typeof c.expectedImpact !== 'string') {
      log.warn('[ProposerEngine] Candidate missing "expectedImpact"');
      return null;
    }
    if (typeof c.riskAssessment !== 'string') {
      log.warn('[ProposerEngine] Candidate missing "riskAssessment"');
      return null;
    }

    // Validate each mutation
    for (const m of c.mutations) {
      if (!this.validateMutation(m)) return null;
    }

    return {
      rationale: c.rationale,
      mutations: c.mutations as HarnessMutation[],
      expectedImpact: c.expectedImpact,
      riskAssessment: c.riskAssessment,
    };
  }

  private validateMutation(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') {
      log.warn('[ProposerEngine] Mutation is not an object');
      return false;
    }

    const m = raw as Record<string, unknown>;

    if (typeof m.type !== 'string' || !VALID_MUTATION_TYPES.has(m.type as MutationType)) {
      log.warn('[ProposerEngine] Mutation has invalid type: ' + String(m.type));
      return false;
    }
    if (typeof m.description !== 'string') {
      log.warn('[ProposerEngine] Mutation missing "description"');
      return false;
    }

    return true;
  }

  // ─── JSON Extraction ────────────────────────────────────────────────────

  private extractJson(text: string): string | null {
    // Try markdown code fences first
    const fenceMatch = text.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
    if (fenceMatch) {
      return fenceMatch[1].trim();
    }

    // Fall back to finding the outermost { ... } block
    const firstBrace = text.indexOf('{');
    if (firstBrace === -1) return null;

    let depth = 0;
    let inString = false;
    let escape = false;

    for (let i = firstBrace; i < text.length; i++) {
      const ch = text[i];

      if (escape) {
        escape = false;
        continue;
      }

      if (ch === '\\' && inString) {
        escape = true;
        continue;
      }

      if (ch === '"') {
        inString = !inString;
        continue;
      }

      if (inString) continue;

      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return text.slice(firstBrace, i + 1);
        }
      }
    }

    return null;
  }

  // ─── Formatting Helpers ─────────────────────────────────────────────────

  private formatEvaluationScores(evaluation: VariantEvaluation): string {
    const lines: string[] = ['Category Scores:'];

    const entries = Object.entries(evaluation.categoryScores);
    entries.sort(([a], [b]) => a.localeCompare(b));

    for (const [category, score] of entries) {
      lines.push(`  ${category}: ${score.toFixed(4)}`);
    }

    lines.push('');
    lines.push('Per-Task Results:');

    for (const task of evaluation.taskResults) {
      const status = task.error ? 'ERROR' : `${task.score}/${task.maxScore}`;
      lines.push(
        `  [${task.category}] ${task.taskId}: ${status} (${task.metrics.totalLatencyMs}ms, ${task.metrics.tokensPerSecond.toFixed(1)} tok/s)`,
      );
      if (task.error) {
        lines.push(`    Error: ${task.error}`);
      }
    }

    return lines.join('\n');
  }

  private buildBudgetedTraceText(traces: ExecutionTrace[]): string {
    if (traces.length === 0) return '(no traces available)';

    const parts: string[] = [];
    let charsUsed = 0;

    for (const trace of traces) {
      const remaining = TRACE_BUDGET_CHARS - charsUsed;
      if (remaining <= 0) {
        parts.push(`[... ${traces.length - parts.length} more trace(s) omitted due to budget ...]`);
        break;
      }

      const traceText = this.traceCollector.getTraceText(trace.filePath, remaining);
      const header = `--- Trace: ${trace.header.taskId} (variant: ${trace.header.variantId}, score: ${trace.header.score ?? 'N/A'}/${trace.header.maxScore ?? 'N/A'}) ---`;

      parts.push(header);
      parts.push(traceText);
      parts.push('');

      charsUsed += header.length + traceText.length + 1;
    }

    return parts.join('\n');
  }

  private formatIterationHistory(iterations: MetaHarnessIteration[]): string {
    if (iterations.length === 0) return '(first iteration -- no history)';

    const lines: string[] = [];

    for (const iter of iterations) {
      lines.push(`Iteration ${iter.iterationNumber}:`);
      lines.push(`  Base variant: ${iter.baseVariantId}`);
      lines.push(`  Best variant: ${iter.bestVariantId} (score: ${iter.bestScore.toFixed(4)})`);
      lines.push(`  Score improvement: ${iter.scoreImprovement >= 0 ? '+' : ''}${iter.scoreImprovement.toFixed(4)}`);
      lines.push(`  Candidates evaluated: ${iter.candidateVariantIds.length}`);
      lines.push(`  Diagnosis: ${iter.proposerDiagnosis}`);
      lines.push('');
    }

    return lines.join('\n');
  }

  // ─── Fallback ───────────────────────────────────────────────────────────

  private buildFallbackOutput(): ProposerOutput {
    return {
      diagnosis: 'Proposer failed or produced unparseable output. Applying conservative fallback.',
      hypotheses: ['Fallback: small temperature adjustment may improve results'],
      candidates: [this.buildFallbackCandidate()],
    };
  }

  private buildFallbackCandidate(): ProposerCandidate {
    return {
      rationale: 'Proposer failed or returned unparseable output. Applying a conservative no-op with a small temperature tweak to gather more signal.',
      mutations: [
        {
          type: 'param_change',
          description: 'Small temperature reduction for more deterministic outputs',
          paramName: 'temperature',
          paramValue: 0.6,
        },
      ],
      expectedImpact: 'Minimal -- primarily to advance the iteration and collect fresh traces',
      riskAssessment: 'Very low -- small parameter tweak only',
    };
  }
}
