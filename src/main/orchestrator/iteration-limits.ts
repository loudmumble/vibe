/**
 * Shared iteration-limit resolution for orchestrator engines.
 *
 * Semantics:
 *  - `0` → unlimited (`displayMax: 0`, `budget: Infinity`, `isUnlimited: true`)
 *  - positive finite integer → explicit finite step cap (no hard upper ceiling)
 *  - `undefined` / `null` / negative / NaN → fall back to agent default (500 for primary agents)
 *
 * `displayMax` is always JSON/IPC-safe (0 represents unlimited instead of Infinity,
 * which JSON.stringify would serialize as null).
 */

/** Default max iterations for primary interactive agents. */
export const DEFAULT_AGENT_MAX_ITERATIONS = 500;

export interface ResolvedIterationLimit {
  /** JSON/IPC-safe display value: 0 means unlimited, positive integer means finite cap. */
  displayMax: number;
  /** Numeric loop comparison budget: Infinity when unlimited, positive integer when finite. */
  budget: number;
  /** True when the resolved limit is unlimited (0). */
  isUnlimited: boolean;
}

/**
 * Resolve an optional iteration-limit override against a fallback agent default.
 * Optional `secondaryOverride` supports legacy `options.maxIterations` after `options.maxIterOverride`.
 */
export function resolveIterationLimit(
  override: number | null | undefined,
  fallbackMax: number,
  secondaryOverride?: number | null,
): ResolvedIterationLimit {
  let chosen: number;
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    chosen = Math.floor(override);
  } else if (typeof secondaryOverride === 'number' && Number.isFinite(secondaryOverride) && secondaryOverride >= 0) {
    chosen = Math.floor(secondaryOverride);
  } else if (typeof fallbackMax === 'number' && Number.isFinite(fallbackMax) && fallbackMax >= 0) {
    chosen = Math.floor(fallbackMax);
  } else {
    chosen = DEFAULT_AGENT_MAX_ITERATIONS;
  }

  if (chosen === 0) {
    return { displayMax: 0, budget: Infinity, isUnlimited: true };
  }
  return { displayMax: chosen, budget: chosen, isUnlimited: false };
}

/** Format an iteration limit for logs and prompts (`0` or non-finite → `'∞'`). */
export function formatIterationLimit(max: number): string {
  return max === 0 || !Number.isFinite(max) ? '∞' : String(max);
}
