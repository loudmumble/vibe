/**
 * file-state-tracker.ts — per-session file mtime/size staleness guard.
 *
 * Records the last known disk state (mtimeMs + size) whenever the agent reads
 * or writes a file in a session. Before a subsequent `edit_file` or `write_file`
 * overwrites an existing file that was previously read, `checkFileStaleness`
 * detects external modifications (e.g. user edits in Monaco or another process)
 * and prevents silent clobbering.
 *
 * Wired in `tool-pipeline.ts` so it applies identically whether tools run
 * locally or through the `vibe-agent` service account (`toolRunnerClient`).
 */

import * as fs from 'fs';
import * as path from 'path';

export interface TrackedFileState {
  mtimeMs: number;
  size: number;
  recordedAt: number;
}

export interface StalenessCheckResult {
  stale: boolean;
  reason?: string;
}

function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const MAX_TRACKED_SESSIONS = 64;

export class FileStateTracker {
  private readonly sessions = new Map<string, Map<string, TrackedFileState>>();
  private readonly evictedSessions = new Set<string>();

  private getSessionMap(sessionId: string): Map<string, TrackedFileState> {
    let map = this.sessions.get(sessionId);
    if (map) {
      // Refresh LRU order
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, map);
      return map;
    }
    if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessions.delete(oldestKey);
        this.evictedSessions.add(oldestKey);
      }
    }
    map = new Map();
    this.sessions.set(sessionId, map);
    return map;
  }

  /** Record current on-disk mtimeMs and size for a file after read/edit/write. */
  recordFileState(sessionId: string | undefined, filePath: string): TrackedFileState | null {
    if (!sessionId || !filePath) return null;
    try {
      const key = canonicalPath(filePath);
      const stat = fs.statSync(key);
      if (!stat.isFile()) return null;
      const entry: TrackedFileState = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        recordedAt: Date.now(),
      };
      this.getSessionMap(sessionId).set(key, entry);
      return entry;
    } catch {
      return null;
    }
  }

  /**
   * Check whether `filePath` changed externally since the agent last read/wrote it
   * in this session.
   *
   * - If the file was never tracked in this session (e.g. creating a new file or
   *   first-time write), returns `{ stale: false }` to avoid breaking existing
   *   workflows that write new files directly.
   * - If the session's tracked state was evicted due to capacity, requires a fresh
   *   `read_file` before mutating an existing file on disk.
   * - If the file WAS read/written earlier in this session and its on-disk
   *   `mtimeMs` (beyond 1ms clock jitter) or `size` changed externally, returns
   *   `{ stale: true, reason }`.
   */
  checkFileStaleness(sessionId: string | undefined, filePath: string): StalenessCheckResult {
    if (!sessionId || !filePath) return { stale: false };
    const sessionMap = this.sessions.get(sessionId);
    const key = canonicalPath(filePath);
    const prev = sessionMap?.get(key);

    if (!prev) {
      if (this.evictedSessions.has(sessionId)) {
        try {
          if (fs.statSync(key).isFile()) {
            return {
              stale: true,
              reason:
                `Tracked file state for this session was evicted from memory. Call \`read_file\` on "${filePath}" to inspect the latest contents before editing.`,
            };
          }
        } catch {
          // File does not exist yet (new file creation) — allow write
        }
      }
      return { stale: false };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(key);
    } catch {
      return {
        stale: true,
        reason: `File "${filePath}" was removed or moved on disk since you last read it. Re-check the file before modifying it.`,
      };
    }

    const mtimeChanged = Math.abs(stat.mtimeMs - prev.mtimeMs) > 1;
    const sizeChanged = stat.size !== prev.size;
    if (mtimeChanged || sizeChanged) {
      return {
        stale: true,
        reason:
          `Stale file detected: "${filePath}" was modified externally on disk since you last read it ` +
          `(size ${prev.size} → ${stat.size} bytes). Call \`read_file\` to inspect the latest contents before editing.`,
      };
    }

    return { stale: false };
  }

  /** Drop tracked file states for a finished/cleared session. */
  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.evictedSessions.delete(sessionId);
  }
}

export const fileStateTracker = new FileStateTracker();
