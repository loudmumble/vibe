import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 50 * 1024 * 1024;
const OUTPUT_PREVIEW_MAX_CHARS = 4000;

export type SessionSlotStatus =
  | 'idle'
  | 'running'
  | 'completed'
  | 'error'
  | 'aborted';

export interface SessionSlotView {
  slotId: string;
  label: string;
  cwd: string;
  baseCwd: string;
  isolatedWorktree: boolean;
  worktreePath?: string;
  agentId: string;
  engine: string;
  status: SessionSlotStatus;
  requestId?: string;
  lastPrompt?: string;
  outputPreview: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSlotOptions {
  label?: string;
  cwd: string;
  agentId?: string;
  engine?: string;
  isolatedWorktree?: boolean;
}

export interface SessionSlotEvent {
  type: string;
  slotId?: string;
  requestId?: string;
  text?: string;
  delta?: string;
  content?: string;
  slot?: SessionSlotView;
  [key: string]: unknown;
}

export interface SessionSlotExecutionContext {
  slot: SessionSlotView;
  requestId: string;
  signal: AbortSignal;
  emit: (event: SessionSlotEvent) => void;
}

export type SessionSlotExecutor = (
  ctx: SessionSlotExecutionContext,
) => Promise<void>;

export type SessionSlotEventListener = (event: SessionSlotEvent) => void;

export interface SessionSlotRunHandle {
  requestId: string;
  done: Promise<void>;
}

export interface SessionSlotDiffResult {
  success: boolean;
  diff: string;
  error?: string;
}

export interface SessionSlotApplyDiffResult {
  success: boolean;
  error?: string;
  appliedBytes?: number;
}

export interface SessionSlotManagerOptions {
  maxSlots?: number;
  worktreeBaseDir?: string;
}

export interface CleanupAllOrphansOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const OWNED_WORKTREES_MANIFEST = '.vibe-owned-worktrees.json';

interface SessionSlotRecord {
  slotId: string;
  label: string;
  cwd: string;
  baseCwd: string;
  repoRoot?: string;
  isolatedWorktree: boolean;
  worktreePath?: string;
  agentId: string;
  engine: string;
  status: SessionSlotStatus;
  requestId?: string;
  lastPrompt?: string;
  outputPreview: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  abortController?: AbortController;
  activeRunDone?: Promise<void>;
}

function safeEmit(
  listener: SessionSlotEventListener | undefined,
  event: SessionSlotEvent,
): void {
  if (!listener) return;
  try {
    listener(event);
  } catch {
    // Isolate listener errors from slot lifecycle state transitions
  }
}

function extractTextChunk(event: SessionSlotEvent): string | undefined {
  if (typeof event.delta === 'string' && event.delta.length > 0) {
    return event.delta;
  }
  if (typeof event.text === 'string' && event.text.length > 0) {
    return event.text;
  }
  if (typeof event.content === 'string' && event.content.length > 0) {
    return event.content;
  }
  return undefined;
}

export class SessionSlotManager {
  private readonly maxSlots: number;
  private readonly worktreeBaseDir: string;
  private readonly manifestPath: string;
  private readonly slots = new Map<string, SessionSlotRecord>();
  private readonly inFlightCreates = new Set<Promise<unknown>>();
  private readonly inFlightCloses = new Set<Promise<unknown>>();
  private readonly ownedWorktrees = new Map<string, string>();
  private readonly activeGitControllers = new Set<AbortController>();
  private readonly activeGitByWorktree = new Map<string, number>();
  private shuttingDown = false;
  private pendingCreates = 0;
  private reservedSlotNumbers = new Set<number>();

  private allocateSlotNumber(): number {
    const used = new Set<number>(this.reservedSlotNumbers);
    for (const slot of this.slots.values()) {
      const m = /^Slot (\d+)$/.exec(slot.label);
      if (m) {
        used.add(Number(m[1]));
      }
    }
    let n = 1;
    while (used.has(n)) n += 1;
    this.reservedSlotNumbers.add(n);
    return n;
  }

  constructor(opts?: SessionSlotManagerOptions) {
    this.maxSlots = Math.max(1, Math.floor(opts?.maxSlots ?? 4));
    this.worktreeBaseDir =
      opts?.worktreeBaseDir ?? path.join(os.tmpdir(), 'vibe-parallel-slots');
    this.manifestPath = path.join(this.worktreeBaseDir, OWNED_WORKTREES_MANIFEST);
    this.loadOwnedWorktrees();
  }

