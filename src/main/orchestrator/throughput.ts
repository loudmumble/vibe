import type { TokenUsage } from './providers/types';

/**
 * Per-turn model throughput telemetry emitted to the renderer StatusBar.
 *
 * - `readTokensPerSecond`: prompt evaluation (prefill) speed in tok/s,
 *   populated when reported directly by the inference server (e.g. llama.cpp
 *   `timings.prompt_per_second` or Ollama `prompt_eval_count / prompt_eval_duration`).
 * - `writeTokensPerSecond`: completion (decode) speed in tok/s — prefers the
 *   server's hardware timing and falls back to client wall-clock measurement
 *   for cloud / OpenAI-compatible servers that omit timings.
 */
export interface ThroughputSample {
  readTokensPerSecond?: number;
  writeTokensPerSecond?: number;
  source: 'server' | 'client';
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  model?: string;
}

const MIN_CLIENT_ELAPSED_MS = 50;
const CHARS_PER_ESTIMATED_TOKEN = 4;

function positiveFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

export function computeThroughputSample(params: {
  usage?: TokenUsage;
  streamStartMs: number;
  firstOutputMs: number | null;
  streamEndMs: number;
  outputChars: number;
  model?: string;
}): ThroughputSample | null {
  const { usage, streamStartMs, firstOutputMs, streamEndMs, outputChars, model } = params;

  const serverRead = positiveFinite(usage?.promptTokensPerSecond);
  const serverWrite = positiveFinite(usage?.completionTokensPerSecond);

  let writeTps = serverWrite;
  if (writeTps === undefined) {
    const completionTokens =
      positiveFinite(usage?.completionTokens) ??
      (outputChars > 0 ? Math.max(1, Math.round(outputChars / CHARS_PER_ESTIMATED_TOKEN)) : undefined);
    const decodeStartMs = firstOutputMs ?? streamStartMs;
    const elapsedMs = Math.max(0, streamEndMs - decodeStartMs);
    if (completionTokens !== undefined && elapsedMs >= MIN_CLIENT_ELAPSED_MS) {
      writeTps = completionTokens / (elapsedMs / 1000);
    }
  }

  if (serverRead === undefined && writeTps === undefined) {
    return null;
  }

  const source: 'server' | 'client' =
    serverRead !== undefined || serverWrite !== undefined ? 'server' : 'client';

  return {
    ...(serverRead !== undefined ? { readTokensPerSecond: serverRead } : {}),
    ...(writeTps !== undefined ? { writeTokensPerSecond: writeTps } : {}),
    source,
    ...(typeof usage?.promptTokens === 'number' && usage.promptTokens > 0
      ? { promptTokens: usage.promptTokens }
      : {}),
    ...(typeof usage?.completionTokens === 'number' && usage.completionTokens > 0
      ? { completionTokens: usage.completionTokens }
      : {}),
    ...(typeof usage?.cacheReadTokens === 'number' && usage.cacheReadTokens > 0
      ? { cacheReadTokens: usage.cacheReadTokens }
      : {}),
    ...(model ? { model } : {}),
  };
}
