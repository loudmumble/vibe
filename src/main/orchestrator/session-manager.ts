/**
 * Session Manager for Vibe's orchestration layer.
 *
 * Manages conversation sessions as append-only trees stored in JSONL files.
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current
 * leaf. Branching moves the leaf to an earlier entry, allowing new branches
 * without modifying history.
 *
 * Runs in Electron's main process with full Node.js access.
 */

import { randomUUID } from 'crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import type {
  AgentId,
  OrchestratorMessage,
  SessionAgentChangeEntry,
  SessionBranchSummaryEntry,
  SessionCompactionEntry,
  SessionContext,
  SessionCustomEntry,
  SessionEntry,
  SessionHeader,
  SessionInfo,
  SessionLabelEntry,
  SessionMessageEntry,
  SessionModelChangeEntry,
  SessionThinkingLevelEntry,
  SessionToolCallEntry,
  SessionToolResultEntry,
  SessionTreeNode,
  ToolCall,
} from './types.js';
import type { SessionDB, SessionRow } from './session-db';
import type { ProviderMessage } from './providers/types';
import { messageCharSize } from './image-parts';

// ─── Constants ───────────────────────────────────────────────────────────────

export const CURRENT_SESSION_VERSION = 3;

const DEFAULT_SESSIONS_DIR = join(homedir(), '.vibe', 'sessions');

/** Conservative token estimate: 2.5 chars per token.
 * Must match agent-loop.ts context guard (chars/2.5). Using chars/3 here while
 * the context guard uses chars/2.5 caused shouldCompact() to underestimate by
 * ~17%, failing to trigger compaction when the context guard already saw overflow. */
const CHARS_PER_TOKEN = 2.5;

// ─── Composite File Entry Type ───────────────────────────────────────────────

/** Raw file entry — either the header line or a session entry */
export type FileEntry = SessionHeader | SessionEntry;

// ─── ID Generation ───────────────────────────────────────────────────────────

function generateSessionId(): string {
  return randomUUID().slice(0, 8);
}

function generateEntryId(counter: number): string {
  return counter.toString(16).padStart(8, '0');
}

// ─── JSONL Parsing ───────────────────────────────────────────────────────────

/** Parse JSONL content into file entries. Skips corrupt lines gracefully. */
export function parseSessionEntries(content: string): FileEntry[] {
  const entries: FileEntry[] = [];
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as FileEntry);
    } catch (_e: unknown) {
      // Skip malformed JSONL lines — session files may have partial writes
    }
  }

  return entries;
}

/** Load and validate entries from a JSONL session file. */
function loadEntriesFromFile(filePath: string): FileEntry[] {
  if (!existsSync(filePath)) return [];

  const content = readFileSync(filePath, 'utf8');
  const entries = parseSessionEntries(content);

  if (entries.length === 0) return [];

  // Validate session header
  const header = entries[0];
  if (header.type !== 'session' || typeof (header as SessionHeader).id !== 'string') {
    return [];
  }

  return entries;
}

/** Synchronously build SessionInfo from a JSONL file. Returns null on error. */
function buildSessionInfo(filePath: string): SessionInfo | null {
  try {
    const entries = loadEntriesFromFile(filePath);
    if (entries.length === 0) return null;

    const header = entries[0];
    if (header.type !== 'session') return null;
    const sessionHeader = header as SessionHeader;

    const stats = statSync(filePath);
    let messageCount = 0;
    let firstMessage = '';
    let name: string | undefined;

    for (const entry of entries) {
      if (entry.type === 'session') continue;

      // Resolve session name from custom entries
      if (
        entry.type === 'custom' &&
        (entry as SessionCustomEntry).customType === 'session_name'
      ) {
        const data = (entry as SessionCustomEntry).data as { name?: string } | undefined;
        if (data?.name) {
          name = data.name.trim();
        }
      }

      if (entry.type !== 'message') continue;
      messageCount++;

      const msgEntry = entry as SessionMessageEntry;
      if (
        !firstMessage &&
        msgEntry.message.role === 'user' &&
        msgEntry.message.content
      ) {
        firstMessage = msgEntry.message.content;
      }
    }

    return {
      id: sessionHeader.id,
      cwd: sessionHeader.cwd ?? '',
      name,
      parentSessionId: sessionHeader.parentSession,
      created: new Date(sessionHeader.timestamp),
      modified: stats.mtime,
      messageCount,
      firstMessage: firstMessage || '(no messages)',
    };
  } catch (_e: unknown) {
    // File may be corrupt or inaccessible
    return null;
  }
}

// ─── Session Manager ─────────────────────────────────────────────────────────

const NON_LANDMARK_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'list_dir', 'glob', 'search_code', 'git_status', 'git_diff',
  'git_log', 'git_show', 'decompile', 'binary_analyze', 'semantic_search',
  'browser_navigate', 'browser_screenshot', 'youtube_transcript',
]);

const COMPRESSIBLE_TOOLS: ReadonlySet<string> = new Set([
  'list_dir', 'glob', 'search_code', 'bash',
  'browser_navigate', 'browser_screenshot', 'youtube_transcript',
]);

export class SessionManager {
  private sessionId: string = '';
  private sessionFile: string | undefined;
  private transcriptFile: string | undefined;
  private sessionsDir: string;
  private cwd: string;
  private persist: boolean;
  private flushed: boolean = false;

  /** All entries including the session header */
  private fileEntries: FileEntry[] = [];

  /** Index of session entries (excludes header) by id */
  private byId: Map<string, SessionEntry> = new Map();

  /** O(1) lookup from toolCallId → tool name for _toolResultToMessage */
  private toolCallIdToName: Map<string, string> = new Map();

  /** Resolved labels: targetId → label string */
  private labelsById: Map<string, string> = new Map();

  /** Current leaf pointer (tip of active branch) */
  private leafId: string | null = null;

  /** Monotonically incrementing counter for entry IDs */
  private entryCounter: number = 0;

  /** User-defined session display name */
  private sessionName: string | undefined;

  /** Optional SQLite persistence layer for cross-restart session recovery */
  private sessionDb: SessionDB | null = null;

