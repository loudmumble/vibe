/**
 * Session Database — SQLite persistence for agent conversations, tool call
 * history, and session context.
 *
 * Uses better-sqlite3 for synchronous, high-performance access from Electron's
 * main process. Database lives at ~/.vibe/sessions.db by default.
 *
 * Runs in Electron's main process with full Node.js access.
 */

import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import log from 'electron-log';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SessionRow {
  id: string;
  agent_id: string | null;
  created_at: number;
  updated_at: number;
  title: string | null;
  cwd: string | null;
  status: string;
}

export interface MessageRow {
  id: number;
  session_id: string;
  role: string;
  content: string;
  thinking: string | null;
  timestamp: number;
  tool_calls: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
}

export interface ToolHistoryRow {
  id: number;
  session_id: string;
  tool_name: string;
  arguments: string | null;
  result: string | null;
  duration_ms: number;
  timestamp: number;
  success: number;
}

export interface SessionWithMessages extends SessionRow {
  messages: MessageRow[];
}

export interface AddMessageParams {
  role: string;
  content: string;
  /** Thinking/reasoning content from models like Qwen, Claude with thinking */
  thinking?: string;
  timestamp?: number;
  toolCalls?: unknown[];
  toolCallId?: string;
  toolName?: string;
}

// ─── Default Path ───────────────────────────────────────────────────────────

const DEFAULT_DB_PATH = join(homedir(), '.vibe', 'sessions.db');

// ─── SessionDB ──────────────────────────────────────────────────────────────

export class SessionDB {
  private db: Database.Database;
  private stmtInsertMessage!: Database.Statement;
  private stmtTouchSession!: Database.Statement;
  private stmtInsertFts: Database.Statement | null = null;
  private stmtGetMessages!: Database.Statement;
  private addMessageTx!: (
    sessionId: string,
    role: string,
    content: string,
    thinking: string | null,
    timestamp: number,
    toolCallsJson: string | null,
    toolCallId: string | null,
    toolName: string | null,
  ) => number;

