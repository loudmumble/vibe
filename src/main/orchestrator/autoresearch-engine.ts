import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, execFileSync } from 'child_process';
import { processRegistry } from '../process-registry';
import { BrowserWindow } from 'electron';
import log from 'electron-log';

import { AgentLoop } from './agent-loop';
import { ToolRegistry } from './tool-registry';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { SessionManager } from './session-manager';
import type { AgentId } from './types';
import {
  DEFAULT_PROGRAM_MD,
} from './autoresearch-types';
import type {
  AutoResearchConfig,
  AutoResearchPhase,
  AutoResearchProgress,
  AutoResearchState,
  Experiment,
} from './autoresearch-types';

export { DEFAULT_PROGRAM_MD };

export interface AutoResearchDeps {
  window: BrowserWindow;
  toolRegistry: ToolRegistry;
  modelManager: ModelManager;
  providerRegistry: ProviderRegistry;
  skillRegistry: SkillRegistry;
  templateRegistry: PromptTemplateRegistry;
}

type ProgressCallback = (p: AutoResearchProgress) => void;

function extractMetric(output: string): number | null {
  const lines = output.split('\n').reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/[-+]?\d+(\.\d+)?([eE][-+]?\d+)?/);
    if (m) {
      const v = parseFloat(m[0]);
      if (!isNaN(v)) return v;
    }
  }
  return null;
}

function isBetter(next: number, current: number, dir: 'lower' | 'higher'): boolean {
  return dir === 'lower' ? next < current : next > current;
}

function gitRun(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

/**
 * Precondition: the workspace must be a git repository with a clean tree.
 * AutoResearch relies on commit (keep) / checkout (revert) to manage each
 * experiment, so it must start from a known-clean state — otherwise pre-existing
 * uncommitted edits would be silently reverted or committed.
 */
function assertCleanGitRepo(cwd: string): void {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, stdio: 'ignore' });
  } catch {
    throw new Error(`Workspace is not a git repository: ${cwd}. AutoResearch requires git to keep/revert experiments.`);
  }
  const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8' });
  if (status.trim()) {
    throw new Error('Workspace has uncommitted changes. Commit or stash them before starting AutoResearch — it needs a clean tree to revert failed experiments.');
  }
}

