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
import { enterNestedEngineSession, leaveNestedEngineSession } from './tools/ide-engines';
import { registerPrivateWorktree, unregisterPrivateWorktree } from './tools/path-jail';
import { permissionStore } from './permission-store';
import { toolRunnerClient } from './tool-runner-client';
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

function revertWorkingTree(worktreeDir: string, resetToCommit?: string): void {
  try {
    if (resetToCommit) {
      gitRun(['reset', '--hard', resetToCommit], worktreeDir);
    } else {
      gitRun(['checkout', '--', '.'], worktreeDir);
    }
    gitRun(['clean', '-fd'], worktreeDir);
  } catch (err: unknown) {
    log.warn('[AutoResearch] git revert failed:', err);
  }
}

function normalizeGitRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Parse `git status --porcelain=v1 -uall -z` into individual changed/untracked paths.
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
    const filePath = normalizeGitRelPath(token.slice(3));
    if (filePath) entries.push({ status, filePath });
    // Renames/copies emit an extra NUL-terminated source path immediately after
    if ((status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') && i + 1 < tokens.length) {
      const origPath = normalizeGitRelPath(tokens[++i]);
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
  // execute under the vibe-agent service account rather than bypassing to desktop shell.
  const runnerMode = permissionStore.getRunnerMode();
  const route = await toolRunnerClient.route('bash', runnerMode);
  if (typeof route === 'string') {
    throw new Error(route);
  }
  if (route === true) {
    const res = await toolRunnerClient.execute(
      bashTool,
      { command, cwd, timeout: timeLimitMs },
      {
        sessionId: 'autoresearch-eval',
        messageId: 'eval',
        agentId: 'build',
        abort: signal ?? new AbortController().signal,
        cwd,
      },
    );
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

  return new Promise(resolve => {
    const parts: string[] = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
    const useProcessGroup = process.platform !== 'win32';

    const child = spawn(command, [], { cwd, shell: true, detached: useProcessGroup });
    processRegistry.register(child);

    const finish = (result: { output: string; timedOut: boolean; aborted: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sigkillTimer) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
      processRegistry.unregister(child);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const killGroup = (sig: NodeJS.Signals): void => {
      if (useProcessGroup && typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch { /* fallback to direct kill */ }
      }
      try { child.kill(sig); } catch { /* already exited */ }
    };

    const killChild = (): void => {
      killGroup('SIGTERM');
      if (!sigkillTimer) {
        sigkillTimer = setTimeout(() => {
          killGroup('SIGKILL');
        }, 2000);
        sigkillTimer.unref?.();
      }
    };

    child.stdout?.on('data', (d: Buffer) => parts.push(d.toString()));
    child.stderr?.on('data', (d: Buffer) => parts.push(d.toString()));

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
    if (this.state.status === 'running') {
      throw new Error('AutoResearch is already running');
    }

    // Fail fast BEFORE marking running or spawning background work:
    // verify repo root, clean state, log directory, private worktree, and Tool Runner visibility.
    assertCleanGitRepo(config.workspacePath);

    const runId = 'ar_' + crypto.randomUUID().slice(0, 12);
    const tag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + runId.slice(-4);
    const logDir = path.join(os.homedir(), '.vibe', 'autoresearch', tag);
    fs.mkdirSync(logDir, { recursive: true });
    // Keep results.tsv outside the git working tree so keep/revert never commits or deletes it.
    fs.writeFileSync(
      path.join(logDir, 'results.tsv'),
      'iteration\tmetric_before\tmetric_after\tkept\tproposal\n',
    );

    const worktreeDir = resolvePrivateWorktreePath(config.workspacePath, runId);
    const resultBranch = `autoresearch/${tag}`;
    const cleanupWorktree = (): void => {
      unregisterPrivateWorktree(worktreeDir);
      try {
        gitRun(['worktree', 'remove', '--force', worktreeDir], config.workspacePath);
      } catch {
        try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      try {
        const parent = path.dirname(worktreeDir);
        if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
        }
      } catch { /* ignore */ }
    };

    try {
      // Disable repository hooks for this internal worktree checkout.
      gitRun(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktreeDir, 'HEAD'], config.workspacePath);
    } catch (err: unknown) {
      cleanupWorktree();
      throw new Error(`Failed to create isolated AutoResearch worktree: ${err instanceof Error ? err.message : String(err)}`);
    }

    registerPrivateWorktree(worktreeDir);

    // Verify Tool Runner policy & actual worktree visibility under the service account
    // BEFORE acknowledging startup.
    const runnerRoute = await toolRunnerClient.route('bash', permissionStore.getRunnerMode());
    if (typeof runnerRoute === 'string') {
      cleanupWorktree();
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
          abort: new AbortController().signal,
          cwd: worktreeDir,
        },
      );
      if (!probe.success) {
        cleanupWorktree();
        throw new Error(
          `Tool Runner cannot execute inside isolated AutoResearch worktree (${worktreeDir}): ${probe.output || 'unknown error'}`,
        );
      }
    }

    const allowedTargets = new Set(
      config.targetFiles.map((tf) => {
        const rel = path.isAbsolute(tf) ? path.relative(config.workspacePath, tf) : tf;
        return normalizeGitRelPath(rel);
      }),
    );

    this.logDir = logDir;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.state = {
      runId,
      resultBranch: null,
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

    onStarted?.(runId);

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
      emit('starting', `Starting autoresearch run (${runId}) in isolated worktree…`);

      // ── Baseline ───────────────────────────────────────────────────────────
      // Note: evalCommand runs inside the clean detached git worktree (untracked
      // files such as node_modules/.venv are not copied), so evalCommand must
      // install or activate any required dependencies before printing the metric.
      emit('baseline', `Running baseline eval: ${config.evalCommand}`);
      const { output: baselineOut, timedOut: btOut } = await runEval(
        config.evalCommand,
        worktreeDir,
        config.timeLimitPerEvalMs,
        signal,
      );
      if (signal.aborted) { this.finalize('stopped', onProgress); return; }
      if (btOut) {
        throw new Error(
          `Baseline evaluation timed out after ${config.timeLimitPerEvalMs}ms. ` +
          'Note: evalCommand runs inside a clean detached git worktree and must install any required untracked dependencies itself.',
        );
      }

      const baselineMetric = extractMetric(baselineOut, config.metricName);
      if (baselineMetric === null) {
        throw new Error(
          `Baseline evaluation failed: could not parse "${config.metricName}" from eval output. ` +
          'Note: evalCommand runs inside a clean detached git worktree and must install any required untracked dependencies itself.' +
          (baselineOut.trim() ? `\nOutput tail:\n${baselineOut.trim().slice(-500)}` : ''),
        );
      }
      this.state.baselineMetric = baselineMetric;
      this.state.bestMetric = baselineMetric;
      emit('baseline', `Baseline ${config.metricName}: ${baselineMetric}`);

      // Track the last published commit so any failed commit/branch update restores cleanly.
      let lastPublishedHead = gitRun(['rev-parse', 'HEAD'], worktreeDir).trim();

      // ── Main loop ──────────────────────────────────────────────────────────
      let iteration = 0;
      let anyKept = false;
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
          const full = path.isAbsolute(f) ? f : path.join(worktreeDir, f);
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
            agentId: config.agentId as AgentId,
            userMessage: agentMessage,
            signal,
            approvalMode: config.approvalMode ?? 'destructiveReqConfirm',
            approvalFollowsToggle: config.approvalFollowsToggle ?? false,
            maxIterOverride: 15,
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
        try { diff = gitRun(['diff', 'HEAD', '--', ...allowedTargets], worktreeDir); }
        catch { /* nothing changed */ }
        const hasChanges = preEvalChanges.length > 0;
        if (!diff && hasChanges) {
          diff = preEvalChanges.map((c) => `${c.status} ${c.filePath}`).join('\n');
        }

        // ── Evaluate ───────────────────────────────────────────────────────
        emit('evaluating', `[${iteration}] Running eval…`);
        const evalStart = Date.now();
        const { output: evalOut, timedOut: evalTimedOut } = await runEval(
          config.evalCommand,
          worktreeDir,
          config.timeLimitPerEvalMs,
          signal,
        );
        const durationMs = Date.now() - evalStart;

        if (signal.aborted) {
          revertWorkingTree(worktreeDir, lastPublishedHead);
          this.finalize('stopped', onProgress);
          return;
        }

        const metricAfter = evalTimedOut ? null : extractMetric(evalOut, config.metricName);
        const metricBefore = this.state.bestMetric;
        const improved =
          !evalTimedOut &&
          metricAfter !== null &&
          metricBefore !== null &&
          isBetter(metricAfter, metricBefore, config.metricDirection);

        // Validate final post-eval change set: reject tracked changes outside targetFiles,
        // discard untracked eval artifacts outside targetFiles, and stage only validated targets.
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
            emit('committing', `[${iteration}] Improved: ${metricBefore} → ${metricAfter}. Publishing to ${resultBranch}.`);
            try {
              // Discard untracked eval artifacts outside targetFiles before staging
              if (untrackedOutside.length > 0) {
                gitRun(['clean', '-fd', '--', ...untrackedOutside.map((c) => c.filePath)], worktreeDir);
              }
              gitRun(['add', '--', ...validTargetPaths], worktreeDir);
              const staged = gitRun(['diff', '--cached', '--name-only'], worktreeDir).trim();
              if (!staged) {
                throw new Error('No staged changes inside targetFiles to commit');
              }
              gitRun(
                ['commit', '--no-gpg-sign', '-m', `experiment #${iteration}: ${agentProposal.slice(0, 72)}`],
                worktreeDir,
              );
              gitRun(['branch', '-f', resultBranch, 'HEAD'], worktreeDir);
              // Only mark kept and advance bestMetric once commit AND branch publication succeed.
              lastPublishedHead = gitRun(['rev-parse', 'HEAD'], worktreeDir).trim();
              anyKept = true;
              this.state.resultBranch = resultBranch;
              this.state.bestMetric = metricAfter;
              kept = true;
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              publishFailureNote = `Commit/publication failed (${errMsg}); restored worktree to ${lastPublishedHead.slice(0, 8)}`;
              log.warn(`[AutoResearch] [${iteration}] ${publishFailureNote}`);
              revertWorkingTree(worktreeDir, lastPublishedHead);
            }
          }
        } else {
          const reason = evalTimedOut
            ? `Eval timed out after ${config.timeLimitPerEvalMs}ms`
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
          evalOutput: evalTimedOut ? `[Timed out after ${config.timeLimitPerEvalMs}ms]\n${evalOut}` : evalOut,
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
        maxIterations: config.maxIterations,
        bestMetric: this.state.bestMetric,
        baselineMetric: this.state.baselineMetric,
        currentExperiment: null,
        message: `Error: ${msg}`,
      });
    } finally {
      cleanupWorktree();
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
