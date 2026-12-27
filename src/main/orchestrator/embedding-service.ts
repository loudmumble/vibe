import { fetchSavedOllama } from './providers/ollama-fetch';
import * as fs from 'fs';
import * as path from 'path';
import log from 'electron-log';
import {
  DEFAULT_LLAMACPP_URL,
  DEFAULT_OLLAMA_URL,
  llamaCppAuthHeaders,
  normalizeLlamaCppUrl,
  normalizeOllamaEndpoint,
} from './providers/types';

// ─── Interfaces ──────────────────────────────────────────────────────────────

export interface EmbeddingConfig {
  /** Provider to use: 'ollama' or 'llamacpp' (default: auto-detect) */
  provider?: 'ollama' | 'llamacpp';
  /** Base URL for the selected provider (default: OLLAMA_HOST env or localhost:11434) */
  baseUrl?: string;
  /** Legacy alias for baseUrl — kept for backward compatibility */
  ollamaUrl?: string;
  /** llama.cpp base URL (default: localhost:11435) */
  llamacppUrl?: string;
  /** API key for a llama.cpp server started with --api-key */
  llamacppApiKey?: string;
  /** Embedding model to use (default: nomic-embed-text) */
  model: string;
  /** Maximum number of files to index (default: 5000) */
  maxFiles: number;
  /** File extensions to include */
  extensions: string[];
  /** Max file size in bytes to embed (default: 100KB) */
  maxFileSize: number;
  /** Chunk size in chars for splitting large files (default: 1500) */
  chunkSize: number;
  /** Chunk overlap in chars (default: 200) */
  chunkOverlap: number;
}

export interface EmbeddingEntry {
  /** Relative file path */
  filePath: string;
  /** Chunk index within the file */
  chunkIndex: number;
  /** The text content of this chunk */
  content: string;
  /** The embedding vector */
  vector: Float32Array;
  /** File modification time (for staleness check) */
  mtime: number;
}

export interface SearchResult {
  filePath: string;
  chunkIndex: number;
  content: string;
  score: number;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: EmbeddingConfig = {
  provider: undefined, // auto-detect
  baseUrl: DEFAULT_OLLAMA_URL,
  llamacppUrl: DEFAULT_LLAMACPP_URL,
  model: 'nomic-embed-text',
  maxFiles: 5000,
  extensions: [
    '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.go',
    '.c', '.cpp', '.h', '.md', '.json', '.yaml', '.yml', '.toml',
  ],
  maxFileSize: 100 * 1024,
  chunkSize: 1500,
  chunkOverlap: 200,
};

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__']);

/** Maximum texts per single /api/embed request */
const EMBED_BATCH_SIZE = 64;

/** Timeout for the /api/tags lookups that pick a provider or an embedding model. */
const EMBED_LOOKUP_TIMEOUT_MS = 5000;

/** Timeout for individual and batch embedding HTTP requests so a hung server never stalls indexing. */
const EMBED_REQUEST_TIMEOUT_MS = 30_000;

/** How long a resolved embedding model (or the lack of one) is remembered. */
const EMBED_MODEL_CACHE_MS = 60_000;

/** How long auto-detected provider reachability is cached before re-probing. */
const PROVIDER_DETECT_CACHE_MS = 60_000;

// ─── Provider response types ─────────────────────────────────────────────────

interface EmbedResponse {
  embeddings: number[][];
}

interface LlamaCppEmbedResponse {
  embedding: number[];
  // Some versions return embeddings array
  embeddings?: number[][];
}

interface OllamaModel {
  name: string;
  /** Reported by current Ollama servers, e.g. ["embedding"] or ["completion", "tools"]. */
  capabilities?: string[];
}

interface OllamaTagsResponse {
  models: OllamaModel[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Cosine similarity between two vectors.
 * Returns dot(a,b) / (‖a‖ × ‖b‖), or 0 when either norm is zero.
 */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) return 0;
  return dot / denominator;
}

/**
 * Split text into overlapping chunks, snapping boundaries to newlines where possible.
 */
function chunkText(text: string, chunkSize: number, chunkOverlap: number): string[] {
  if (text.length <= chunkSize) {
    return [text];
  }

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);

    // Snap end to the nearest preceding newline to preserve line boundaries
    if (end < text.length) {
      const lastNewline = text.lastIndexOf('\n', end);
      if (lastNewline > start) {
        end = lastNewline + 1;
      }
    }

