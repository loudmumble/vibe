/**
 * background-activity.ts — Live registry of every non-foreground agent or LLM
 * task running against the backend server (Meta-Harness, Passive Optimizer,
 * LLM Memory Extraction, AutoResearch, Benchmarks, Parallel Sessions).
 *
 * Design invariant: no background LLM/agent call may run without being visible
 * to the user AND having an explicit cancellation hook.
 *
 * Strictly zero Electron imports so main process, CLI, and unit tests share
 * the exact same registry.
 */

export type BackgroundActivityKind =
  | 'meta-harness'
  | 'passive-optimizer'
  | 'memory-extraction'
  | 'autoresearch'
  | 'benchmark'
  | 'parallel-session';

export interface BackgroundActivitySnapshot {
  id: string;
  kind: BackgroundActivityKind;
  label: string;
  detail?: string;
  startedAt: number;
}

export interface BackgroundActivityRegistration {
  id: string;
  kind: BackgroundActivityKind;
  label: string;
  detail?: string;
  /** Invoked when the user stops this background activity (or clicks Stop All). */
  cancel: () => void;
}

interface InternalEntry extends BackgroundActivitySnapshot {
  cancel: () => void;
}

export type BackgroundActivityListener = (activities: BackgroundActivitySnapshot[]) => void;

export class BackgroundActivityRegistry {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners = new Set<BackgroundActivityListener>();

  /**
   * Register an active background task. Returns an idempotent `unregister`
   * function to call in the task's `finally` block.
   */
  register(reg: BackgroundActivityRegistration): () => void {
    const entry: InternalEntry = {
      id: reg.id,
      kind: reg.kind,
      label: reg.label,
      detail: reg.detail,
      startedAt: Date.now(),
      cancel: reg.cancel,
    };
    this.entries.set(reg.id, entry);
    this.notify();

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      // Only delete if our exact entry is still registered (prevents stale cleanup clobbering a re-used ID)
      if (this.entries.get(reg.id) === entry) {
        this.entries.delete(reg.id);
        this.notify();
      }
    };
  }

  /** Update a running activity's label or detail text (e.g. phase or model progress). */
  update(id: string, patch: { label?: string; detail?: string }): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    let changed = false;
    if (patch.label !== undefined && patch.label !== existing.label) {
      existing.label = patch.label;
      changed = true;
    }
    if (patch.detail !== undefined && patch.detail !== existing.detail) {
      existing.detail = patch.detail;
      changed = true;
    }
    if (changed) this.notify();
  }

  /** Return serializable snapshots of all currently running background activities. */
  list(): BackgroundActivitySnapshot[] {
    return Array.from(this.entries.values())
      .map(({ id, kind, label, detail, startedAt }) => ({
        id,
        kind,
        label,
        ...(detail !== undefined ? { detail } : {}),
        startedAt,
      }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Cancel a single background activity by ID. Returns true if it was active. */
  cancel(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    try {
      entry.cancel();
    } catch {
      // Best-effort cancellation — never throw out of stop control
    }
    this.notify();
    return true;
  }

  /** Cancel every currently running background activity. Returns the number cancelled. */
  cancelAll(): number {
    const current = Array.from(this.entries.values());
    if (current.length === 0) return 0;
    this.entries.clear();
    for (const entry of current) {
      try {
        entry.cancel();
      } catch {
        // Best-effort cancellation
      }
    }
    this.notify();
    return current.length;
  }

  /** Subscribe to live registry changes. Returns an unsubscribe function. */
  onChange(listener: BackgroundActivityListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Swallow subscriber errors (e.g. destroyed Electron BrowserWindow)
      }
    }
  }
}

export const backgroundActivityRegistry = new BackgroundActivityRegistry();
