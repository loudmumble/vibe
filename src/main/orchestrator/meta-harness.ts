// ─── Meta-Harness Self-Improvement Runner ───────────────────────────────────
//
// Core outer optimization loop: evaluate baseline -> propose mutations ->
// generate variants -> evaluate candidates -> select best -> iterate.
// Based on Stanford IRIS Lab paper (arxiv 2603.28052).

import * as crypto from 'crypto';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, rmSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { AgentDefinition, AgentId } from './types';
import { getAgent } from './agents';
import { TraceCollector } from './meta-harness-trace';
import { VariantEvaluator, getDefaultTaskSuite } from './meta-harness-evaluator';
import { ProposerEngine } from './meta-harness-proposer';
import { ToolRegistry } from './tool-registry';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { backgroundActivityRegistry } from './background-activity';
import type {
  HarnessVariant,
  HarnessMutation,
  MetaHarnessConfig,
  MetaHarnessRun,
  MetaHarnessRunStatus,
  MetaHarnessIteration,
  MetaHarnessProgress,
  MetaHarnessPhase,
  MetaHarnessTaskSuite,
  VariantEvaluation,
  AppliedVariant,
} from './meta-harness-types';

const LOG_TAG = '[MetaHarness]';
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

function isSafeMetaId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && SAFE_ID_RE.test(id);
}

export class MetaHarnessRunner {
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly toolRegistry: ToolRegistry;
  private readonly modelManager: ModelManager;
  private readonly providerRegistry: ProviderRegistry;
  private skillRegistry: SkillRegistry;
  private templateRegistry: PromptTemplateRegistry;
  private cwd: string;

  private readonly baseDir: string;
  private readonly runsDir: string;
  private readonly variantsDir: string;

  private readonly traceCollector: TraceCollector;
  private readonly evaluator: VariantEvaluator;
  private readonly proposer: ProposerEngine;

  private activeRun: MetaHarnessRun | null = null;
  private abortController: AbortController | null = null;
  private readonly appliedVariants: Map<AgentId, AppliedVariant> = new Map();
  private pendingWorkspace: { cwd: string; skillRegistry: SkillRegistry; templateRegistry: PromptTemplateRegistry } | null = null;

  clearAll(): void {
    if (this.isRunning()) {
      throw new Error('Cannot clear Meta-Harness state while a run is active.');
    }
    this.activeRun = null;
    this.appliedVariants.clear();
    try {
      if (existsSync(this.runsDir)) {
        for (const f of readdirSync(this.runsDir)) {
          if (f.endsWith('.json')) rmSync(join(this.runsDir, f));
        }
      }
      if (existsSync(this.variantsDir)) {
        for (const f of readdirSync(this.variantsDir)) {
          if (f.endsWith('.json')) rmSync(join(this.variantsDir, f));
        }
      }
      if (existsSync(this.traceCollector.getTracesDir())) {
        for (const f of readdirSync(this.traceCollector.getTracesDir())) {
          if (f.endsWith('.jsonl')) rmSync(join(this.traceCollector.getTracesDir(), f));
        }
      }
    } catch (err) {
      log.debug(`[MetaHarness] Failed to clean old traces: ${err}`);
    }
  }

  constructor(
    window: BrowserWindow,
    toolRegistry: ToolRegistry,
    modelManager: ModelManager,
    providerRegistry: ProviderRegistry,
    skillRegistry: SkillRegistry,
    templateRegistry: PromptTemplateRegistry,
    cwd: string,
    baseDir?: string,
  ) {
    this.window = window;
    this.toolRegistry = toolRegistry;
    this.modelManager = modelManager;
    this.providerRegistry = providerRegistry;
    this.skillRegistry = skillRegistry;
    this.templateRegistry = templateRegistry;
    this.cwd = cwd;

    // Create directory structure
    this.baseDir = baseDir ?? join(homedir(), '.vibe', 'meta-harness');
    this.runsDir = join(this.baseDir, 'runs');
    this.variantsDir = join(this.baseDir, 'variants');

    for (const dir of [this.baseDir, this.runsDir, this.variantsDir]) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    }

