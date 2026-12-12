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
 * Normalize an external iteration-limit input:
 *  - explicit `0` → `0` (unlimited)
 *  - positive finite number → `Math.max(1, Math.floor(value))` (never floors positive fractions to 0)
 *  - negative / non-finite / null / undefined → `undefined` (use fallback)
 */
export function normalizeIterationLimitInput(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  if (value === 0) {
    return 0;
  }
  return Math.max(1, Math.floor(value));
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
  const chosen =
    normalizeIterationLimitInput(override) ??
    normalizeIterationLimitInput(secondaryOverride) ??
    normalizeIterationLimitInput(fallbackMax) ??
    DEFAULT_AGENT_MAX_ITERATIONS;

  if (chosen === 0) {
    return { displayMax: 0, budget: Infinity, isUnlimited: true };
  }
  return { displayMax: chosen, budget: chosen, isUnlimited: false };
}

/** Format an iteration limit for logs and prompts (`0` or non-finite → `'∞'`). */
export function formatIterationLimit(max: number): string {
  return max === 0 || !Number.isFinite(max) ? '∞' : String(max);
}
