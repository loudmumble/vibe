import { execFile, execFileSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 50 * 1024 * 1024;
const VALID_TREE_HASH_RE = /^[0-9a-f]{40,64}$/;

export interface CheckpointRecord {
  id: string;
  cwd: string;
  treeHash: string;
  turnIndex: number;
  label: string;
  createdAt: number;
  sessionId?: string;
}

export interface CheckpointManagerOptions {
  persistenceDir?: string;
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

function canonicalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function tryResolveGitRepoRootSync(canonicalCwd: string): string | null {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalCwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    if (top) return canonicalizeCwd(top);
  } catch {
    // Not a git repo or git unavailable
  }
  return null;
}

function resolveRepoRootSync(cwd: string): string {
  const canonical = canonicalizeCwd(cwd);
  return tryResolveGitRepoRootSync(canonical) ?? canonical;
}

function treeObjectExistsSync(repoRoot: string, treeHash: string): boolean {
  if (!VALID_TREE_HASH_RE.test(treeHash)) return false;
  try {
    execFileSync('git', ['cat-file', '-e', treeHash], {
      cwd: repoRoot,
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function filterExistingTreeHashesSync(repoRoot: string, hashes: string[]): Set<string> {
  const valid = hashes.filter((h) => VALID_TREE_HASH_RE.test(h));
  if (valid.length === 0) return new Set();
  try {
    const out = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: repoRoot,
      input: valid.join('\n') + '\n',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const existing = new Set<string>();
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.endsWith(' missing')) continue;
      const spaceIdx = trimmed.indexOf(' ');
      if (spaceIdx > 0) {
        existing.add(trimmed.slice(0, spaceIdx));
      }
    }
    return existing;
  } catch {
    // Fallback to per-hash check if --batch-check fails on an older git
    const existing = new Set<string>();
    for (const h of valid) {
      if (treeObjectExistsSync(repoRoot, h)) existing.add(h);
    }
    return existing;
  }
}

function isValidCheckpointRecord(value: unknown): value is CheckpointRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    obj.id.length > 0 &&
    typeof obj.cwd === 'string' &&
    obj.cwd.length > 0 &&
    typeof obj.treeHash === 'string' &&
    VALID_TREE_HASH_RE.test(obj.treeHash) &&
    typeof obj.turnIndex === 'number' &&
    Number.isFinite(obj.turnIndex) &&
    typeof obj.label === 'string' &&
    typeof obj.createdAt === 'number' &&
    Number.isFinite(obj.createdAt) &&
    (obj.sessionId === undefined || typeof obj.sessionId === 'string')
  );
}

export class CheckpointManager {
  private readonly persistenceDir: string;
  private checkpoints: CheckpointRecord[] = [];
  private loadedRepos = new Set<string>();
  private recordRepoRoots = new Map<string, string>();
  private cwdToRepoRoot = new Map<string, string>();

  constructor(options?: CheckpointManagerOptions | string) {
    const dir = typeof options === 'string' ? options : options?.persistenceDir;
    this.persistenceDir = path.resolve(
      dir ?? path.join(os.homedir(), '.vibe', 'checkpoints'),
    );
  }

  private isCachedRepoRootValid(normalizedCwd: string, cachedRoot: string): boolean {
    if (!existsSync(path.join(cachedRoot, '.git'))) {
      return false;
    }
    // Check that no closer ancestor between normalizedCwd and cachedRoot now defines its own .git
    let cur = normalizedCwd;
    while (cur !== cachedRoot) {
      if (existsSync(path.join(cur, '.git'))) {
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return false;
      }
      cur = parent;
    }
    return true;
  }

  private resolveRepoRootCached(cwd: string): string {
    const canonical = canonicalizeCwd(cwd);
    const cached = this.cwdToRepoRoot.get(canonical);
    if (cached) {
      if (this.isCachedRepoRootValid(canonical, cached)) {
        return cached;
      }
      this.cwdToRepoRoot.delete(canonical);
    }
    const resolved = tryResolveGitRepoRootSync(canonical);
    if (resolved) {
      this.cwdToRepoRoot.set(canonical, resolved);
      return resolved;
    }
    return canonical;
  }

  private getPersistenceFilePath(repoRoot: string): string {
    const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
    return path.join(this.persistenceDir, `${hash}.json`);
  }

  private ensureLoaded(cwd: string): string {
    const repoRoot = this.resolveRepoRootCached(cwd);
    if (this.loadedRepos.has(repoRoot)) {
      return repoRoot;
    }
    this.loadedRepos.add(repoRoot);

    const filePath = this.getPersistenceFilePath(repoRoot);
    if (!existsSync(filePath)) {
      return repoRoot;
    }

    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return repoRoot;
      }

      const existingIds = new Set(this.checkpoints.map((cp) => cp.id));
      let prunedCount = 0;

      const validItems: CheckpointRecord[] = [];
      for (const item of parsed) {
        if (!isValidCheckpointRecord(item)) {
          prunedCount++;
          continue;
        }
        validItems.push(item);
      }

      const existingTrees = filterExistingTreeHashesSync(
        repoRoot,
        validItems.map((i) => i.treeHash),
      );

      for (const item of validItems) {
        if (!existingTrees.has(item.treeHash)) {
          prunedCount++;
          continue;
        }
        if (!existingIds.has(item.id)) {
          existingIds.add(item.id);
          this.checkpoints.push(item);
          this.recordRepoRoots.set(item.id, repoRoot);
        }
      }

      if (prunedCount > 0) {
        this.persistRepo(repoRoot);
      }
    } catch {
      // Best-effort load: corrupt or unreadable metadata never breaks callers
    }

    return repoRoot;
  }

  private persistRepo(repoRoot: string): void {
    const filePath = this.getPersistenceFilePath(repoRoot);
    const records = this.checkpoints.filter(
      (cp) => (this.recordRepoRoots.get(cp.id) ?? resolveRepoRootSync(cp.cwd)) === repoRoot,
    );

    try {
      if (records.length === 0) {
        rmSync(filePath, { force: true });
        return;
      }

      mkdirSync(this.persistenceDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        try {
          chmodSync(this.persistenceDir, 0o700);
        } catch {
          // Ignore chmod errors on directories we don't own
        }
      }

      const tmpPath = `${filePath}.tmp-${randomUUID()}`;
      writeFileSync(tmpPath, JSON.stringify(records, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      if (process.platform !== 'win32') {
        chmodSync(tmpPath, 0o600);
      }
      renameSync(tmpPath, filePath);
      if (process.platform !== 'win32') {
        chmodSync(filePath, 0o600);
      }
    } catch {
      // Best-effort persistence: never fail checkpoint operations on disk issues
    }
  }

  async createCheckpoint(
    cwd: string,
    meta?: { sessionId?: string; turnIndex?: number; label?: string } | string,
  ): Promise<CheckpointRecord> {
    const normalizedCwd = path.resolve(cwd);
    const metaObj = typeof meta === 'string' ? { label: meta } : meta;
    const repoRoot = this.ensureLoaded(normalizedCwd);
    const tempIndexPath = path.join(
      os.tmpdir(),
      `vibe-checkpoint-idx-${randomUUID()}`,
    );

    try {
      const indexRelPath = (
        await execGit(normalizedCwd, ['rev-parse', '--git-path', 'index'])
      ).trim();
      const realIndexPath = path.resolve(normalizedCwd, indexRelPath);
      if (existsSync(realIndexPath)) {
        copyFileSync(realIndexPath, tempIndexPath);
      }

      const env = { GIT_INDEX_FILE: tempIndexPath };
      await execGit(normalizedCwd, ['add', '-A'], env);
      const treeHash = (
        await execGit(normalizedCwd, ['write-tree'], env)
      ).trim();

      const existingForCwd = this.checkpoints.filter(
        (cp) =>
          cp.cwd === normalizedCwd ||
          this.recordRepoRoots.get(cp.id) === repoRoot,
      ).length;
      const turnIndex = metaObj?.turnIndex ?? existingForCwd;
      const record: CheckpointRecord = {
        id: randomUUID(),
        cwd: normalizedCwd,
        treeHash,
        turnIndex,
        label: metaObj?.label ?? `Turn ${turnIndex}`,
        createdAt: Date.now(),
        ...(metaObj?.sessionId !== undefined ? { sessionId: metaObj.sessionId } : {}),
      };

      // Pin the tree object under a private ref so `git gc` never prunes it (D-29)
      try {
        await execGit(normalizedCwd, ['update-ref', `refs/vibe/checkpoints/${record.id}`, treeHash]);
      } catch {
        // Best-effort ref pinning
      }

      this.checkpoints.push(record);
      this.recordRepoRoots.set(record.id, repoRoot);
      this.persistRepo(repoRoot);
      return record;
    } finally {
      try {
        rmSync(tempIndexPath, { force: true });
      } catch {
        // Ignore cleanup errors for temp index file
      }
    }
  }

  listCheckpoints(cwd?: string): CheckpointRecord[] {
    if (!cwd) {
      return [...this.checkpoints];
    }
    const normalizedCwd = path.resolve(cwd);
    const repoRoot = this.ensureLoaded(normalizedCwd);
    return this.checkpoints.filter(
      (cp) =>
        cp.cwd === normalizedCwd ||
        this.recordRepoRoots.get(cp.id) === repoRoot,
    );
  }

  async diffCheckpoint(
    cwd: string,
    checkpointId: string,
  ): Promise<{ success: boolean; diff: string; error?: string }> {
    const normalizedCwd = path.resolve(cwd);
    this.ensureLoaded(normalizedCwd);
    const record = this.checkpoints.find((cp) => cp.id === checkpointId);
    if (!record) {
      return {
        success: false,
        diff: '',
        error: `Checkpoint not found: ${checkpointId}`,
      };
    }

    const tempIndexPath = path.join(os.tmpdir(), `vibe-cp-diff-idx-${randomUUID()}`);
    try {
      const env = { GIT_INDEX_FILE: tempIndexPath };
      await execGit(normalizedCwd, ['add', '-A'], env);
      const diff = await execGit(normalizedCwd, ['diff', '--cached', record.treeHash], env);
      return { success: true, diff };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, diff: '', error: message };
    } finally {
      try {
        rmSync(tempIndexPath, { force: true });
      } catch {
        // Ignore temp index cleanup failure
      }
    }
  }

  async restoreCheckpoint(
    cwd: string,
    checkpointId: string,
  ): Promise<{ success: boolean; error?: string }> {
    const normalizedCwd = path.resolve(cwd);
    this.ensureLoaded(normalizedCwd);
    const record = this.checkpoints.find((cp) => cp.id === checkpointId);
    if (!record) {
      return {
        success: false,
        error: `Checkpoint not found: ${checkpointId}`,
      };
    }

    // Use a temporary GIT_INDEX_FILE so the user's real .git/index is never corrupted
    // AND post-checkpoint untracked files are cleanly removed when transitioning back
    // to record.treeHash (D-29).
    const tempIndexPath = path.join(os.tmpdir(), `vibe-cp-restore-idx-${randomUUID()}`);
    try {
      const env = { GIT_INDEX_FILE: tempIndexPath };
      // Stage current working tree (including newly created untracked files) into temp index
      await execGit(normalizedCwd, ['add', '-A'], env);
      // Transition temp index + working tree to the checkpoint tree (deletes post-checkpoint files)
      await execGit(normalizedCwd, ['read-tree', '--reset', '-u', record.treeHash], env);
      return { success: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    } finally {
      try {
        rmSync(tempIndexPath, { force: true });
      } catch {
        // Ignore temp index cleanup failure
      }
    }
  }

  clearCheckpoints(cwd?: string): void {
    const pruneRefs = (records: CheckpointRecord[]): void => {
      for (const rec of records) {
        void execGit(rec.cwd, ['update-ref', '-d', `refs/vibe/checkpoints/${rec.id}`]).catch(() => {});
      }
    };
    if (!cwd) {
      pruneRefs(this.checkpoints);
      const reposToClear = new Set<string>([
        ...this.loadedRepos,
        ...this.recordRepoRoots.values(),
      ]);
      this.checkpoints = [];
      this.recordRepoRoots.clear();
      for (const repoRoot of reposToClear) {
        this.persistRepo(repoRoot);
      }
      this.loadedRepos.clear();
      return;
    }
    const normalizedCwd = path.resolve(cwd);
    const repoRoot = resolveRepoRootSync(normalizedCwd);
    this.loadedRepos.add(repoRoot);
    const remaining: CheckpointRecord[] = [];
    for (const cp of this.checkpoints) {
      if (cp.cwd === normalizedCwd || this.recordRepoRoots.get(cp.id) === repoRoot) {
        this.recordRepoRoots.delete(cp.id);
      } else {
        remaining.push(cp);
      }
    }
    this.checkpoints = remaining;
    this.persistRepo(repoRoot);
  }
}

export const checkpointManager = new CheckpointManager();
