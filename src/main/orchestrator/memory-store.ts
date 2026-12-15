/**
 * Memory Store for Vibe — Pi-style persistent user context (OpenBrain).
 *
 * Stores user facts, preferences, and context that persist across sessions.
 * The memory is injected into the system prompt so the AI maintains continuity
 * across conversations, similar to Pi AI's personal context approach.
 *
 * Storage (primary): {cwd}/.vibe/memory.db — a SQLite `thoughts` table with
 *   embeddings persisted as BLOBs (FIX_PLAN E1 / OpenBrain). The store keeps an
 *   in-memory working set (capped at MAX_ENTRIES) and write-throughs to SQLite,
 *   so similarity search is "load candidate rows + cosine in JS" at local scale.
 * Storage (fallback): {cwd}/.vibe/memory.json — used verbatim when the
 *   better-sqlite3 native binding cannot load (e.g. a node/test ABI mismatch).
 *   This degrades deterministically: identical public API, JSON on disk.
 * Falls back to ~/.vibe/ when no cwd is given.
 *
 * On first SQLite open, an existing memory.json is imported once (idempotent via
 * a `migrated_from_json` marker row in the `meta` table) and kept as a backup.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { randomUUID, randomBytes } from 'crypto';
import { getEmbeddingService } from './embedding-service';
import log from 'electron-log';
// Type-only import: erased at runtime so it never triggers the native binding.
// The runtime value is loaded lazily in tryOpenDb() with a JSON fallback.
import type Database from 'better-sqlite3';

type SqliteDb = Database.Database;
type SqliteCtor = typeof Database;

// ─── Types ───────────────────────────────────────────────────────────────────

export type MemoryType =
  | 'preference'        // User preferences (coding style, tools, etc.)
  | 'project'           // Project-specific context (architecture, patterns)
  | 'personal'          // Personal facts (name, role, etc.)
  | 'instruction'       // Standing instructions ("always use X", "never do Y")
  | 'correction'        // Things the user corrected ("I meant X, not Y")
  | 'general'           // Catch-all
  | 'session_summary'   // Summary of a completed session
  | 'user_preference'   // Explicit user preference (alias for preference)
  | 'project_context'   // Project-level context (structure, conventions)
  | 'learned_pattern';  // Patterns learned from user behavior

/** @deprecated Use MemoryType */
export type MemoryCategory = MemoryType;

export interface MemoryEntry {
  id: string;
  /** @deprecated Use type */
  category?: MemoryType;
  type: MemoryType;
  content: string;
  /** ISO timestamp when the memory was created */
  createdAt: string;
  /** ISO timestamp when the memory was last referenced */
  lastReferencedAt: string;
  /** How many times this memory was referenced in context */
  referenceCount: number;
  /** Optional source session ID */
  sourceSessionId?: string;
  /** Whether this entry is pinned (always included, never auto-pruned) */
  pinned: boolean;
  /** Relevance score (0.0–1.0+), decays over time */
  relevanceScore: number;
  /** File paths associated with this memory */
  filePaths?: string[];
  /** Timestamp (ms since epoch) when this entry was last updated */
  updatedAt: number;
  
  // New fields for enhanced memory
  importance: number;
  metadata?: Record<string, unknown>;
  embedding?: Float32Array;
}

export interface MemoryStoreData {
  version: number;
  entries: MemoryEntry[];
}

// ─── Constants ───────────────────────────────────────────────────────────────

const CURRENT_VERSION = 2;
const MAX_ENTRIES = 200;
const MAX_CONTEXT_CHARS = 3000; // Max chars to inject into system prompt
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const FILE_PATH_REGEX = /[\w\/.-]+\.\w{1,5}/g;

// ─── Memory Store ────────────────────────────────────────────────────────────

export class MemoryStore {
  private entries: MemoryEntry[] = [];
  private readonly baseDir: string;
  private readonly memoryFilePath: string;
  private readonly dbFilePath: string;
  /** SQLite handle when the native binding loaded; null → JSON fallback. */
  private db: SqliteDb | null = null;
  /** Last observed SQLite PRAGMA data_version to avoid redundant full table reloads. */
  private lastSqliteDataVersion: number | null = null;
  /** Last observed mtimeMs for JSON fallback external-write detection. */
  private lastJsonMtimeMs: number = 0;
  /** In-memory cache mapping memory entry ID → unit-normalized Float32Array embedding. */
  private normalizedEmbeddingCache: Map<string, Float32Array> = new Map();

  constructor(cwd?: string) {
    this.baseDir = cwd
      ? join(cwd, '.vibe')
      : join(homedir(), '.vibe');
    this.memoryFilePath = join(this.baseDir, 'memory.json');
    this.dbFilePath = join(this.baseDir, 'memory.db');
    this.db = this.tryOpenDb();
    this.load();
  }

  /** True when the SQLite backend is active (else the JSON fallback is in use). */
  isSqliteBacked(): boolean {
    return this.db !== null;
  }

  /** Close the underlying SQLite connection if open. */
  close(): void {
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }

