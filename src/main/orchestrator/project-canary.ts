/**
 * project-canary — public-safe facade for the project drift/governance feature.
 *
 * The real logic lives in `project-canary.internal.ts`, which references an
 * internal, machine-local project layout and is EXCLUDED from public builds.
 * This facade lazily loads that module if present; when it is absent (public
 * builds), every check degrades to a permissive no-op.
 *
 * Importers (agent-loop, tool-registry) depend only on this facade, so nothing
 * else changes between canonical and public builds.
 */

import log from 'electron-log';
import type { SeedsData, DriftIssue, CanaryResult, CanaryImpl } from './project-canary.types';

export type { SeedsData, DriftIssue, CanaryResult } from './project-canary.types';

// Lazy, absent-safe load of the internal implementation. `require` is used (not a
// static import) so the published tree type-checks and runs without the internal
// file present — the same pattern tutorStore uses for optional native storage.
let impl: CanaryImpl | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  impl = require('./project-canary.internal') as CanaryImpl;
} catch {
  impl = null;
  log.info('[Canary] internal module not present — project governance disabled (public build).');
}

export function loadSeeds(): SeedsData | null {
  return impl ? impl.loadSeeds() : null;
}

export function detectDrift(seeds: SeedsData): DriftIssue[] {
  return impl ? impl.detectDrift(seeds) : [];
}

export function generateBootContext(seeds: SeedsData): string {
  return impl ? impl.generateBootContext(seeds) : '';
}

export function checkToolUse(
  toolId: string,
  args: Record<string, unknown>,
  cwd: string,
): CanaryResult {
  return impl ? impl.checkToolUse(toolId, args, cwd) : { allowed: true };
}

export function checkMessageForRenames(message: string): string[] {
  return impl ? impl.checkMessageForRenames(message) : [];
}