  private isInsideWorktreeBase(candidate: string): boolean {
    const resolvedBase = path.resolve(this.worktreeBaseDir);
    const resolvedCandidate = path.resolve(candidate);
    const rel = path.relative(resolvedBase, resolvedCandidate);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  private loadOwnedWorktrees(): void {
    try {
      if (!fs.existsSync(this.manifestPath)) return;
      const raw = fs.readFileSync(this.manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as { worktrees?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object' || !parsed.worktrees || typeof parsed.worktrees !== 'object') {
        return;
      }
      for (const [wtPath, repoRoot] of Object.entries(parsed.worktrees)) {
        if (
          typeof wtPath === 'string' &&
          typeof repoRoot === 'string' &&
          wtPath.length > 0 &&
          repoRoot.length > 0 &&
          this.isInsideWorktreeBase(wtPath)
        ) {
          this.ownedWorktrees.set(wtPath, repoRoot);
        }
      }
    } catch {
      // Best-effort restore from persisted manifest
    }
  }

  private persistOwnedWorktrees(): void {
    try {
      if (this.ownedWorktrees.size === 0) {
        if (fs.existsSync(this.manifestPath)) {
          fs.rmSync(this.manifestPath, { force: true });
        }
        return;
      }
      fs.mkdirSync(this.worktreeBaseDir, { recursive: true });
      const payload = JSON.stringify(
        {
          version: 1,
          worktrees: Object.fromEntries(this.ownedWorktrees.entries()),
        },
        null,
        2,
      );
      const tmpPath = `${this.manifestPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.manifestPath);
    } catch {
      // Best-effort persistence
    }
  }

  private recordOwnedWorktree(worktreePath: string, repoRoot: string): void {
    this.ownedWorktrees.set(worktreePath, repoRoot);
    this.persistOwnedWorktrees();
  }

  private unrecordOwnedWorktree(worktreePath: string): void {
    if (this.ownedWorktrees.delete(worktreePath)) {
      this.persistOwnedWorktrees();
    }
  }

  private runGit(
    args: string[],
    cwd: string,
    worktreePath?: string,
  ): Promise<{ stdout: string; stderr: string }> {
    const controller = new AbortController();
    this.activeGitControllers.add(controller);
    if (worktreePath) {
      this.activeGitByWorktree.set(
        worktreePath,
        (this.activeGitByWorktree.get(worktreePath) ?? 0) + 1,
      );
    }
    return execFileAsync('git', args, {
      cwd,
      maxBuffer: GIT_MAX_BUFFER,
      signal: controller.signal,
    }).finally(() => {
      this.activeGitControllers.delete(controller);
      if (worktreePath) {
        const next = (this.activeGitByWorktree.get(worktreePath) ?? 1) - 1;
        if (next <= 0) {
          this.activeGitByWorktree.delete(worktreePath);
        } else {
          this.activeGitByWorktree.set(worktreePath, next);
        }
      }
    });
  }

  public cancelPendingGitOperations(): void {
    for (const controller of Array.from(this.activeGitControllers)) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
  }

  public createSlot(opts: CreateSlotOptions): Promise<SessionSlotView> {
    if (this.shuttingDown) {
      return Promise.reject(
        new Error('SessionSlotManager is shutting down'),
      );
    }
    if (this.slots.size + this.pendingCreates >= this.maxSlots) {
      return Promise.reject(
        new Error(`Maximum parallel session slots reached (${this.maxSlots})`),
      );
    }

    this.pendingCreates += 1;
    const allocatedSlotNum = opts.label?.trim() ? null : this.allocateSlotNumber();
    const createPromise = (async (): Promise<SessionSlotView> => {
      try {
        const slotId = `slot-${randomUUID().slice(0, 8)}`;
        const now = Date.now();
        const baseCwd = path.resolve(opts.cwd);

        let cwd = baseCwd;
        let isolatedWorktree = false;
        let worktreePath: string | undefined;
        let repoRoot: string | undefined;

        if (opts.isolatedWorktree) {
          try {
            const { stdout } = await this.runGit(
              ['rev-parse', '--show-toplevel'],
              baseCwd,
            );
            const resolvedRoot = stdout.trim();
            if (resolvedRoot) {
              fs.mkdirSync(this.worktreeBaseDir, { recursive: true });
              const candidatePath = path.join(this.worktreeBaseDir, slotId);
              this.recordOwnedWorktree(candidatePath, resolvedRoot);
              try {
                await this.runGit(
                  ['worktree', 'add', '--detach', candidatePath, 'HEAD'],
                  resolvedRoot,
                  candidatePath,
                );
                repoRoot = resolvedRoot;
                worktreePath = candidatePath;
                cwd = candidatePath;
                isolatedWorktree = true;
              } catch (err) {
                if (!fs.existsSync(candidatePath)) {
                  this.unrecordOwnedWorktree(candidatePath);
                }
                throw err;
              }
            }
          } catch {
            // Not a git repository (or HEAD cannot be checked out) — fall back gracefully
            isolatedWorktree = false;
            worktreePath = undefined;
            repoRoot = undefined;
            cwd = baseCwd;
          }
        }

        const record: SessionSlotRecord = {
          slotId,
          label: opts.label?.trim() || `Slot ${allocatedSlotNum ?? 1}`,
          cwd,
          baseCwd,
          repoRoot,
          isolatedWorktree,
          worktreePath,
          agentId: opts.agentId?.trim() || 'default',
          engine: opts.engine?.trim() || 'vibe',
          status: 'idle',
          outputPreview: '',
          createdAt: now,
          updatedAt: now,
        };

        this.slots.set(slotId, record);
        return this.toView(record);
      } finally {
        if (allocatedSlotNum !== null) {
          this.reservedSlotNumbers.delete(allocatedSlotNum);
        }
        this.pendingCreates -= 1;
      }
    })();

    const tracked = createPromise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightCreates.add(tracked);
    void tracked.finally(() => {
      this.inFlightCreates.delete(tracked);
    });
    return createPromise;
  }

  public runSlot(
    slotId: string,
    prompt: string,
    executor: SessionSlotExecutor,
    onEvent?: SessionSlotEventListener,
  ): SessionSlotRunHandle {
    const slot = this.slots.get(slotId);
    if (!slot) {
      throw new Error(`Session slot not found: ${slotId}`);
    }
    if (slot.status === 'running') {
      throw new Error(`Session slot is already running: ${slotId}`);
    }

    const abortController = new AbortController();
    const requestId = randomUUID().slice(0, 12);

    slot.status = 'running';
    slot.requestId = requestId;
    slot.lastPrompt = prompt;
    slot.outputPreview = '';
    slot.error = undefined;
    slot.abortController = abortController;
    slot.updatedAt = Date.now();

    safeEmit(onEvent, {
      type: 'slot_status',
      slotId,
      requestId,
      slot: this.toView(slot),
    });

    const emit = (event: SessionSlotEvent) => {
      const chunk = extractTextChunk(event);
      if (chunk) {
        const nextPreview = slot.outputPreview + chunk;
        slot.outputPreview =
          nextPreview.length > OUTPUT_PREVIEW_MAX_CHARS
            ? nextPreview.slice(-OUTPUT_PREVIEW_MAX_CHARS)
            : nextPreview;
        slot.updatedAt = Date.now();
      }
      safeEmit(onEvent, {
        slotId,
        requestId,
        ...event,
      });
    };

    let doneRef: Promise<void> | undefined;
    const done = (async () => {
      try {
        await executor({
          slot: this.toView(slot),
          requestId,
          signal: abortController.signal,
          emit,
        });
        if (abortController.signal.aborted) {
          slot.status = 'aborted';
        } else {
          slot.status = 'completed';
        }
      } catch (err: unknown) {
        if (
          abortController.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          slot.status = 'aborted';
        } else {
          slot.status = 'error';
          slot.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (slot.abortController === abortController) {
          slot.abortController = undefined;
        }
        if (slot.activeRunDone === doneRef) {
          slot.activeRunDone = undefined;
        }
        slot.updatedAt = Date.now();
        safeEmit(onEvent, {
          type: 'slot_status',
          slotId,
          requestId,
          slot: this.toView(slot),
        });
      }
    })();

    doneRef = done;
    slot.activeRunDone = done;
    return { requestId, done };
  }

  public abortSlot(slotId: string): boolean {
    const slot = this.slots.get(slotId);
    if (!slot || slot.status !== 'running' || !slot.abortController) {
      return false;
    }
    if (slot.abortController.signal.aborted) {
      return false;
    }
    slot.abortController.abort();
    return true;
  }

  public async getSlotDiff(slotId: string): Promise<SessionSlotDiffResult> {
    const slot = this.slots.get(slotId);
    if (!slot) {
      return {
        success: false,
        diff: '',
        error: `Session slot not found: ${slotId}`,
      };
    }

    try {
      const [{ stdout: trackedDiff }, { stdout: statusOut }] =
        await Promise.all([
          execFileAsync('git', ['diff', 'HEAD'], {
            cwd: slot.cwd,
            maxBuffer: GIT_MAX_BUFFER,
          }),
          execFileAsync('git', ['status', '--short'], {
            cwd: slot.cwd,
            maxBuffer: GIT_MAX_BUFFER,
          }),
        ]);

      const untrackedLines = statusOut
        .split(/\r?\n/)
        .filter((line) => line.startsWith('?? '));

      const parts: string[] = [];
      if (trackedDiff.trim().length > 0) {
        parts.push(trackedDiff.trimEnd());
      }
      if (untrackedLines.length > 0) {
        parts.push(`# Untracked files:\n${untrackedLines.join('\n')}`);
      }

      return {
        success: true,
        diff: parts.join('\n\n'),
      };
    } catch (err: unknown) {
      return {
        success: false,
        diff: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async applySlotDiff(
    slotId: string,
  ): Promise<SessionSlotApplyDiffResult> {
    const slot = this.slots.get(slotId);
    if (!slot) {
      return {
        success: false,
        error: `Session slot not found: ${slotId}`,
      };
    }
    if (!slot.isolatedWorktree || !slot.worktreePath) {
      return {
        success: false,
        error: `Session slot is not an isolated worktree: ${slotId}`,
      };
    }
    if (slot.status === 'running') {
      return {
        success: false,
        error: `Cannot apply diff while slot is running: ${slotId}`,
      };
    }

    let diff: string;
    const tempIndexPath = path.join(
      os.tmpdir(),
      `vibe-slot-idx-${slot.slotId}-${randomUUID().slice(0, 8)}`,
    );
    try {
      const env = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
      await execFileAsync('git', ['add', '-A'], {
        cwd: slot.worktreePath,
        env,
        maxBuffer: GIT_MAX_BUFFER,
      });
      const { stdout } = await execFileAsync('git', ['diff', '--cached', 'HEAD'], {
        cwd: slot.worktreePath,
        env,
        maxBuffer: GIT_MAX_BUFFER,
      });
      diff = stdout;
    } catch (err: unknown) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try {
        fs.rmSync(tempIndexPath, { force: true });
      } catch {
        // Best-effort temp index cleanup
      }
    }

    if (!diff || diff.trim().length === 0) {
      return {
        success: false,
        error: 'No diff to apply',
      };
    }

    const targetCwd = slot.repoRoot ?? slot.baseCwd;
    const patchFile = path.join(
      os.tmpdir(),
      `vibe-slot-patch-${slot.slotId}-${randomUUID().slice(0, 8)}.patch`,
    );
    const appliedBytes = Buffer.byteLength(diff, 'utf8');

    try {
      fs.writeFileSync(patchFile, diff, 'utf8');
      await execFileAsync('git', ['apply', '--3way', patchFile], {
        cwd: targetCwd,
        maxBuffer: GIT_MAX_BUFFER,
      });
      return {
        success: true,
        appliedBytes,
      };
    } catch (err: unknown) {
      const stderr =
        err &&
        typeof err === 'object' &&
        'stderr' in err &&
        typeof (err as { stderr?: unknown }).stderr === 'string'
          ? (err as { stderr: string }).stderr.trim()
          : '';
      return {
        success: false,
        error: stderr || (err instanceof Error ? err.message : String(err)),
      };
    } finally {
      try {
        fs.rmSync(patchFile, { force: true });
      } catch {
        // Best-effort temp patch cleanup
      }
    }
  }

  public closeSlot(slotId: string): Promise<boolean> {
    const closePromise = (async (): Promise<boolean> => {
      const slot = this.slots.get(slotId);
      if (!slot) {
        return false;
      }

      if (
        slot.status === 'running' &&
        slot.abortController &&
        !slot.abortController.signal.aborted
      ) {
        slot.abortController.abort();
      }

      const pendingDone = slot.activeRunDone;
      this.slots.delete(slotId);

      if (pendingDone) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pendingDone.catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 3000);
            }),
          ]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      }

      if (slot.isolatedWorktree && slot.worktreePath) {
        const removeCwd = slot.repoRoot ?? slot.baseCwd;
        let usedFallbackRm = false;
        try {
          await this.runGit(
            ['worktree', 'remove', '--force', slot.worktreePath],
            removeCwd,
            slot.worktreePath,
          );
        } catch {
          // Fall back to direct directory removal only if no Git op is still modifying it
          if ((this.activeGitByWorktree.get(slot.worktreePath) ?? 0) === 0) {
            usedFallbackRm = true;
            try {
              fs.rmSync(slot.worktreePath, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup
            }
          }
        }

        if (
          fs.existsSync(slot.worktreePath) &&
          (this.activeGitByWorktree.get(slot.worktreePath) ?? 0) === 0
        ) {
          usedFallbackRm = true;
          try {
            fs.rmSync(slot.worktreePath, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup
          }
        }

        if (usedFallbackRm) {
          try {
            await this.runGit(['worktree', 'prune'], removeCwd);
          } catch {
            // Best-effort metadata cleanup
          }
        }

        if (!fs.existsSync(slot.worktreePath)) {
          this.unrecordOwnedWorktree(slot.worktreePath);
        }
      }

      return true;
    })();

    const tracked = closePromise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightCloses.add(tracked);
    void tracked.finally(() => {
      this.inFlightCloses.delete(tracked);
    });
    return closePromise;
  }