    chunks.push(text.slice(start, end));

    if (end >= text.length) break;

    // Advance with overlap
    let nextStart = end - chunkOverlap;
    if (nextStart <= start) {
      // Avoid infinite loop: force forward progress
      nextStart = end;
    } else {
      // Snap to the next line boundary after nextStart
      const nextNewline = text.indexOf('\n', nextStart);
      if (nextNewline !== -1 && nextNewline < end) {
        nextStart = nextNewline + 1;
      }
    }

    start = nextStart;
  }

  return chunks;
}

/**
 * Recursively discover files in a directory, respecting skip-dirs, extensions, and max count.
 */
function discoverFiles(dir: string, extensions: Set<string>, maxFiles: number): string[] {
  const files: string[] = [];

  function walk(currentDir: string): void {
    if (files.length >= maxFiles) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (_readErr: unknown) {
      log.debug(`[EmbeddingService] Skipping unreadable directory: ${currentDir}`);
      return;
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) return;

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extensions.has(ext)) {
          files.push(path.join(currentDir, entry.name));
        }
      }
    }
  }

  walk(dir);
  return files;
}

// ─── EmbeddingService ────────────────────────────────────────────────────────

export class EmbeddingService {
  private config: EmbeddingConfig;
  /** Outcome of the last embedding-model lookup: the model to use, or why there is none. */
  private resolvedModel: { baseUrl: string; model: string; error: string; at: number } | null = null;
  /** Cached auto-detected provider reachability to avoid probing /api/tags before every chunk. */
  private detectedProvider: { key: string; provider: 'ollama' | 'llamacpp' | null; at: number } | null = null;
  /** Model that produced the vectors currently in `entries` (vectors from different models are not comparable). */
  private indexModel: string | null = null;
  private entries: EmbeddingEntry[];
  /** Relative paths of files whose last index pass had one or more failed chunk embeddings. */
  private incompleteFiles = new Set<string>();
  private indexing: boolean;
  private indexedAt: number | null;

  constructor(config?: Partial<EmbeddingConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    // An endpoint the caller passed — under either name — must win over the
    // built-in default. Spreading alone left DEFAULT_CONFIG.baseUrl in place
    // whenever only the legacy `ollamaUrl` was given, so embeddings always went
    // to localhost regardless of the configured server.
    const explicitUrl = normalizeOllamaEndpoint(config?.baseUrl) ?? normalizeOllamaEndpoint(config?.ollamaUrl);
    this.config.baseUrl = explicitUrl ?? DEFAULT_OLLAMA_URL;
    this.config.ollamaUrl = this.config.baseUrl;
    this.entries = [];
    this.indexing = false;
    this.indexedAt = null;
  }

