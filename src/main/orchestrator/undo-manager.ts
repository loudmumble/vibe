/**
 * Undo Manager for Vibe's orchestration layer.
 *
 * Captures file snapshots before tool executions so that user can
 * undo a turn (user message + assistant response + tool calls).
 *
 * Two undo modes:
 * 1. "conversation" — undo the session branch only (no file changes reverted)
 * 2. "full" — undo the session branch AND revert all file changes from that turn
 *
 * Snapshots are grouped by "turn ID" (the session entry ID of the user message
 * that triggered the assistant's response).
 */

import * as fs from 'fs';
import log from 'electron-log';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FileSnapshot {
  /** Absolute file path */
  filePath: string;
  /** Content before the tool modified it. null = file didn't exist (was created) */
  contentBefore: string | null;
}

export interface TurnSnapshot {
  /** The session entry ID of the user message that started this turn */
  turnEntryId: string;
  /** The session entry ID just before the user message (fork point for undo) */
  parentEntryId: string | null;
  /** File snapshots captured during this turn's tool executions */
  files: FileSnapshot[];
  /** Timestamp when the turn started */
  timestamp: number;
}

// ─── File-Modifying Tool IDs ─────────────────────────────────────────────────

const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const SHELL_TOOLS = new Set(['bash', 'shell_execute']);

// ─── Undo Manager ────────────────────────────────────────────────────────────

export class UndoManager {
  /** Turn snapshots stored in reverse chronological order (newest first) */
  private turns: TurnSnapshot[] = [];

  /** Maximum number of turns to keep in memory */
  private maxTurns: number;

  /** The current turn being tracked (set when a user message is appended) */
  private activeTurn: TurnSnapshot | null = null;

  /** Set of file paths already captured in the active turn (avoid duplicates) */
  private capturedPaths: Set<string> = new Set();

  constructor(maxTurns: number = 50) {
    this.maxTurns = maxTurns;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Turn Lifecycle
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Begin tracking a new turn. Called when a user message is appended to the session.
   *
   * @param turnEntryId The session entry ID of the user message
   * @param parentEntryId The entry ID just before the user message (the fork point)
   */
  startTurn(turnEntryId: string, parentEntryId: string | null): void {
    // Finalize any open turn first
    this.finalizeTurn();

    this.activeTurn = {
      turnEntryId,
      parentEntryId,
      files: [],
      timestamp: Date.now(),
    };
    this.capturedPaths.clear();
  }

  /**
   * Finalize the current turn. Called when the assistant's response is complete.
   * The turn snapshot becomes available for undo.
   */
  finalizeTurn(): void {
    if (!this.activeTurn) return;

    // Only save turns that actually modified files
    if (this.activeTurn.files.length > 0) {
      this.turns.unshift(this.activeTurn);

      // Trim to max capacity
      if (this.turns.length > this.maxTurns) {
        this.turns.length = this.maxTurns;
      }
    }

    this.activeTurn = null;
    this.capturedPaths.clear();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Snapshot Capture
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Capture a file snapshot before a tool modifies it.
   * Called by the agent loop before executing file-modifying tools.
   *
   * @param toolId The tool being executed
   * @param args The tool's arguments (used to extract file path)
   * @param cwd The current working directory (for resolving relative paths)
   */
  captureBeforeToolExecution(
    toolId: string,
    args: Record<string, unknown>,
    cwd: string,
  ): void {
    if (!this.activeTurn) return;

    // Only capture for file-modifying tools
    if (!FILE_WRITE_TOOLS.has(toolId) && !SHELL_TOOLS.has(toolId)) return;

    // For write_file and edit_file, we know the target path
    if (FILE_WRITE_TOOLS.has(toolId)) {
      const rawPath = args.path as string | undefined;
      if (!rawPath) return;

      const filePath = this.resolvePath(rawPath, cwd);
      this.captureFile(filePath);
    }

    // For bash/shell, we can't reliably know which files will be modified.
    // We capture nothing here — bash undo relies on session-only undo.
    // Users who need full undo for bash should use git.
  }

  /**
   * Capture a single file's content. Skips if already captured in this turn.
   */
  private captureFile(filePath: string): void {
    if (!this.activeTurn) return;
    if (this.capturedPaths.has(filePath)) return;

    this.capturedPaths.add(filePath);

    let contentBefore: string | null = null;
    try {
      if (fs.existsSync(filePath)) {
        contentBefore = fs.readFileSync(filePath, 'utf-8');
      }
      // null = file didn't exist (will be deleted on undo)
    } catch (err: unknown) {
      log.warn(`[UndoManager] Failed to capture snapshot for ${filePath}:`, err);
      return;
    }

    this.activeTurn.files.push({ filePath, contentBefore });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Undo Operations
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Get the list of undoable turns (most recent first).
   * Used by the UI to show undo buttons beneath each response.
   */
  getUndoableTurns(): Array<{ turnEntryId: string; parentEntryId: string | null; fileCount: number; timestamp: number }> {
    return this.turns.map((t) => ({
      turnEntryId: t.turnEntryId,
      parentEntryId: t.parentEntryId,
      fileCount: t.files.length,
      timestamp: t.timestamp,
    }));
  }

  /**
   * Check if a specific turn can be undone.
   */
  canUndoTurn(turnEntryId: string): boolean {
    return this.turns.some((t) => t.turnEntryId === turnEntryId);
  }

  /**
   * Revert all file changes from a specific turn.
   * Returns the list of files that were restored.
   *
   * @param turnEntryId The turn to undo
   * @returns List of file paths that were restored, or null if turn not found
   */
  revertFiles(turnEntryId: string): string[] | null {
    const turnIdx = this.turns.findIndex((t) => t.turnEntryId === turnEntryId);
    if (turnIdx === -1) return null;

    const turn = this.turns[turnIdx];
    const restored: string[] = [];

    // Revert files in reverse order (last modified first)
    for (let i = turn.files.length - 1; i >= 0; i--) {
      const snapshot = turn.files[i];
      try {
        if (snapshot.contentBefore === null) {
          // File was created by the tool — delete it
          if (fs.existsSync(snapshot.filePath)) {
            fs.unlinkSync(snapshot.filePath);
          }
        } else {
          // Restore original content
          fs.writeFileSync(snapshot.filePath, snapshot.contentBefore, 'utf-8');
        }
        restored.push(snapshot.filePath);
      } catch (err: unknown) {
        log.error(`[UndoManager] Failed to revert ${snapshot.filePath}:`, err);
      }
    }

    // Remove the undone turn and all newer turns (they depend on this one's files)
    this.turns.splice(0, turnIdx + 1);

    return restored;
  }

  /**
   * Get the parent entry ID for a turn (the fork point for session-only undo).
   */
  getParentEntryId(turnEntryId: string): string | null | undefined {
    const turn = this.turns.find((t) => t.turnEntryId === turnEntryId);
    return turn?.parentEntryId;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // State Management
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Clear all undo history. Called when switching sessions.
   */
  clear(): void {
    this.turns = [];
    this.activeTurn = null;
    this.capturedPaths.clear();
  }

  /**
   * Get the number of undoable turns.
   */
  get turnCount(): number {
    return this.turns.length;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private Helpers
  // ═══════════════════════════════════════════════════════════════════════════

  private resolvePath(rawPath: string, cwd: string): string {
    const pathModule = require('path') as typeof import('path');
    return pathModule.isAbsolute(rawPath) ? rawPath : pathModule.resolve(cwd, rawPath);
  }
}
