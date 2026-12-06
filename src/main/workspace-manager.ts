import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';

export interface WorkspaceChangeEvent {
  cwd: string;
  previousCwd: string | null;
  timestamp: number;
}

export type WorkspaceChangeListener = (event: WorkspaceChangeEvent) => void | Promise<void>;

/**
 * WorkspaceManager — single evented source of truth for the active project
 * directory across Electron main-process subsystems (TicketSystem, SessionManager,
 * OrchestratorManager, MemoryStore, LspManager, Graphify, etc.).
 */
export class WorkspaceManager {
  private currentCwd: string;
  private recent: string[] = [];
  private listeners = new Set<WorkspaceChangeListener>();
  private readonly maxRecent = 20;

  constructor(initialCwd: string = process.cwd()) {
    this.currentCwd = path.resolve(initialCwd);
    this.recordRecent(this.currentCwd);
  }

  getCwd(): string {
    return this.currentCwd;
  }

  getRecentWorkspaces(): string[] {
    return [...this.recent];
  }

  onDidChangeCwd(listener: WorkspaceChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async setCwd(nextCwd: string): Promise<{ success: boolean; cwd: string; changed: boolean; error?: string }> {
    const raw = (nextCwd || '').trim();
    if (!raw) {
      return { success: false, cwd: this.currentCwd, changed: false, error: 'Workspace path is empty' };
    }

    const resolved = path.resolve(raw);
    try {
      if (!fs.existsSync(resolved)) {
        return { success: false, cwd: this.currentCwd, changed: false, error: `Directory does not exist: ${resolved}` };
      }
      if (!fs.statSync(resolved).isDirectory()) {
        return { success: false, cwd: this.currentCwd, changed: false, error: `Path is not a directory: ${resolved}` };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, cwd: this.currentCwd, changed: false, error: msg };
    }

    if (resolved === this.currentCwd) {
      return { success: true, cwd: this.currentCwd, changed: false };
    }

    const previousCwd = this.currentCwd;
    this.currentCwd = resolved;
    this.recordRecent(resolved);

    const event: WorkspaceChangeEvent = {
      cwd: resolved,
      previousCwd,
      timestamp: Date.now(),
    };

    for (const listener of Array.from(this.listeners)) {
      try {
        await listener(event);
      } catch (err: unknown) {
        log.warn(
          '[WorkspaceManager] Listener error on cwd change:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    return { success: true, cwd: resolved, changed: true };
  }

  private recordRecent(dir: string): void {
    this.recent = [dir, ...this.recent.filter((p) => p !== dir)].slice(0, this.maxRecent);
  }
}

export const workspaceManager = new WorkspaceManager();
