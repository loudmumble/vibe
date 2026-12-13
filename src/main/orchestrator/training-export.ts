/**
 * Synthetic Fine-Tuning Data Pipeline for Vibe.
 *
 * Records successful agent sessions and converts them into
 * instruction-tuning pairs in JSONL format for model fine-tuning.
 *
 * Output: {outputDir}/{training-YYYY-MM-DD}.jsonl
 * Format: One TrainingPair JSON object per line.
 */

import { createHash } from 'crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from 'fs';
import { basename, dirname, extname, join, relative, resolve } from 'path';
import log from 'electron-log';
import { redactSecrets } from './secret-redactor';
import { readAnchoredRegularFile, validatePinnedContextDir } from './pinned-context';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface TrainingPair {
  instruction: string;
  input: string;
  output: string;
  metadata: {
    sessionId: string;
    agentId: string;
    model: string;
    timestamp: number;
    tools_used: string[];
    success: boolean;
  };
}

export interface CorpusDocumentRow {
  kind: 'corpus_document';
  source_dir: string;
  relative_path: string;
  language: string;
  bytes: number;
  sha256: string;
  content: string;
  exported_at: string;
}

const CORPUS_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', '.venv', '__pycache__',
  '.next', 'coverage', '.cache', 'release', 'out',
]);
const CORPUS_SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'poetry.lock',
]);
const CORPUS_EXT_LANG: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript',
  '.mjs': 'javascript', '.cjs': 'javascript', '.py': 'python', '.rs': 'rust',
  '.go': 'go', '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.java': 'java',
  '.md': 'markdown', '.txt': 'text', '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml',
  '.toml': 'toml', '.sh': 'bash', '.sql': 'sql', '.html': 'html', '.css': 'css',
};
const MAX_CORPUS_FILE_BYTES = 256 * 1024;
const MAX_CORPUS_FILES = 500;

interface SessionMessage {
  role: string;
  content: string;
  toolCalls?: Array<{
    id: string;
    function: {
      name: string;
      arguments: Record<string, unknown>;
    };
  }>;
  toolName?: string;
}

// ─── Training Exporter ───────────────────────────────────────────────────────

export class TrainingExporter {
  private readonly outputDir: string;

  constructor(outputDir: string = join(process.cwd(), '.vibe', 'training')) {
    this.outputDir = outputDir;
  }

  /**
   * Convert a session's messages into training pairs.
   *
   * Walks through messages, pairing each user message with the next
   * assistant response. Tool call context between them becomes the
   * "input" field.
   *
   * - instruction = user message content
   * - input = any tool results between user and assistant
   * - output = assistant response content
   */
  extractPairs(
    messages: SessionMessage[],
    sessionId: string,
    agentId: string,
    model: string,
  ): TrainingPair[] {
    const pairs: TrainingPair[] = [];
    let i = 0;

    while (i < messages.length) {
      // Find next user message
      if (messages[i].role !== 'user') {
        i++;
        continue;
      }

      const userMessage = messages[i];
      i++;

      // Collect tool context between user and the responding assistant message
      const toolContext: string[] = [];
      const toolsUsed: string[] = [];

      while (i < messages.length && messages[i].role !== 'assistant') {
        const msg = messages[i];

        // Collect tool results
        if (msg.role === 'tool' && msg.toolName) {
          if (!toolsUsed.includes(msg.toolName)) {
            toolsUsed.push(msg.toolName);
          }
          toolContext.push(`[Tool: ${msg.toolName}] ${msg.content}`);
        }

        // Collect tool call names from intermediate assistant messages
        // (e.g. assistant messages that only contain tool calls, not the final response)
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            if (!toolsUsed.includes(tc.function.name)) {
              toolsUsed.push(tc.function.name);
            }
          }
        }

        i++;
      }

