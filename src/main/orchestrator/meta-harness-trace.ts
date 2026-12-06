// Meta-Harness Trace Collector
// Part of the meta-harness self-improvement framework (user-requested feature)
// Follows the same JSONL persistence pattern as session-manager.ts and benchmark.ts
// Reference: benchmark.ts resultsDir pattern, session-manager.ts JSONL format

import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, unlinkSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { TraceHeader, TraceEntry, ExecutionTrace } from './meta-harness-types';

const CHARS_PER_TOKEN = 2.5;

export class TraceCollector {
  private readonly tracesDir: string;

  constructor(baseDir?: string) {
    this.tracesDir = baseDir ?? join(homedir(), '.vibe', 'meta-harness', 'traces');
    if (!existsSync(this.tracesDir)) {
      mkdirSync(this.tracesDir, { recursive: true });
    }
  }

  startTrace(header: TraceHeader): string {
    const fileName = `${header.variantId}_${header.taskId}_${Date.now()}.jsonl`;
    const filePath = join(this.tracesDir, fileName);
    const headerLine = JSON.stringify({ _type: 'header', ...header });
    appendFileSync(filePath, headerLine + '\n', 'utf-8');
    return filePath;
  }

  appendEntry(filePath: string, entry: TraceEntry): void {
    const line = JSON.stringify({ _type: 'entry', ...entry });
    appendFileSync(filePath, line + '\n', 'utf-8');
  }

  finalizeTrace(filePath: string, completedAt: string, score?: number, maxScore?: number, error?: string): void {
    const footer = JSON.stringify({ _type: 'footer', completedAt, score, maxScore, error });
    appendFileSync(filePath, footer + '\n', 'utf-8');
  }

  loadTrace(filePath: string): ExecutionTrace | null {
    if (!existsSync(filePath)) return null;

    const raw = readFileSync(filePath, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return null;

    let header: TraceHeader | null = null;
    const entries: TraceEntry[] = [];
    let totalChars = 0;

    for (const line of lines) {
      totalChars += line.length;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (parsed._type === 'header') {
        const { _type: _, ...rest } = parsed;
        header = rest as unknown as TraceHeader;
      } else if (parsed._type === 'footer') {
        if (header) {
          header.completedAt = parsed.completedAt as string | undefined;
          header.score = parsed.score as number | undefined;
          header.maxScore = parsed.maxScore as number | undefined;
          header.error = parsed.error as string | undefined;
        }
      } else if (parsed._type === 'entry') {
        const { _type: _, ...rest } = parsed;
        entries.push(rest as unknown as TraceEntry);
      }
    }

    if (!header) return null;

    return {
      header,
      entries,
      estimatedTokens: Math.ceil(totalChars / CHARS_PER_TOKEN),
      filePath,
    };
  }

  loadTracesForVariant(variantId: string): ExecutionTrace[] {
    const traces: ExecutionTrace[] = [];
    if (!existsSync(this.tracesDir)) return traces;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.startsWith(variantId + '_') || !file.endsWith('.jsonl')) continue;
      const trace = this.loadTrace(join(this.tracesDir, file));
      if (trace) traces.push(trace);
    }

    return traces;
  }

  loadTracesForRun(variantIds: string[]): ExecutionTrace[] {
    const traces: ExecutionTrace[] = [];
    const idSet = new Set(variantIds);
    if (!existsSync(this.tracesDir)) return traces;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.endsWith('.jsonl')) continue;
      const vid = file.split('_')[0];
      if (!idSet.has(vid)) continue;
      const trace = this.loadTrace(join(this.tracesDir, file));
      if (trace) traces.push(trace);
    }

    return traces;
  }

  getTraceText(filePath: string, maxChars?: number): string {
    if (!existsSync(filePath)) return '';
    const raw = readFileSync(filePath, 'utf-8');
    if (maxChars && raw.length > maxChars) {
      return raw.slice(0, maxChars) + '\n[... trace truncated at ' + maxChars + ' chars ...]';
    }
    return raw;
  }

  estimateTokens(filePath: string): number {
    if (!existsSync(filePath)) return 0;
    const stat = statSync(filePath);
    return Math.ceil(stat.size / CHARS_PER_TOKEN);
  }

  deleteTracesForVariant(variantId: string): number {
    let count = 0;
    if (!existsSync(this.tracesDir)) return count;

    for (const file of readdirSync(this.tracesDir)) {
      if (file.startsWith(variantId + '_') && file.endsWith('.jsonl')) {
        unlinkSync(join(this.tracesDir, file));
        count++;
      }
    }
    return count;
  }

  deleteTracesForRun(variantIds: string[]): number {
    let count = 0;
    const idSet = new Set(variantIds);
    if (!existsSync(this.tracesDir)) return count;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.endsWith('.jsonl')) continue;
      const vid = file.split('_')[0];
      if (idSet.has(vid)) {
        unlinkSync(join(this.tracesDir, file));
        count++;
      }
    }
    return count;
  }

  listTraceFiles(): string[] {
    if (!existsSync(this.tracesDir)) return [];
    return readdirSync(this.tracesDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => join(this.tracesDir, f));
  }

  getTracesDir(): string {
    return this.tracesDir;
  }
}