  /**
   * Lazily load better-sqlite3 and open the thoughts DB. Returns null (→ JSON
   * fallback) when the native binding is unavailable, e.g. under a test/node
   * ABI that doesn't match the Electron-built binary. Never throws.
   */
  private tryOpenDb(): SqliteDb | null {
    try {
      if (!existsSync(this.baseDir)) mkdirSync(this.baseDir, { recursive: true });
      const mod: unknown = require('better-sqlite3');
      const Ctor = ((mod as { default?: SqliteCtor }).default ?? mod) as SqliteCtor;
      const db = new Ctor(this.dbFilePath);
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.exec(`
        CREATE TABLE IF NOT EXISTS thoughts (
          id                 TEXT PRIMARY KEY,
          type               TEXT    NOT NULL,
          content            TEXT    NOT NULL,
          created_at         TEXT    NOT NULL,
          last_referenced_at TEXT    NOT NULL,
          reference_count    INTEGER NOT NULL DEFAULT 0,
          source_session_id  TEXT,
          pinned             INTEGER NOT NULL DEFAULT 0,
          relevance_score    REAL    NOT NULL DEFAULT 1.0,
          file_paths         TEXT,
          updated_at         INTEGER NOT NULL,
          importance         REAL    NOT NULL DEFAULT 0.5,
          metadata           TEXT,
          embedding          BLOB
        );
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      `);
      return db;
    } catch (err: unknown) {
      log.warn('[MemoryStore] SQLite unavailable, using JSON fallback:', (err as Error).message);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CRUD Operations
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Add a new memory entry.
   * Deduplicates against existing entries with similar content.
   *
   * Commit boundary: when `options?.signal` is supplied and aborts before or
   * during embedding generation, this call rejects without persisting the entry.
   * Entries already persisted by earlier completed `add()` calls are not rolled back.
   */
  async add(
    entry: {
      type: MemoryType;
      content: string;
      pinned: boolean;
      sourceSessionId?: string;
      relevanceScore?: number;
      importance?: number;
      metadata?: Record<string, unknown>;
      filePaths?: string[];
    },
    options?: { signal?: AbortSignal },
  ): Promise<MemoryEntry> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new Error('Memory write aborted');
    }

    this.refreshFromDisk();

    // Check for near-duplicate
    const existing = this.entries.find(
      (e) => e.type === entry.type && e.content.toLowerCase() === entry.content.toLowerCase(),
    );
    if (existing) {
      if (signal?.aborted) throw new Error('Memory write aborted');
      existing.referenceCount++;
      existing.relevanceScore = Math.min(2.0, existing.relevanceScore + 0.1);
      existing.lastReferencedAt = new Date().toISOString();
      existing.updatedAt = Date.now();
      if (entry.pinned) existing.pinned = true;
      this.persistUpsert([existing]);
      return existing;
    }

    const embeddingService = getEmbeddingService();
    let embedding: Float32Array | undefined;
    if (embeddingService) {
      if (signal?.aborted) throw new Error('Memory write aborted');
      try {
        embedding = await embeddingService.embed(entry.content);
      } catch (err) {
        log.warn('[MemoryStore] Failed to generate embedding for new memory:', err);
      }
    }

    if (signal?.aborted) {
      throw new Error('Memory write aborted');
    }

    // Reload after async embedding call in case another process inserted concurrently.
    this.refreshFromDisk();

    // Re-check exact duplicate after async boundary.
    const existingAfterEmbed = this.entries.find(
      (e) => e.type === entry.type && e.content.toLowerCase() === entry.content.toLowerCase(),
    );
    if (existingAfterEmbed) {
      if (signal?.aborted) throw new Error('Memory write aborted');
      existingAfterEmbed.referenceCount++;
      existingAfterEmbed.relevanceScore = Math.min(2.0, existingAfterEmbed.relevanceScore + 0.1);
      existingAfterEmbed.lastReferencedAt = new Date().toISOString();
      existingAfterEmbed.updatedAt = Date.now();
      if (entry.pinned) existingAfterEmbed.pinned = true;
      this.persistUpsert([existingAfterEmbed]);
      return existingAfterEmbed;
    }

    // Semantic dedup: if a near-identical memory of the same type already exists
    // (cosine >= threshold), reference it instead of storing a paraphrased duplicate.
    let normEmbedding: Float32Array | undefined;
    if (embedding) {
      normEmbedding = this.normalizeEmbedding(embedding);
      const SEMANTIC_DUP_THRESHOLD = 0.95;
      let best: { entry: MemoryEntry; score: number } | null = null;
      for (const e of this.entries) {
        if (e.type !== entry.type || !e.embedding) continue;
        const normEntry = this.getNormalizedEmbedding(e);
        if (!normEntry) continue;
        const score = this.dotProduct(normEmbedding, normEntry);
        if (!best || score > best.score) best = { entry: e, score };
      }
      if (best && best.score >= SEMANTIC_DUP_THRESHOLD) {
        best.entry.referenceCount++;
        best.entry.relevanceScore = Math.min(2.0, best.entry.relevanceScore + 0.1);
        best.entry.lastReferencedAt = new Date().toISOString();
        best.entry.updatedAt = Date.now();
        if (entry.pinned) best.entry.pinned = true;
        this.persistUpsert([best.entry]);
        return best.entry;
      }
    }

    const now = new Date().toISOString();
    const newEntry: MemoryEntry = {
      id: randomUUID(),
      type: entry.type,
      content: entry.content,
      createdAt: now,
      lastReferencedAt: now,
      referenceCount: 1,
      sourceSessionId: entry.sourceSessionId,
      pinned: entry.pinned,
      relevanceScore: entry.relevanceScore ?? 1.0,
      filePaths: entry.filePaths,
      updatedAt: Date.now(),
      importance: entry.importance ?? 0.5,
      metadata: entry.metadata,
      embedding,
    };

    this.entries.push(newEntry);
    if (normEmbedding) {
      this.normalizedEmbeddingCache.set(newEntry.id, normEmbedding);
    }

    // Auto-prune if over limit (keep pinned entries)
    const prunedIds = this.prune();
    this.persistUpsert([newEntry]);
    if (prunedIds.length > 0) {
      this.persistDelete(prunedIds);
    }

    return newEntry;
  }

