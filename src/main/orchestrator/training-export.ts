/**
 * Synthetic Fine-Tuning Data Pipeline for Vibe.
 *
 * Records successful agent sessions and converts them into
 * instruction-tuning pairs in JSONL format for model fine-tuning.
 *
 * Output: {outputDir}/{training-YYYY-MM-DD}.jsonl
 * Format: One TrainingPair JSON object per line.
 */

import { existsSync, mkdirSync, appendFileSync, readdirSync, statSync, readFileSync } from 'fs';
import { join } from 'path';
import log from 'electron-log';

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
    this.ensureDirectory();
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
          instruction: userMessage.content,
          input: toolContext.join('\n'),
          output: assistantMessage.content,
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
  ): Promise<{ path: string; rowCount: number }> {
    this.ensureDirectory();

    const effectiveFilename =
      filename ?? `training-${this.formatDate(new Date())}.jsonl`;
    const filePath = join(this.outputDir, effectiveFilename);

    if (pairs.length > 0) {
      const lines = pairs.map((pair) => JSON.stringify(pair)).join('\n');
      appendFileSync(filePath, lines + '\n', 'utf-8');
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
  ): Promise<{ path: string; rowCount: number }> {
    const pairs = this.extractPairs(messages, sessionId, agentId, model);
    return this.appendToFile(pairs);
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

  private ensureDirectory(): void {
    if (!existsSync(this.outputDir)) {
      mkdirSync(this.outputDir, { recursive: true });
    }
  }

  private formatDate(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
