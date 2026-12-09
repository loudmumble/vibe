// Meta-Harness Trace Collector
// Part of the meta-harness self-improvement framework (user-requested feature)
// Follows the same JSONL persistence pattern as session-manager.ts and benchmark.ts
// Reference: benchmark.ts resultsDir pattern, session-manager.ts JSONL format

import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, unlinkSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { TraceHeader, TraceEntry, ExecutionTrace } from './meta-harness-types';

const CHARS_PER_TOKEN = 2.5;
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const VARIANT_FILE_PREFIX_RE = /^((?:seed|var)_[0-9a-f-]+)_/i;

function isSafeTraceId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && SAFE_ID_RE.test(id) && !id.includes('..');
}

function sanitizeTracePart(part: string): string {
  return String(part).replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.\.+/g, '_');
}

export function extractVariantIdFromTraceFilename(fileName: string): string | null {
  const match = VARIANT_FILE_PREFIX_RE.exec(fileName);
  return match ? match[1] : null;
}

export class TraceCollector {
  private readonly tracesDir: string;

  constructor(baseDir?: string) {
    this.tracesDir = baseDir ?? join(homedir(), '.vibe', 'meta-harness', 'traces');
    if (!existsSync(this.tracesDir)) {
      mkdirSync(this.tracesDir, { recursive: true });
    }
  }

  startTrace(header: TraceHeader): string {
    const safeVariantId = sanitizeTracePart(header.variantId);
    const safeTaskId = sanitizeTracePart(header.taskId);
    const fileName = `${safeVariantId}_${safeTaskId}_${Date.now()}.jsonl`;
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
    if (!isSafeTraceId(variantId) || !existsSync(this.tracesDir)) return traces;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.startsWith(variantId + '_') || !file.endsWith('.jsonl')) continue;
      const trace = this.loadTrace(join(this.tracesDir, file));
      if (trace) traces.push(trace);
    }

    return traces;
  }

  private matchesAnyVariantId(file: string, idSet: Set<string>, variantIds: string[]): boolean {
    const extracted = extractVariantIdFromTraceFilename(file);
    if (extracted !== null) {
      return idSet.has(extracted);
    }
    return variantIds.some((id) => isSafeTraceId(id) && file.startsWith(id + '_'));
  }

  loadTracesForRun(variantIds: string[]): ExecutionTrace[] {
    const traces: ExecutionTrace[] = [];
    const safeIds = variantIds.filter(isSafeTraceId);
    const idSet = new Set(safeIds);
    if (idSet.size === 0 || !existsSync(this.tracesDir)) return traces;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.endsWith('.jsonl')) continue;
      if (!this.matchesAnyVariantId(file, idSet, safeIds)) continue;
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
    if (!isSafeTraceId(variantId) || !existsSync(this.tracesDir)) return count;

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
    const safeIds = variantIds.filter(isSafeTraceId);
    const idSet = new Set(safeIds);
    if (idSet.size === 0 || !existsSync(this.tracesDir)) return count;

    for (const file of readdirSync(this.tracesDir)) {
      if (!file.endsWith('.jsonl')) continue;
      if (this.matchesAnyVariantId(file, idSet, safeIds)) {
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