      // Pair with the next assistant response
      if (i < messages.length && messages[i].role === 'assistant') {
        const assistantMessage = messages[i];

        // Also collect tool names from the responding assistant message
        if (assistantMessage.toolCalls) {
          for (const tc of assistantMessage.toolCalls) {
            if (!toolsUsed.includes(tc.function.name)) {
              toolsUsed.push(tc.function.name);
            }
          }
        }

        pairs.push({
          instruction: redactSecrets(userMessage.content ?? '', { force: true }),
          input: redactSecrets(toolContext.join('\n'), { force: true }),
          output: redactSecrets(assistantMessage.content ?? '', { force: true }),
          metadata: {
            sessionId,
            agentId,
            model,
            timestamp: Date.now(),
            tools_used: toolsUsed,
            success: true,
          },
        });

        i++;
      }
    }

    log.info(
      `[TrainingExporter] Extracted ${pairs.length} training pairs from session ${sessionId}`,
    );
    return pairs;
  }

  /**
   * Append training pairs to a JSONL file.
   *
   * Each pair is written as a single JSON line. Default filename uses
   * the current date: training-YYYY-MM-DD.jsonl
   */
  async appendToFile(
    pairs: TrainingPair[],
    filename?: string,
    explicitOutputPath?: string,
  ): Promise<{ path: string; rowCount: number }> {
    let filePath: string;
    if (explicitOutputPath) {
      filePath = resolve(explicitOutputPath);
      this.assertSafeWriteTarget(filePath);
    } else {
      this.ensureDirectory();
      const effectiveFilename =
        filename ?? `training-${this.formatDate(new Date())}.jsonl`;
      filePath = join(this.outputDir, effectiveFilename);
      this.assertSafeWriteTarget(filePath);
    }

    if (pairs.length > 0) {
      const lines = pairs.map((pair) => JSON.stringify(pair)).join('\n');
      this.writeThroughSafeFd(filePath, lines + '\n', 'append');
    }

    log.info(
      `[TrainingExporter] Appended ${pairs.length} pairs to ${filePath}`,
    );
    return { path: filePath, rowCount: pairs.length };
  }

  /**
   * Export all pairs for a session to JSONL.
   * Convenience method that extracts pairs then appends to file.
   */
  async exportSession(
    messages: SessionMessage[],
    sessionId: string,
    agentId: string,
    model: string,
    explicitOutputPath?: string,
  ): Promise<{ path: string; rowCount: number }> {
    const pairs = this.extractPairs(messages, sessionId, agentId, model);
    return this.appendToFile(pairs, undefined, explicitOutputPath);
  }

  /**
   * Export one or more validated local directories into a clean, secret-redacted
   * JSONL corpus file ready for external dataset synthesis / fine-tuning pipelines.
   *
   * Enforces sensitive-directory blocking, symlink-escape containment, binary/size
   * filtering, and forced secret redaction on every emitted document row.
   */
  async exportDirectoryCorpus(
    directories: string[],
    explicitOutputPath?: string,
  ): Promise<{
    success: boolean;
    path?: string;
    rowCount: number;
    skippedCount: number;
    error?: string;
  }> {
    if (!Array.isArray(directories) || directories.length === 0) {
      return { success: false, rowCount: 0, skippedCount: 0, error: 'At least one directory is required' };
    }

    const validatedRoots: string[] = [];
    for (const rawDir of directories) {
      const check = validatePinnedContextDir(rawDir);
      if (!check.valid) {
        return { success: false, rowCount: 0, skippedCount: 0, error: check.error };
      }
      if (!validatedRoots.includes(check.canonicalPath)) {
        validatedRoots.push(check.canonicalPath);
      }
    }

    const filePath = explicitOutputPath
      ? resolve(explicitOutputPath)
      : join(this.outputDir, `corpus-${this.formatDate(new Date())}.jsonl`);
    try {
      if (!explicitOutputPath) this.ensureDirectory();
      this.assertSafeWriteTarget(filePath);
    } catch (err: unknown) {
      return {
        success: false,
        rowCount: 0,
        skippedCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const rows: CorpusDocumentRow[] = [];
    let skippedCount = 0;
    const exportedAt = new Date().toISOString();

    const walk = (rootDir: string, currentDir: string): void => {
      if (rows.length >= MAX_CORPUS_FILES) return;
      let dirents;
      try {
        dirents = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        skippedCount++;
        return;
      }

      for (const entry of dirents) {
        if (rows.length >= MAX_CORPUS_FILES) return;
        if (entry.name.startsWith('.')) {
          skippedCount++;
          continue;
        }
        const fullPath = join(currentDir, entry.name);
        let realFull: string;
        try {
          realFull = realpathSync(fullPath);
        } catch {
          skippedCount++;
          continue;
        }

        // Reject symlink escapes pointing outside the validated root directory
        const rel = relative(rootDir, realFull);
        if (rel.startsWith('..') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
          skippedCount++;
          continue;
        }

        // Evaluate canonical target basename & directory segments against exclusions so
        // symlink aliases cannot bypass CORPUS_SKIP_FILES / CORPUS_SKIP_DIRS / dotfiles.
        const relSegments = rel.split(/[\\/]/).filter(Boolean);
        const canonicalBase = basename(realFull);
        const dirSegments = entry.isDirectory() ? relSegments : relSegments.slice(0, -1);
        if (dirSegments.some((seg) => seg.startsWith('.') || CORPUS_SKIP_DIRS.has(seg))) {
          skippedCount++;
          continue;
        }

        if (entry.isDirectory()) {
          walk(rootDir, realFull);
          continue;
        }

        if (canonicalBase.startsWith('.') || CORPUS_SKIP_FILES.has(canonicalBase) || CORPUS_SKIP_FILES.has(entry.name)) {
          skippedCount++;
          continue;
        }

        const ext = extname(canonicalBase).toLowerCase() || extname(entry.name).toLowerCase();
        const language = CORPUS_EXT_LANG[ext];
        if (!language) {
          skippedCount++;
          continue;
        }

        let buf: Buffer | null;
        try {
          buf = readAnchoredRegularFile(rootDir, realFull, MAX_CORPUS_FILE_BYTES);
        } catch {
          skippedCount++;
          continue;
        }
        if (!buf || buf.length === 0) {
          skippedCount++;
          continue;
        }
        // Skip binary files containing NUL bytes
        if (buf.includes(0)) {
          skippedCount++;
          continue;
        }

        const redactedContent = redactSecrets(buf.toString('utf-8'), { force: true });
        rows.push({
          kind: 'corpus_document',
          source_dir: rootDir,
          relative_path: rel.replace(/\\/g, '/'),
          language,
          bytes: Buffer.byteLength(redactedContent, 'utf-8'),
          sha256: createHash('sha256').update(redactedContent).digest('hex'),
          content: redactedContent,
          exported_at: exportedAt,
        });
      }
    };

    for (const rootDir of validatedRoots) {
      walk(rootDir, rootDir);
    }

    if (rows.length === 0) {
      return {
        success: false,
        rowCount: 0,
        skippedCount,
        error: 'No eligible text files found in the selected directories (destination file was not modified)',
      };
    }

    const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    try {
      this.writeThroughSafeFd(filePath, payload, 'truncate');
    } catch (err: unknown) {
      return {
        success: false,
        rowCount: 0,
        skippedCount,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    log.info(
      `[TrainingExporter] Exported ${rows.length} corpus documents (${skippedCount} skipped) to ${filePath}`,
    );
    return { success: true, path: filePath, rowCount: rows.length, skippedCount };
  }

  /**
   * Get stats on exported training data.
   * Reads the output directory, counts .jsonl files, sums line counts and sizes.
   */
  async getStats(): Promise<{
    totalFiles: number;
    totalRows: number;
    totalSizeBytes: number;
  }> {
    if (!existsSync(this.outputDir)) {
      return { totalFiles: 0, totalRows: 0, totalSizeBytes: 0 };
    }

    const files = readdirSync(this.outputDir).filter((f) =>
      f.endsWith('.jsonl'),
    );
    let totalRows = 0;
    let totalSizeBytes = 0;

    for (const file of files) {
      const filePath = join(this.outputDir, file);
      const stat = statSync(filePath);
      totalSizeBytes += stat.size;

      const content = readFileSync(filePath, 'utf-8');
      const lines = content.split('\n').filter((line) => line.trim().length > 0);
      totalRows += lines.length;
    }

    return {
      totalFiles: files.length,
      totalRows,
      totalSizeBytes,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Private Helpers
  // ═══════════════════════════════════════════════════════════════════════════

  private resolveAnchoredDestination(filePath: string): string {
    const parent = dirname(filePath);
    const leaf = basename(filePath);
    if (!leaf || leaf === '.' || leaf === '..') {
      throw new Error(`Invalid export destination path: ${filePath}`);
    }
    const realParent = realpathSync(parent);
    const parentStat = statSync(realParent);
    if (!parentStat.isDirectory()) {
      throw new Error(`Export destination parent is not a directory: ${parent}`);
    }
    return join(realParent, leaf);
  }

  private assertSafeWriteTarget(filePath: string): void {
    const anchored = this.resolveAnchoredDestination(filePath);
    try {
      const lst = lstatSync(anchored);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Refused to write JSONL export to symlink or non-regular file: ${filePath}`);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  private writeThroughSafeFd(filePath: string, payload: string, mode: 'truncate' | 'append'): void {
    const anchored = this.resolveAnchoredDestination(filePath);
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (mode === 'append' ? fsConstants.O_APPEND : 0);

    const fd = openSync(anchored, flags, 0o600);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        throw new Error(`Refused to write JSONL export to non-regular file: ${filePath}`);
      }
      const buf = Buffer.from(payload, 'utf-8');
      if (mode === 'truncate') {
        ftruncateSync(fd, 0);
        let written = 0;
        while (written < buf.length) {
          written += writeSync(fd, buf, written, buf.length - written, written);
        }
      } else {
        let written = 0;
        while (written < buf.length) {
          written += writeSync(fd, buf, written, buf.length - written);
        }
      }
    } finally {
      closeSync(fd);
    }
  }

  private ensureDirectory(): void {
    if (!existsSync(this.outputDir)) {
      mkdirSync(this.outputDir, { recursive: true, mode: 0o700 });
    }
  }

  private formatDate(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