    // Initialize sub-components
    this.traceCollector = new TraceCollector(join(this.baseDir, 'traces'));

    this.evaluator = new VariantEvaluator({
      window,
      toolRegistry,
      modelManager,
      providerRegistry,
      skillRegistry,
      templateRegistry,
      traceCollector: this.traceCollector,
      cwd,
    });

    this.proposer = new ProposerEngine(
      window,
      toolRegistry,
      modelManager,
      providerRegistry,
      skillRegistry,
      templateRegistry,
      this.traceCollector,
      cwd,
    );
  }

  updateWorkspace(cwd: string, skillRegistry: SkillRegistry, templateRegistry: PromptTemplateRegistry): void {
    if (this.isRunning()) {
      throw new Error('Cannot replace Meta-Harness workspace while a run is active.');
    }
    this.pendingWorkspace = null;
    this.cwd = cwd;
    this.skillRegistry = skillRegistry;
    this.templateRegistry = templateRegistry;
    this.evaluator.updateWorkspace(cwd, skillRegistry, templateRegistry);
    this.proposer.updateWorkspace(cwd, skillRegistry, templateRegistry);
  }

  /**
   * Queue a workspace switch: applies immediately when idle, or pins the current
   * workspace until the active run completes and applies the queued switch then.
   */
  queueWorkspaceUpdate(cwd: string, skillRegistry: SkillRegistry, templateRegistry: PromptTemplateRegistry): boolean {
    if (this.isRunning()) {
      this.pendingWorkspace = { cwd, skillRegistry, templateRegistry };
      log.info(LOG_TAG + ' Deferred workspace switch until active run finishes: ' + cwd);
      return false;
    }
    this.updateWorkspace(cwd, skillRegistry, templateRegistry);
    return true;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  async start(config: MetaHarnessConfig): Promise<MetaHarnessRun> {
    // Guard against concurrent runs
    if (this.activeRun && this.activeRun.status === 'running') {
      throw new Error('A meta-harness run is already in progress (id=' + this.activeRun.id + ')');
    }

    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    // Create the run
    const runId = 'mhr_' + crypto.randomUUID().slice(0, 12);
    const run: MetaHarnessRun = {
      id: runId,
      agentId: config.targetAgentId,
      status: 'running',
      startedAt: new Date().toISOString(),
      config,
      iterations: [],
      currentIteration: 0,
      seedVariantId: '',
      bestVariantId: '',
      bestScore: 0,
      scoreHistory: [],
    };
    this.activeRun = run;

    const unregisterBg = backgroundActivityRegistry.register({
      id: `meta-harness:${runId}`,
      kind: 'meta-harness',
      label: `Meta-Harness (${config.targetAgentId})`,
      detail: `0/${config.maxIterations} iterations · ${config.taskSuiteId}`,
      cancel: () => this.abort(),
    });

    log.info(LOG_TAG + ' Starting run ' + runId + ' for agent ' + config.targetAgentId);

    try {
      // Extract seed variant from the target agent
      const seed = this.extractSeedVariant(config.targetAgentId);
      this.saveVariant(seed);
      run.seedVariantId = seed.id;
      run.bestVariantId = seed.id;

      // Phase: evaluate baseline
      this.emitProgress({
        runId,
        status: 'running',
        currentIteration: 0,
        maxIterations: config.maxIterations,
        phase: 'evaluating_baseline',
        currentVariant: seed.id,
        completedEvals: 0,
        totalEvals: 1,
        bestScore: 0,
        scoreHistory: [],
      });

      const suite = this.getTaskSuite(config.taskSuiteId);
      const baselineEval = await this.evaluator.evaluate(seed, suite, config, signal);

      if (signal.aborted) {
        return this.finalizeRun(run, 'cancelled');
      }

      run.bestScore = baselineEval.overallScore;
      run.scoreHistory.push(baselineEval.overallScore);
      log.info(LOG_TAG + ' Baseline score: ' + baselineEval.overallScore.toFixed(4));

      // Track best across iterations
      let bestVariant = seed;
      let bestEval = baselineEval;
      let plateauCount = 0;

      // Main optimization loop
      for (let iter = 1; iter <= config.maxIterations; iter++) {
        if (signal.aborted) break;

        run.currentIteration = iter;
        const iterStart = new Date().toISOString();

        // Phase: proposing mutations
        this.emitProgress({
          runId,
          status: 'running',
          currentIteration: iter,
          maxIterations: config.maxIterations,
          phase: 'proposing',
          currentVariant: bestVariant.id,
          completedEvals: 0,
          totalEvals: config.candidatesPerIteration,
          bestScore: run.bestScore,
          scoreHistory: run.scoreHistory,
        });

        // Gather traces for the proposer's analysis
        const traces = this.traceCollector.loadTracesForVariant(bestVariant.id);
        const iterBaseVariantId = bestVariant.id;

        const proposerOutput = await this.proposer.propose(
          {
            currentVariant: bestVariant,
            evaluation: bestEval,
            traces,
            iterationHistory: run.iterations,
            candidatesPerIteration: config.candidatesPerIteration,
          },
          signal,
          { approvalMode: config.approvalMode, approvalFollowsToggle: config.approvalFollowsToggle },
        );

        if (signal.aborted) break;

        // Phase: generating candidate variants
        this.emitProgress({
          runId,
          status: 'running',
          currentIteration: iter,
          maxIterations: config.maxIterations,
          phase: 'generating',
          currentVariant: bestVariant.id,
          completedEvals: 0,
          totalEvals: config.candidatesPerIteration,
          bestScore: run.bestScore,
          scoreHistory: run.scoreHistory,
        });

        const candidates: HarnessVariant[] = [];
        for (const candidate of proposerOutput.candidates) {
          const variant = this.applyMutations(
            bestVariant,
            candidate.mutations,
            iter,
            candidate.rationale,
          );
          this.saveVariant(variant);
          candidates.push(variant);
        }

        if (candidates.length === 0) {
          log.warn(LOG_TAG + ' Proposer produced no candidates at iteration ' + iter);
          plateauCount++;
          if (plateauCount >= config.convergencePatience) {
            run.convergenceReason = 'search_exhausted';
            break;
          }
          continue;
        }

        // Phase: evaluating candidates
        this.emitProgress({
          runId,
          status: 'running',
          currentIteration: iter,
          maxIterations: config.maxIterations,
          phase: 'evaluating_candidates',
          currentVariant: bestVariant.id,
          completedEvals: 0,
          totalEvals: candidates.length,
          bestScore: run.bestScore,
          scoreHistory: run.scoreHistory,
        });

        const evaluations: VariantEvaluation[] = [];
        let completedCount = 0;

        for (const candidate of candidates) {
          if (signal.aborted) break;

          const evaluation = await this.evaluator.evaluate(
            candidate,
            suite,
            config,
            signal,
            (taskId: string) => {
              this.emitProgress({
                runId,
                status: 'running',
                currentIteration: iter,
                maxIterations: config.maxIterations,
                phase: 'evaluating_candidates',
                currentVariant: candidate.id,
                currentTask: taskId,
                completedEvals: completedCount,
                totalEvals: candidates.length,
                bestScore: run.bestScore,
                scoreHistory: run.scoreHistory,
              });
            },
          );

          evaluations.push(evaluation);
          completedCount++;
        }

        if (signal.aborted) break;

        // Select best candidate (highest overallScore)
        let iterBestEval = evaluations[0];
        for (let i = 1; i < evaluations.length; i++) {
          if (evaluations[i].overallScore > iterBestEval.overallScore) {
            iterBestEval = evaluations[i];
          }
        }

        const iterBestVariantId = iterBestEval.variantId;
        const iterBestScore = iterBestEval.overallScore;
        const improvement = iterBestScore - run.bestScore;

        log.info(
          LOG_TAG + ' Iteration ' + iter + ': best=' + iterBestScore.toFixed(4) +
          ' (improvement=' + improvement.toFixed(4) + ')',
        );

        // Update run state if this candidate beats current best
        if (iterBestScore > run.bestScore) {
          run.bestScore = iterBestScore;
          run.bestVariantId = iterBestVariantId;
          bestVariant = candidates.find((c) => c.id === iterBestVariantId) ?? bestVariant;
          bestEval = iterBestEval;
          plateauCount = 0;
        } else {
          plateauCount++;
        }

        run.scoreHistory.push(iterBestScore);

        // Record iteration
        const iteration: MetaHarnessIteration = {
          iterationNumber: iter,
          startedAt: iterStart,
          completedAt: new Date().toISOString(),
          baseVariantId: iterBaseVariantId,
          candidateVariantIds: candidates.map((c) => c.id),
          evaluations,
          bestVariantId: iterBestVariantId,
          bestScore: iterBestScore,
          scoreImprovement: improvement,
          proposerDiagnosis: proposerOutput.diagnosis,
        };
        run.iterations.push(iteration);

        // Check convergence: plateau for patience iterations
        if (plateauCount >= config.convergencePatience) {
          log.info(LOG_TAG + ' Converged after ' + iter + ' iterations (plateau for ' + plateauCount + ')');
          run.convergenceReason = 'score_plateau';
          break;
        }

        // Check if improvement is below epsilon
        if (improvement > 0 && improvement < config.convergenceEpsilon) {
          log.info(LOG_TAG + ' Converged: improvement ' + improvement.toFixed(4) + ' < epsilon ' + config.convergenceEpsilon);
          run.convergenceReason = 'score_plateau';
          break;
        }
      }

      // Determine final status
      if (signal.aborted) {
        return this.finalizeRun(run, 'cancelled');
      }

      if (run.convergenceReason) {
        return this.finalizeRun(run, 'converged');
      }

      if (run.currentIteration >= config.maxIterations) {
        run.convergenceReason = 'max_iterations';
      }

      return this.finalizeRun(run, 'completed');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Run failed: ' + msg);
      run.error = msg;
      return this.finalizeRun(run, 'error');
    } finally {
      unregisterBg();
      if (this.pendingWorkspace && !this.isRunning()) {
        const next = this.pendingWorkspace;
        this.pendingWorkspace = null;
        this.updateWorkspace(next.cwd, next.skillRegistry, next.templateRegistry);
      }
    }
  }

  abort(): void {
    if (this.abortController) {
      log.info(LOG_TAG + ' Aborting active run');
      this.abortController.abort();
      this.abortController = null;
    }
  }

  isRunning(): boolean {
    return this.activeRun !== null && this.activeRun.status === 'running';
  }

  getActiveRun(): MetaHarnessRun | null {
    return this.activeRun;
  }

  getHistory(): MetaHarnessRun[] {
    return this.loadRuns();
  }

  getRun(runId: string): MetaHarnessRun | null {
    if (!isSafeMetaId(runId)) return null;
    const filePath = join(this.runsDir, runId + '.json');
    if (!existsSync(filePath)) return null;

    try {
      const raw = readFileSync(filePath, 'utf-8');
      return JSON.parse(raw) as MetaHarnessRun;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to load run ' + runId + ': ' + msg);
      return null;
    }
  }

  deleteRun(runId: string): boolean {
    if (!isSafeMetaId(runId)) return false;
    const filePath = join(this.runsDir, runId + '.json');
    if (!existsSync(filePath)) return false;

    try {
      // Load the run to get variant IDs for trace cleanup
      const raw = readFileSync(filePath, 'utf-8');
      const run = JSON.parse(raw) as MetaHarnessRun;

      // Collect all variant IDs from the run
      const variantIds = new Set<string>();
      if (isSafeMetaId(run.seedVariantId)) variantIds.add(run.seedVariantId);
      if (isSafeMetaId(run.bestVariantId)) variantIds.add(run.bestVariantId);
      for (const iter of run.iterations) {
        if (isSafeMetaId(iter.baseVariantId)) variantIds.add(iter.baseVariantId);
        if (isSafeMetaId(iter.bestVariantId)) variantIds.add(iter.bestVariantId);
        for (const vid of iter.candidateVariantIds) {
          if (isSafeMetaId(vid)) variantIds.add(vid);
        }
      }

      // Delete traces for all variants in this run
      this.traceCollector.deleteTracesForRun([...variantIds]);

      // Delete variant files
      for (const vid of variantIds) {
        const variantPath = join(this.variantsDir, vid + '.json');
        if (existsSync(variantPath)) {
          unlinkSync(variantPath);
        }
      }

      // Delete the run file
      unlinkSync(filePath);
      log.info(LOG_TAG + ' Deleted run ' + runId + ' with ' + variantIds.size + ' variants');
      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to delete run ' + runId + ': ' + msg);
      return false;
    }
  }

  getVariant(variantId: string): HarnessVariant | null {
    if (!isSafeMetaId(variantId)) return null;
    const filePath = join(this.variantsDir, variantId + '.json');
    if (!existsSync(filePath)) return null;

    try {
      const raw = readFileSync(filePath, 'utf-8');
      return JSON.parse(raw) as HarnessVariant;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to load variant ' + variantId + ': ' + msg);
      return null;
    }
  }

  getVariantsForRun(runId: string): HarnessVariant[] {
    const run = this.getRun(runId);
    if (!run) return [];

    const variantIds = new Set<string>();
    if (isSafeMetaId(run.seedVariantId)) variantIds.add(run.seedVariantId);
    if (isSafeMetaId(run.bestVariantId)) variantIds.add(run.bestVariantId);
    for (const iter of run.iterations) {
      if (isSafeMetaId(iter.baseVariantId)) variantIds.add(iter.baseVariantId);
      if (isSafeMetaId(iter.bestVariantId)) variantIds.add(iter.bestVariantId);
      for (const vid of iter.candidateVariantIds) {
        if (isSafeMetaId(vid)) variantIds.add(vid);
      }
    }

    const variants: HarnessVariant[] = [];
    for (const vid of variantIds) {
      const variant = this.getVariant(vid);
      if (variant) variants.push(variant);
    }

    return variants;
  }

  applyVariant(variantId: string, runId: string): boolean {
    if (!isSafeMetaId(variantId) || !isSafeMetaId(runId)) return false;
    const variant = this.getVariant(variantId);
    if (!variant) {
      log.error(LOG_TAG + ' Cannot apply variant: not found ' + variantId);
      return false;
    }

    const agent = getAgent(variant.agentId);
    const existingApplied = this.appliedVariants.get(variant.agentId);

    // Preserve the true original baseline across repeated applyVariant() calls.
    const applied: AppliedVariant = existingApplied
      ? {
          ...existingApplied,
          variantId,
          runId,
          appliedAt: new Date().toISOString(),
        }
      : {
          agentId: variant.agentId,
          variantId,
          runId,
          appliedAt: new Date().toISOString(),
          originalPrompt: agent.systemPrompt,
          originalTemperature: agent.temperature,
          originalTopP: agent.topP,
          originalMaxIterations: agent.maxIterations,
          originalThinkingBudget: agent.thinkingBudget ?? 0,
          originalMaxTokens: agent.maxTokens ?? 0,
          originalTools: [...agent.tools],
        };

    // Apply variant config to the live agent definition
    agent.systemPrompt = variant.systemPrompt;
    agent.temperature = variant.temperature;
    agent.topP = variant.topP;
    agent.maxIterations = variant.maxIterations;
    agent.thinkingBudget = variant.thinkingBudget;
    agent.maxTokens = variant.maxTokens;
    agent.tools = variant.tools as AgentDefinition['tools'];

    this.appliedVariants.set(variant.agentId, applied);
    log.info(LOG_TAG + ' Applied variant ' + variantId + ' to agent ' + variant.agentId);
    return true;
  }

  revertVariant(agentId: AgentId): boolean {
    const applied = this.appliedVariants.get(agentId);
    if (!applied) {
      log.warn(LOG_TAG + ' No applied variant to revert for agent ' + agentId);
      return false;
    }

    const agent = getAgent(agentId);
    agent.systemPrompt = applied.originalPrompt;
    agent.temperature = applied.originalTemperature;
    agent.topP = applied.originalTopP;
    agent.maxIterations = applied.originalMaxIterations;
    agent.thinkingBudget = applied.originalThinkingBudget;
    agent.maxTokens = applied.originalMaxTokens;
    agent.tools = applied.originalTools as AgentDefinition['tools'];

    this.appliedVariants.delete(agentId);
    log.info(LOG_TAG + ' Reverted agent ' + agentId + ' to original config');
    return true;
  }

  getAppliedVariant(agentId: AgentId): AppliedVariant | null {
    return this.appliedVariants.get(agentId) ?? null;
  }

  // ── Private Methods ─────────────────────────────────────────────────────────

  private extractSeedVariant(agentId: AgentId): HarnessVariant {
    const agent = getAgent(agentId);
    const variantId = 'seed_' + crypto.randomUUID().slice(0, 12);

    return {
      id: variantId,
      parentId: null,
      agentId,
      generation: 0,
      createdAt: new Date().toISOString(),
      systemPrompt: agent.systemPrompt,
      temperature: agent.temperature,
      topP: agent.topP,
      maxIterations: agent.maxIterations,
      thinkingBudget: agent.thinkingBudget ?? 0,
      maxTokens: agent.maxTokens ?? 0,
      tools: [...agent.tools],
      model: agent.defaultModel,
      mutations: [],
      mutationRationale: 'Seed variant extracted from live agent definition',
    };
  }

  private applyMutations(
    base: HarnessVariant,
    mutations: HarnessMutation[],
    generation: number,
    rationale: string,
  ): HarnessVariant {
    const variantId = 'var_' + crypto.randomUUID().slice(0, 12);

    // Start with a copy of the base
    let systemPrompt = base.systemPrompt;
    let temperature = base.temperature;
    let topP = base.topP;
    let maxIterations = base.maxIterations;
    let thinkingBudget = base.thinkingBudget;
    let maxTokens = base.maxTokens;
    const tools = [...base.tools];
    let preamble = base.preamble ?? '';

    for (const mutation of mutations) {
      switch (mutation.type) {
        case 'prompt_patch': {
          if (mutation.search && mutation.replace !== undefined) {
            systemPrompt = systemPrompt.replace(mutation.search, mutation.replace);
          }
          break;
        }

        case 'prompt_append': {
          if (mutation.content) {
            systemPrompt = systemPrompt + '\n\n' + mutation.content;
          }
          break;
        }

        case 'prompt_section_replace': {
          if (mutation.sectionHeader && mutation.sectionBody !== undefined) {
            const headerPattern = new RegExp(
              '(^|\\n)(#{1,6}\\s*' + escapeRegExp(mutation.sectionHeader) + '\\s*\\n)',
            );
            const match = headerPattern.exec(systemPrompt);

            if (match) {
              const headerEnd = (match.index ?? 0) + match[0].length;
              // Find the next heading at the same or higher level
              const headingLevel = (match[2].match(/^#+/) ?? ['#'])[0].length;
              const nextHeaderPattern = new RegExp('\\n#{1,' + headingLevel + '}\\s');
              const nextMatch = nextHeaderPattern.exec(systemPrompt.slice(headerEnd));
              const sectionEnd = nextMatch
                ? headerEnd + (nextMatch.index ?? 0)
                : systemPrompt.length;

              systemPrompt =
                systemPrompt.slice(0, headerEnd) +
                mutation.sectionBody + '\n' +
                systemPrompt.slice(sectionEnd);
            }
          }
          break;
        }

        case 'param_change': {
          if (mutation.paramName && mutation.paramValue !== undefined) {
            switch (mutation.paramName) {
              case 'temperature':
                temperature = mutation.paramValue;
                break;
              case 'topP':
                topP = mutation.paramValue;
                break;
              case 'maxIterations':
                maxIterations = mutation.paramValue;
                break;
              case 'thinkingBudget':
                thinkingBudget = mutation.paramValue;
                break;
              case 'maxTokens':
                maxTokens = mutation.paramValue;
                break;
            }
          }
          break;
        }

        case 'tool_add': {
          if (mutation.toolId && !tools.includes(mutation.toolId)) {
            tools.push(mutation.toolId);
          }
          break;
        }

        case 'tool_remove': {
          if (mutation.toolId) {
            const idx = tools.indexOf(mutation.toolId);
            if (idx !== -1) {
              tools.splice(idx, 1);
            }
          }
          break;
        }

        case 'preamble_inject': {
          if (mutation.content) {
            preamble = mutation.content + '\n\n' + preamble;
            systemPrompt = mutation.content + '\n\n' + systemPrompt;
          }
          break;
        }
      }
    }

    return {
      id: variantId,
      parentId: base.id,
      agentId: base.agentId,
      generation,
      createdAt: new Date().toISOString(),
      systemPrompt,
      temperature,
      topP,
      maxIterations,
      thinkingBudget,
      maxTokens,
      tools,
      model: base.model,
      preamble: preamble || undefined,
      mutations,
      mutationRationale: rationale,
    };
  }

  private saveVariant(variant: HarnessVariant): void {
    try {
      const filePath = join(this.variantsDir, variant.id + '.json');
      writeFileSync(filePath, JSON.stringify(variant, null, 2), 'utf-8');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to save variant ' + variant.id + ': ' + msg);
    }
  }

  private saveRun(run: MetaHarnessRun): void {
    try {
      const filePath = join(this.runsDir, run.id + '.json');
      writeFileSync(filePath, JSON.stringify(run, null, 2), 'utf-8');
      log.info(LOG_TAG + ' Saved run ' + run.id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to save run ' + run.id + ': ' + msg);
    }
  }

  private loadRuns(): MetaHarnessRun[] {
    const runs: MetaHarnessRun[] = [];
    try {
      if (!existsSync(this.runsDir)) return runs;
      const files = readdirSync(this.runsDir).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const raw = readFileSync(join(this.runsDir, file), 'utf-8');
          const run = JSON.parse(raw) as MetaHarnessRun;
          runs.push(run);
        } catch (parseErr: unknown) {
          const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          log.warn(LOG_TAG + ' Failed to parse run file ' + file + ': ' + msg);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Failed to load runs: ' + msg);
    }
    return runs;
  }

  private emitProgress(progress: MetaHarnessProgress): void {
    try {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:meta-harness-progress', progress);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(LOG_TAG + ' Failed to emit progress: ' + msg);
    }
  }

  private getTaskSuite(_suiteId: string): MetaHarnessTaskSuite {
    // For now, always return the default suite (built-in benchmark tasks).
    // Future: load custom suites from disk by suiteId.
    return getDefaultTaskSuite();
  }

  private finalizeRun(run: MetaHarnessRun, status: MetaHarnessRunStatus): MetaHarnessRun {
    run.status = status;
    run.completedAt = new Date().toISOString();
    this.saveRun(run);
    this.activeRun = status === 'running' ? run : null;

    const finalPhase: MetaHarnessPhase = status === 'converged' ? 'converged' : 'idle';
    this.emitProgress({
      runId: run.id,
      status,
      currentIteration: run.currentIteration,
      maxIterations: run.config.maxIterations,
      phase: finalPhase,
      completedEvals: 0,
      totalEvals: 0,
      bestScore: run.bestScore,
      scoreHistory: run.scoreHistory,
    });

    log.info(
      LOG_TAG + ' Run ' + run.id + ' finalized: status=' + status +
      ' bestScore=' + run.bestScore.toFixed(4) +
      ' iterations=' + run.iterations.length,
    );

    return run;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
