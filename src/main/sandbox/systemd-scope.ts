/**
 * systemd-scope.ts — Transient user-level systemd scope wrapper for Vibe agent
 * commands (`vibe-agent.slice`, `OOMPolicy=kill`, `--expand-environment=no` when
 * supported by the host systemd version).
 *
 * Extracted from `bg-process-manager.ts` so both `unified-bash-runner.ts` and
 * `bg-process-manager.ts` share it without circular imports.
 */

import { spawnSync } from 'child_process';

export const SYSTEMD_AGENT_SLICE = 'vibe-agent.slice';

export interface SystemdScopeMetadata {
  slice?: string;
  unitName?: string;
  description?: string;
  forceAvailable?: boolean;
  forceNoExpandEnv?: boolean;
}

let cachedSystemdRunAvailable: boolean | null = null;
let cachedSupportsNoExpandEnv: boolean | null = null;

/**
 * Probe once whether `systemd-run --user --scope` works in this Linux session
 * (requires a live user D-Bus/systemd manager). Cached for process lifetime.
 */
export function isSystemdUserScopeAvailable(): boolean {
  if (process.platform !== 'linux') return false;
  if (cachedSystemdRunAvailable !== null) return cachedSystemdRunAvailable;
  try {
    const res = spawnSync(
      'systemd-run',
      ['--user', '--scope', '--quiet', '--collect', '--property=OOMPolicy=kill', '/bin/true'],
      { stdio: 'ignore', timeout: 1500 },
    );
    cachedSystemdRunAvailable = res.status === 0 && !res.error;
  } catch {
    cachedSystemdRunAvailable = false;
  }
  return cachedSystemdRunAvailable;
}

/**
 * Probe once whether `systemd-run` supports `--expand-environment=no` (systemd >= 254)
 * so `$VAR` / `$@` arguments passed to `/bin/bash -c 'exec "$@"'` are never expanded
 * by systemd before reaching bash. Preserves compatibility with older systemd versions.
 */
export function supportsSystemdNoExpandEnv(): boolean {
  if (process.platform !== 'linux') return false;
  if (cachedSupportsNoExpandEnv !== null) return cachedSupportsNoExpandEnv;
  try {
    const res = spawnSync('systemd-run', ['--help'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 1500,
    });
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    cachedSupportsNoExpandEnv = !res.error && combined.includes('--expand-environment');
  } catch {
    cachedSupportsNoExpandEnv = false;
  }
  return cachedSupportsNoExpandEnv;
}

/** Reset cached systemd probes (for tests). */
export function resetSystemdScopeProbeCache(
  override?: boolean | null,
  noExpandEnvOverride?: boolean | null,
): void {
  cachedSystemdRunAvailable = override === undefined ? null : override;
  if (noExpandEnvOverride !== undefined) {
    cachedSupportsNoExpandEnv = noExpandEnvOverride;
  } else if (override === undefined || override === null) {
    cachedSupportsNoExpandEnv = null;
  }
}

function sanitizeSystemdToken(raw: string, maxLen = 48): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'task').slice(0, maxLen);
}

/**
 * Wrap a Linux command invocation in a transient user systemd scope with
 * `OOMPolicy=kill`, `--expand-environment=no` (when supported), and optional
 * `vibe-agent.slice` / unit attribution when available, otherwise return the
 * original command.
 */
export function wrapWithSystemdOomScope(
  executable: string,
  args: string[],
  meta?: SystemdScopeMetadata,
): { executable: string; args: string[]; isolatedWithSystemd: boolean; unitName?: string } {
  const available = meta?.forceAvailable ?? isSystemdUserScopeAvailable();
  if (!available) {
    return { executable, args, isolatedWithSystemd: false };
  }
  const scopeArgs: string[] = [
    '--user',
    '--scope',
    '--quiet',
    '--collect',
    '--property=OOMPolicy=kill',
  ];
  const disableExpand = meta?.forceNoExpandEnv ?? supportsSystemdNoExpandEnv();
  if (disableExpand) {
    scopeArgs.push('--expand-environment=no');
  }
  const slice = meta?.slice?.trim();
  if (slice) {
    scopeArgs.push(`--slice=${sanitizeSystemdToken(slice, 64)}`);
  }
  let resolvedUnit: string | undefined;
  if (meta?.unitName?.trim()) {
    const base = sanitizeSystemdToken(meta.unitName.trim(), 72);
    resolvedUnit = base.endsWith('.scope') ? base : `${base}.scope`;
    scopeArgs.push(`--unit=${resolvedUnit}`);
  }
  if (meta?.description?.trim()) {
    const desc = meta.description.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 140);
    if (desc) scopeArgs.push(`--description=${desc}`);
  }
  scopeArgs.push('--', executable, ...args);
  return {
    executable: 'systemd-run',
    args: scopeArgs,
    isolatedWithSystemd: true,
    unitName: resolvedUnit,
  };
}
