/**
 * PassiveOptimizer — Background learning system for the meta-harness.
 *
 * Passively captures execution traces from every orchestrator run and
 * automatically triggers optimization when enough data accumulates.
 * No user action needed — the system learns from normal usage.
 *
 * Architecture:
 * 1. AgentLoop calls recordTrace() after each session
 * 2. Traces accumulate in ~/.vibe/meta-harness/passive-traces/
 * 3. After TRACE_THRESHOLD sessions, optimization auto-triggers
 * 4. Winning variants are auto-applied with rollback safety
 * 5. UI shows monitoring-only status (no manual "Run" needed)
 */

import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import log from 'electron-log';
import type { AgentId } from './types';
import type { TraceEntry } from './meta-harness-types';

const LOG_TAG = '[PassiveOptimizer]';

/** Minimum sessions before auto-optimization triggers */
const TRACE_THRESHOLD = 10;
/** Cooldown between optimization runs (ms) — 2 hours */
const OPTIMIZATION_COOLDOWN_MS = 2 * 60 * 60 * 1000;
/** Max passive traces to keep per agent (oldest pruned) */
const MAX_TRACES_PER_AGENT = 100;

// ── Passive Trace Types ──────────────────────────────────────────────────────

export interface PassiveTrace {
  sessionId: string;
  agentId: string;
  model: string;
  startedAt: number;
  completedAt: number;
  doneReason: string;
  iterations: number;
  toolCalls: PassiveToolCall[];
  /** Estimated total tokens used */
  estimatedTokens: number;
  /** Whether any tool calls had errors */
  hadErrors: boolean;
  /** Whether the user aborted */
  aborted: boolean;
}

export interface PassiveToolCall {
  tool: string;
  timestamp: number;
  durationMs: number;
  success: boolean;
  /** First 200 chars of output */
  outputPreview: string;
}

export interface PassiveOptimizerStatus {
  enabled: boolean;
  tracesCollected: Record<string, number>;
  lastOptimizationAt: number | null;
  nextOptimizationThreshold: number;
  optimizationRunning: boolean;
  appliedImprovements: PassiveImprovement[];
}

export interface PassiveImprovement {
  agentId: string;
  appliedAt: number;
  description: string;
  scoreImprovement: number;
  canRollback: boolean;
}

// ── Main Class ───────────────────────────────────────────────────────────────

export class PassiveOptimizer {
  private readonly baseDir: string;
  private readonly tracesDir: string;
  private readonly stateFile: string;
  private enabled = false;
  private optimizationRunning = false;
  private lastOptimizationAt: number | null = null;
  private appliedImprovements: PassiveImprovement[] = [];
  private optimizationCallback: ((agentId: AgentId) => Promise<void>) | null = null;

  constructor(options?: { enabled?: boolean }) {
    this.baseDir = join(homedir(), '.vibe', 'meta-harness');
    this.tracesDir = join(this.baseDir, 'passive-traces');
    this.stateFile = join(this.baseDir, 'passive-state.json');
    this.enabled = options?.enabled === true;

    for (const dir of [this.baseDir, this.tracesDir]) {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }

    this.loadState();
  }

  /** Enable or disable automatic background Meta-Harness optimization. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Register callback for when optimization should run */
  onOptimizationNeeded(cb: (agentId: AgentId) => Promise<void>): void {
    this.optimizationCallback = cb;
  }

