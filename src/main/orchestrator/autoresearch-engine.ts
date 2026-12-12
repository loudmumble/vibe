import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { BrowserWindow } from 'electron';
import log from 'electron-log';

import { AgentLoop } from './agent-loop';
import { ToolRegistry } from './tool-registry';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { SessionManager } from './session-manager';
import { enterNestedEngineSession, leaveNestedEngineSession } from './tools/ide-engines';
import { registerPrivateWorktree, unregisterPrivateWorktree } from './tools/path-jail';
import { permissionStore } from './permission-store';
import { toolRunnerClient } from './tool-runner-client';
import { backgroundActivityRegistry } from './background-activity';
import { bashTool } from './tools/bash';
import type { AgentId, ToolResult } from './types';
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

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractMetric(output: string, metricName?: string): number | null {
  const cleaned = stripAnsi(output);
  const lines = cleaned.split('\n').reverse();

  // Pass 1: honor explicit metricName when present in output (e.g. "val_bpb: 1.234", "accuracy = 0.95").
  const trimmedName = metricName?.trim();
  if (trimmedName) {
    const namedRe = new RegExp(
      `\\b${escapeRegExp(trimmedName)}\\s*(?:[:=]|is)?\\s*([-+]?\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?)`,
      'i',
    );
    for (const line of lines) {
      const m = namedRe.exec(line);
      if (m) {
        const v = parseFloat(m[1]);
        if (Number.isFinite(v)) return v;
      }
    }
  }

  // Pass 2: fallback to the last numeric value on the last non-empty line containing a number.
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const matches = trimmed.match(/[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g);
    if (matches && matches.length > 0) {
      const v = parseFloat(matches[matches.length - 1]);
      if (Number.isFinite(v)) return v;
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

function toLiteralPathspec(gitRelPath: string): string {
  return `:(literal)${gitRelPath}`;
}

function revertWorkingTree(worktreeDir: string, resetToCommit?: string): void {
  if (resetToCommit) {
    gitRun(['reset', '--hard', resetToCommit], worktreeDir);
  } else {
    gitRun(['checkout', '--', '.'], worktreeDir);
  }
  gitRun(['clean', '-fd'], worktreeDir);
}

/**
 * Convert a caller-supplied native path (relative or absolute) into a repository-relative
 * Git path, rejecting any path outside `realWorkspace`.
 */
function normalizeTargetFileForWorkspace(rawTarget: string, realWorkspace: string): string {
  const absTarget = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(realWorkspace, rawTarget);
  let canonical: string;
  try {
    canonical = fs.realpathSync(absTarget);
  } catch {
    canonical = absTarget;
  }
  const relNative = path.relative(realWorkspace, canonical);
  if (
    !relNative ||
    relNative === '..' ||
    relNative.startsWith('..' + path.sep) ||
    relNative.startsWith('../') ||
    path.isAbsolute(relNative)
  ) {
    throw new Error(`targetFile "${rawTarget}" resolves outside workspace (${realWorkspace}).`);
  }
  return path.sep === '\\' ? relNative.replace(/\\/g, '/') : relNative;
}

/**
 * Parse `git status --porcelain=v1 -uall -z` keeping Git-reported paths verbatim.
 */
function listWorktreeChangedPaths(worktreeDir: string): Array<{ status: string; filePath: string }> {
  const raw = gitRun(['status', '--porcelain=v1', '-uall', '-z'], worktreeDir);
  if (!raw) return [];
  const tokens = raw.split('\0');
  const entries: Array<{ status: string; filePath: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    if (filePath) entries.push({ status, filePath });
    // Renames/copies emit an extra NUL-terminated source path immediately after
    if ((status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') && i + 1 < tokens.length) {
      const origPath = tokens[++i];
      if (origPath) entries.push({ status, filePath: origPath });
    }
  }
  return entries;
}

/**
 * Resolve private detached worktree path inside the repository's `.git/vibe-autoresearch/<runId>`
 * directory so:
 *   1. It inherits `vibe-agent-grant` ACLs (visible under systemd `PrivateTmp=yes`),
 *   2. It never lives in shared `/tmp` scratch space, and
 *   3. It never dirties `git status` of the user's live working tree.
 */
function resolvePrivateWorktreePath(workspacePath: string, runId: string): string {
  const realWorkspace = fs.realpathSync(workspacePath);
  const dotGit = path.join(realWorkspace, '.git');
  let gitDir = dotGit;
  try {
    if (!fs.statSync(dotGit).isDirectory()) {
      const resolved = gitRun(['rev-parse', '--git-dir'], realWorkspace).trim();
      gitDir = path.isAbsolute(resolved) ? resolved : path.resolve(realWorkspace, resolved);
    }
  } catch {
    const resolved = gitRun(['rev-parse', '--git-dir'], realWorkspace).trim();
    gitDir = path.isAbsolute(resolved) ? resolved : path.resolve(realWorkspace, resolved);
  }
  const container = path.join(gitDir, 'vibe-autoresearch');
  fs.mkdirSync(container, { recursive: true });
  return path.join(container, runId);
}

/**
 * Strip synthetic wrapper lines added by `bashTool` (`Command failed with exit code N`,
 * `Command timed out after ...`, `[output truncated ...]`, `STDOUT:` / `STDERR:` labels)
 * so only actual command output reaches `extractMetric`, while detecting Tool Runner
 * refusals/transport failures where no command actually executed.
 */
export function normalizeRunnerEvalResult(
  res: ToolResult,
  signalAborted: boolean,
): { output: string; timedOut: boolean; aborted: boolean; runnerError?: string } {
  const meta = (res.metadata ?? {}) as Record<string, unknown>;
  const timedOut = meta.timedOut === true;
  const aborted = Boolean(signalAborted || meta.aborted === true);
  const raw = res.output ?? '';

  // When bashTool actually ran a subprocess, it always sets numeric metadata.exitCode.
  // Missing exitCode with success === false indicates Tool Runner refusal, cwdProblem, or spawn error.
  if (!res.success && typeof meta.exitCode !== 'number' && !timedOut && !aborted) {
    return {
      output: '',
      timedOut: false,
      aborted: false,
      runnerError: raw.trim() || 'Tool Runner failed to execute evaluation command.',
    };
  }

  let cleaned = raw.replace(/\n\n\[output truncated at \d+ bytes\]\s*$/i, '').trim();

  if (timedOut || aborted) {
    const outMatch = cleaned.match(/Partial stdout:\n([\s\S]*?)(?:\n\nPartial stderr:\n([\s\S]*))?$/);
    if (outMatch) {
      cleaned = [outMatch[1]?.trim() ?? '', outMatch[2]?.trim() ?? ''].filter(Boolean).join('\n');
    } else {
      // Synthetic timeout/abort banner without command output (e.g. TMUX timeout)
      cleaned = '';
    }
  } else if (cleaned === '(no output)') {
    cleaned = '';
  } else if (!res.success && /^Command failed with exit code -?\d+\s*$/i.test(cleaned)) {
    cleaned = '';
  } else if (!res.success) {
    // Non-zero exit with real command stdout/stderr: strip bashTool section headers,
    // preserving any metric lines printed by the failing command.
    cleaned = cleaned
      .replace(/^STDOUT:\n/, '')
      .replace(/\nSTDERR:\n/, '\n')
      .replace(/^STDERR:\n/, '')
      .trim();
  }

  return { output: cleaned, timedOut, aborted };
}

/**
 * Precondition: the workspace must be the top-level directory of a git repository
 * with a clean tree. Experiments then execute inside an isolated detached git worktree
 * so rollback/commits never touch or discard concurrent user edits.
 */
function assertCleanGitRepo(cwd: string): void {
  let topLevelRaw: string;
  try {
    topLevelRaw = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf-8' }).trim();
  } catch {
    throw new Error(`Workspace is not a git repository: ${cwd}. AutoResearch requires git to keep/revert experiments.`);
  }
  const realCwd = fs.realpathSync(cwd);
  const realTop = fs.realpathSync(topLevelRaw);
  if (realCwd !== realTop) {
    throw new Error(
      `Workspace (${realCwd}) is a subdirectory of git repository ${realTop}. ` +
      'Point AutoResearch at the repository root so git operations cannot affect sibling paths.',
    );
  }
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: realCwd, encoding: 'utf-8' });
  if (status.trim()) {
    throw new Error('Workspace has uncommitted changes. Commit or stash them before starting AutoResearch — it needs a clean tree to isolate experiments.');
  }
}

export async function runEval(
  command: string,
  cwd: string,
  timeLimitMs: number,
  signal?: AbortSignal,
): Promise<{ output: string; timedOut: boolean; aborted: boolean }> {
  // Honor Tool Runner policy (required / installed-auto) so agent-driven evals
  // execute under the vibe-agent service account when enabled, and always apply
  // bashTool's command blocklist, GitHub credential scrub, and sandbox backend.
  const runnerMode = permissionStore.getRunnerMode();
  const route = await toolRunnerClient.route('bash', runnerMode);
  if (typeof route === 'string') {
    throw new Error(route);
  }

  const evalCtx = {
    sessionId: 'autoresearch-eval',
    messageId: 'eval',
    agentId: 'build' as AgentId,
    abort: signal ?? new AbortController().signal,
    cwd,
    unattended: true,
  };
  const res = route === true
    ? await toolRunnerClient.execute(bashTool, { command, cwd, timeout: timeLimitMs }, evalCtx)
    : await bashTool.execute({ command, cwd, timeout: timeLimitMs }, evalCtx);

  const normalized = normalizeRunnerEvalResult(res, Boolean(signal?.aborted));
  if (normalized.runnerError) {
    throw new Error(normalized.runnerError);
  }
  return {
    output: normalized.output,
    timedOut: normalized.timedOut,
    aborted: normalized.aborted,
  };
}

export class AutoResearchEngine {
  private abortController: AbortController | null = null;
  private logDir: string | null = null;
  private starting = false;

  private state: AutoResearchState = {
    runId: null,
    resultBranch: null,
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
      experiment.agentProposal.slice(0, 120).replace(/[\t\r\n]+/g, ' '),
    ].join('\t');
    fs.appendFileSync(
      path.join(this.logDir, 'results.tsv'),
      row + '\n',
    );
  }

  async start(
    config: AutoResearchConfig,
    deps: AutoResearchDeps,
    onProgress: ProgressCallback,
    onStarted?: (runId: string) => void,
  ): Promise<void> {
    if (this.starting || this.state.status === 'running') {
      throw new Error('AutoResearch is already running');
    }

    // Reserve the singleton engine SYNCHRONOUSLY before any `await` so concurrent
    // IDE/agent starts cannot overlap and stop() can cancel pending startup.
    this.starting = true;
    const ac = new AbortController();
    this.abortController = ac;
    const signal = ac.signal;

    let worktreeDir: string | null = null;
    const cleanupWorktreeAt = (dir: string | null, repoRoot: string): void => {
      if (!dir) return;
      unregisterPrivateWorktree(dir);
      try {
        gitRun(['worktree', 'remove', '--force', dir], repoRoot);
      } catch {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      try {
        const parent = path.dirname(dir);
        if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      } catch { /* ignore */ }
    };

    let realWorkspace = config.workspacePath;
    let normalizedTargetFiles: string[];
    let runId: string;
    let tag: string;
    let logDir: string;
    let resultBranch: string;
    let unregisterBg: (() => void) | null = null;

    try {
      // Fail fast BEFORE marking running or spawning background work:
      // verify repo root, clean state, targetFiles, log directory, private worktree, and Tool Runner visibility.
      assertCleanGitRepo(config.workspacePath);
      realWorkspace = fs.realpathSync(config.workspacePath);
      normalizedTargetFiles = [...new Set(config.targetFiles.map((tf) => normalizeTargetFileForWorkspace(tf, realWorkspace)))];
      if (normalizedTargetFiles.length === 0) {
        throw new Error('AutoResearch requires at least one valid targetFile inside the workspace.');
      }

      runId = 'ar_' + crypto.randomUUID().slice(0, 12);
      // Register before cancellable startup awaits (worktree, Tool Runner route, probe)
      // so footer Stop / Stop All covers the entire AutoResearch lifecycle.
      unregisterBg = backgroundActivityRegistry.register({
        id: `autoresearch:${runId}`,
        kind: 'autoresearch',
        label: 'AutoResearch',
        detail: config.metricName
          ? `Starting (${config.metricName})`
          : 'Starting…',
        cancel: () => this.stop(),
      });

      tag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + runId.slice(-4);
      logDir = path.join(os.homedir(), '.vibe', 'autoresearch', tag);
      fs.mkdirSync(logDir, { recursive: true });
      // Keep results.tsv outside the git working tree so keep/revert never commits or deletes it.
      fs.writeFileSync(
        path.join(logDir, 'results.tsv'),
        'iteration\tmetric_before\tmetric_after\tkept\tproposal\n',
      );

      worktreeDir = resolvePrivateWorktreePath(realWorkspace, runId);
      resultBranch = `autoresearch/${tag}`;

      try {
        // Disable repository hooks for this internal worktree checkout.
        gitRun(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktreeDir, 'HEAD'], realWorkspace);
      } catch (err: unknown) {
        throw new Error(`Failed to create isolated AutoResearch worktree: ${err instanceof Error ? err.message : String(err)}`);
      }

      registerPrivateWorktree(worktreeDir);

      // Verify Tool Runner policy & actual worktree visibility under the service account
      // BEFORE acknowledging startup (cancellable via `stop()`).
      const runnerRoute = await toolRunnerClient.route('bash', permissionStore.getRunnerMode());
      if (signal.aborted) {
        throw new Error('AutoResearch startup was cancelled.');
      }
      if (typeof runnerRoute === 'string') {
        throw new Error(runnerRoute);
      }
      if (runnerRoute === true) {
        const probe = await toolRunnerClient.execute(
          bashTool,
          { command: 'true', cwd: worktreeDir, timeout: 5_000 },
          {
            sessionId: 'autoresearch-probe',
            messageId: 'probe',
            agentId: 'build',
            abort: signal,
            cwd: worktreeDir,
          },
        );
        if (signal.aborted) {
          throw new Error('AutoResearch startup was cancelled.');
        }
        if (!probe.success) {
          throw new Error(
            `Tool Runner cannot execute inside isolated AutoResearch worktree (${worktreeDir}): ${probe.output || 'unknown error'}`,
          );
        }
      }
    } catch (err: unknown) {
      unregisterBg?.();
      cleanupWorktreeAt(worktreeDir, realWorkspace);
      if (this.abortController === ac) this.abortController = null;
      this.starting = false;
      throw err;
    }

    const normalizedConfig: AutoResearchConfig = {
      ...config,
      workspacePath: realWorkspace,
      targetFiles: normalizedTargetFiles,
    };
    const allowedTargets = new Set(normalizedTargetFiles);

    this.logDir = logDir;
    this.state = {
      runId,
      resultBranch: null,
      status: 'running',
      config: normalizedConfig,
      baselineMetric: null,
      bestMetric: null,
      iteration: 0,
      experiments: [],
      startedAt: Date.now(),
      stoppedAt: null,
      lastError: null,
    };
    this.starting = false;

    onStarted?.(runId);

    const emit = (phase: AutoResearchPhase, message: string, exp: Experiment | null = null): void => {
      onProgress({
        phase,
        iteration: this.state.iteration,
        maxIterations: normalizedConfig.maxIterations,
        bestMetric: this.state.bestMetric,
        baselineMetric: this.state.baselineMetric,
        currentExperiment: exp,
        message,
      });
    };

    backgroundActivityRegistry.update(`autoresearch:${runId}`, {
      detail: normalizedConfig.metricName
        ? `Optimizing ${normalizedConfig.metricName}`
        : normalizedConfig.evalCommand.slice(0, 60),
    });

    try {
      emit('starting', `Starting autoresearch run (${runId}) in isolated worktree…`);

      // Track the last published commit so any failed commit/branch update restores cleanly.
      let lastPublishedHead = gitRun(['rev-parse', 'HEAD'], worktreeDir).trim();

      // ── Baseline ───────────────────────────────────────────────────────────
      // Note: evalCommand runs inside the clean detached git worktree (untracked
      // files such as node_modules/.venv are not copied), so evalCommand must
      // install or activate any required dependencies before printing the metric.
      emit('baseline', `Running baseline eval: ${normalizedConfig.evalCommand}`);
      const { output: baselineOut, timedOut: btOut } = await runEval(
        normalizedConfig.evalCommand,
        worktreeDir,
        normalizedConfig.timeLimitPerEvalMs,
        signal,
      );
      if (signal.aborted) { this.finalize('stopped', onProgress); return; }
      if (btOut) {
        throw new Error(
          `Baseline evaluation timed out after ${normalizedConfig.timeLimitPerEvalMs}ms. ` +
          'Note: evalCommand runs inside a clean detached git worktree and must install any required untracked dependencies itself.',
        );
      }

      const baselineMetric = extractMetric(baselineOut, normalizedConfig.metricName);
      if (baselineMetric === null) {
        throw new Error(
          `Baseline evaluation failed: could not parse "${normalizedConfig.metricName}" from eval output. ` +
          'Note: evalCommand runs inside a clean detached git worktree and must install any required untracked dependencies itself.',
        );
      }
      // Restore any repository-visible changes generated by the baseline eval before proposing iteration 1.
      revertWorkingTree(worktreeDir, lastPublishedHead);

      this.state.baselineMetric = baselineMetric;
      this.state.bestMetric = baselineMetric;
      emit('baseline', `Baseline ${normalizedConfig.metricName}: ${baselineMetric}`);

      // ── Main loop ──────────────────────────────────────────────────────────
      let iteration = 0;
      let anyKept = false;
      while (!signal.aborted) {
        if (normalizedConfig.maxIterations > 0 && iteration >= normalizedConfig.maxIterations) break;
        iteration++;
        this.state.iteration = iteration;

        // ── Propose ────────────────────────────────────────────────────────
        emit('proposing', `[${iteration}] Proposing change…`);

        const historyBlock = this.state.experiments.slice(-10).map(e =>
          `  #${e.iteration}: ${e.kept ? '✓' : '✗'} | ${normalizedConfig.metricName}: ${e.metricBefore ?? '?'} → ${e.metricAfter ?? '?'} | ${e.agentProposal.slice(0, 100)}`
        ).join('\n') || '  (no experiments yet)';

        // Read every target file from the committed worktree using the normalized repo-relative paths.
        const fileBlocks = normalizedTargetFiles.map(relGitPath => {
          const full = path.join(worktreeDir!, ...relGitPath.split('/'));
          const content = fs.existsSync(full) ? fs.readFileSync(full, 'utf-8') : '(file not found)';
          return `<file path="${relGitPath}">\n${content}\n</file>`;
        }).join('\n\n');

        const agentMessage =
`You are an autonomous research agent running the autoresearch loop.

<program_md>
${normalizedConfig.programMd}
</program_md>

${fileBlocks}

<experiment_history>
${historyBlock}
</experiment_history>

Best ${normalizedConfig.metricName} so far: ${this.state.bestMetric ?? 'not yet established'} (${normalizedConfig.metricDirection} is better)
Baseline ${normalizedConfig.metricName}: ${this.state.baselineMetric ?? 'unknown'}

Propose and apply exactly ONE concrete change to ${normalizedTargetFiles.join(', ')} to improve ${normalizedConfig.metricName}.
Apply the change directly using write_file or edit_file.
Then output a single sentence describing what you changed and why, then stop.`;

        const proposalSession = SessionManager.inMemory();
        const nestedSessionId = proposalSession.getSessionId();
        const proposalLoop = new AgentLoop({
          window: deps.window,
          toolRegistry: deps.toolRegistry,
          sessionManager: proposalSession,
          modelManager: deps.modelManager,
          providerRegistry: deps.providerRegistry,
          skillRegistry: deps.skillRegistry,
          templateRegistry: deps.templateRegistry,
          cwd: worktreeDir,
          emitCallback: () => {},
        });

        let agentProposal = '(no proposal)';
        enterNestedEngineSession(nestedSessionId);
        try {
          await proposalLoop.run({
            requestId: crypto.randomUUID().slice(0, 12),
            agentId: normalizedConfig.agentId as AgentId,
            userMessage: agentMessage,
            signal,
            approvalMode: normalizedConfig.approvalMode ?? 'destructiveReqConfirm',
            approvalFollowsToggle: normalizedConfig.approvalFollowsToggle ?? false,
            maxIterOverride: 15,
            unattended: true,
          });
          const ctx = proposalSession.buildSessionContext();
          const last = [...ctx.messages].reverse().find(m => m.role === 'assistant');
          if (last?.content) agentProposal = last.content.slice(0, 500);
        } catch (err: unknown) {
          agentProposal = `Agent error: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          leaveNestedEngineSession(nestedSessionId);
        }

        if (signal.aborted) {
          revertWorkingTree(worktreeDir, lastPublishedHead);
          this.finalize('stopped', onProgress);
          return;
        }

        const preEvalChanges = listWorktreeChangedPaths(worktreeDir);
        const outOfScopeProposal = preEvalChanges
          .map((c) => c.filePath)
          .filter((p) => !allowedTargets.has(p));

        if (outOfScopeProposal.length > 0) {
          const note = `Rejected: proposal modified paths outside targetFiles (${outOfScopeProposal.join(', ')})`;
          log.warn(`[AutoResearch] [${iteration}] ${note}`);
          revertWorkingTree(worktreeDir, lastPublishedHead);
          const rejectedExp: Experiment = {
            id: crypto.randomUUID(),
            iteration,
            timestamp: Date.now(),
            agentProposal: `${agentProposal} [${note}]`,
            diff: '',
            metricBefore: this.state.bestMetric,
            metricAfter: null,
            improved: false,
            kept: false,
            evalOutput: note,
            durationMs: 0,
          };
          this.state.experiments.push(rejectedExp);
          this.appendExperiment(rejectedExp);
          emit('reverting', `[${iteration}] ${note}`, rejectedExp);
          continue;
        }

        let diff = '';
        try {
          diff = gitRun(['diff', 'HEAD', '--', ...normalizedTargetFiles.map(toLiteralPathspec)], worktreeDir);
        } catch { /* nothing changed */ }
        const hasChanges = preEvalChanges.length > 0;
        if (!diff && hasChanges) {
          diff = preEvalChanges.map((c) => `${c.status} ${c.filePath}`).join('\n');
        }

        // ── Evaluate ───────────────────────────────────────────────────────
        emit('evaluating', `[${iteration}] Running eval…`);
        const evalStart = Date.now();
        const { output: evalOut, timedOut: evalTimedOut } = await runEval(
          normalizedConfig.evalCommand,
          worktreeDir,
          normalizedConfig.timeLimitPerEvalMs,
          signal,
        );
        const durationMs = Date.now() - evalStart;

        if (signal.aborted) {
          revertWorkingTree(worktreeDir, lastPublishedHead);
          this.finalize('stopped', onProgress);
          return;
        }

        let metricAfter = evalTimedOut ? null : extractMetric(evalOut, normalizedConfig.metricName);
        const metricBefore = this.state.bestMetric;
        let improved =
          !evalTimedOut &&
          metricAfter !== null &&
          metricBefore !== null &&
          isBetter(metricAfter, metricBefore, normalizedConfig.metricDirection);

        // Validate final post-eval change set: reject tracked changes outside targetFiles,
        // discard untracked eval artifacts outside targetFiles, stage & commit only validated targets
        // with hooks disabled, verify the exact candidate commit in a clean checkout, and only then publish.
        let kept = false;
        let publishFailureNote = '';

        if (improved && hasChanges) {
          const postEvalChanges = listWorktreeChangedPaths(worktreeDir);
          const trackedOutside = postEvalChanges.filter((c) => c.status !== '??' && !allowedTargets.has(c.filePath));
          const untrackedOutside = postEvalChanges.filter((c) => c.status === '??' && !allowedTargets.has(c.filePath));
          const validTargetPaths = [...new Set(postEvalChanges.filter((c) => allowedTargets.has(c.filePath)).map((c) => c.filePath))];

          if (trackedOutside.length > 0) {
            publishFailureNote = `Rejected: tracked files outside targetFiles changed during eval (${trackedOutside.map((c) => c.filePath).join(', ')})`;
            log.warn(`[AutoResearch] [${iteration}] ${publishFailureNote}`);
            revertWorkingTree(worktreeDir, lastPublishedHead);
          } else if (validTargetPaths.length === 0) {
            publishFailureNote = 'Rejected: no validated changes remained in targetFiles after evaluation';
            revertWorkingTree(worktreeDir, lastPublishedHead);
          } else {
            emit('committing', `[${iteration}] Improved: ${metricBefore} → ${metricAfter}. Verifying candidate commit in clean checkout…`);
            let verifyDir: string | null = null;
            try {
              // Discard untracked eval artifacts outside targetFiles before staging
              if (untrackedOutside.length > 0) {
                gitRun(['clean', '-fd', '--', ...untrackedOutside.map((c) => toLiteralPathspec(c.filePath))], worktreeDir);
              }
              gitRun(['add', '--', ...validTargetPaths.map(toLiteralPathspec)], worktreeDir);
              const staged = gitRun(['diff', '--cached', '--name-only'], worktreeDir).trim();
              if (!staged) {
                throw new Error('No staged changes inside targetFiles to commit');
              }
              // Disable repository hooks on internal experiment commit as well.
              gitRun(
                ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-m', `experiment #${iteration}: ${agentProposal.slice(0, 72)}`],
                worktreeDir,
              );
              const candidateHead = gitRun(['rev-parse', 'HEAD'], worktreeDir).trim();

              // Validate the exact committed tree in a fresh clean checkout before publishing or advancing bestMetric.
              verifyDir = resolvePrivateWorktreePath(realWorkspace, `${runId}-verify-${iteration}`);
              gitRun(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', verifyDir, candidateHead], realWorkspace);
              registerPrivateWorktree(verifyDir);
              const verifyEval = await runEval(
                normalizedConfig.evalCommand,
                verifyDir,
                normalizedConfig.timeLimitPerEvalMs,
                signal,
              );
              if (signal.aborted) {
                revertWorkingTree(worktreeDir, lastPublishedHead);
                this.finalize('stopped', onProgress);
                return;
              }
              const verifiedMetric = verifyEval.timedOut ? null : extractMetric(verifyEval.output, normalizedConfig.metricName);
              const verifiedBetter =
                !verifyEval.timedOut &&
                verifiedMetric !== null &&
                metricBefore !== null &&
                isBetter(verifiedMetric, metricBefore, normalizedConfig.metricDirection);
              if (!verifiedBetter) {
                improved = false;
                metricAfter = verifiedMetric;
                publishFailureNote = verifyEval.timedOut
                  ? `Clean-commit verification timed out after ${normalizedConfig.timeLimitPerEvalMs}ms; restored worktree to ${lastPublishedHead.slice(0, 8)}`
                  : `Clean-commit verification did not reproduce improvement (${metricBefore} → ${verifiedMetric}); restored worktree to ${lastPublishedHead.slice(0, 8)}`;
                log.warn(`[AutoResearch] [${iteration}] ${publishFailureNote}`);
                revertWorkingTree(worktreeDir, lastPublishedHead);
              } else {
                gitRun(['branch', '-f', resultBranch, candidateHead], worktreeDir);
                // Only mark kept and advance bestMetric once clean verification AND branch publication succeed.
                lastPublishedHead = candidateHead;
                anyKept = true;
                this.state.resultBranch = resultBranch;
                this.state.bestMetric = verifiedMetric;
                metricAfter = verifiedMetric;
                kept = true;
              }
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              publishFailureNote = `Commit/verification/publication failed (${errMsg}); restored worktree to ${lastPublishedHead.slice(0, 8)}`;
              log.warn(`[AutoResearch] [${iteration}] ${publishFailureNote}`);
              revertWorkingTree(worktreeDir, lastPublishedHead);
            } finally {
              cleanupWorktreeAt(verifyDir, realWorkspace);
            }
          }
        } else {
          const reason = evalTimedOut
            ? `Eval timed out after ${normalizedConfig.timeLimitPerEvalMs}ms`
            : `No improvement (${metricBefore} → ${metricAfter})`;
          emit('reverting', `[${iteration}] ${reason}. Reverting isolated worktree.`);
          revertWorkingTree(worktreeDir, lastPublishedHead);
        }

        const experiment: Experiment = {
          id: crypto.randomUUID(),
          iteration,
          timestamp: Date.now(),
          agentProposal: publishFailureNote ? `${agentProposal} [${publishFailureNote}]` : agentProposal,
          diff,
          metricBefore,
          metricAfter,
          improved,
          kept,
          evalOutput: evalTimedOut ? `[Timed out after ${normalizedConfig.timeLimitPerEvalMs}ms]\n${evalOut}` : evalOut,
          durationMs,
        };

        this.state.experiments.push(experiment);
        this.appendExperiment(experiment);
        emit(kept ? 'committing' : 'reverting', `[${iteration}] Done.`, experiment);
      }

      if (anyKept) {
        log.info(`[AutoResearch] Winning experiments saved to branch ${resultBranch}`);
      }
      this.finalize('stopped', onProgress);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[AutoResearch] Fatal error:', msg);
      this.state.lastError = msg;
      this.state.status = 'error';
      this.state.stoppedAt = Date.now();
      onProgress({
        phase: 'error',
        iteration: this.state.iteration,
        maxIterations: normalizedConfig.maxIterations,
        bestMetric: this.state.bestMetric,
        baselineMetric: this.state.baselineMetric,
        currentExperiment: null,
        message: `Error: ${msg}`,
      });
    } finally {
      unregisterBg?.();
      cleanupWorktreeAt(worktreeDir, realWorkspace);
      if (this.abortController === ac) this.abortController = null;
      this.starting = false;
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