async function runEval(
  command: string,
  cwd: string,
  timeLimitMs: number,
  signal?: AbortSignal,
): Promise<{ output: string; timedOut: boolean; aborted: boolean }> {
  return new Promise(resolve => {
    const parts: string[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = spawn(command, [], { cwd, shell: true });
    processRegistry.register(child);

    const finish = (result: { output: string; timedOut: boolean; aborted: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      processRegistry.unregister(child);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const killChild = (): void => {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } }, 2000);
    };

    child.stdout.on('data', (d: Buffer) => parts.push(d.toString()));
    child.stderr.on('data', (d: Buffer) => parts.push(d.toString()));

    const timer = setTimeout(() => { timedOut = true; killChild(); }, timeLimitMs);

    const onAbort = (): void => { aborted = true; killChild(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('close', () => finish({ output: parts.join(''), timedOut, aborted }));
    child.on('error', (err) => finish({ output: `spawn error: ${err.message}`, timedOut: false, aborted }));
  });
}

export class AutoResearchEngine {
  private abortController: AbortController | null = null;
  private logDir: string | null = null;

  private state: AutoResearchState = {
    status: 'idle',
    config: null,
    baselineMetric: null,
    bestMetric: null,
    iteration: 0,
    experiments: [],
    startedAt: null,
    stoppedAt: null,
    lastError: null,
  };

  getState(): AutoResearchState {
    return { ...this.state, experiments: [...this.state.experiments] };
  }

  stop(): void {
    this.abortController?.abort();
  }

  readHistory(): Experiment[] {
    if (!this.logDir) return [];
    const p = path.join(this.logDir, 'experiments.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs
      .readFileSync(p, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => {
        try { return JSON.parse(line) as Experiment; }
        catch { return null; }
      })
      .filter((e): e is Experiment => e !== null);
  }

  private appendExperiment(experiment: Experiment): void {
    if (!this.logDir || !this.state.config) return;
    fs.appendFileSync(
      path.join(this.logDir, 'experiments.jsonl'),
      JSON.stringify(experiment) + '\n',
    );
    const row = [
      experiment.iteration,
      experiment.metricBefore ?? 'N/A',
      experiment.metricAfter ?? 'N/A',
      experiment.kept ? 'kept' : 'reverted',
      experiment.agentProposal.slice(0, 120).replace(/\t/g, ' '),
    ].join('\t');
    fs.appendFileSync(
      path.join(this.state.config.workspacePath, 'results.tsv'),
      row + '\n',
    );
  }

  async start(config: AutoResearchConfig, deps: AutoResearchDeps, onProgress: ProgressCallback): Promise<void> {
    if (this.state.status === 'running') {
      throw new Error('AutoResearch is already running');
    }

    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const tag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.logDir = path.join(os.homedir(), '.vibe', 'autoresearch', tag);
    fs.mkdirSync(this.logDir, { recursive: true });

    this.state = {
      status: 'running',
      config,
      baselineMetric: null,
      bestMetric: null,
      iteration: 0,
      experiments: [],
      startedAt: Date.now(),
      stoppedAt: null,
      lastError: null,
    };

    const emit = (phase: AutoResearchPhase, message: string, exp: Experiment | null = null): void => {
      onProgress({
        phase,
        iteration: this.state.iteration,
        maxIterations: config.maxIterations,
        bestMetric: this.state.bestMetric,
        baselineMetric: this.state.baselineMetric,
        currentExperiment: exp,
        message,
      });
    };

    try {
      emit('starting', 'Starting autoresearch run…');

      // Fail fast if the workspace can't safely keep/revert experiments.
      assertCleanGitRepo(config.workspacePath);

      fs.writeFileSync(
        path.join(config.workspacePath, 'results.tsv'),
        'iteration\tmetric_before\tmetric_after\tkept\tproposal\n',
      );

      // ── Baseline ───────────────────────────────────────────────────────────
      emit('baseline', `Running baseline eval: ${config.evalCommand}`);
      const { output: baselineOut, timedOut: btOut } = await runEval(
        config.evalCommand,
        config.workspacePath,
        config.timeLimitPerEvalMs,
        signal,
      );
      if (signal.aborted) { this.finalize('stopped', onProgress); return; }
      if (btOut) log.warn('[AutoResearch] Baseline eval timed out');

      const baselineMetric = extractMetric(baselineOut);
      this.state.baselineMetric = baselineMetric;
      this.state.bestMetric = baselineMetric;
      emit('baseline', `Baseline ${config.metricName}: ${baselineMetric ?? 'could not parse metric from output'}`);

      // ── Main loop ──────────────────────────────────────────────────────────
      let iteration = 0;
      while (!signal.aborted) {
        if (config.maxIterations > 0 && iteration >= config.maxIterations) break;
        iteration++;
        this.state.iteration = iteration;

        // ── Propose ────────────────────────────────────────────────────────
        emit('proposing', `[${iteration}] Proposing change…`);

        const historyBlock = this.state.experiments.slice(-10).map(e =>
          `  #${e.iteration}: ${e.kept ? '✓' : '✗'} | ${config.metricName}: ${e.metricBefore ?? '?'} → ${e.metricAfter ?? '?'} | ${e.agentProposal.slice(0, 100)}`
        ).join('\n') || '  (no experiments yet)';

        const fileBlocks = config.targetFiles.map(f => {
          const full = path.isAbsolute(f) ? f : path.join(config.workspacePath, f);
          const content = fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '(file not found)';
          return `<file path="${f}">\n${content}\n</file>`;
        }).join('\n\n');

        const agentMessage =
`You are an autonomous research agent running the autoresearch loop.

<program_md>
${config.programMd}
</program_md>

${fileBlocks}

<experiment_history>
${historyBlock}
</experiment_history>

Best ${config.metricName} so far: ${this.state.bestMetric ?? 'not yet established'} (${config.metricDirection} is better)
Baseline ${config.metricName}: ${this.state.baselineMetric ?? 'unknown'}

Propose and apply exactly ONE concrete change to ${config.targetFiles.join(', ')} to improve ${config.metricName}.
Apply the change directly using write_file or edit_file.
Then output a single sentence describing what you changed and why, then stop.`;

        const proposalSession = SessionManager.inMemory();
        const proposalLoop = new AgentLoop({
          window: deps.window,
          toolRegistry: deps.toolRegistry,
          sessionManager: proposalSession,
          modelManager: deps.modelManager,
          providerRegistry: deps.providerRegistry,
          skillRegistry: deps.skillRegistry,
          templateRegistry: deps.templateRegistry,
          cwd: config.workspacePath,
          emitCallback: () => {},
        });

        let agentProposal = '(no proposal)';
        try {
          await proposalLoop.run({
            requestId: crypto.randomUUID().slice(0, 12),
            agentId: config.agentId as AgentId,
            userMessage: agentMessage,
            signal,
            autoApprove: true,
            maxIterOverride: 15,
          });
          const ctx = proposalSession.buildSessionContext();
          const last = [...ctx.messages].reverse().find(m => m.role === 'assistant');
          if (last?.content) agentProposal = last.content.slice(0, 500);
        } catch (err: unknown) {
          agentProposal = `Agent error: ${err instanceof Error ? err.message : String(err)}`;
        }

        if (signal.aborted) { this.finalize('stopped', onProgress); return; }

        let diff = '';
        try { diff = gitRun(['diff', 'HEAD'], config.workspacePath); }
        catch { /* nothing changed */ }

        // ── Evaluate ───────────────────────────────────────────────────────
        emit('evaluating', `[${iteration}] Running eval…`);
        const evalStart = Date.now();
        const { output: evalOut } = await runEval(
          config.evalCommand,
          config.workspacePath,
          config.timeLimitPerEvalMs,
          signal,
        );
        const durationMs = Date.now() - evalStart;

        if (signal.aborted) { this.finalize('stopped', onProgress); return; }

        const metricAfter = extractMetric(evalOut);
        const metricBefore = this.state.bestMetric;
        const improved =
          metricAfter !== null && metricBefore !== null
            ? isBetter(metricAfter, metricBefore, config.metricDirection)
            : metricAfter !== null;

        const kept = improved && diff.length > 0;

        const experiment: Experiment = {
          id: crypto.randomUUID(),
          iteration,
          timestamp: Date.now(),
          agentProposal,
          diff,
          metricBefore,
          metricAfter,
          improved,
          kept,
          evalOutput: evalOut,
          durationMs,
        };

        if (kept) {
          emit('committing', `[${iteration}] Improved: ${metricBefore} → ${metricAfter}. Committing.`);
          try {
            // Commit ALL workspace changes (matches the `git diff HEAD` scope used
            // for the keep/revert decision) so an improving edit outside targetFiles
            // is not silently dropped.
            gitRun(['add', '-A'], config.workspacePath);
            gitRun(
              ['commit', '-m', `experiment #${iteration}: ${agentProposal.slice(0, 72)}`],
              config.workspacePath,
            );
          } catch (err: unknown) {
            log.warn('[AutoResearch] git commit failed:', err);
          }
          this.state.bestMetric = metricAfter;
        } else {
          emit('reverting', `[${iteration}] No improvement (${metricBefore} → ${metricAfter}). Reverting.`);
          try {
            // Restore the ENTIRE working tree to HEAD (tracked + untracked) so no
            // stray edit from this iteration leaks into the next baseline.
            gitRun(['checkout', '--', '.'], config.workspacePath);
            gitRun(['clean', '-fd'], config.workspacePath);
          } catch (err: unknown) {
            log.warn('[AutoResearch] git revert failed:', err);
          }
        }

        this.state.experiments.push(experiment);
        this.appendExperiment(experiment);
        emit(kept ? 'committing' : 'reverting', `[${iteration}] Done.`, experiment);
      }

      this.finalize('stopped', onProgress);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[AutoResearch] Fatal error:', msg);
      this.state.lastError = msg;
      this.state.status = 'error';
      onProgress({
        phase: 'error',
        iteration: this.state.iteration,
        maxIterations: config.maxIterations,
        bestMetric: this.state.bestMetric,
        baselineMetric: this.state.baselineMetric,
        currentExperiment: null,
        message: `Error: ${msg}`,
      });
    }
  }

  private finalize(status: 'stopped' | 'error', onProgress: ProgressCallback): void {
    this.state.status = status;
    this.state.stoppedAt = Date.now();
    onProgress({
      phase: 'done',
      iteration: this.state.iteration,
      maxIterations: this.state.config?.maxIterations ?? 0,
      bestMetric: this.state.bestMetric,
      baselineMetric: this.state.baselineMetric,
      currentExperiment: null,
      message: `Stopped after ${this.state.iteration} iteration(s). Best ${this.state.config?.metricName ?? 'metric'}: ${this.state.bestMetric ?? 'N/A'}`,
    });
  }
}

let _instance: AutoResearchEngine | null = null;

export function getAutoResearchEngine(): AutoResearchEngine {
  if (!_instance) _instance = new AutoResearchEngine();
  return _instance;
}