  /**
   * Record a completed session trace. Called automatically by AgentLoop
   * when a run finishes (any done reason).
   */
  async recordTrace(trace: PassiveTrace): Promise<void> {
    // Skip sub-agent traces and very short sessions (< 2 iterations)
    if (trace.iterations < 2) return;
    if (trace.aborted) return;

    const agentDir = join(this.tracesDir, trace.agentId);
    if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });

    const fileName = `${trace.startedAt}_${trace.sessionId}.json`;
    writeFileSync(join(agentDir, fileName), JSON.stringify(trace, null, 2), 'utf-8');

    // Prune old traces
    this.pruneTraces(trace.agentId);

    log.info(
      LOG_TAG + ' Recorded trace: agent=' + trace.agentId +
      ' iterations=' + trace.iterations +
      ' tools=' + trace.toolCalls.length +
      ' errors=' + trace.hadErrors,
    );

    // Check if we should auto-trigger optimization
    await this.maybeAutoOptimize(trace.agentId as AgentId);
  }

  /** Get current status for the monitoring UI */
  getStatus(): PassiveOptimizerStatus {
    const tracesCollected: Record<string, number> = {};
    if (existsSync(this.tracesDir)) {
      for (const dir of readdirSync(this.tracesDir)) {
        const agentDir = join(this.tracesDir, dir);
        if (statSync(agentDir).isDirectory()) {
          tracesCollected[dir] = readdirSync(agentDir).filter((f) => f.endsWith('.json')).length;
        }
      }
    }

    return {
      enabled: this.enabled,
      tracesCollected,
      lastOptimizationAt: this.lastOptimizationAt,
      nextOptimizationThreshold: TRACE_THRESHOLD,
      optimizationRunning: this.optimizationRunning,
      appliedImprovements: [...this.appliedImprovements],
    };
  }

  /** Get traces for a specific agent (for analysis) */
  getTracesForAgent(agentId: string): PassiveTrace[] {
    const agentDir = join(this.tracesDir, agentId);
    if (!existsSync(agentDir)) return [];

    return readdirSync(agentDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(agentDir, f), 'utf-8')) as PassiveTrace;
        } catch (err) {
          log.debug(`[PassiveOptimizer] Failed to parse trace file ${f}: ${err}`);
          return null;
        }
      })
      .filter(Boolean) as PassiveTrace[];
  }

  /** Record that an improvement was applied */
  recordImprovement(improvement: PassiveImprovement): void {
    this.appliedImprovements.push(improvement);
    // Keep last 50 improvements
    if (this.appliedImprovements.length > 50) {
      this.appliedImprovements = this.appliedImprovements.slice(-50);
    }
    this.saveState();
  }

  // ── Private ────────────────────────────────────────────────────────────────

  private async maybeAutoOptimize(agentId: AgentId): Promise<void> {
    if (!this.enabled) return;
    if (this.optimizationRunning) return;
    if (!this.optimizationCallback) return;

    // Cooldown check
    if (this.lastOptimizationAt && Date.now() - this.lastOptimizationAt < OPTIMIZATION_COOLDOWN_MS) {
      return;
    }

    // Threshold check
    const traceCount = this.getTraceCount(agentId);
    if (traceCount < TRACE_THRESHOLD) {
      log.debug(LOG_TAG + ' Agent ' + agentId + ' has ' + traceCount + '/' + TRACE_THRESHOLD + ' traces — not yet ready');
      return;
    }

    log.info(LOG_TAG + ' Auto-optimization triggered for agent ' + agentId + ' (' + traceCount + ' traces accumulated)');
    this.optimizationRunning = true;

    try {
      await this.optimizationCallback(agentId);
      this.lastOptimizationAt = Date.now();
      log.info(LOG_TAG + ' Auto-optimization completed for agent ' + agentId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(LOG_TAG + ' Auto-optimization failed for agent ' + agentId + ': ' + msg);
    } finally {
      this.optimizationRunning = false;
      this.saveState();
    }
  }

  private getTraceCount(agentId: string): number {
    const agentDir = join(this.tracesDir, agentId);
    if (!existsSync(agentDir)) return 0;
    return readdirSync(agentDir).filter((f) => f.endsWith('.json')).length;
  }

  private pruneTraces(agentId: string): void {
    const agentDir = join(this.tracesDir, agentId);
    if (!existsSync(agentDir)) return;

    const files = readdirSync(agentDir)
      .filter((f) => f.endsWith('.json'))
      .sort(); // oldest first (timestamp prefix)

    while (files.length > MAX_TRACES_PER_AGENT) {
      const oldest = files.shift()!;
      try {
        unlinkSync(join(agentDir, oldest));
      } catch (err) {
        log.debug(`[PassiveOptimizer] Failed to remove old trace ${oldest}: ${err}`);
        break;
      }
    }
  }

  private loadState(): void {
    if (!existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf-8')) as {
        lastOptimizationAt?: number | null;
        appliedImprovements?: PassiveImprovement[];
      };
      this.lastOptimizationAt = raw.lastOptimizationAt ?? null;
      this.appliedImprovements = raw.appliedImprovements ?? [];
    } catch (err) {
      log.warn(LOG_TAG + ` Failed to load passive state — starting fresh: ${err}`);
    }
  }

  private saveState(): void {
    const state = {
      lastOptimizationAt: this.lastOptimizationAt,
      appliedImprovements: this.appliedImprovements,
    };
    writeFileSync(this.stateFile, JSON.stringify(state, null, 2), 'utf-8');
  }
}