  constructor(dbPath?: string) {
    const resolvedPath = dbPath ?? DEFAULT_DB_PATH;

    // Ensure parent directory exists
    const dir = dirname(resolvedPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(resolvedPath);

    // Enable WAL mode with NORMAL sync (safe in WAL, avoids 3x fsync per message)
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');

    this._createTables();
    this._migrateSchema();
    this._prepareHotStatements();
    log.info(`[SessionDB] Opened database at ${resolvedPath}`);
  }

  private _prepareHotStatements(): void {
    this.stmtInsertMessage = this.db.prepare(`
      INSERT INTO messages (session_id, role, content, thinking, timestamp, tool_calls, tool_call_id, tool_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtTouchSession = this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?');
    this.stmtGetMessages = this.db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC');
    try {
      this.stmtInsertFts = this.db.prepare(`
        INSERT INTO messages_fts(rowid, content, tool_name, tool_result)
        VALUES (?, ?, ?, ?)
      `);
    } catch {
      this.stmtInsertFts = null;
    }
    this.addMessageTx = this.db.transaction(
      (
        sessionId: string,
        role: string,
        content: string,
        thinking: string | null,
        timestamp: number,
        toolCallsJson: string | null,
        toolCallId: string | null,
        toolName: string | null,
      ): number => {
        const result = this.stmtInsertMessage.run(
          sessionId,
          role,
          content,
          thinking,
          timestamp,
          toolCallsJson,
          toolCallId,
          toolName,
        );
        const rowId = Number(result.lastInsertRowid);
        this.stmtTouchSession.run(Date.now(), sessionId);
        if (this.stmtInsertFts) {
          try {
            this.stmtInsertFts.run(rowId, content, toolName ?? '', '');
          } catch (err) {
            log.debug(`[SessionDB] FTS5 insert failed (may not be available): ${err}`);
          }
        }
        return rowId;
      },
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Schema
  // ═══════════════════════════════════════════════════════════════════════════

  private _createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        title TEXT,
        cwd TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thinking TEXT,
        timestamp INTEGER NOT NULL,
        tool_calls TEXT,
        tool_call_id TEXT,
        tool_name TEXT
      );

      CREATE TABLE IF NOT EXISTS tool_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        arguments TEXT,
        result TEXT,
        duration_ms INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        success INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
      CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
      CREATE INDEX IF NOT EXISTS idx_tool_history_session_id ON tool_history(session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);

      -- FTS5 virtual table for cross-session content search (Part A1)
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        tool_name,
        tool_result,
        content='messages',
        content_rowid='id'
      );
    `);

    // Populate FTS5 from existing messages if the virtual table is empty
    try {
      const count = this.db.prepare('SELECT COUNT(*) as c FROM messages_fts').get() as { c: number };
      if (count.c === 0) {
        this.db.exec(`
          INSERT INTO messages_fts(rowid, content, tool_name, tool_result)
          SELECT m.id, m.content,
            COALESCE(m.tool_name, ''),
            COALESCE((SELECT th.result FROM tool_history th WHERE th.session_id = m.session_id AND th.tool_name = m.tool_name ORDER BY th.timestamp DESC LIMIT 1), '')
          FROM messages m
        `);
      }
    } catch {
      // FTS5 may not be available in all SQLite builds — skip population silently
    }
  }

  /**
   * Migrate schema for existing databases.
   * Adds thinking column if it doesn't exist.
   */
  private _migrateSchema(): void {
    try {
      // Check if thinking column exists in messages table
      const tableInfo = this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
      const hasThinkingColumn = tableInfo.some(col => col.name === 'thinking');

      if (!hasThinkingColumn) {
        log.info('[SessionDB] Migrating: adding thinking column to messages table');
        this.db.exec('ALTER TABLE messages ADD COLUMN thinking TEXT');
      }
    } catch (err) {
      log.warn('[SessionDB] Schema migration failed:', err);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Sessions
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Create a new session record.
   */
  createSession(id: string, agentId: string | null, cwd: string | null, title: string | null): SessionRow {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO sessions (id, agent_id, created_at, updated_at, title, cwd, status)
      VALUES (?, ?, ?, ?, ?, ?, 'active')
    `);
    stmt.run(id, agentId, now, now, title, cwd);

    return {
      id,
      agent_id: agentId,
      created_at: now,
      updated_at: now,
      title,
      cwd,
      status: 'active',
    };
  }

  /**
   * Update session fields. Only non-undefined values in `updates` are applied.
   */
  updateSession(id: string, updates: Partial<Pick<SessionRow, 'title' | 'status' | 'agent_id'>>): boolean {
    const setClauses: string[] = ['updated_at = ?'];
    const values: unknown[] = [Date.now()];

    if (updates.title !== undefined) {
      setClauses.push('title = ?');
      values.push(updates.title);
    }
    if (updates.status !== undefined) {
      setClauses.push('status = ?');
      values.push(updates.status);
    }
    if (updates.agent_id !== undefined) {
      setClauses.push('agent_id = ?');
      values.push(updates.agent_id);
    }

    values.push(id);

    const stmt = this.db.prepare(
      `UPDATE sessions SET ${setClauses.join(', ')} WHERE id = ?`
    );
    const result = stmt.run(...values);
    return result.changes > 0;
  }

  /**
   * List sessions ordered by most recently updated.
   */
  listSessions(limit: number = 50, offset: number = 0): SessionRow[] {
    const stmt = this.db.prepare(`
      SELECT * FROM sessions
      ORDER BY updated_at DESC
      LIMIT ? OFFSET ?
    `);
    return stmt.all(limit, offset) as SessionRow[];
  }

  /**
   * Get a single session with all its messages.
   */
  getSession(id: string): SessionWithMessages | null {
    const sessionStmt = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
    const session = sessionStmt.get(id) as SessionRow | undefined;
    if (!session) return null;

    const messagesStmt = this.db.prepare(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC'
    );
    const messages = messagesStmt.all(id) as MessageRow[];

    return { ...session, messages };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Messages
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Add a message to a session.
   */
  addMessage(sessionId: string, msg: AddMessageParams): MessageRow {
    const timestamp = msg.timestamp ?? Date.now();
    const toolCallsJson = msg.toolCalls ? JSON.stringify(msg.toolCalls) : null;
    const rowId = this.addMessageTx(
      sessionId,
      msg.role,
      msg.content,
      msg.thinking ?? null,
      timestamp,
      toolCallsJson,
      msg.toolCallId ?? null,
      msg.toolName ?? null,
    );

    return {
      id: rowId,
      session_id: sessionId,
      role: msg.role,
      content: msg.content,
      thinking: msg.thinking ?? null,
      timestamp,
      tool_calls: toolCallsJson,
      tool_call_id: msg.toolCallId ?? null,
      tool_name: msg.toolName ?? null,
    };
  }

  /**
   * Get all messages for a session, ordered by timestamp.
   */
  getMessages(sessionId: string): MessageRow[] {
    return this.stmtGetMessages.all(sessionId) as MessageRow[];
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Tool History
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Log a tool call execution.
   */
  addToolCall(
    sessionId: string,
    toolName: string,
    args: unknown,
    result: unknown,
    durationMs: number,
    success: boolean,
  ): ToolHistoryRow {
    const timestamp = Date.now();
    const argsJson = args !== undefined ? JSON.stringify(args) : null;
    const resultJson = result !== undefined ? JSON.stringify(result) : null;
    const successInt = success ? 1 : 0;

    const stmt = this.db.prepare(`
      INSERT INTO tool_history (session_id, tool_name, arguments, result, duration_ms, timestamp, success)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const dbResult = stmt.run(sessionId, toolName, argsJson, resultJson, durationMs, timestamp, successInt);

    return {
      id: Number(dbResult.lastInsertRowid),
      session_id: sessionId,
      tool_name: toolName,
      arguments: argsJson,
      result: resultJson,
      duration_ms: durationMs,
      timestamp,
      success: successInt,
    };
  }

  /**
   * Get tool call history for a session, ordered by timestamp.
   */
  getToolHistory(sessionId: string): ToolHistoryRow[] {
    const stmt = this.db.prepare(
      'SELECT * FROM tool_history WHERE session_id = ? ORDER BY timestamp ASC'
    );
    return stmt.all(sessionId) as ToolHistoryRow[];
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Deletion
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Delete a session and all associated messages and tool history.
   * Uses ON DELETE CASCADE, but we also explicitly delete for safety.
   */
  deleteSession(id: string): boolean {
    const deleteAll = this.db.transaction(() => {
      this.db.prepare('DELETE FROM tool_history WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(id);
      const result = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      return result.changes > 0;
    });

    return deleteAll();
  }

  /**
   * Delete ALL sessions, messages, and tool history from the database.
   * Returns the number of sessions removed.
   */
  clearAllSessions(): number {
    const clearAll = this.db.transaction(() => {
      this.db.prepare('DELETE FROM tool_history').run();
      this.db.prepare('DELETE FROM messages').run();
      const result = this.db.prepare('DELETE FROM sessions').run();
      return result.changes;
    });

    return clearAll();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // A1: FTS5 Cross-Session Search (HermesAgent-inspired)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Search across all session messages and tool results using FTS5 full-text search.
   * Returns matching messages with context snippets and relevance ranking.
   */
  searchMessages(query: string, limit: number = 20): Array<{
    messageId: number;
    sessionId: string;
    content: string;
    snippet: string;
    toolName: string | null;
    rank: number;
  }> {
    try {
      const rows = this.db.prepare(`
        SELECT
          m.id as messageId,
          m.session_id as sessionId,
          m.content,
          snippet(messages_fts, 1, '<b>', '</b>', '...', 32) as snippet,
          m.tool_name as toolName,
          rank
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        WHERE messages_fts MATCH ?
        ORDER BY rank
        LIMIT ?
      `).all(query, limit) as Array<{
        messageId: number;
        sessionId: string;
        content: string;
        snippet: string;
        toolName: string | null;
        rank: number;
      }>;

      return rows;
    } catch {
      // FTS5 unavailable — fall back to LIKE search
      const likeQuery = `%${query.replace(/[%_]/g, '\\$&')}%`;
      const rows = this.db.prepare(`
        SELECT
          m.id as messageId,
          m.session_id as sessionId,
          m.content,
          substr(m.content, 1, 200) as snippet,
          m.tool_name as toolName,
          0 as rank
        FROM messages m
        WHERE m.content LIKE ? ESCAPE '\\'
        ORDER BY m.timestamp DESC
        LIMIT ?
      `).all(likeQuery, limit) as Array<{
        messageId: number;
        sessionId: string;
        content: string;
        snippet: string;
        toolName: string | null;
        rank: number;
      }>;

      return rows;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Close the database connection. Call on app quit.
   */
  close(): void {
    try {
      this.db.close();
      log.info('[SessionDB] Database closed');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[SessionDB] Error closing database:', msg);
    }
  }
}
