import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 50 * 1024 * 1024;
const CONTENDER_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export interface ArenaContenderSpec {
  id: string;
  label: string;
  engine: string;
  model?: string;
}

export interface ArenaContenderState extends ArenaContenderSpec {
  worktreePath: string;
  status: 'ready' | 'running' | 'done' | 'error';
}

export interface ArenaSession {
  id: string;
  repoCwd: string;
  baseCommit: string;
  createdAt: number;
  contenders: ArenaContenderState[];
}

export interface ArenaContenderDiff {
  id: string;
  label: string;
  engine: string;
  model?: string;
  worktreePath: string;
  changedFiles: string[];
  diff: string;
}

async function execGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

async function computeWorktreeDiff(
  worktreePath: string,
  binary: boolean,
): Promise<string> {
  const tempIndexPath = path.join(
    os.tmpdir(),
    `vibe-arena-idx-${randomUUID()}`,
  );

  try {
    const indexRelPath = (
      await execGit(worktreePath, ['rev-parse', '--git-path', 'index'])
    ).trim();
    const realIndexPath = path.resolve(worktreePath, indexRelPath);
    if (existsSync(realIndexPath)) {
      copyFileSync(realIndexPath, tempIndexPath);
    }

    const env = { GIT_INDEX_FILE: tempIndexPath };
    await execGit(worktreePath, ['add', '-A'], env);
    const diffArgs = binary
      ? ['diff', '--binary', '--cached', 'HEAD']
      : ['diff', '--cached', 'HEAD'];
    return await execGit(worktreePath, diffArgs, env);
  } finally {
    try {
      rmSync(tempIndexPath, { force: true });
    } catch {
      // Ignore temp index cleanup failure
    }
  }
}

function parsePorcelainFiles(porcelainOutput: string): string[] {
  const files: string[] = [];
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const filePart = rawLine.slice(3).trim();
    if (!filePart) continue;
    const renameIdx = filePart.indexOf(' -> ');
    files.push(renameIdx >= 0 ? filePart.slice(renameIdx + 4) : filePart);
  }
  return files;
}

export class ArenaManager {
  private arenas = new Map<string, ArenaSession>();
  private arenaRoots = new Map<string, string>();

  async createArena(
    repoCwd: string,
    contenders: ArenaContenderSpec[],
  ): Promise<ArenaSession> {
    if (contenders.length < 2 || contenders.length > 3) {
      throw new Error(
        `Arena requires between 2 and 3 contenders, received ${contenders.length}`,
      );
    }

    const seenIds = new Set<string>();
    for (const c of contenders) {
      if (!CONTENDER_ID_RE.test(c.id)) {
        throw new Error(
          `Invalid contender id "${c.id}": must match /^[a-zA-Z0-9_-]{1,32}$/`,
        );
      }
      if (seenIds.has(c.id)) {
        throw new Error(`Duplicate contender id "${c.id}"`);
      }
      seenIds.add(c.id);
    }

    const normalizedRepoCwd = path.resolve(repoCwd);
    const baseCommit = (
      await execGit(normalizedRepoCwd, ['rev-parse', 'HEAD'])
    ).trim();

    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'vibe-arena-'));
    const createdWorktrees: string[] = [];
    const contenderStates: ArenaContenderState[] = [];

    try {
      for (const spec of contenders) {
        const worktreePath = path.join(tempRoot, spec.id);
        await execGit(normalizedRepoCwd, [
          'worktree',
          'add',
          '--detach',
          worktreePath,
          baseCommit,
        ]);
        createdWorktrees.push(worktreePath);
        contenderStates.push({
          ...spec,
          worktreePath,
          status: 'ready',
        });
      }
    } catch (err) {
      for (const wtPath of createdWorktrees) {
        try {
          await execGit(normalizedRepoCwd, ['worktree', 'remove', '--force', wtPath]);
        } catch {
          // Best-effort rollback
        }
      }
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort rollback
      }
      try {
        await execGit(normalizedRepoCwd, ['worktree', 'prune']);
      } catch {
        // Best-effort rollback
      }
      throw err;
    }

    const session: ArenaSession = {
      id: randomUUID(),
      repoCwd: normalizedRepoCwd,
      baseCommit,
      createdAt: Date.now(),
      contenders: contenderStates,
    };

    this.arenas.set(session.id, session);
    this.arenaRoots.set(session.id, tempRoot);
    return session;
  }

  listArenas(): ArenaSession[] {
    return Array.from(this.arenas.values());
  }

  getArena(arenaId: string): ArenaSession | undefined {
    return this.arenas.get(arenaId);
  }

  async collectArenaDiffs(arenaId: string): Promise<ArenaContenderDiff[]> {
    const session = this.arenas.get(arenaId);
    if (!session) {
      throw new Error(`Arena not found: ${arenaId}`);
    }

    const results: ArenaContenderDiff[] = [];
    for (const contender of session.contenders) {
      const statusOut = await execGit(contender.worktreePath, [
        'status',
        '--porcelain',
      ]);
      const changedFiles = parsePorcelainFiles(statusOut);
      const diff = await computeWorktreeDiff(contender.worktreePath, false);

      results.push({
        id: contender.id,
        label: contender.label,
        engine: contender.engine,
        ...(contender.model !== undefined ? { model: contender.model } : {}),
        worktreePath: contender.worktreePath,
        changedFiles,
        diff,
      });
    }

    return results;
  }

  async applyWinner(
    arenaId: string,
    contenderId: string,
  ): Promise<{ success: boolean; error?: string }> {
    const session = this.arenas.get(arenaId);
    if (!session) {
      return { success: false, error: `Arena not found: ${arenaId}` };
    }

    const winner = session.contenders.find((c) => c.id === contenderId);
    if (!winner) {
      return {
        success: false,
        error: `Contender "${contenderId}" not found in arena "${arenaId}"`,
      };
    }

    const patchFile = path.join(os.tmpdir(), `vibe-arena-patch-${randomUUID()}.patch`);

    try {
      const patch = await computeWorktreeDiff(winner.worktreePath, true);
      if (patch.trim().length > 0) {
        writeFileSync(patchFile, patch, 'utf8');
        // Never fall back to a second `git apply` after `--3way` fails — `--3way` may
        // have already written conflict markers to disk (D-29).
        await execGit(session.repoCwd, ['apply', '--3way', patchFile]);
      }

      await this.cleanupArena(arenaId);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    } finally {
      try {
        rmSync(patchFile, { force: true });
      } catch {
        // Ignore temp patch cleanup failure
      }
    }
  }

  async cleanupArena(arenaId: string): Promise<void> {
    const session = this.arenas.get(arenaId);
    const tempRoot = this.arenaRoots.get(arenaId);
    if (!session && !tempRoot) {
      return;
    }

    if (session) {
      for (const contender of session.contenders) {
        try {
          await execGit(session.repoCwd, [
            'worktree',
            'remove',
            '--force',
            contender.worktreePath,
          ]);
        } catch {
          // Continue cleaning up remaining worktrees
        }
      }
    }

    if (tempRoot) {
      try {
        rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Best-effort temp directory cleanup
      }
    }

    if (session) {
      try {
        await execGit(session.repoCwd, ['worktree', 'prune']);
      } catch {
        // Best-effort worktree prune
      }
    }

    this.arenas.delete(arenaId);
    this.arenaRoots.delete(arenaId);
  }

  async cleanupAll(): Promise<void> {
    const ids = Array.from(this.arenas.keys());
    for (const id of ids) {
      await this.cleanupArena(id);
    }
  }
}

export const arenaManager = new ArenaManager();