  /**
   * Update an existing memory entry.
   */
  update(id: string, updates: Partial<Pick<MemoryEntry, 'content' | 'type' | 'pinned' | 'importance' | 'metadata' | 'embedding'>>): MemoryEntry | null {
    this.refreshFromDisk();
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return null;

    if (updates.content !== undefined) entry.content = updates.content;
    if (updates.type !== undefined) entry.type = updates.type;
    if (updates.pinned !== undefined) entry.pinned = updates.pinned;
    if (updates.importance !== undefined) entry.importance = updates.importance;
    if (updates.metadata !== undefined) entry.metadata = updates.metadata;
    if (updates.embedding !== undefined) {
      entry.embedding = updates.embedding;
      this.cacheNormalizedEmbedding(entry.id, updates.embedding);
    }
    entry.lastReferencedAt = new Date().toISOString();
    entry.updatedAt = Date.now();

    this.persistUpsert([entry]);
    return entry;
  }

  /**
   * Delete a memory entry.
   */
  delete(id: string): boolean {
    this.refreshFromDisk();
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx === -1) return false;

    this.entries.splice(idx, 1);
    this.normalizedEmbeddingCache.delete(id);
    this.persistDelete([id]);
    return true;
  }

  /**
   * Get all memory entries, optionally filtered by type.
   */
  list(type?: MemoryType): MemoryEntry[] {
    this.refreshFromDisk();
    if (type) {
      return this.entries.filter((e) => e.type === type);
    }
    return [...this.entries];
  }

  /**
   * Get a single entry by ID.
   */
  get(id: string): MemoryEntry | undefined {
    this.refreshFromDisk();
    return this.entries.find((e) => e.id === id);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Context-Based Retrieval
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Hybrid retrieval: filter by type, then rank by semantic similarity if query is provided,
   * otherwise fallback to importance/recency.
   */
  async getRelevant(options: {
    query?: string;
    type?: MemoryType;
    limit?: number;
    minImportance?: number
  }): Promise<MemoryEntry[]> {
    this.refreshFromDisk();
    const { query, type, limit = 5, minImportance = 0 } = options;

    let filtered = this.entries.filter(e => {
      if (type && e.type !== type) return false;
      if (e.importance < minImportance) return false;
      return true;
    });

    if (query && filtered.some(e => e.embedding)) {
      const embeddingService = getEmbeddingService();
      if (embeddingService) {
        try {
          const queryVec = await embeddingService.embed(query);
          const normQuery = this.normalizeEmbedding(queryVec);
          const scored = filtered.map(e => {
            const normEntry = this.getNormalizedEmbedding(e);
            return {
              entry: e,
              score: normEntry ? this.dotProduct(normQuery, normEntry) : 0,
            };
          });
          scored.sort((a, b) => b.score - a.score);
          return scored.slice(0, limit).map(s => s.entry);
        } catch (err) {
          log.warn('[MemoryStore] Semantic search failed, falling back to recency:', err);
        }
      }
    }

    // Fallback: Importance * Recency decay
    const now = Date.now();
    const scored = filtered.map(e => {
      const ageHours = (now - new Date(e.createdAt).getTime()) / (1000 * 60 * 60);
      const recency = Math.exp(-ageHours / 24); // 24h half-life for recency
      return { entry: e, score: e.importance * recency };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(s => s.entry);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Session Summarization
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Create a summary memory entry from a session's messages.
   * Uses heuristic extraction (no LLM):
   *  - File paths via regex
   *  - Lines starting with "Decision:" or "Result:"
   *  - Falls back to the last assistant message's first 200 chars
   */
  async summarizeSession(
    messages: Array<{ role: string; content: string }>,
    sessionId: string,
  ): Promise<MemoryEntry> {
    const allContent = messages.map((m) => m.content).join('\n');

    // Extract file paths
    const filePathMatches = allContent.match(FILE_PATH_REGEX);
    const filePaths = filePathMatches
      ? [...new Set(filePathMatches)].filter(
          (fp) => fp.includes('/') || fp.includes('.'),
        )
      : [];

    // Extract decisions and results
    const decisions: string[] = [];
    for (const message of messages) {
      const lines = message.content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('Decision:') || trimmed.startsWith('Result:')) {
          decisions.push(trimmed);
        }
      }
    }

    // Fallback: last assistant message's first 200 chars
    let outcome = '';
    if (decisions.length === 0) {
      const lastAssistant = [...messages]
        .reverse()
        .find((m) => m.role === 'assistant');
      if (lastAssistant) {
        outcome = lastAssistant.content.slice(0, 200);
      }
    }

    // Build summary content
    const parts: string[] = [];
    if (filePaths.length > 0) {
      parts.push(`Files: ${filePaths.join(', ')}`);
    }
    if (decisions.length > 0) {
      parts.push(decisions.join('; '));
    }
    if (outcome) {
      parts.push(`Outcome: ${outcome}`);
    }
    if (parts.length === 0) {
      parts.push('Empty session with no notable activity.');
    }

    const summaryContent = parts.join('\n');

    return await this.add({
      type: 'session_summary',
      content: summaryContent,
      pinned: false,
      sourceSessionId: sessionId,
      filePaths: filePaths.length > 0 ? filePaths : undefined,
      importance: 0.7, // Summaries are generally important
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Memory Decay
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Reduce relevance score of entries older than 7 days by 0.1 (min 0.1).
   * Delete entries with score < 0.1 that are older than 30 days and not pinned.
   */
  decayMemories(): void {
    this.refreshFromDisk();
    const now = Date.now();
    const updated: MemoryEntry[] = [];
    const expiredIds: string[] = [];

    // Pass 1: Decay old entries (preserve a 0.1 floor for pinned memories)
    for (const entry of this.entries) {
      const entryAge = now - new Date(entry.createdAt).getTime();
      if (entryAge > SEVEN_DAYS_MS) {
        const floor = entry.pinned ? 0.1 : 0;
        const newScore = Math.max(floor, entry.relevanceScore - 0.1);
        const rounded = Math.round(newScore * 100) / 100;
        if (rounded !== entry.relevanceScore) {
          entry.relevanceScore = rounded;
          entry.updatedAt = now;
          updated.push(entry);
        }
      }
    }

    // Pass 2: Remove expired entries (score < 0.1, older than 30 days, not pinned)
    const beforeCount = this.entries.length;
    this.entries = this.entries.filter((entry) => {
      if (entry.pinned) return true;
      const entryAge = now - new Date(entry.createdAt).getTime();
      const keep = entry.relevanceScore >= 0.1 || entryAge <= THIRTY_DAYS_MS;
      if (!keep) {
        this.normalizedEmbeddingCache.delete(entry.id);
        expiredIds.push(entry.id);
      }
      return keep;
    });

    if (expiredIds.length > 0) {
      log.info(
        `[MemoryStore] Decayed ${beforeCount - this.entries.length} expired memories`,
      );
    }

    const expiredSet = new Set(expiredIds);
    const survivingUpdated = updated.filter((e) => !expiredSet.has(e.id));
    if (survivingUpdated.length > 0) {
      this.persistUpsert(survivingUpdated);
    }
    if (expiredIds.length > 0) {
      this.persistDelete(expiredIds);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Context Building
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Build a context string from memories for injection into the system prompt.
   * Prioritizes: pinned > instructions > recent > frequently referenced.
   * Respects MAX_CONTEXT_CHARS to avoid bloating the prompt.
   */
  buildContextBlock(options?: { recordReference?: boolean }): string {
    this.refreshFromDisk();
    if (this.entries.length === 0) return '';

    const recordReference = options?.recordReference !== false;

    // Score and sort entries for relevance — pinned memories always rank ahead of ordinary ones
    const scored = this.entries.map((entry) => ({
      entry,
      score: this.scoreEntry(entry),
    }));
    scored.sort((a, b) => {
      if (a.entry.pinned !== b.entry.pinned) return a.entry.pinned ? -1 : 1;
      return b.score - a.score;
    });

    // Build context, respecting char limit
    const lines: string[] = [];
    const referenced: MemoryEntry[] = [];
    let totalChars = 0;

    for (const { entry } of scored) {
      const line = `[${entry.type}] ${entry.content}`;
      if (totalChars + line.length > MAX_CONTEXT_CHARS) break;
      lines.push(line);
      totalChars += line.length + 1; // +1 for newline

      if (recordReference) {
        // Mark as referenced
        entry.lastReferencedAt = new Date().toISOString();
        entry.referenceCount++;
        entry.updatedAt = Date.now();
        referenced.push(entry);
      }
    }

    if (lines.length === 0) return '';

    // Save updated reference counts incrementally
    if (referenced.length > 0) {
      this.persistUpsert(referenced);
    }

    return [
      '## User Context (persistent memory)',
      'The following are facts, preferences, and instructions from previous sessions:',
      '',
      ...lines,
    ].join('\n');
  }

  /**
   * Extract potential memories from an assistant's response.
   * Returns suggested memories that the caller can review/add.
   * This is a heuristic extraction — not AI-based.
   */
  extractPotentialMemories(userMessage: string, _assistantResponse: string): Array<{ type: MemoryType; content: string }> {
    const suggestions: Array<{ type: MemoryType; content: string }> = [];

    // Detect preference statements in user messages
    const preferencePatterns = [
      /i (?:prefer|like|want|always use|never use|usually)\s+(.+)/gi,
      /(?:please |could you )?always\s+(.+)/gi,
      /(?:please |could you )?never\s+(.+)/gi,
      /my (?:name|role|title) is\s+(.+)/gi,
    ];

    for (const pattern of preferencePatterns) {
      const matches = userMessage.matchAll(pattern);
      for (const match of matches) {
        if (match[1] && match[1].length > 10 && match[1].length < 200) {
          suggestions.push({
            type: match[0].toLowerCase().includes('name') || match[0].toLowerCase().includes('role') ? 'personal' : 'preference',
            content: match[0].trim(),
          });
        }
      }
    }

    // Detect corrections
    const correctionPatterns = [
      /(?:no|actually|i meant),?\s+(.+)/gi,
      /that'?s (?:not|wrong),?\s+(.+)/gi,
    ];

    for (const pattern of correctionPatterns) {
      const matches = userMessage.matchAll(pattern);
      for (const match of matches) {
        if (match[1] && match[1].length > 10 && match[1].length < 200) {
          suggestions.push({
            type: 'correction',
            content: match[0].trim(),
          });
        }
      }
    }

    return suggestions;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private Helpers
  // ═══════════════════════════════════════════════════════════════════════════

  private scoreEntry(entry: MemoryEntry): number {
    let score = 0;

    // Pinned entries always come first
    if (entry.pinned) score += 1000;

    // Instructions are high priority
    if (entry.type === 'instruction') score += 50;

    // Personal facts are important context
    if (entry.type === 'personal') score += 40;

    // Preferences are useful
    if (entry.type === 'preference' || entry.type === 'user_preference') score += 30;

    // Recency bonus (decay over days)
    const daysSinceRef = (Date.now() - new Date(entry.lastReferencedAt).getTime()) / (1000 * 60 * 60 * 24);
    score += Math.max(0, 20 - daysSinceRef);

    // Frequency bonus
    score += Math.min(entry.referenceCount, 10);

    // Factor in relevance score
    score *= entry.relevanceScore;

    // Factor in importance
    score *= entry.importance;

    return score;
  }

  private prune(): string[] {
    if (this.entries.length <= MAX_ENTRIES) return [];

    // Remove oldest, least-referenced, non-pinned entries
    const unpinned = this.entries
      .filter((e) => !e.pinned)
      .sort((a, b) => this.scoreEntry(a) - this.scoreEntry(b));

    const toRemove = this.entries.length - MAX_ENTRIES;
    const prunedIds = unpinned.slice(0, toRemove).map((e) => e.id);
    const removeIds = new Set(prunedIds);

    for (const id of removeIds) {
      this.normalizedEmbeddingCache.delete(id);
    }
    this.entries = this.entries.filter((e) => !removeIds.has(e.id));
    return prunedIds;
  }

  /**
   * Migrate a v1 entry (missing new fields) to v2 format.
   */
  private migrateEntry(raw: Record<string, unknown>): MemoryEntry {
    return {
      id: (raw.id as string) ?? randomUUID(),
      type: (raw.type as MemoryType) ?? (raw.category as MemoryType) ?? 'general', // category renamed to type
      content: (raw.content as string) ?? '',
      createdAt: (raw.createdAt as string) ?? new Date().toISOString(),
      lastReferencedAt: (raw.lastReferencedAt as string) ?? new Date().toISOString(),
      referenceCount: (raw.referenceCount as number) ?? 0,
      sourceSessionId: raw.sourceSessionId as string | undefined,
      pinned: (raw.pinned as boolean) ?? false,
      relevanceScore: (raw.relevanceScore as number) ?? 1.0,
      filePaths: raw.filePaths as string[] | undefined,
      updatedAt: (raw.updatedAt as number) ?? (raw.createdAt ? new Date(raw.createdAt as string).getTime() : Date.now()),
      importance: (raw.importance as number) ?? 0.5, // New field
      metadata: (raw.metadata as Record<string, any>) ?? undefined, // New field
      embedding: raw.embedding ? new Float32Array(raw.embedding as number[]) : undefined, // New field
    };
  }

  private normalizeEmbedding(vec: Float32Array): Float32Array {
    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq);
    const out = new Float32Array(vec.length);
    if (norm === 0) return out;
    for (let i = 0; i < vec.length; i++) {
      out[i] = vec[i] / norm;
    }
    return out;
  }

  private dotProduct(a: Float32Array, b: Float32Array): number {
    const len = a.length < b.length ? a.length : b.length;
    let dot = 0;
    for (let i = 0; i < len; i++) {
      dot += a[i] * b[i];
    }
    return dot;
  }

  private getNormalizedEmbedding(entry: MemoryEntry): Float32Array | null {
    if (!entry.embedding) return null;
    const cached = this.normalizedEmbeddingCache.get(entry.id);
    if (cached) return cached;
    const normalized = this.normalizeEmbedding(entry.embedding);
    this.normalizedEmbeddingCache.set(entry.id, normalized);
    return normalized;
  }

  private cacheNormalizedEmbedding(id: string, embedding?: Float32Array): void {
    if (embedding) {
      this.normalizedEmbeddingCache.set(id, this.normalizeEmbedding(embedding));
    } else {
      this.normalizedEmbeddingCache.delete(id);
    }
  }

  private rebuildEmbeddingCache(): void {
    this.normalizedEmbeddingCache.clear();
    for (const entry of this.entries) {
      if (entry.embedding) {
        this.normalizedEmbeddingCache.set(entry.id, this.normalizeEmbedding(entry.embedding));
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Persistence
  // ═══════════════════════════════════════════════════════════════════════════

  private readSqliteDataVersion(): number | null {
    if (!this.db || typeof this.db.pragma !== 'function') return null;
    try {
      const v = this.db.pragma('data_version', { simple: true });
      return typeof v === 'number' ? v : null;
    } catch {
      return null;
    }
  }

  private load(): void {
    if (this.db) {
      this.loadFromSqlite();
    } else {
      this.loadFromJson();
    }
    this.rebuildEmbeddingCache();
  }

  /**
   * Reload latest rows from the shared store so concurrent processes (e.g. the
   * Electron app and standalone memory-mcp-server) observe each other's writes
   * without clobbering. Uses SQLite's O(1) PRAGMA data_version check to skip
   * full table reloads and embedding re-normalization when no external writes
   * occurred.
   */
  private refreshFromDisk(): void {
    if (this.db) {
      try {
        const currentVer = this.readSqliteDataVersion();
        if (currentVer !== null && currentVer === this.lastSqliteDataVersion) {
          return;
        }
        const rows = this.db.prepare('SELECT * FROM thoughts').all() as Record<string, unknown>[];
        this.entries = rows.map((r) => this.rowToEntry(r));
        this.lastSqliteDataVersion = currentVer;
        this.rebuildEmbeddingCache();
      } catch (err: unknown) {
        log.warn('[MemoryStore] Failed to refresh from SQLite:', err);
      }
      return;
    }

    // JSON fallback: reload only when the file changed on disk since our last read/write.
    try {
      if (!existsSync(this.memoryFilePath)) return;
      const mtimeMs = statSync(this.memoryFilePath).mtimeMs;
      if (mtimeMs > this.lastJsonMtimeMs) {
        this.loadFromJson();
        this.rebuildEmbeddingCache();
      }
    } catch { /* ignore stat race */ }
  }

  private persistUpsert(entries: MemoryEntry[]): void {
    if (entries.length === 0) return;
    if (this.db) {
      this.upsertRowsSqlite(entries);
    } else {
      this.saveToJson();
    }
  }

  private persistDelete(ids: string[]): void {
    if (ids.length === 0) return;
    if (this.db) {
      this.deleteRowsSqlite(ids);
    } else {
      this.saveToJson();
    }
  }

  // ─── SQLite backend ──────────────────────────────────────────────────────────

  /** SQLite row shape for the `thoughts` table. */
  private rowToEntry(row: Record<string, unknown>): MemoryEntry {
    let embedding: Float32Array | undefined;
    const blob = row.embedding;
    if (blob && Buffer.isBuffer(blob) && blob.byteLength >= 4 && blob.byteLength % 4 === 0) {
      // Allocate a dedicated 4-byte-aligned ArrayBuffer (Buffer.from may slice an unaligned slab).
      const arr = new Float32Array(blob.byteLength / 4);
      new Uint8Array(arr.buffer).set(blob);
      embedding = arr;
    }
    return {
      id: row.id as string,
      type: row.type as MemoryType,
      content: row.content as string,
      createdAt: row.created_at as string,
      lastReferencedAt: row.last_referenced_at as string,
      referenceCount: (row.reference_count as number) ?? 0,
      sourceSessionId: (row.source_session_id as string | null) ?? undefined,
      pinned: (row.pinned as number) === 1,
      relevanceScore: (row.relevance_score as number) ?? 1.0,
      filePaths: row.file_paths ? (JSON.parse(row.file_paths as string) as string[]) : undefined,
      updatedAt: (row.updated_at as number) ?? Date.now(),
      importance: (row.importance as number) ?? 0.5,
      metadata: row.metadata ? (JSON.parse(row.metadata as string) as Record<string, unknown>) : undefined,
      embedding,
    };
  }

  private loadFromSqlite(): void {
    if (!this.db) return;
    try {
      this.migrateJsonIntoSqlite();
      const dataVersionBefore = this.readSqliteDataVersion();
      const rows = this.db.prepare('SELECT * FROM thoughts').all() as Record<string, unknown>[];
      this.entries = rows.map((r) => this.rowToEntry(r));
      this.lastSqliteDataVersion = dataVersionBefore;
    } catch (err: unknown) {
      log.warn('[MemoryStore] Failed to load from SQLite, falling back to JSON:', err);
      this.db = null;
      this.loadFromJson();
    }
  }

  /**
   * One-time idempotent import of an existing memory.json into the thoughts
   * table. Guarded by a `migrated_from_json` marker row so it never re-imports.
   * The JSON file is left in place as a backup.
   */
  private migrateJsonIntoSqlite(): void {
    if (!this.db) return;
    const marker = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('migrated_from_json');
    if (marker) return;
    let migrated = 0;
    try {
      if (existsSync(this.memoryFilePath)) {
        const raw = readFileSync(this.memoryFilePath, 'utf-8');
        const data = JSON.parse(raw) as { version: number; entries: Record<string, unknown>[] };
        if (data.version === CURRENT_VERSION || data.version === 1) {
          const upsert = this.db.prepare(this.upsertSql());
          const tx = this.db.transaction((entries: MemoryEntry[]) => {
            for (const e of entries) upsert.run(this.entryToRow(e));
          });
          tx(data.entries.map((e) => this.migrateEntry(e)));
          migrated = data.entries.length;
        }
      }
    } catch (err: unknown) {
      log.warn('[MemoryStore] memory.json import failed (continuing with empty SQLite store):', err);
    }
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .run('migrated_from_json', new Date().toISOString());
    if (migrated > 0) log.info(`[MemoryStore] Imported ${migrated} memories from memory.json into SQLite`);
  }

  private upsertSql(): string {
    return `
      INSERT INTO thoughts
        (id, type, content, created_at, last_referenced_at, reference_count,
         source_session_id, pinned, relevance_score, file_paths, updated_at,
         importance, metadata, embedding)
      VALUES
        (@id, @type, @content, @created_at, @last_referenced_at, @reference_count,
         @source_session_id, @pinned, @relevance_score, @file_paths, @updated_at,
         @importance, @metadata, @embedding)
      ON CONFLICT(id) DO UPDATE SET
        type=@type, content=@content, created_at=@created_at,
        last_referenced_at=@last_referenced_at, reference_count=@reference_count,
        source_session_id=@source_session_id, pinned=@pinned,
        relevance_score=@relevance_score, file_paths=@file_paths,
        updated_at=@updated_at, importance=@importance, metadata=@metadata,
        embedding=@embedding`;
  }

  private entryToRow(e: MemoryEntry): Record<string, unknown> {
    return {
      id: e.id,
      type: e.type,
      content: e.content,
      created_at: e.createdAt,
      last_referenced_at: e.lastReferencedAt,
      reference_count: e.referenceCount,
      source_session_id: e.sourceSessionId ?? null,
      pinned: e.pinned ? 1 : 0,
      relevance_score: e.relevanceScore,
      file_paths: e.filePaths ? JSON.stringify(e.filePaths) : null,
      updated_at: e.updatedAt,
      importance: e.importance,
      metadata: e.metadata ? JSON.stringify(e.metadata) : null,
      embedding: e.embedding ? Buffer.from(e.embedding.buffer, e.embedding.byteOffset, e.embedding.byteLength) : null,
    };
  }

  private upsertRowsSqlite(entries: MemoryEntry[]): void {
    const db = this.db;
    if (!db || entries.length === 0) return;
    try {
      const upsert = db.prepare(this.upsertSql());
      const tx = db.transaction((batch: MemoryEntry[]) => {
        for (const e of batch) upsert.run(this.entryToRow(e));
      });
      tx(entries);
    } catch (err: unknown) {
      log.error('[MemoryStore] Failed to upsert rows to SQLite:', err);
      this.lastSqliteDataVersion = null;
      this.refreshFromDisk();
    }
  }

  private deleteRowsSqlite(ids: string[]): void {
    const db = this.db;
    if (!db || ids.length === 0) return;
    try {
      const del = db.prepare('DELETE FROM thoughts WHERE id = ?');
      const tx = db.transaction((batch: string[]) => {
        for (const id of batch) del.run(id);
      });
      tx(ids);
    } catch (err: unknown) {
      log.error('[MemoryStore] Failed to delete rows from SQLite:', err);
      this.lastSqliteDataVersion = null;
      this.refreshFromDisk();
    }
  }

  // ─── JSON fallback backend ───────────────────────────────────────────────────

  private loadFromJson(): void {
    try {
      if (!existsSync(this.memoryFilePath)) {
        this.entries = [];
        this.lastJsonMtimeMs = 0;
        return;
      }

      const stat = statSync(this.memoryFilePath);
      const raw = readFileSync(this.memoryFilePath, 'utf-8');
      const data = JSON.parse(raw) as { version: number; entries: Record<string, unknown>[] };

      // Accept v1 and v2 data, migrate entries if needed
      if (data.version !== CURRENT_VERSION && data.version !== 1) {
        log.warn('[MemoryStore] Unknown version, starting fresh');
        this.entries = [];
        return;
      }

      this.entries = data.entries.map((e) => this.migrateEntry(e));
      this.lastJsonMtimeMs = stat.mtimeMs;

      // If we migrated from v1, persist the v2 format
      if (data.version === 1) {
        log.info('[MemoryStore] Migrated v1 memory data to v2');
        this.saveToJson();
      }
    } catch (err: unknown) {
      log.warn('[MemoryStore] Failed to load memory file:', err);
      this.entries = [];
    }
  }

  private saveToJson(): void {
    try {
      const dir = dirname(this.memoryFilePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      // Serialize entries, converting Float32Array embeddings to regular arrays
      // (Float32Array serializes to {} via JSON.stringify, destroying the data)
      const serializedEntries = this.entries.map(e => {
        if (e.embedding) {
          return { ...e, embedding: Array.from(e.embedding) };
        }
        return e;
      });

      const data: MemoryStoreData = {
        version: CURRENT_VERSION,
        entries: serializedEntries as MemoryEntry[],
      };

      // Atomic write via temp file + rename to prevent partial/corrupted JSON reads.
      const tmpPath = `${this.memoryFilePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      renameSync(tmpPath, this.memoryFilePath);
      try { this.lastJsonMtimeMs = statSync(this.memoryFilePath).mtimeMs; } catch { /* ignore */ }
    } catch (err: unknown) {
      log.error('[MemoryStore] Failed to save memory file:', err);
    }
  }

  // ─── A4: Dialectic User Modeling (HermesAgent-inspired Honcho-style profiling) ─

  /**
   * Learn a user preference from a correction or explicit statement.
   * Adjusts confidence based on pattern repetition across sessions.
   */
  async learnPreference(key: string, value: string, confidence: number = 0.5): Promise<MemoryEntry> {
    this.refreshFromDisk();
    const safeConf = (typeof confidence === 'number' && Number.isFinite(confidence))
      ? Math.max(0, Math.min(1, confidence))
      : 0.5;

    const existing = this.entries.find(e => e.type === 'user_preference' && e.content.startsWith(`${key}:`));
    if (existing) {
      existing.content = `${key}: ${value}`;
      existing.referenceCount++;
      existing.relevanceScore += safeConf * 0.2;
      existing.lastReferencedAt = new Date().toISOString();
      existing.updatedAt = Date.now();
      if (!existing.metadata) existing.metadata = {};
      const meta = existing.metadata as Record<string, unknown>;
      const prevConf = (typeof meta.confidence === 'number' && Number.isFinite(meta.confidence))
        ? meta.confidence
        : 0.5;
      meta.confidence = Math.min(1, prevConf + safeConf * 0.15);
      this.persistUpsert([existing]);
      log.info('[MemoryStore] Updated preference:', key);
      return existing;
    }

    const created = await this.add({
      type: 'user_preference',
      content: `${key}: ${value}`,
      importance: 5,
      relevanceScore: safeConf * 0.5,
      pinned: false,
      metadata: { confidence: safeConf, learnedFrom: 'dialectic_modeling' },
    });
    log.info('[MemoryStore] Learned new preference:', key);
    return created;
  }

  /** Build a user preference profile for injection into system prompts. */
  buildPreferenceProfile(): string {
    this.refreshFromDisk();
    const prefs = this.entries
      .filter(e => e.type === 'user_preference')
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, 10);

    if (prefs.length === 0) return '';

    const lines = prefs.map(e => {
      const [key, value] = e.content.split(': ', 2);
      const rawConf = (e.metadata as Record<string, unknown>)?.confidence;
      const conf = ((typeof rawConf === 'number' && Number.isFinite(rawConf)) ? rawConf : 0.5) * 100;
      return `  • ${key}: ${value} (${Math.round(conf)}% confidence)`;
    });

    return `[IMPORTANT] User preferences from past interactions:\n${lines.join('\n')}`;
  }

  /** Decay preferences that haven't been referenced in N days. */
  decayPreferences(maxAgeDays: number = 30): void {
    this.refreshFromDisk();
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const updated: MemoryEntry[] = [];
    for (const e of this.entries) {
      if (e.type === 'user_preference' && e.updatedAt < cutoff) {
        e.relevanceScore *= 0.85;
        if (!e.metadata) e.metadata = {};
        const meta = e.metadata as Record<string, unknown>;
        const prevConf = (typeof meta.confidence === 'number' && Number.isFinite(meta.confidence))
          ? meta.confidence
          : 0.5;
        meta.confidence = prevConf * 0.9;
        updated.push(e);
      }
    }
    if (updated.length > 0) {
      this.persistUpsert(updated);
    }
  }
}