  private constructor(cwd: string, sessionsDir: string, persist: boolean) {
    this.cwd = cwd;
    this.sessionsDir = sessionsDir;
    this.persist = persist;

    if (persist && sessionsDir && !existsSync(sessionsDir)) {
      mkdirSync(sessionsDir, { recursive: true });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Static Factory Methods
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Create a new persistent session.
   * @param cwd Working directory stored in the session header
   * @param sessionsDir Directory for session files. Defaults to ~/.vibe/sessions/
   */
  static create(cwd: string, sessionsDir?: string): SessionManager {
    const dir = sessionsDir ?? DEFAULT_SESSIONS_DIR;
    const manager = new SessionManager(cwd, dir, true);
    manager.newSession();
    return manager;
  }

  /** Create an in-memory session with no file persistence. For testing/temporary sessions. */
  static inMemory(): SessionManager {
    const manager = new SessionManager(process.cwd(), '', false);
    manager.newSession();
    return manager;
  }

  /**
   * Load a session from an existing JSONL file.
   * If the file is empty or corrupt, a fresh session is created at that path.
   */
  static loadSession(sessionFile: string): SessionManager {
    const resolvedPath = resolve(sessionFile);
    const entries = loadEntriesFromFile(resolvedPath);
    const header = entries.find((e) => e.type === 'session') as SessionHeader | undefined;
    const cwd = header?.cwd ?? process.cwd();
    const dir = resolve(resolvedPath, '..');

    const manager = new SessionManager(cwd, dir, true);
    manager.sessionFile = resolvedPath;
    manager.transcriptFile = resolvedPath.replace(/\.jsonl$/, '_full_transcript.md');

    if (entries.length === 0) {
      // File was empty or corrupt — start fresh but keep the explicit path
      manager.newSession();
      manager.sessionFile = resolvedPath;
      manager._rewriteFile();
      manager.flushed = true;
      return manager;
    }

    manager.fileEntries = entries;
    manager.sessionId = header?.id ?? generateSessionId();
    manager._buildIndex();
    manager.flushed = true;
    return manager;
  }

  /**
   * List all sessions in a directory.
   * Returns SessionInfo[] sorted by modified date (newest first).
   */
  static listSessions(sessionsDir: string): SessionInfo[] {
    const dir = sessionsDir ?? DEFAULT_SESSIONS_DIR;
    if (!existsSync(dir)) return [];

    const sessions: SessionInfo[] = [];
    try {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => join(dir, f));

      for (const filePath of files) {
        const info = buildSessionInfo(filePath);
        if (info) sessions.push(info);
      }

      sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
    } catch (_e: unknown) {
      // Return whatever we have on filesystem errors
    }

    return sessions;
  }

  /**
   * Delete all session JSONL files from the sessions directory.
   * Returns the number of files removed.
   */
  static clearAllSessions(sessionsDir: string): number {
    const dir = sessionsDir ?? DEFAULT_SESSIONS_DIR;
    if (!existsSync(dir)) return 0;

    let removed = 0;
    try {
      const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
      for (const file of files) {
        try {
          unlinkSync(join(dir, file));
          removed++;
        } catch (_e: unknown) {
          // Skip files that cannot be deleted
        }
      }
    } catch (_e: unknown) {
      // Return whatever count we managed
    }

    return removed;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Session Lifecycle
  // ═══════════════════════════════════════════════════════════════════════════

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionFile(): string | undefined {
    return this.sessionFile;
  }

  getCwd(): string {
    return this.cwd;
  }

  /**
   * Start a new session, clearing all entries and resetting state.
   * The JSONL file is NOT created until the first entry is appended.
   */
  newSession(opts?: { parentSession?: string }): void {
    this.sessionId = generateSessionId();
    const timestamp = new Date().toISOString();

    const header: SessionHeader = {
      type: 'session',
      version: CURRENT_SESSION_VERSION,
      id: this.sessionId,
      timestamp,
      cwd: this.cwd,
      parentSession: opts?.parentSession,
    };

    this.fileEntries = [header];
    this.byId.clear();
    this.toolCallIdToName.clear();
    this.labelsById.clear();
    this.leafId = null;
    this.entryCounter = 0;
    this.sessionName = undefined;
    this.flushed = false;
    this.contextCache = null;

    if (this.persist) {
      this.sessionFile = join(this.sessionsDir, `${this.sessionId}.jsonl`);
      this.transcriptFile = join(this.sessionsDir, `${this.sessionId}_full_transcript.md`);
      if (existsSync(this.transcriptFile)) {
        appendFileSync(this.transcriptFile, `\n\n# New Session Branch (${this.sessionId})\n\n`);
      }
    }

    // Create a DB record for the new session
    if (this.sessionDb) {
      try {
        this.sessionDb.createSession(this.sessionId, null, this.cwd, null);
      } catch (_e: unknown) {
        // Best-effort — don't block session creation
      }
    }
  }

  /**
   * Fork the active session branch into a brand-new child session linked via
   * `parentSession`. Optionally truncates at `upToMessageIndex` (1-based count
   * of `message` entries to keep).
   */
  forkSession(upToMessageIndex?: number): {
    parentSessionId: string;
    newSessionId: string;
    copiedEntries: number;
  } {
    const parentSessionId = this.sessionId;
    const branch = this.getBranch();
    const toCopy: SessionEntry[] = [];
    let msgCount = 0;

    for (const entry of branch) {
      if (entry.type === 'message') {
        if (typeof upToMessageIndex === 'number' && upToMessageIndex >= 0 && msgCount >= upToMessageIndex) {
          break;
        }
        msgCount++;
      }
      toCopy.push(entry);
    }

    this.newSession({ parentSession: parentSessionId });

    const idMap = new Map<string, string>();
    for (const entry of toCopy) {
      const newId = this._nextEntryId();
      idMap.set(entry.id, newId);
      let cloned: SessionEntry;
      if (entry.type === 'compaction') {
        cloned = {
          ...entry,
          id: newId,
          parentId: this.leafId,
          firstKeptEntryId: idMap.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId,
        };
      } else if (entry.type === 'branch_summary') {
        cloned = {
          ...entry,
          id: newId,
          parentId: this.leafId,
          fromId: idMap.get(entry.fromId) ?? entry.fromId,
        };
      } else if (entry.type === 'label') {
        cloned = {
          ...entry,
          id: newId,
          parentId: this.leafId,
          targetId: idMap.get(entry.targetId) ?? entry.targetId,
        };
      } else {
        cloned = {
          ...entry,
          id: newId,
          parentId: this.leafId,
        };
      }
      this._appendEntry(cloned);
    }

    return {
      parentSessionId,
      newSessionId: this.sessionId,
      copiedEntries: toCopy.length,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Entry Management — append-only, tree-structured
  //
  // Every append creates a child of the current leaf, then advances the leaf.
  // All methods return the created SessionEntry.
  // ═══════════════════════════════════════════════════════════════════════════

  /** Append a user/assistant/system/tool message. */
  appendMessage(message: OrchestratorMessage): SessionEntry {
    const entry: SessionMessageEntry = {
      type: 'message',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Append a tool call invocation (state tracking for tool execution). */
  appendToolCall(toolCall: ToolCall): SessionEntry {
    const entry: SessionToolCallEntry = {
      type: 'tool_call',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      toolCall,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Append a tool result. Becomes a tool-role message in context. */
  appendToolResult(
    toolCallId: string,
    output: string,
    metadata?: Record<string, unknown>,
  ): SessionEntry {
    const entry: SessionToolResultEntry = {
      type: 'tool_result',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      toolCallId,
      output,
      metadata,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Record a model/provider change. */
  appendModelChange(provider: string, modelId: string): SessionEntry {
    const entry: SessionModelChangeEntry = {
      type: 'model_change',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      provider,
      modelId,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Record an agent switch. */
  appendAgentChange(agentId: AgentId): SessionEntry {
    const entry: SessionAgentChangeEntry = {
      type: 'agent_change',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      agentId,
    };
    this._appendEntry(entry);
    return entry;
  }

  /**
   * Append a compaction summary. Replaces all entries before firstKeptEntryId
   * in context building with the summary.
   */
  appendCompaction(
    summary: string,
    firstKeptEntryId: string,
    tokensBefore: number,
  ): SessionEntry {
    const entry: SessionCompactionEntry = {
      type: 'compaction',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      summary,
      firstKeptEntryId,
      tokensBefore,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Append a branch summary that captures context from an abandoned path. */
  appendBranchSummary(fromId: string, summary: string): SessionEntry {
    const entry: SessionBranchSummaryEntry = {
      type: 'branch_summary',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      fromId,
      summary,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Append a custom extension entry. Does NOT participate in LLM context. */
  appendCustom(customType: string, data?: unknown): SessionEntry {
    const entry: SessionCustomEntry = {
      type: 'custom',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      customType,
      data,
    };
    this._appendEntry(entry);
    return entry;
  }

  /** Persist or clear the active branch's compaction-pinned `/goal` contract. */
  setGoalContract(contract: import('./goal-contract').GoalContract | null): SessionEntry {
    return this.appendCustom('goal_contract', { contract });
  }

  /** Retrieve the latest `/goal` contract on the active session branch (or null if cleared/unset). */
  getGoalContract(): import('./goal-contract').GoalContract | null {
    const branch = this.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === 'custom' && entry.customType === 'goal_contract') {
        const data = entry.data as { contract?: import('./goal-contract').GoalContract | null } | undefined;
        return data?.contract ?? null;
      }
    }
    return null;
  }

  /** Set or clear a label on a target entry. Pass undefined to remove. */
  appendLabel(targetId: string, label: string | undefined): SessionEntry {
    if (!this.byId.has(targetId)) {
      throw new Error(`Cannot label entry ${targetId}: not found`);
    }

    const entry: SessionLabelEntry = {
      type: 'label',
      id: this._nextEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      targetId,
      label,
    };
    this._appendEntry(entry);

    if (label) {
      this.labelsById.set(targetId, label);
    } else {
      this.labelsById.delete(targetId);
    }

    return entry;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Reading
  // ═══════════════════════════════════════════════════════════════════════════

  /** Get all session entries (excludes header). Shallow copy. */
  getEntries(): SessionEntry[] {
    return this.fileEntries.filter(
      (e): e is SessionEntry => e.type !== 'session',
    );
  }

  /**
   * Walk from leaf to root, returning the linear branch in path order.
   * Includes all entry types along the path.
   * @param leafId Leaf to walk from. Defaults to current leaf.
   */
  getBranch(leafId?: string): SessionEntry[] {
    const path: SessionEntry[] = [];
    const startId = leafId ?? this.leafId;
    let current = startId ? this.byId.get(startId) : undefined;

    while (current) {
      path.push(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }

    path.reverse();
    return path;
  }

  /** Get the current leaf entry's ID. Returns empty string if no entries exist. */
  getLeafId(): string {
    return this.leafId ?? '';
  }

  /** Get the current leaf entry, or undefined if session is empty. */
  getLeafEntry(): SessionEntry | undefined {
    return this.leafId ? this.byId.get(this.leafId) : undefined;
  }

  /** Look up an entry by ID. */
  getEntry(id: string): SessionEntry | undefined {
    return this.byId.get(id);
  }

  /** Get the resolved label for an entry, if any. */
  getLabel(entryId: string): string | undefined {
    return this.labelsById.get(entryId);
  }

  /**
   * Build the full tree structure from all entries.
   * Returns the root node with nested children. A well-formed session has
   * exactly one root (first entry with parentId === null).
   */
  getTree(): SessionTreeNode {
    const entries = this.getEntries();
    const nodeMap = new Map<string, SessionTreeNode>();
    const roots: SessionTreeNode[] = [];

    // Create nodes
    for (const entry of entries) {
      const label = this.labelsById.get(entry.id);
      nodeMap.set(entry.id, { entry, children: [], label });
    }

    // Wire parent→child relationships
    for (const entry of entries) {
      const node = nodeMap.get(entry.id)!;
      if (entry.parentId === null) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(entry.parentId);
        if (parent) {
          parent.children.push(node);
        } else {
          // Orphan — broken parent chain, treat as root
          roots.push(node);
        }
      }
    }

    // Sort children by timestamp (oldest first) using iterative approach
    // to avoid stack overflow on deep trees
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      node.children.sort(
        (a, b) =>
          new Date(a.entry.timestamp).getTime() -
          new Date(b.entry.timestamp).getTime(),
      );
      stack.push(...node.children);
    }

    if (roots.length === 1) {
      return roots[0];
    }

    // Multiple or zero roots — wrap in a synthetic root
    const syntheticEntry: SessionCustomEntry = {
      type: 'custom',
      id: '__tree_root__',
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: '__synthetic_root__',
    };
    return { entry: syntheticEntry, children: roots };
  }

  /** Get the session header. */
  getHeader(): SessionHeader {
    const header = this.fileEntries.find((e) => e.type === 'session');
    if (header) {
      return header as SessionHeader;
    }
    // Construct from current state if header is somehow missing
    return {
      type: 'session',
      version: CURRENT_SESSION_VERSION,
      id: this.sessionId,
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Context Building (for LLM)
  //
  // Builds the message array from the current branch that gets sent to Ollama.
  // Handles compaction summaries, branch summaries, and tool results.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Build the message array from the current branch for the LLM.
   *
   * Entry type handling:
   * - message       → included directly
   * - tool_result   → converted to a tool-role OrchestratorMessage
   * - compaction    → summary injected as system message; entries before firstKeptEntryId skipped
   * - branch_summary → injected as system message
   * - tool_call, model_change, agent_change, thinking_level, custom, label → tracked or skipped
   */
  private contextCache: {
    sessionId: string;
    leafId: string | null;
    entryCount: number;
    context: SessionContext;
    tokenUsage: number | null;
  } | null = null;

  buildSessionContext(): SessionContext {
    if (
      this.contextCache &&
      this.contextCache.sessionId === this.sessionId &&
      this.contextCache.leafId === this.leafId &&
      this.contextCache.entryCount === this.fileEntries.length
    ) {
      return {
        messages: [...this.contextCache.context.messages],
        agentId: this.contextCache.context.agentId,
        model: this.contextCache.context.model ? { ...this.contextCache.context.model } : null,
      };
    }

    const branch = this.getBranch();

    if (branch.length === 0) {
      const empty: SessionContext = { messages: [], agentId: 'build', model: null };
      this.contextCache = {
        sessionId: this.sessionId,
        leafId: this.leafId,
        entryCount: this.fileEntries.length,
        context: empty,
        tokenUsage: 0,
      };
      return { messages: [], agentId: 'build', model: null };
    }

    // Walk the branch to extract current agent, model, and latest compaction
    let agentId: AgentId = 'build';
    let model: { provider: string; modelId: string } | null = null;
    let compaction: SessionCompactionEntry | null = null;

    for (const entry of branch) {
      if (entry.type === 'agent_change') {
        agentId = entry.agentId;
      } else if (entry.type === 'model_change') {
        model = { provider: entry.provider, modelId: entry.modelId };
      } else if (entry.type === 'compaction') {
        compaction = entry;
      }
    }

    const messages: OrchestratorMessage[] = [];

    // Only attach base64 screenshot image parts to the 2 most recent screenshot
    // tool results so vision models see the current viewport without bloating
    // request payloads with stale historical screenshots.
    const recentScreenshotEntryIds = new Set<string>();
    for (let i = branch.length - 1; i >= 0 && recentScreenshotEntryIds.size < 2; i--) {
      const e = branch[i];
      if (
        e.type === 'tool_result' &&
        typeof e.metadata?.screenshot === 'string' &&
        e.metadata.screenshot.length > 0
      ) {
        recentScreenshotEntryIds.add(e.id);
      }
    }

    /**
     * Convert an entry to an OrchestratorMessage and push it, if applicable.
     * Only message, tool_result, and branch_summary entries produce LLM messages.
     */
    const collectMessage = (entry: SessionEntry): void => {
      switch (entry.type) {
        case 'message':
          messages.push({ ...entry.message, entryId: entry.id });
          break;

        case 'tool_result':
          messages.push({
            ...this._toolResultToMessage(entry, recentScreenshotEntryIds.has(entry.id)),
            entryId: entry.id,
          });
          break;

        case 'branch_summary':
          if (entry.summary) {
            messages.push({
              id: `ctx-bs-${entry.id}`,
              role: 'system',
              content: `[Branch Summary] ${entry.summary}`,
              timestamp: new Date(entry.timestamp).getTime(),
              entryId: entry.id,
            });
          }
          break;

        default:
          // tool_call, model_change, agent_change, thinking_level, custom, label
          // → do not produce LLM messages
          break;
      }
    };

    if (compaction) {
      // Inject compaction summary as a system message
      messages.push({
        id: `ctx-compact-${compaction.id}`,
        role: 'system',
        content: [
          `[Conversation Summary — ${compaction.tokensBefore} tokens compacted]`,
          compaction.summary,
        ].join('\n'),
        timestamp: new Date(compaction.timestamp).getTime(),
        entryId: compaction.id,
      });

      const compactionIdx = branch.findIndex(
        (e) => e.type === 'compaction' && e.id === compaction!.id,
      );

      // Emit kept entries before compaction (from firstKeptEntryId onward)
      let foundFirstKept = false;
      for (let i = 0; i < compactionIdx; i++) {
        if (branch[i].id === compaction.firstKeptEntryId) {
          foundFirstKept = true;
        }
        if (foundFirstKept) {
          collectMessage(branch[i]);
        }
      }

      // Emit all entries after compaction
      for (let i = compactionIdx + 1; i < branch.length; i++) {
        collectMessage(branch[i]);
      }
    } else {
      // No compaction — emit all messages along the branch
      for (const entry of branch) {
        collectMessage(entry);
      }
    }

    const built: SessionContext = { messages, agentId, model };
    this.contextCache = {
      sessionId: this.sessionId,
      leafId: this.leafId,
      entryCount: this.fileEntries.length,
      context: built,
      tokenUsage: null,
    };
    return {
      messages: [...messages],
      agentId,
      model: model ? { ...model } : null,
    };
  }

  /**
   * Build the complete message array for DISPLAY purposes.
   *
   * Unlike buildSessionContext(), this method returns ALL messages in
   * chronological order regardless of compaction state. Compaction summaries
   * and branch summaries are included as additional system messages, but
   * compacted entries are NOT removed — the full history is preserved.
   *
   * This ensures the chat UI always shows the complete conversation even
   * after compaction has occurred.
   *
   * Entry type handling:
   * - message       → included directly
   * - tool_result   → converted to a tool-role OrchestratorMessage
   * - compaction    → summary injected as additional system message (kept entries still included)
   * - branch_summary → injected as system message
   * - tool_call, model_change, agent_change, thinking_level, custom, label → tracked or skipped
   */
  getAllDisplayMessages(): OrchestratorMessage[] {
    const branch = this.getBranch();

    if (branch.length === 0) {
      return [];
    }

    const messages: OrchestratorMessage[] = [];

    const collectMessage = (entry: SessionEntry): void => {
      switch (entry.type) {
        case 'message':
          messages.push({ ...entry.message, entryId: entry.id });
          break;

        case 'tool_result':
          messages.push({ ...this._toolResultToMessage(entry), entryId: entry.id });
          break;

        case 'compaction':
          if (entry.summary) {
            messages.push({
              id: `ctx-compact-${entry.id}`,
              role: 'system',
              content: `[Conversation Summary — ${entry.tokensBefore} tokens compacted] ${entry.summary}`,
              timestamp: new Date(entry.timestamp).getTime(),
              entryId: entry.id,
            });
          }
          break;

        case 'branch_summary':
          if (entry.summary) {
            messages.push({
              id: `ctx-bs-${entry.id}`,
              role: 'system',
              content: `[Branch Summary] ${entry.summary}`,
              timestamp: new Date(entry.timestamp).getTime(),
              entryId: entry.id,
            });
          }
          break;

        default:
          // tool_call, model_change, agent_change, thinking_level, custom, label
          // → do not produce messages
          break;
      }
    };

    // Walk ALL entries in order — no skipping, no compaction boundary
    for (const entry of branch) {
      collectMessage(entry);
    }

    return messages;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Branching
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Create a branch point at the given entry.
   * Moves the leaf pointer so the next appendXXX() call creates a child of
   * fromEntryId, forming a new branch. Existing entries are not modified.
   * @returns The entry ID that is now the leaf (same as fromEntryId).
   */
  fork(fromEntryId: string): string {
    if (!this.byId.has(fromEntryId)) {
      throw new Error(`Cannot fork from entry ${fromEntryId}: not found`);
    }
    this.leafId = fromEntryId;
    return fromEntryId;
  }

  /**
   * Switch the active branch by setting the leaf to a specific entry.
   * Use this to navigate between existing branches.
   */
  switchBranch(leafId: string): void {
    if (!this.byId.has(leafId)) {
      throw new Error(`Cannot switch to entry ${leafId}: not found`);
    }
    this.leafId = leafId;
  }

  /**
   * Fork the current session into a NEW session file, copying all entries
   * from root to the specified entry. The original session remains untouched.
   * The new session's header records the parent session ID for lineage.
   *
   * After calling this, the SessionManager points to the NEW session.
   * The caller should persist a reference to the old session first if needed.
   *
   * @param fromEntryId The entry to fork from — becomes the leaf of the new session
   * @returns The new session ID
   */
  forkToNewSession(fromEntryId: string): string {
    if (!this.byId.has(fromEntryId)) {
      throw new Error(`Cannot fork from entry ${fromEntryId}: not found`);
    }

    // Collect the branch from root to fromEntryId
    const branch = this.getBranch(fromEntryId);
    const oldSessionId = this.sessionId;

    // Create a new session linked to the old one
    this.newSession({ parentSession: oldSessionId });
    const newSessionId = this.sessionId;

    // Re-append all entries from the branch into the new session.
    // Each entry becomes a child of the previous one, recreating the linear path.
    // Track oldId -> newId so compaction/branch_summary pointers remain valid (D-26).
    const idMap = new Map<string, string>();
    for (const entry of branch) {
      let created: SessionEntry | undefined;
      switch (entry.type) {
        case 'message':
          created = this.appendMessage(entry.message);
          break;
        case 'tool_call':
          created = this.appendToolCall(entry.toolCall);
          break;
        case 'tool_result':
          created = this.appendToolResult(entry.toolCallId, entry.output, entry.metadata);
          break;
        case 'model_change':
          created = this.appendModelChange(entry.provider, entry.modelId);
          break;
        case 'agent_change':
          created = this.appendAgentChange(entry.agentId);
          break;
        case 'compaction':
          created = this.appendCompaction(
            entry.summary,
            idMap.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId,
            entry.tokensBefore,
          );
          break;
        case 'branch_summary':
          created = this.appendBranchSummary(
            idMap.get(entry.fromId) ?? entry.fromId,
            entry.summary,
          );
          break;
        case 'label':
          // Labels reference entry IDs from the old session — skip them
          break;
        case 'custom':
          created = this.appendCustom(entry.customType, entry.data);
          break;
        case 'thinking_level':
          // thinking_level entries — skip, non-content
          break;
        default:
          break;
      }
      if (created) {
        idMap.set(entry.id, created.id);
      }
    }

    return newSessionId;
  }

  /**
   * Get the current estimated token usage for the active branch.
   */
  getTokenUsage(): number {
    if (
      this.contextCache &&
      this.contextCache.sessionId === this.sessionId &&
      this.contextCache.leafId === this.leafId &&
      this.contextCache.entryCount === this.fileEntries.length &&
      this.contextCache.tokenUsage !== null
    ) {
      return this.contextCache.tokenUsage;
    }
    const ctx = this.buildSessionContext();
    let totalChars = 0;
    for (const m of ctx.messages) {
      // An image's base64 data is not text the model reads; count it at a fixed cost.
      totalChars += messageCharSize(m);
    }
    const tokens = Math.ceil(totalChars / CHARS_PER_TOKEN);
    if (
      this.contextCache &&
      this.contextCache.sessionId === this.sessionId &&
      this.contextCache.leafId === this.leafId &&
      this.contextCache.entryCount === this.fileEntries.length
    ) {
      this.contextCache.tokenUsage = tokens;
    }
    return tokens;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Compaction
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Check if the current branch context exceeds the token threshold.
   * Excludes compaction summaries from the count — otherwise the summary
   * itself inflates the estimate and can re-trigger compaction in a loop.
   */
  shouldCompact(maxTokens: number): boolean {
    const ctx = this.buildSessionContext();
    let totalChars = 0;
    for (const m of ctx.messages) {
      // An image's base64 data is not text the model reads; count it at a fixed cost.
      totalChars += messageCharSize(m);
    }
    const estimatedTokens = totalChars / CHARS_PER_TOKEN;
    return estimatedTokens > maxTokens;
  }

  /**
   * Get entries eligible for summarization/compaction.
   * Returns the oldest ~40% of message/tool entries in the current branch
   * that appear after the most recent compaction (or from the start if none).
   * The newest entries are kept intact to preserve recent context, and the cut
   * boundary is aligned to atomic assistant.toolCalls + tool_result rounds (D-26).
   */
  getCompactionCandidates(fraction: number = 0.4): SessionEntry[] {
    const branch = this.getBranch();

    // Find the most recent compaction in the branch
    let lastCompactionIdx = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i].type === 'compaction') {
        lastCompactionIdx = i;
        break;
      }
    }

    // Eligible entries are ALL currently active context entries:
    // kept entries from before the last compaction (firstKeptEntryId..lastCompactionIdx)
    // PLUS all entries after the last compaction. Slicing only after lastCompactionIdx
    // stranded the kept ~60% forever and blocked subsequent compactions.
    let startIdx = 0;
    if (lastCompactionIdx !== -1) {
      const lastCompaction = branch[lastCompactionIdx];
      const firstKeptId = lastCompaction.type === 'compaction' ? lastCompaction.firstKeptEntryId : '';
      const firstKeptIdx = firstKeptId
        ? branch.slice(0, lastCompactionIdx).findIndex((e) => e.id === firstKeptId)
        : -1;
      startIdx = firstKeptIdx !== -1 ? firstKeptIdx : lastCompactionIdx + 1;
    }
    const eligible = branch.slice(startIdx);

    // Only message and tool entries contain content worth summarizing
    const contentEntries = eligible.filter(
      (e) =>
        e.type === 'message' ||
        e.type === 'tool_call' ||
        e.type === 'tool_result',
    );

    // Take the oldest ~fraction (default 40%, up to 60% when already at >=100% overflow)
    // as compaction candidates, keeping recent turns intact for continuity.
    const clampedFraction = Math.max(0.2, Math.min(0.75, fraction));
    const compactCount = Math.floor(contentEntries.length * clampedFraction);
    if (compactCount <= 0) return [];

    const isUnsafeBoundary = (idx: number): boolean => {
      if (idx <= 0 || idx >= contentEntries.length) return false;
      const next = contentEntries[idx];
      const prev = contentEntries[idx - 1];
      // Do not start the kept suffix with an orphaned tool_result or tool_call
      if (next.type === 'tool_result' || next.type === 'tool_call') return true;
      if (next.type === 'message' && next.message.role === 'tool') return true;
      // Do not end the compacted prefix on an assistant message with toolCalls
      if (
        prev.type === 'message' &&
        prev.message.role === 'assistant' &&
        prev.message.toolCalls &&
        prev.message.toolCalls.length > 0
      ) {
        return true;
      }
      return false;
    };

    // Walk backward first to keep the entire in-progress tool round intact in kept context
    let adjusted = compactCount;
    while (adjusted > 0 && isUnsafeBoundary(adjusted)) {
      adjusted--;
    }
    // If walking backward reached 0, try walking forward past the single tool round
    // while keeping at least the most recent entry uncompacted.
    if (adjusted === 0 && compactCount > 0) {
      adjusted = compactCount;
      while (adjusted < contentEntries.length - 1 && isUnsafeBoundary(adjusted)) {
        adjusted++;
      }
      if (isUnsafeBoundary(adjusted)) {
        return [];
      }
    }

    return contentEntries.slice(0, adjusted);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Observation Masking (Layer 1 — zero LLM cost)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Returns OrchestratorMessages with observation masking applied:
   *  1. Deduplicates file reads (keeps only the latest read of each path)
   *  2. Replaces old tool_result outputs (beyond `keepTurns`) with placeholders
   *  3. Preserves landmark messages (errors, decisions, file paths) always
   *
   * This is the JetBrains NeurIPS 2025 pattern: compress verbose environment
   * outputs while preserving the agent's full reasoning chain.
   */
  maskObservations(
    messages: OrchestratorMessage[],
    keepTurns: number = 10,
  ): OrchestratorMessage[] {
    if (messages.length === 0) return messages;

    // Phase 1: File-read deduplication (Cline pattern)
    // Track the last occurrence of each file path in tool results
    const fileReadLastIdx = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === 'tool' && msg.content) {
        const pathMatch = msg.content.match(/^\[read_file\] (.+?)\n|^\[File: (.+?)\]\n/);
        if (pathMatch) {
          const filePath = pathMatch[1] ?? pathMatch[2];
          fileReadLastIdx.set(filePath, i);
        }
      }
    }

    // Phase 2: Identify which messages are in the "recent" window
    // Count user messages from the end to determine turn boundaries
    let turnCount = 0;
    let recentBoundary = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        turnCount++;
        if (turnCount >= keepTurns) {
          recentBoundary = i;
          break;
        }
      }
    }

    // Phase 3: Apply masking
    const result: OrchestratorMessage[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];

      // System and user messages always pass through
      if (msg.role === 'system' || msg.role === 'user') {
        result.push(msg);
        continue;
      }

      // Assistant reasoning always preserved verbatim (JetBrains finding)
      if (msg.role === 'assistant') {
        result.push(msg);
        continue;
      }

      // Tool results: apply masking if outside recent window
      if (msg.role === 'tool') {
        // Recent window → always keep verbatim, unless massive (>50000 chars)
        if (i >= recentBoundary) {
          if (msg.content && msg.content.length > 50000) {
            result.push({
              ...msg,
              content: msg.content.slice(0, 50000) + `\n\n[... output truncated (${msg.content.length} chars total) to prevent context overflow. Use search/grep tools or limit arguments if you need specific information from this large output.]`,
            });
          } else {
            result.push(msg);
          }
          continue;
        }

        // Landmark detection → keep verbatim (only for non-read/search/diff tools)
        // High-volume read/search/diff observations are static and reproducible;
        // they should always go through Layer 1 micro-compaction rather than clogging context.
        const isReadSearchDiff = msg.toolName && NON_LANDMARK_TOOLS.has(msg.toolName);
        if (!isReadSearchDiff && this._isLandmark(msg.content ?? '')) {
          result.push(msg);
          continue;
        }

        // File-read dedup & preservation: if it is a read_file result, keep the latest read verbatim to prevent doom loops
        const pathMatch = (msg.content ?? '').match(/^\[read_file\] (.+?)\n|^\[File: (.+?)\]\n/);
        if (pathMatch) {
          const filePath = pathMatch[1] ?? pathMatch[2];
          const lastIdx = fileReadLastIdx.get(filePath);
          if (lastIdx !== undefined && lastIdx > i) {
            result.push({
              ...msg,
              content: `[File already read later in conversation: ${filePath}]`,
            });
          } else {
            // Latest read of this file -> keep verbatim up to 50,000 chars to prevent doom loops
            if (msg.content && msg.content.length > 50000) {
              result.push({
                ...msg,
                content: msg.content.slice(0, 50000) + `\n\n[... output truncated (${msg.content.length} chars total) to prevent context overflow. Use search/grep tools or limit arguments if you need specific information from this large output.]`,
              });
            } else {
              result.push(msg);
            }
          }
          continue;
        }

        // Selective micro-compaction: aggressively truncate high-volume read tools,
        // preserve decision-bearing tools (write, edit, git, delegate)
        const content = msg.content ?? '';
        const toolName = msg.toolName ?? '';
        const isCompressible = COMPRESSIBLE_TOOLS.has(toolName);

        if (isCompressible) {
          // Aggressive truncation for read/search tools
          if (content.length > 150) {
            result.push({
              ...msg,
              content: content.slice(0, 100) + '\n\n[... ' + (content.length - 100) + ' chars omitted — read-tool output]',
            });
          } else {
            result.push(msg);
          }
        } else {
          // Preserve more content for decision-bearing tools
          if (content.length > 500) {
            result.push({
              ...msg,
              content: content.slice(0, 400) + '\n\n[... ' + (content.length - 400) + ' chars omitted]',
            });
          } else {
            result.push(msg);
          }
        }
        continue;
      }

      // Any other role → pass through
      result.push(msg);
    }

    return result;
  }

  /**
   * Detect landmark messages that should never be evicted.
   * Landmarks: errors, decisions, file paths, test results.
   */
  private _isLandmark(content: string): boolean {
    if (!content) return false;
    const upper = content.toUpperCase();
    return (
      // Error indicators
      upper.includes('ERROR') ||
      upper.includes('FAIL') ||
      upper.includes('EXCEPTION') ||
      upper.includes('TIMEOUT') ||
      upper.includes('TIMED OUT') ||
      upper.includes('CONNECTION REFUSED') ||
      upper.includes('PERMISSION DENIED') ||
      upper.includes('NOT FOUND') ||
      upper.includes('KILLED') ||
      upper.includes('PANIC') ||
      upper.includes('SEGFAULT') ||
      upper.includes('SIGTERM') ||
      upper.includes('SIGKILL') ||
      upper.includes('OOM') ||
      upper.includes('OUT OF MEMORY') ||
      upper.includes('ECONNREFUSED') ||
      upper.includes('ENOENT') ||
      upper.includes('EPERM') ||
      upper.includes('EACCES') ||
      upper.includes('ABORT') ||
      upper.includes('CRASH') ||
      upper.includes('FATAL') ||
      /\bWARN(ING)?\b/.test(upper) ||
      // Decision markers
      upper.includes('DECIDED TO') ||
      upper.includes('APPROACH:') ||
      upper.includes('WILL NOW') ||
      // Test results
      /^(PASS|FAIL)\b/.test(upper) ||
      // Source file references
      /\.(ts|tsx|js|jsx|py|rs|go|java|rb|c|cpp|h)[:()]/.test(content) ||
      // Exit codes
      /exit(?:ed)?\s+(?:with\s+)?(?:code\s+)?[1-9]/i.test(content) ||
      // Stack traces
      /^\s+at\s+/.test(content)
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Session Name
  // ═══════════════════════════════════════════════════════════════════════════

  /** Set a user-defined display name for this session. Persisted as a custom entry. */
  setSessionName(name: string): void {
    const trimmed = name.trim();
    this.sessionName = trimmed || undefined;
    // Persist so the name survives reload
    this.appendCustom('session_name', { name: this.sessionName });
  }

  /** Get the user-defined session display name, if any. */
  getSessionName(): string | undefined {
    return this.sessionName;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SQLite Persistence (optional)
  //
  // When a SessionDB is attached, messages and tool calls are mirrored to
  // SQLite so conversations survive Electron restarts.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Attach a SessionDB instance to enable SQLite persistence.
   * When attached, new sessions, messages, and tool calls are automatically
   * mirrored to the database. Also creates a DB record for the current session.
   */
  setSessionDb(db: SessionDB): void {
    this.sessionDb = db;

    // Create a DB record for the current session if one doesn't already exist
    if (this.sessionId) {
      try {
        const existing = db.getSession(this.sessionId);
        if (!existing) {
          db.createSession(this.sessionId, null, this.cwd, this.sessionName ?? null);
        }
      } catch (_e: unknown) {
        // Session may already exist — ignore duplicate key errors
      }
    }
  }

  /** Get the attached SessionDB, if any. */
  getSessionDb(): SessionDB | null {
    return this.sessionDb;
  }

  /**
   * List sessions from the SQLite database.
   * Falls back to JSONL-based listing if no DB is attached.
   */
  static listPersistedSessions(db: SessionDB, limit?: number, offset?: number): SessionRow[] {
    return db.listSessions(limit, offset);
  }

  /**
   * Load a persisted session's messages from SQLite and replay them into
   * a new SessionManager instance. This restores conversation state after restart.
   *
   * The JSONL session file is still the primary session store — this method
   * loads the JSONL file if available, then attaches the DB for future writes.
   */
  static loadPersistedSession(
    db: SessionDB,
    sessionId: string,
    sessionsDir?: string,
  ): SessionManager | null {
    const dbSession = db.getSession(sessionId);
    if (!dbSession) return null;

    const dir = sessionsDir ?? DEFAULT_SESSIONS_DIR;
    const jsonlPath = join(dir, `${sessionId}.jsonl`);

    // If the JSONL file exists, load from that (it's the authoritative source)
    if (existsSync(jsonlPath)) {
      const manager = SessionManager.loadSession(jsonlPath);
      manager.sessionDb = db;
      return manager;
    }

    // No JSONL file — create a new session and replay messages from SQLite
    const manager = new SessionManager(dbSession.cwd ?? process.cwd(), dir, true);
    manager.sessionId = sessionId;
    manager.sessionName = dbSession.title ?? undefined;
    // Leave sessionFile/sessionDb detached during replay so appendMessage does not
    // duplicate already-persisted SQLite rows or prematurely write JSONL.
    manager.sessionDb = null;

    // Build a minimal header
    const header: SessionHeader = {
      type: 'session',
      version: CURRENT_SESSION_VERSION,
      id: sessionId,
      timestamp: new Date(dbSession.created_at).toISOString(),
      cwd: dbSession.cwd ?? process.cwd(),
    };
    manager.fileEntries = [header];

    // Replay messages from DB into the session entries
    for (const msg of dbSession.messages) {
      const dbToolCallId = (msg as { tool_call_id?: string | null }).tool_call_id ?? undefined;
      const orchMsg: OrchestratorMessage = {
        id: `db-${msg.id}`,
        role: msg.role as OrchestratorMessage['role'],
        content: msg.content,
        timestamp: msg.timestamp,
        toolName: msg.tool_name ?? undefined,
        ...(dbToolCallId ? { toolCallId: dbToolCallId } : {}),
      };

      if (msg.tool_calls) {
        try {
          orchMsg.toolCalls = JSON.parse(msg.tool_calls);
        } catch (_e: unknown) {
          // Ignore parse errors in stored tool_calls
        }
      }

      manager.appendMessage(orchMsg);
    }

    if (manager.sessionName) {
      manager.appendCustom('session_name', { name: manager.sessionName });
    }

    // Attach persistence paths and SQLite handle AFTER replay so future appends persist cleanly
    manager.sessionFile = jsonlPath;
    manager.transcriptFile = join(dir, `${sessionId}_full_transcript.md`);
    manager.sessionDb = db;

    return manager;
  }

  /**
   * Persist the current entry to SQLite if a SessionDB is attached.
   * Called internally from _appendEntry.
   */
  private _persistToDb(entry: SessionEntry): void {
    if (!this.sessionDb || !this.sessionId) return;

    try {
      if (entry.type === 'message') {
        const msgEntry = entry as SessionMessageEntry;
        this.sessionDb.addMessage(this.sessionId, {
          role: msgEntry.message.role,
          content: msgEntry.message.content ?? '',
          thinking: msgEntry.message.thinking,
          timestamp: new Date(entry.timestamp).getTime(),
          toolCalls: msgEntry.message.toolCalls,
          toolName: msgEntry.message.toolName,
        });
      } else if (entry.type === 'tool_result') {
        const trEntry = entry as SessionToolResultEntry;
        this.sessionDb.addMessage(this.sessionId, {
          role: 'tool',
          content: trEntry.output,
          timestamp: new Date(entry.timestamp).getTime(),
          toolCallId: trEntry.toolCallId,
        });
      }
    } catch (_e: unknown) {
      // SQLite persistence is best-effort — don't crash the session
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private Helpers
  // ═══════════════════════════════════════════════════════════════════════════

  /** Generate the next entry ID. Collision-checked against existing entries. */
  private _nextEntryId(): string {
    this.entryCounter++;
    let id = generateEntryId(this.entryCounter);

    // Collision check — extremely unlikely with sequential hex IDs, but safe
    while (this.byId.has(id)) {
      this.entryCounter++;
      id = generateEntryId(this.entryCounter);
    }

    return id;
  }

  /** Index tool call IDs for O(1) lookup by _toolResultToMessage. */
  private _indexEntryToolCalls(entry: SessionEntry): void {
    if (entry.type === 'tool_call') {
      if (entry.toolCall.id && entry.toolCall.toolId) {
        this.toolCallIdToName.set(entry.toolCall.id, entry.toolCall.toolId);
      }
      return;
    }
    if (
      entry.type === 'message' &&
      entry.message.role === 'assistant' &&
      entry.message.toolCalls &&
      entry.message.toolCalls.length > 0
    ) {
      for (const tc of entry.message.toolCalls) {
        if (tc.id && tc.function?.name) {
          this.toolCallIdToName.set(tc.id, tc.function.name);
        }
      }
    }
  }

  /** Append entry to the in-memory store, update index, advance leaf, persist. */
  private _appendEntry(entry: SessionEntry): void {
    this.fileEntries.push(entry);
    this.byId.set(entry.id, entry);
    this._indexEntryToolCalls(entry);
    this.leafId = entry.id;
    this._persist(entry);
    this._persistToDb(entry);
  }

  /**
   * Persist an entry to disk.
   * On first call (flushed=false): writes all entries (header + accumulated) at once.
   * On subsequent calls: appends only the new entry (append-only log).
   */
  private _persist(entry: SessionEntry): void {
    if (!this.persist || !this.sessionFile) return;

    if (!this.flushed) {
      // First write — create the file atomically and flush everything
      const content = this.fileEntries.map((e) => JSON.stringify(e)).join('\n') + '\n';
      const tmpPath = `${this.sessionFile}.tmp.${process.pid}`;
      writeFileSync(tmpPath, content, 'utf-8');
      renameSync(tmpPath, this.sessionFile);
      for (const e of this.fileEntries) {
        this._appendTranscript(e);
      }
      this.flushed = true;
    } else {
      // Append-only: just the new entry
      appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
      this._appendTranscript(entry);
    }
  }

  private _appendTranscript(entry: FileEntry): void {
    if (!this.persist || !this.transcriptFile) return;
    let md = '';
    if (entry.type === 'message') {
      const msg = (entry as SessionMessageEntry).message;
      if (msg.role === 'user') {
        md = `\n## User\n\n${msg.content}\n\n---\n`;
      } else if (msg.role === 'assistant') {
        const agentName = msg.agentId ? ` (${msg.agentId})` : '';
        md = `\n## Assistant${agentName}\n\n${msg.content}\n\n---\n`;
      }
    } else if (entry.type === 'tool_result') {
      const tr = entry as SessionToolResultEntry;
      md = `\n<details><summary>Tool Result</summary>\n\n\`\`\`\n${tr.output}\n\`\`\`\n\n</details>\n`;
    }
    if (md) {
      try {
        appendFileSync(this.transcriptFile, md);
      } catch (_e: unknown) {
        // Ignore transcript write errors
      }
    }
  }

  /** Rewrite the entire file from in-memory entries. Used after migration or repair. */
  private _rewriteFile(): void {
    if (!this.persist || !this.sessionFile) return;
    const content = this.fileEntries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    const tmpPath = `${this.sessionFile}.tmp.${process.pid}`;
    writeFileSync(tmpPath, content, 'utf-8');
    renameSync(tmpPath, this.sessionFile);
  }

  /**
   * Rebuild in-memory indexes from fileEntries.
   * Called after loading a session file. Resolves byId map, labels, session name,
   * leaf pointer, and entry counter.
   */
  private _buildIndex(): void {
    this.byId.clear();
    this.toolCallIdToName.clear();
    this.labelsById.clear();
    this.leafId = null;
    this.entryCounter = 0;
    this.sessionName = undefined;
    this.contextCache = null;

    for (const entry of this.fileEntries) {
      if (entry.type === 'session') continue;

      this.byId.set(entry.id, entry);
      this._indexEntryToolCalls(entry);
      this.leafId = entry.id;

      // Resolve labels
      if (entry.type === 'label') {
        if (entry.label) {
          this.labelsById.set(entry.targetId, entry.label);
        } else {
          this.labelsById.delete(entry.targetId);
        }
      }

      // Resolve session name from custom entries
      if (entry.type === 'custom' && entry.customType === 'session_name') {
        const data = entry.data as { name?: string } | undefined;
        if (data?.name) {
          this.sessionName = data.name;
        }
      }
    }

    // Set entryCounter to max of: (entry count) and (highest parsed hex ID)
    // so new IDs never collide with loaded entries
    let maxFromIds = 0;
    for (const entry of this.fileEntries) {
      if (entry.type === 'session') continue;
      const parsed = parseInt(entry.id, 16);
      if (!Number.isNaN(parsed) && parsed > maxFromIds) {
        maxFromIds = parsed;
      }
    }
    this.entryCounter = Math.max(this.byId.size, maxFromIds);
  }

  /** Convert a SessionToolResultEntry into an OrchestratorMessage with tool role. */
  private _toolResultToMessage(
    entry: SessionToolResultEntry,
    attachScreenshot = false,
  ): OrchestratorMessage {
    // O(1) lookup of tool name from indexed tool_call entries and assistant message.toolCalls (D-09).
    const toolName = this.toolCallIdToName.get(entry.toolCallId);

    const screenshot =
      attachScreenshot && typeof entry.metadata?.screenshot === 'string' && entry.metadata.screenshot.length > 0
        ? entry.metadata.screenshot
        : undefined;
    const rawMime = typeof entry.metadata?.mimeType === 'string' ? entry.metadata.mimeType : 'image/png';
    const media_type =
      rawMime === 'image/jpeg' || rawMime === 'image/gif' || rawMime === 'image/webp' || rawMime === 'image/png'
        ? rawMime
        : 'image/png';

    return {
      id: `ctx-tr-${entry.id}`,
      role: 'tool',
      content: entry.output,
      ...(screenshot
        ? {
            contentParts: [
              { type: 'text' as const, text: entry.output },
              {
                type: 'image' as const,
                source: { type: 'base64' as const, media_type, data: screenshot },
              },
            ],
          }
        : {}),
      toolCallId: entry.toolCallId,
      toolName,
      timestamp: new Date(entry.timestamp).getTime(),
    };
  }

  /**
   * Strip thinking/reasoning content from assistant messages to save tokens.
   * Used when stripThinkingFromHistory is enabled.
   */
  static stripThinkingFromMessages(messages: ProviderMessage[]): ProviderMessage[] {
    return messages.map(msg => {
      if (msg.role === 'assistant' && msg.thinking) {
        return { ...msg, thinking: undefined };
      }
      return msg;
    });
  }

  /**
   * Clear persisted task state from the current branch so that cleared tasks
   * do not respawn on the next agent iteration. Renames all 'task_state' custom
   * entries to 'task_state_cleared' — the branch chain stays intact, but
   * _getLatestTasks() (which searches for 'task_state') will return null.
   * New task_state entries appended in future runs are unaffected.
   */
  clearTaskState(): void {
    const branch = this.getBranch();
    let changed = false;
    for (const entry of branch) {
      if (entry.type === 'custom' && (entry as { customType?: string }).customType === 'task_state') {
        (entry as { customType: string }).customType = 'task_state_cleared';
        changed = true;
      }
    }
    if (changed) {
      this._rewriteFile();
    }
  }
}