  /**
   * Index a project directory (recursive). Returns number of chunks indexed.
   * Supports incremental re-indexing: unchanged files (same mtime) are kept.
   */
  async indexDirectory(dir: string): Promise<number> {
    if (this.indexing) {
      log.warn('[EmbeddingService] Indexing already in progress, skipping');
      return this.entries.length;
    }

    this.indexing = true;
    log.info(`[EmbeddingService] Starting indexing of ${dir}`);

    try {
      const extensionSet = new Set(this.config.extensions.map((e) => e.toLowerCase()));
      const filePaths = discoverFiles(dir, extensionSet, this.config.maxFiles);
      log.info(`[EmbeddingService] Discovered ${filePaths.length} files`);

      // Build lookup of existing entries by file path for incremental indexing
      const existingByFile = new Map<string, { mtime: number; chunks: EmbeddingEntry[] }>();
      for (const entry of this.entries) {
        const bucket = existingByFile.get(entry.filePath);
        if (bucket) {
          bucket.chunks.push(entry);
        } else {
          existingByFile.set(entry.filePath, { mtime: entry.mtime, chunks: [entry] });
        }
      }

      const keptEntries: EmbeddingEntry[] = [];
      const pendingTexts: string[] = [];
      const pendingMeta: Array<{ filePath: string; chunkIndex: number; content: string; mtime: number }> = [];

      for (let fileIdx = 0; fileIdx < filePaths.length; fileIdx++) {
        // Yield periodically so large repo scans never starve Electron IPC / UI events
        if (fileIdx > 0 && fileIdx % 25 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }

        const absPath = filePaths[fileIdx];
        const relPath = path.relative(dir, absPath);

        let stat: fs.Stats;
        try {
          stat = fs.statSync(absPath);
        } catch (_statErr: unknown) {
          log.debug(`[EmbeddingService] Cannot stat file, skipping: ${absPath}`);
          continue;
        }

        if (stat.size > this.config.maxFileSize) continue;
        if (stat.size === 0) continue;

        const mtime = stat.mtimeMs;

        // Incremental: reuse entries if mtime is unchanged and all chunks were indexed
        const existing = existingByFile.get(relPath);
        if (existing && existing.mtime === mtime && !this.incompleteFiles.has(relPath)) {
          keptEntries.push(...existing.chunks);
          continue;
        }

        let content: string;
        try {
          content = fs.readFileSync(absPath, 'utf-8');
        } catch (_readErr: unknown) {
          log.debug(`[EmbeddingService] Cannot read file, skipping: ${absPath}`);
          continue;
        }

        if (!content.trim()) continue;

        const chunks = chunkText(content, this.config.chunkSize, this.config.chunkOverlap);
        for (let i = 0; i < chunks.length; i++) {
          pendingTexts.push(chunks[i]);
          pendingMeta.push({ filePath: relPath, chunkIndex: i, content: chunks[i], mtime });
        }
      }

      // Batch-embed all new/changed chunks with index-preserving nulls on partial failure
      const newEntries: EmbeddingEntry[] = [...keptEntries];
      const nextIncomplete = new Set<string>();

      if (pendingTexts.length > 0) {
        log.info(`[EmbeddingService] Embedding ${pendingTexts.length} new chunks (${keptEntries.length} kept)`);
        const alignedVectors = await this.embedBatchAligned(pendingTexts);

        for (let i = 0; i < pendingMeta.length; i++) {
          const vector = alignedVectors[i];
          if (!vector) {
            nextIncomplete.add(pendingMeta[i].filePath);
            continue;
          }
          newEntries.push({
            filePath: pendingMeta[i].filePath,
            chunkIndex: pendingMeta[i].chunkIndex,
            content: pendingMeta[i].content,
            vector,
            mtime: pendingMeta[i].mtime,
          });
        }
      }

      this.entries = newEntries;
      this.incompleteFiles = nextIncomplete;
      this.indexedAt = Date.now();

      const uniqueFiles = new Set(newEntries.map((e) => e.filePath));
      log.info(
        `[EmbeddingService] Indexing complete: ${newEntries.length} chunks across ${uniqueFiles.size} files`,
      );

      return newEntries.length;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmbeddingService] Indexing failed: ${msg}`);
      return this.entries.length;
    } finally {
      this.indexing = false;
    }
  }

  /**
   * Search for semantically similar content. Returns top-k results sorted by score descending.
   */
  async search(query: string, topK: number = 5): Promise<SearchResult[]> {
    if (this.entries.length === 0) {
      log.warn('[EmbeddingService] Index is empty, returning no results');
      return [];
    }

    let queryVector: Float32Array;
    try {
      queryVector = await this.embed(query);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmbeddingService] Failed to embed query: ${msg}`);
      return [];
    }

    // Score every entry via cosine similarity
    const scored: Array<{ index: number; score: number }> = [];
    for (let i = 0; i < this.entries.length; i++) {
      scored.push({ index: i, score: cosineSimilarity(queryVector, this.entries[i].vector) });
    }

    // Sort descending by score, take top-k
    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, topK).map(({ index, score }) => ({
      filePath: this.entries[index].filePath,
      chunkIndex: this.entries[index].chunkIndex,
      content: this.entries[index].content,
      score,
    }));
  }

  /**
   * Resolve the base URL for the configured provider.
   * Handles legacy ollamaUrl alias and auto-detection.
   */
  private resolveProviderUrl(): string {
    if (this.config.provider === 'llamacpp') {
      return this.llamacppBaseUrl();
    }
    return this.ollamaBaseUrl();
  }

  /** The llama.cpp server address, whatever form it was configured in. */
  private llamacppBaseUrl(): string {
    return normalizeLlamaCppUrl(this.config.llamacppUrl) ?? DEFAULT_LLAMACPP_URL;
  }

  /** Headers for a llama.cpp request — carries the API key when one is configured. */
  private llamacppHeaders(extra?: Record<string, string>): Record<string, string> {
    return llamaCppAuthHeaders(this.config.llamacppApiKey, extra);
  }

  /** Follow a change of llama.cpp server or key made in settings. */
  setLlamaCppServer(url: string | null | undefined, apiKey: string | null | undefined): void {
    this.config.llamacppUrl = normalizeLlamaCppUrl(url) ?? DEFAULT_LLAMACPP_URL;
    this.config.llamacppApiKey = (apiKey ?? '').trim();
    this.detectedProvider = null;
  }

  /** The Ollama endpoint — normalised in the constructor and in setOllamaUrl(). */
  private ollamaBaseUrl(): string {
    return this.config.baseUrl || DEFAULT_OLLAMA_URL;
  }

  /**
   * Point the service at a different Ollama server (called when the user changes
   * the endpoint in settings). The index is kept; only where new embeddings are
   * requested changes.
   */
  setOllamaUrl(url: string | null | undefined): void {
    const next = normalizeOllamaEndpoint(url) ?? DEFAULT_OLLAMA_URL;
    if (next === this.config.baseUrl) return;
    this.config.baseUrl = next;
    this.config.ollamaUrl = next;
    this.resolvedModel = null;
    this.detectedProvider = null;
    log.info('[EmbeddingService] Ollama endpoint changed to ' + next);
  }

  /** Record the model in use; vectors from a different model make the current index unusable. */
  private rememberEmbedModel(baseUrl: string, model: string): string {
    this.resolvedModel = { baseUrl, model, error: '', at: Date.now() };
    if (this.indexModel && this.indexModel !== model && this.entries.length > 0) {
      log.warn('[EmbeddingService] Embedding model changed from "' + this.indexModel + '" to "' + model +
        '" — discarding the existing index (' + this.entries.length + ' chunks); re-index to rebuild it');
      this.entries = [];
      this.indexedAt = null;
    }
    this.indexModel = model;
    return model;
  }

  /**
   * Pick the model to send to /api/embed. The configured model is used when the
   * server has it. When it does not, fall back to any installed model the server
   * itself reports as embedding-capable, so a server that carries a different
   * embedding model still works. Throws a message naming the server when there
   * is nothing usable — far clearer than a 404 per chunk.
   */
  private async resolveOllamaEmbedModel(): Promise<string> {
    const baseUrl = this.ollamaBaseUrl();
    const cached = this.resolvedModel;
    if (cached && cached.baseUrl === baseUrl && Date.now() - cached.at < EMBED_MODEL_CACHE_MS) {
      if (cached.model) return cached.model;
      throw new Error(cached.error);
    }

    let tags: OllamaTagsResponse;
    try {
      const res = await fetchSavedOllama(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(EMBED_LOOKUP_TIMEOUT_MS) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      tags = (await res.json()) as OllamaTagsResponse;
    } catch (tagsErr: unknown) {
      // Could not list models — do not cache; let the embed call itself report the failure.
      log.warn('[EmbeddingService] Could not list models on ' + baseUrl + ': ' + (tagsErr instanceof Error ? tagsErr.message : String(tagsErr)));
      return this.config.model;
    }

    const models = tags.models ?? [];
    const wanted = this.config.model.toLowerCase();
    const exact = models.find((m) => m.name.toLowerCase() === wanted || m.name.toLowerCase().startsWith(wanted + ':'));
    if (exact) {
      return this.rememberEmbedModel(baseUrl, exact.name);
    }

    const capable = models.find((m) => Array.isArray(m.capabilities) && m.capabilities.includes('embedding'));
    if (capable) {
      log.info('[EmbeddingService] "' + this.config.model + '" is not installed on ' + baseUrl + ' — using embedding model "' + capable.name + '" instead');
      return this.rememberEmbedModel(baseUrl, capable.name);
    }

    const error = 'No embedding model on ' + baseUrl + ': "' + this.config.model +
      '" is not installed and the server reports no other embedding-capable model. ' +
      'Install one on that server (ollama pull ' + this.config.model + ') to enable semantic search.';
    this.resolvedModel = { baseUrl, model: '', error, at: Date.now() };
    throw new Error(error);
  }

  /**
   * Detect which provider is available by trying to reach each.
   * Returns 'ollama', 'llamacpp', or null if neither is reachable.
   */
  private async detectProvider(): Promise<'ollama' | 'llamacpp' | null> {
    // If explicitly configured, skip detection
    if (this.config.provider) return this.config.provider;

    const ollamaUrl = this.ollamaBaseUrl();
    const llamacppUrl = this.llamacppBaseUrl();
    const cacheKey = `${ollamaUrl}|${llamacppUrl}`;
    const cached = this.detectedProvider;
    if (cached && cached.key === cacheKey && Date.now() - cached.at < PROVIDER_DETECT_CACHE_MS) {
      return cached.provider;
    }

    // Try Ollama first (most common default)
    try {
      const res = await fetchSavedOllama(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(EMBED_LOOKUP_TIMEOUT_MS) });
      if (res.ok) {
        this.detectedProvider = { key: cacheKey, provider: 'ollama', at: Date.now() };
        return 'ollama';
      }
    } catch { /* not available */ }

    // Try llama.cpp
    // /health exists on every llama-server (/slots is off unless started with --slots).
    try {
      const res = await fetch(`${llamacppUrl}/health`, {
        headers: this.llamacppHeaders(),
        signal: AbortSignal.timeout(EMBED_LOOKUP_TIMEOUT_MS),
      });
      if (res.ok) {
        this.detectedProvider = { key: cacheKey, provider: 'llamacpp', at: Date.now() };
        return 'llamacpp';
      }
    } catch (llamaErr: unknown) {
      log.debug('[EmbeddingService] llama.cpp not reachable: ' + (llamaErr instanceof Error ? llamaErr.message : String(llamaErr)));
    }

    this.detectedProvider = { key: cacheKey, provider: null, at: Date.now() };
    return null;
  }

  /**
   * Get embedding for a single text. Tries configured provider, falls back to the other.
   */
  async embed(text: string): Promise<Float32Array> {
    const provider = await this.detectProvider();

    if (provider === 'llamacpp') {
      // Always the llama.cpp address here: resolveProviderUrl() answers with the
      // Ollama one when llama.cpp was auto-detected rather than configured.
      const url = `${this.llamacppBaseUrl()}/embedding`;
      const response = await fetch(url, {
        method: 'POST',
        headers: this.llamacppHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ content: text }),
        signal: AbortSignal.timeout(EMBED_REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errBody = await response.text();
        // Fall back to Ollama if llama.cpp fails
        log.warn(`[EmbeddingService] llama.cpp /embedding failed (${response.status}): ${errBody}. Trying Ollama fallback.`);
        return this.embedOllama(text);
      }

      // llama.cpp has returned three shapes over time: { embedding: [...] },
      // { embeddings: [[...]] }, and (current) [{ index, embedding: [[...]] }].
      const body = (await response.json()) as LlamaCppEmbedResponse | Array<{ embedding?: number[] | number[][] }>;
      let vec: number[] | undefined;
      if (Array.isArray(body)) {
        const first = body[0]?.embedding;
        vec = Array.isArray(first?.[0]) ? (first as number[][])[0] : (first as number[] | undefined);
      } else {
        vec = body.embedding || (body.embeddings && body.embeddings[0]);
      }
      if (!vec || vec.length === 0) {
        throw new Error('llama.cpp /embedding returned no embedding data');
      }
      return new Float32Array(vec);
    }

    // Default: Ollama
    return this.embedOllama(text);
  }

  /**
   * Embed via Ollama /api/embed endpoint.
   */
  private async embedOllama(text: string): Promise<Float32Array> {
    const url = `${this.ollamaBaseUrl()}/api/embed`;
    const model = await this.resolveOllamaEmbedModel();

    const response = await fetchSavedOllama(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text }),
      signal: AbortSignal.timeout(EMBED_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`Ollama /api/embed failed (${response.status}): ${errBody}`);
    }

    const data = (await response.json()) as EmbedResponse;
    if (!data.embeddings || data.embeddings.length === 0) {
      throw new Error('Ollama /api/embed returned no embeddings');
    }

    return new Float32Array(data.embeddings[0]);
  }

  /**
   * Index-preserving batch embedding: returns an array of the exact same length as `texts`,
   * placing `null` at any index whose chunk failed to embed so callers never misalign
   * vectors with chunk metadata.
   */
  async embedBatchAligned(texts: string[]): Promise<Array<Float32Array | null>> {
    if (texts.length === 0) return [];

    const results: Array<Float32Array | null> = [];
    const provider = await this.detectProvider();

    for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
      const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE);

      if (provider === 'llamacpp') {
        // llama.cpp doesn't support batch embeddings natively — embed one-by-one
        for (const text of batch) {
          try {
            const vec = await this.embed(text);
            results.push(vec);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`[EmbeddingService] Failed to embed chunk via llama.cpp: ${msg}`);
            results.push(null);
          }
        }
      } else {
        // Ollama supports batch /api/embed
        try {
          const url = `${this.ollamaBaseUrl()}/api/embed`;
          const model = await this.resolveOllamaEmbedModel();

          const response = await fetchSavedOllama(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, input: batch }),
            signal: AbortSignal.timeout(EMBED_REQUEST_TIMEOUT_MS),
          });

          if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`Ollama /api/embed batch failed (${response.status}): ${errBody}`);
          }

          const data = (await response.json()) as EmbedResponse;
          if (!data.embeddings || data.embeddings.length !== batch.length) {
            throw new Error(
              `Expected ${batch.length} embeddings, got ${data.embeddings?.length ?? 0}`,
            );
          }

          for (const embedding of data.embeddings) {
            results.push(new Float32Array(embedding));
          }
        } catch (batchErr: unknown) {
          const batchMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
          log.warn(
            `[EmbeddingService] Batch embed failed at offset ${offset}, falling back to individual: ${batchMsg}`,
          );

          // Fall back to embedding one-by-one for this failed batch without shifting indices
          for (const text of batch) {
            try {
              const vec = await this.embed(text);
              results.push(vec);
            } catch (singleErr: unknown) {
              const singleMsg = singleErr instanceof Error ? singleErr.message : String(singleErr);
              log.warn(`[EmbeddingService] Failed to embed chunk via fallback: ${singleMsg}`);
              results.push(null);
            }
          }
        }
      }

      if (offset + EMBED_BATCH_SIZE < texts.length) {
        log.info(
          `[EmbeddingService] Embedded ${Math.min(offset + EMBED_BATCH_SIZE, texts.length)}/${texts.length} chunks`,
        );
      }
    }

    return results;
  }

  /**
   * Batch embed multiple texts. Splits into sub-batches of EMBED_BATCH_SIZE to avoid timeouts.
   * Falls back to individual embedding if a batch request fails.
   * Uses the detected provider (Ollama or llama.cpp).
   */
  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const aligned = await this.embedBatchAligned(texts);
    return aligned.filter((v): v is Float32Array => v !== null);
  }

  /**
   * Check if the embedding model is available on the configured provider.
   * Tries Ollama /api/tags and llama.cpp /health.
   */
  async isModelAvailable(): Promise<boolean> {
    const provider = await this.detectProvider();

    if (provider === 'llamacpp') {
      // A llama-server serves the one model it was started with, so "available"
      // means the server is up and has finished loading it.
      try {
        const response = await fetch(`${this.llamacppBaseUrl()}/health`, {
          headers: this.llamacppHeaders(),
          signal: AbortSignal.timeout(EMBED_LOOKUP_TIMEOUT_MS),
        });
        return response.ok;
      } catch (_connErr: unknown) {
        log.warn('[EmbeddingService] Cannot reach llama.cpp to check model availability');
        return false;
      }
    }

    // Default: Ollama
    try {
      await this.resolveOllamaEmbedModel();
      return this.resolvedModel !== null && this.resolvedModel.model.length > 0;
    } catch (availErr: unknown) {
      log.warn('[EmbeddingService] No usable embedding model: ' + (availErr instanceof Error ? availErr.message : String(availErr)));
      return false;
    }
  }

  /**
   * Get index statistics.
   */
  getStats(): { totalChunks: number; totalFiles: number; indexedAt: number | null } {
    const uniqueFiles = new Set(this.entries.map((e) => e.filePath));
    return {
      totalChunks: this.entries.length,
      totalFiles: uniqueFiles.size,
      indexedAt: this.indexedAt,
    };
  }

  /**
   * Clear the entire index.
   */
  clear(): void {
    this.entries = [];
    this.incompleteFiles.clear();
    this.indexedAt = null;
    log.info('[EmbeddingService] Index cleared');
  }
}

// ─── Singleton management ────────────────────────────────────────────────────

let instance: EmbeddingService | null = null;

/**
 * Initialize the global EmbeddingService singleton. Replaces any existing instance.
 */
export function initEmbeddingService(config?: Partial<EmbeddingConfig>): EmbeddingService {
  instance = new EmbeddingService(config);
  log.info('[EmbeddingService] Singleton initialized');
  return instance;
}

/**
 * Get the global EmbeddingService singleton, or null if not yet initialized.
 */
export function getEmbeddingService(): EmbeddingService | null {
  return instance;
}