// ── Helper: Build PassiveTrace from AgentLoop execution data ─────────────────

export interface TraceAccumulator {
  sessionId: string;
  agentId: string;
  model: string;
  startedAt: number;
  toolCalls: PassiveToolCall[];
  iterations: number;
  hadErrors: boolean;
}

export function createTraceAccumulator(sessionId: string, agentId: string, model: string): TraceAccumulator {
  return {
    sessionId,
    agentId,
    model,
    startedAt: Date.now(),
    toolCalls: [],
    iterations: 0,
    hadErrors: false,
  };
}

export function finalizeTrace(acc: TraceAccumulator, doneReason: string, aborted: boolean): PassiveTrace {
  const estimatedTokens = acc.toolCalls.reduce(
    (sum, tc) => sum + Math.ceil(tc.outputPreview.length / 3) + 50, // 50 tokens overhead per call
    0,
  );
  return {
    sessionId: acc.sessionId,
    agentId: acc.agentId,
    model: acc.model,
    startedAt: acc.startedAt,
    completedAt: Date.now(),
    doneReason,
    iterations: acc.iterations,
    toolCalls: acc.toolCalls,
    estimatedTokens,
    hadErrors: acc.hadErrors,
    aborted,
  };
}

// ── A3: Trajectory Compression (HermesAgent-inspired) ─────────────────────────

interface CompressedTrace {
  sessionId: string;
  agentId: string;
  model: string;
  iterations: number;
  compressedIterations: number;
  compressionRatio: number;
  toolCalls: CompressedToolCall[];
  summary: string;
}

interface CompressedToolCall {
  tool: string;
  count: number;
  representativeInput: string;
  representativeOutput: string;
  errors: number;
}

/**
 * Compress a trajectory by collapsing redundant tool calls and summarizing
 * repeated patterns. Reduces trace size for training data while preserving
 * critical information like errors and unique operations.
 */
export function compressTrajectory(trace: PassiveTrace): CompressedTrace {
  const toolMap = new Map<string, { calls: PassiveToolCall[] }>();

  for (const tc of trace.toolCalls) {
    const key = tc.tool;
    if (!toolMap.has(key)) {
      toolMap.set(key, { calls: [] });
    }
    toolMap.get(key)!.calls.push(tc);
  }

  const compressed: CompressedToolCall[] = [];
  let totalOps = 0;

  for (const [tool, { calls }] of toolMap) {
    const errors = calls.filter(c => !c.success).length;
    const representative = calls[Math.floor(calls.length / 2)]; // median call
    compressed.push({
      tool,
      count: calls.length,
      representativeInput: representative ? `[${tool}] ${representative.outputPreview.slice(0, 120)}` : '',
      representativeOutput: representative ? representative.outputPreview.slice(0, 200) : '',
      errors,
    });
    totalOps += calls.length;
  }

  const summaryLines = compressed.map(c => {
    const errNote = c.errors > 0 ? ` (${c.errors} errors)` : '';
    return `  ${c.tool} ×${c.count}${errNote}`;
  });

  return {
    sessionId: trace.sessionId,
    agentId: trace.agentId,
    model: trace.model,
    iterations: trace.iterations,
    compressedIterations: compressed.length,
    compressionRatio: totalOps > 0 ? compressed.length / totalOps : 1,
    toolCalls: compressed,
    summary: `Compressed trajectory (${compressed.length} unique ops from ${totalOps} total):\n${summaryLines.join('\n')}`,
  };
}