  public async cleanupAllOrphans(options?: CleanupAllOrphansOptions): Promise<void> {
    this.shuttingDown = true;
    const timeoutMs = options?.timeoutMs;
    const externalSignal = options?.signal;
    let timedOut = Boolean(externalSignal?.aborted);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveDeadline: (() => void) | undefined;

    const triggerCancel = () => {
      if (timedOut) return;
      timedOut = true;
      this.cancelPendingGitOperations();
      resolveDeadline?.();
    };

    const deadlinePromise =
      timeoutMs !== undefined || externalSignal !== undefined
        ? new Promise<void>((resolve) => {
            resolveDeadline = resolve;
            if (externalSignal?.aborted) {
              triggerCancel();
              return;
            }
            if (timeoutMs !== undefined) {
              timer = setTimeout(triggerCancel, Math.max(0, timeoutMs));
            }
          })
        : null;

    if (externalSignal && !externalSignal.aborted) {
      externalSignal.addEventListener('abort', triggerCancel, { once: true });
    }

    const awaitBounded = async (p: Promise<unknown>): Promise<void> => {
      if (!deadlinePromise) {
        await p;
        return;
      }
      if (timedOut) return;
      await Promise.race([p, deadlinePromise]);
    };

    try {
      await awaitBounded(
        Promise.allSettled([
          ...this.inFlightCreates,
          ...this.inFlightCloses,
        ]),
      );

      const repoRoots = new Set<string>();
      const activeIds: string[] = [];
      for (const slot of this.slots.values()) {
        activeIds.push(slot.slotId);
        if (slot.isolatedWorktree) {
          repoRoots.add(slot.repoRoot ?? slot.baseCwd);
        }
      }

      if (!timedOut && activeIds.length > 0) {
        await awaitBounded(
          Promise.allSettled(activeIds.map((id) => this.closeSlot(id))),
        );
      }

      // Await any late-starting closes (e.g. triggered concurrently while closing activeIds)
      // before sweeping ownedWorktrees so we never race with an in-flight close.
      while (!timedOut && this.inFlightCloses.size > 0) {
        await awaitBounded(Promise.allSettled([...this.inFlightCloses]));
      }

      // Remove ONLY leftover worktree directories recorded in our ownership registry,
      // and NEVER delete a worktree while a Git operation may still be modifying it.
      for (const [worktreePath, repoRoot] of Array.from(
        this.ownedWorktrees.entries(),
      )) {
        repoRoots.add(repoRoot);
        if ((this.activeGitByWorktree.get(worktreePath) ?? 0) > 0) {
          continue;
        }
        try {
          if (fs.existsSync(worktreePath)) {
            fs.rmSync(worktreePath, { recursive: true, force: true });
          }
        } catch {
          // Best-effort cleanup
        }
        if (!fs.existsSync(worktreePath)) {
          this.unrecordOwnedWorktree(worktreePath);
        }
      }

      if (!timedOut) {
        for (const root of repoRoots) {
          if (timedOut) break;
          try {
            await awaitBounded(this.runGit(['worktree', 'prune'], root));
          } catch {
            // Best-effort prune
          }
        }
      }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', triggerCancel);
      }
      this.shuttingDown = false;
    }
  }

  public listSlots(): SessionSlotView[] {
    return Array.from(this.slots.values()).map((slot) => this.toView(slot));
  }

  public getSlot(slotId: string): SessionSlotView | undefined {
    const slot = this.slots.get(slotId);
    return slot ? this.toView(slot) : undefined;
  }

  private toView(slot: SessionSlotRecord): SessionSlotView {
    return {
      slotId: slot.slotId,
      label: slot.label,
      cwd: slot.cwd,
      baseCwd: slot.baseCwd,
      isolatedWorktree: slot.isolatedWorktree,
      worktreePath: slot.worktreePath,
      agentId: slot.agentId,
      engine: slot.engine,
      status: slot.status,
      requestId: slot.requestId,
      lastPrompt: slot.lastPrompt,
      outputPreview: slot.outputPreview,
      error: slot.error,
      createdAt: slot.createdAt,
      updatedAt: slot.updatedAt,
    };
  }
}

export const sessionSlotManager = new SessionSlotManager();
