/**
 * TaskPersistence — Dual-write task state to both the session store and a local project file.
 *
 * Design:
 *   1. Session store  : appendCustom('task_state', tasks) → recovered on session reload
 *   2. Local file     : <cwd>/.vibe/tasks/<sessionId>.json → follows the project,
 *                       survives app crashes, recoverable even when AFK
 *
 * The local file is written atomically (temp + rename) to prevent corruption on crash.
 * Falls back to ~/.vibe/tasks/ if the project directory is not writable.
 */

import { writeFileSync, mkdirSync, existsSync, renameSync, readdirSync, statSync, unlinkSync } from 'fs';
import { readFile } from 'fs/promises';
import { join, dirname } from 'path';
import { homedir } from 'os';
import log from 'electron-log';
import type { TaskItemStatus } from './types';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface TaskItem {
  id: string;
  content: string;
  status: TaskItemStatus;
  priority?: 'high' | 'medium' | 'low';
}

export interface TaskFileContents {
  sessionId: string;
  updatedAt: string;
  /** Absolute project root (cwd) these tasks belong to — enables per-project scoping. */
  projectRoot?: string;
  tasks: TaskItem[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Resolve the directory for task files. Prefers <cwd>/.vibe/tasks/, falls back to ~/.vibe/tasks/ */
function resolveTaskDir(cwd: string): string {
  const projectDir = join(cwd, '.vibe', 'tasks');
  try {
    mkdirSync(projectDir, { recursive: true });
    // Quick write-test
    const testFile = join(projectDir, '.write_test');
    writeFileSync(testFile, '');
    unlinkSync(testFile);
    return projectDir;
  } catch (err) {
    log.debug(`[TaskPersistence] Failed to use project task dir, falling back to home: ${err}`);
    const homeDir = join(homedir(), '.vibe', 'tasks');
    mkdirSync(homeDir, { recursive: true });
    return homeDir;
  }
}

/** Atomic write: write to a temp file then rename. Prevents corruption on crash. */
function atomicWrite(filePath: string, contents: string): void {
  const tmpPath = filePath + '.tmp_' + process.pid;
  writeFileSync(tmpPath, contents, { encoding: 'utf-8' });
  renameSync(tmpPath, filePath);
}

// ─── TaskPersistence ──────────────────────────────────────────────────────────

export class TaskPersistence {
  private readonly taskDir: string;

  constructor(private readonly cwd: string) {
    this.taskDir = resolveTaskDir(cwd);
  }

  /** Write task state to the local file (atomic). */
  writeTaskFile(sessionId: string, tasks: TaskItem[]): void {
    const filePath = join(this.taskDir, `${sessionId}.json`);
    const contents: TaskFileContents = {
      sessionId,
      updatedAt: new Date().toISOString(),
      projectRoot: this.cwd,
      tasks,
    };
    try {
      atomicWrite(filePath, JSON.stringify(contents, null, 2));
      log.debug(`[TaskPersistence] Written ${tasks.length} tasks to ${filePath}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[TaskPersistence] Failed to write task file: ${msg}`);
    }
  }

  /** Read task state from the local file. Returns null if not found or invalid. */
  async readTaskFile(sessionId: string): Promise<TaskItem[] | null> {
    const filePath = join(this.taskDir, `${sessionId}.json`);
    if (!existsSync(filePath)) return null;
    try {
      const raw = await readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as TaskFileContents;
      if (!Array.isArray(parsed.tasks)) return null;
      return parsed.tasks;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[TaskPersistence] Failed to read task file ${filePath}: ${msg}`);
      return null;
    }
  }

  /** Get the path to the task file for a given session. */
  getTaskFilePath(sessionId: string): string {
    return join(this.taskDir, `${sessionId}.json`);
  }

  /** Delete the task file for a session. Returns true if file existed and was removed. */
  deleteTaskFile(sessionId: string): boolean {
    const filePath = join(this.taskDir, `${sessionId}.json`);
    try {
      if (existsSync(filePath)) {
        unlinkSync(filePath);
        log.debug(`[TaskPersistence] Deleted task file: ${filePath}`);
        return true;
      }
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[TaskPersistence] Failed to delete task file ${filePath}: ${msg}`);
      return false;
    }
  }

  /** Delete every task file for this project (the task dir is project-scoped). Returns count removed. */
  clearAll(): number {
    let count = 0;
    try {
      for (const file of readdirSync(this.taskDir)) {
        if (!file.endsWith('.json')) continue;
        try { unlinkSync(join(this.taskDir, file)); count++; }
        catch (err) { log.debug(`[TaskPersistence] Failed to remove task file ${file}: ${err}`); }
      }
    } catch (err) {
      log.debug(`[TaskPersistence] clearAll failed: ${err}`);
    }
    return count;
  }

  pruneOldFiles(maxAgeDays = 30): void {
    try {
      const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
      for (const file of readdirSync(this.taskDir)) {
        if (!file.endsWith('.json')) continue;
        const fullPath = join(this.taskDir, file);
        try {
          const stat = statSync(fullPath);
          if (stat.mtimeMs < cutoff) {
            unlinkSync(fullPath);
            log.debug(`[TaskPersistence] Pruned old task file: ${file}`);
          }
        } catch (err) { log.debug(`[TaskPersistence] Failed to prune task file: ${err}`); }
      }
    } catch (err) { log.warn(`[TaskPersistence] Failed to save tasks: ${err}`); }
  }
}
