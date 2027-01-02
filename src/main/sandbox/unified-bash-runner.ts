/**
 * unified-bash-runner.ts — Single unified OS/command execution runner (Option B).
 *
 * All non-deterministic OS, git, reverse-engineering, FFmpeg media, and external
 * CLI tool calls route through this runner so they share ONE execution boundary:
 *   1. User's own UID — native read/write on workspace files with zero sudo/ACL friction.
 *   2. Bubblewrap (`bwrap`) workspace isolation (or configured podman/docker) —
 *      binds only the active workspace (+ explicitly approved RW/RO paths) while
 *      leaving ~/.ssh, ~/.gnupg, ~/.aws, ~/.kube, ~/.config/gh, ~/.vibe unmounted.
 *   3. `systemd-run --user --scope` attribution — runs inside `vibe-agent.slice`
 *      under a per-call unit (`vibe-exec-<tool>-<id>.scope`) with `OOMPolicy=kill`
 *      and `--expand-environment=no` (when supported), enabling
 *      `journalctl --user -u 'vibe-exec-*'` tracking.
 *   4. Argv-safe bash dispatch — structured binary invocations execute via
 *      `/bin/bash -c 'exec "$@"' _ <bin> <args...>` so every command flows through
 *      bash with ZERO shell interpolation or metacharacter injection risk.
 *   5. Always-on force-redacted structured audit log (`~/.vibe/logs/agent-exec-audit.jsonl`,
 *      mode 0o600, auto-rotated at 10 MiB) + in-memory ring buffer for UI inspection.
 */

import { spawn, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import log from 'electron-log';
import { processRegistry } from '../process-registry';
import { getSandboxConfig, type SandboxBackendKind } from './sandbox-config';
import {
  buildSandboxCommand,
  buildScrubbedEnv,
  detectSandboxBackends,
  probeUnshareNet,
  resolveSandboxBackend,
  type ResolvedSandboxBackend,
  type SandboxProfile,
} from './execution-backend';
import {
  isSystemdUserScopeAvailable,
  SYSTEMD_AGENT_SLICE,
  wrapWithSystemdOomScope,
} from './systemd-scope';
import { redactSecrets } from '../orchestrator/secret-redactor';

const GH_TOKEN_VALUE_RE = /(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/;
const GH_TOKEN_NAME_DENYLIST = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITHUB_PAT',
]);

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024; // 1 MiB
const AUDIT_MAX_BYTES = 10 * 1024 * 1024; // rotate at 10 MiB
const RING_BUFFER_LIMIT = 200;

export interface UnifiedAuditEntry {
  ts: string;
  uid: number;
  user: string;
  sessionId?: string;
  agentId?: string;
  toolId: string;
  /** True only once the OS process was actually spawned (false on refusal, pre-abort, or spawn failure). */
  started: boolean;
  unit?: string;
  slice?: string;
  backend: ResolvedSandboxBackend;
  isolated: boolean;
  systemdScoped: boolean;
  cwd: string;
  command: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

export interface UnifiedRunOptions {
  /** Tool identifier for unit naming and audit attribution (e.g. 'bash', 'git_diff', 'media_edit_video'). */
  toolId: string;
  /** Working directory for execution. */
  cwd: string;
  /** Session & agent identifiers for audit logs. */
  sessionId?: string;
  agentId?: string;
  /** Sandbox profile (default: 'agent-workspace'). */
  profile?: SandboxProfile;
  /** Optional explicit sandbox backend override (default: SandboxConfig.backend). */
  backend?: SandboxBackendKind;
  /** Whether to allow network inside sandbox (defaults to SandboxConfig.allowNetworkInAgent). */
  allowNetwork?: boolean;
  /** Additional explicitly approved paths to bind-mount RW inside bwrap/container. */
  grantedPaths?: string[];
  /** Additional explicitly approved paths to bind-mount READ-ONLY inside bwrap/container. */
  readOnlyGrantedPaths?: string[];
  /**
   * For structured host-toolchain CLIs (git, python3, objdump, ffmpeg, yt-dlp) that rely
   * on host-installed binaries absent from bare `ubuntu:24.04` container images: in `auto`
   * mode, prefer `bwrap` (which binds host `/usr`, `/bin`, `/opt` RO) rather than bare
   * Docker/Podman containers; explicit `docker`/`podman` settings are always honored.
   */
  preferHostToolchain?: boolean;
  /** Optional extra environment variables (sensitive vars are still scrubbed). */
  env?: Record<string, string>;
  /** Execution timeout in ms (default 30s). */
  timeoutMs?: number;
  /** Max captured stdout and stderr bytes each (default 1 MiB). */
  maxBuffer?: number;
  /** Optional AbortSignal for immediate process-group termination. */
  signal?: AbortSignal;
  /** Optional stdin text piped to the process before closing stdin. */
  input?: string;
  /** Keep stdin attached (adds `-i` for container runtimes such as docker/podman). */
  interactiveStdin?: boolean;
  /** Set true to skip writing the audit log file (used only in isolated unit tests). */
  skipAuditFile?: boolean;
  /** Override audit log path (for testing). */
  auditLogPath?: string;
}

export interface UnifiedRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  durationMs: number;
  backend: ResolvedSandboxBackend;
  isolated: boolean;
  systemdScoped: boolean;
  auditUnit?: string;
  error?: NodeJS.ErrnoException;
}

const recentAuditRing: UnifiedAuditEntry[] = [];

export function getAuditLogPath(): string {
  return path.join(os.homedir(), '.vibe', 'logs', 'agent-exec-audit.jsonl');
}

export function getRecentUnifiedAuditEntries(limit = 50): UnifiedAuditEntry[] {
  const n = Math.max(1, Math.min(limit, RING_BUFFER_LIMIT));
  return recentAuditRing.slice(-n).reverse();
}

/**
 * Resolve the effective backend for a unified invocation, respecting explicit
 * configuration and optional `preferHostToolchain` semantics for `auto` mode.
 */
export function resolveEffectiveUnifiedBackend(options?: {
  backend?: SandboxBackendKind;
  profile?: SandboxProfile;
  preferHostToolchain?: boolean;
}): { configuredBackend: SandboxBackendKind; resolvedBackend: ResolvedSandboxBackend } {
  const cfg = getSandboxConfig();
  const configuredBackend = options?.backend ?? cfg.backend;
  const profile: SandboxProfile = options?.profile ?? 'agent-workspace';
  let resolvedBackend = resolveSandboxBackend(configuredBackend);

  // `vibe-agent` requires service delegation via ToolRunnerClient and cannot run via
  // direct local spawn. When configured in `auto` mode, prefer the next available
  // locally-executable sandbox backend (bwrap, or podman/docker unless preferHostToolchain).
  if (configuredBackend === 'auto' && resolvedBackend === 'vibe-agent') {
    const det = detectSandboxBackends();
    const localCandidates: ResolvedSandboxBackend[] = options?.preferHostToolchain
      ? ['bwrap']
      : ['bwrap', 'podman', 'docker'];
    const fallbackSandbox = localCandidates.find((b) => det.details[b]?.available);
    if (fallbackSandbox) {
      resolvedBackend = fallbackSandbox;
    }
  }

  if (
    options?.preferHostToolchain &&
    configuredBackend === 'auto' &&
    profile === 'agent-workspace' &&
    (resolvedBackend === 'docker' || resolvedBackend === 'podman')
  ) {
    resolvedBackend = 'host';
  }

  return { configuredBackend, resolvedBackend };
}

/**
 * Returns true when the effective unified runner backend can enforce offline
 * (`--unshare-net` / `--network=none`) isolation for the given options.
 */
export function canUnifiedRunnerEnforceOffline(options?: {
  backend?: SandboxBackendKind;
  profile?: SandboxProfile;
  preferHostToolchain?: boolean;
}): boolean {
  const { configuredBackend, resolvedBackend } = resolveEffectiveUnifiedBackend(options);
  if (
    (configuredBackend === 'bwrap' ||
      configuredBackend === 'podman' ||
      configuredBackend === 'docker' ||
      configuredBackend === 'vibe-agent') &&
    resolvedBackend !== configuredBackend
  ) {
    return false;
  }
  if (resolvedBackend === 'bwrap' || resolvedBackend === 'podman' || resolvedBackend === 'docker') {
    return true;
  }
  if (resolvedBackend === 'host') {
    if (
      configuredBackend === 'auto' &&
      !options?.preferHostToolchain &&
      detectSandboxBackends().details.bwrap.installedButBroken
    ) {
      return false;
    }
    return probeUnshareNet().available;
  }
  return false;
}

export function getUnifiedRunnerStatus(): {
  uid: number;
  user: string;
  configuredBackend: SandboxBackendKind;
  resolvedBackend: ResolvedSandboxBackend;
  hostToolchainBackend: ResolvedSandboxBackend;
  allowNetworkInAgent: boolean;
  bwrapAvailable: boolean;
  systemdUserScope: boolean;
  slice: string;
  auditLogPath: string;
  recentCount: number;
} {
  const cfg = getSandboxConfig();
  const det = detectSandboxBackends();
  const { resolvedBackend } = resolveEffectiveUnifiedBackend({ backend: cfg.backend });
  const { resolvedBackend: hostToolchainBackend } = resolveEffectiveUnifiedBackend({
    backend: cfg.backend,
    preferHostToolchain: true,
  });
  let uid = -1;
  let user = 'unknown';
  try {
    const info = os.userInfo();
    uid = info.uid;
    user = info.username;
  } catch {
    // ignore
  }
  return {
    uid,
    user,
    configuredBackend: cfg.backend,
    resolvedBackend,
    hostToolchainBackend,
    allowNetworkInAgent: cfg.allowNetworkInAgent,
    bwrapAvailable: det.details.bwrap.available,
    systemdUserScope: isSystemdUserScopeAvailable(),
    slice: SYSTEMD_AGENT_SLICE,
    auditLogPath: getAuditLogPath(),
    recentCount: recentAuditRing.length,
  };
}

/** Remove GitHub credentials (by name or token value shape) and sudo passwords from env. */
export function scrubUnifiedEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [k, v] of Object.entries(out)) {
    if (GH_TOKEN_NAME_DENYLIST.has(k) || (typeof v === 'string' && GH_TOKEN_VALUE_RE.test(v))) {
      delete out[k];
    }
  }
  delete out.VIBE_SUDO_PASSWORD;
  return out;
}

function sanitizeAuditText(raw: string, maxLen = 600): string {
  // Always force redaction regardless of local-session redaction preference so
  // main-process logs, JSONL files, and Permissions IPC never persist raw secrets.
  const redacted = redactSecrets(raw, { force: true });
  return redacted.replace(/[\r\n]+/g, ' \\n ').slice(0, maxLen);
}

function recordAuditEntry(entry: UnifiedAuditEntry, options?: Pick<UnifiedRunOptions, 'skipAuditFile' | 'auditLogPath'>): void {
  const safeEntry: UnifiedAuditEntry = {
    ...entry,
    command: sanitizeAuditText(entry.command, 600),
    ...(entry.error !== undefined ? { error: sanitizeAuditText(entry.error, 400) } : {}),
  };

  recentAuditRing.push(safeEntry);
  if (recentAuditRing.length > RING_BUFFER_LIMIT) {
    recentAuditRing.splice(0, recentAuditRing.length - RING_BUFFER_LIMIT);
  }

  log.info(
    `[UnifiedBash] tool=${safeEntry.toolId} started=${safeEntry.started} backend=${safeEntry.backend} isolated=${safeEntry.isolated} ` +
      `systemd=${safeEntry.systemdScoped}${safeEntry.unit ? ` unit=${safeEntry.unit}` : ''} ` +
      `exit=${safeEntry.exitCode ?? 'null'} dur=${safeEntry.durationMs}ms cmd=${safeEntry.command.slice(0, 160)}`,
  );

  if (options?.skipAuditFile) return;

  if (!options?.auditLogPath) {
    // Mirror into the tamper-evident unified audit ledger (throws if hardened fail-closed fails)
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { auditLedger } = require('../security/audit-ledger') as typeof import('../security/audit-ledger');
      auditLedger.record({
        category: 'bash_exec',
        action: safeEntry.toolId,
        outcome: safeEntry.aborted
          ? 'aborted'
          : safeEntry.started && safeEntry.exitCode === 0
            ? 'ok'
            : 'error',
        summary: `${safeEntry.toolId} (${safeEntry.backend}${safeEntry.isolated ? '·iso' : ''}, exit=${safeEntry.exitCode ?? 'null'}, ${safeEntry.durationMs}ms): ${safeEntry.command.slice(0, 200)}`,
        actor: {
          uid: safeEntry.uid,
          user: safeEntry.user,
          ...(safeEntry.sessionId ? { sessionId: safeEntry.sessionId } : {}),
          ...(safeEntry.agentId ? { agentId: safeEntry.agentId } : {}),
          backend: safeEntry.backend,
          isolated: safeEntry.isolated,
        },
        details: {
          cwd: safeEntry.cwd,
          exitCode: safeEntry.exitCode,
          durationMs: safeEntry.durationMs,
          systemdScoped: safeEntry.systemdScoped,
          ...(safeEntry.unit ? { unit: safeEntry.unit } : {}),
          ...(safeEntry.error ? { error: safeEntry.error } : {}),
        },
      });
    } catch {
      // Do not crash post-execution telemetry; pre-execution fail-closed gate runs in tool-pipeline
    }
  }

  const targetPath = options?.auditLogPath ?? getAuditLogPath();
  try {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (st.size >= AUDIT_MAX_BYTES) {
        const rotated = `${targetPath}.1`;
        try {
          fs.renameSync(targetPath, rotated);
        } catch {
          // ignore rotation race
        }
      }
    } catch {
      // file does not exist yet
    }
    const line = JSON.stringify(safeEntry) + '\n';
    const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const fd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow, 0o600);
    try {
      fs.writeSync(fd, line, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Audit file write is best-effort and must never crash tool execution
  }
}

/**
 * Record an audit entry for an external unified-spec consumer (e.g. `BgProcessManager`)
 * using the same force-redacted sink, JSONL file, and UI ring buffer.
 */
export function recordExternalUnifiedAudit(
  entry: Omit<UnifiedAuditEntry, 'ts' | 'uid' | 'user'>,
  options?: Pick<UnifiedRunOptions, 'skipAuditFile' | 'auditLogPath'>,
): void {
  let uid = -1;
  let user = 'unknown';
  try {
    const info = os.userInfo();
    uid = info.uid;
    user = info.username;
  } catch {
    // ignore
  }
  recordAuditEntry(
    {
      ts: new Date().toISOString(),
      uid,
      user,
      ...entry,
    },
    options,
  );
}

/**
 * Capture the effective container runtime environment at launch time (including
 * the active Docker CLI context when neither `DOCKER_CONTEXT` nor `DOCKER_HOST`
 * is explicitly set) so later `stop` / `rm -f` cleanup targets the exact same
 * daemon/context even if the user switches Docker contexts mid-run.
 */
export function resolveContainerCleanupEnv(
  runtime: 'docker' | 'podman',
  launchEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...launchEnv };
  if (runtime === 'docker' && !out.DOCKER_CONTEXT?.trim() && !out.DOCKER_HOST?.trim()) {
    try {
      const res = spawnSync('docker', ['context', 'show'], {
        env: launchEnv,
        encoding: 'utf8',
        timeout: 1_500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const ctxName = res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : '';
      if (ctxName) {
        out.DOCKER_CONTEXT = ctxName;
      }
    } catch {
      // Best-effort: keep launchEnv unchanged if `docker context show` is unavailable
    }
  }
  return out;
}

/**
 * Pure helper exported for unit testing: constructs the exact argv for running an
 * arbitrary executable+args through `/bin/bash -c 'exec "$@"' _ ...` inside the
 * configured sandbox (`bwrap`/`podman`/`docker`/`host`) wrapped with `systemd-run --user --scope`.
 */
export function buildUnifiedSpawnSpec(
  bashArgs: string[],
  options: UnifiedRunOptions,
): {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  backend: ResolvedSandboxBackend;
  isolated: boolean;
  systemdScoped: boolean;
  unitName?: string;
  containerName?: string;
  containerCleanupEnv?: NodeJS.ProcessEnv;
} {
  const cfg = getSandboxConfig();
  const profile: SandboxProfile = options.profile ?? 'agent-workspace';
  const { configuredBackend, resolvedBackend } = resolveEffectiveUnifiedBackend({
    backend: options.backend,
    profile,
    preferHostToolchain: options.preferHostToolchain,
  });

  // Fail closed if caller explicitly requested a strict isolation backend that isn't available
  if (
    (configuredBackend === 'bwrap' ||
      configuredBackend === 'podman' ||
      configuredBackend === 'docker' ||
      configuredBackend === 'vibe-agent') &&
    resolvedBackend !== configuredBackend
  ) {
    throw new Error(
      `Sandbox refused: configured backend "${configuredBackend}" is unavailable (will not silently fall back to host).`,
    );
  }

  // Never fall through to unsandboxed direct host spawn when `vibe-agent` is selected:
  // `vibe-agent` isolation must be executed via ToolRunnerClient over the service socket.
  if (resolvedBackend === 'vibe-agent') {
    throw new Error(
      'Sandbox refused: backend "vibe-agent" requires delegation through the vibe-tool-runner service rather than direct local spawn.',
    );
  }

  // If `bwrap` is installed on the host but namespace creation failed (e.g. AppArmor
  // restriction or disabled user namespaces), fail closed in `auto` mode for local Bash
  // rather than silently downgrading to unsandboxed host execution. (Container fallback
  // in `auto` and explicit `host` configuration still work.)
  if (
    configuredBackend === 'auto' &&
    !options.preferHostToolchain &&
    resolvedBackend === 'host'
  ) {
    const bwrapDetail = detectSandboxBackends().details.bwrap;
    if (bwrapDetail.installedButBroken) {
      throw new Error(
        `Sandbox refused: bubblewrap (bwrap) is installed but namespace creation failed (${bwrapDetail.reason ?? 'unknown error'}). ` +
          `Refusing to silently fall back to unsandboxed host execution in "auto" mode — fix bwrap/user namespaces or explicitly select "host" in Settings.`,
      );
    }
  }

  const useSandbox = resolvedBackend === 'bwrap' || resolvedBackend === 'podman' || resolvedBackend === 'docker';
  const allowNetwork = options.allowNetwork ?? cfg.allowNetworkInAgent;

  const shortId = crypto.randomBytes(4).toString('hex');
  const toolSlug = (options.toolId || 'cmd').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 28);
  const generatedContainerName =
    resolvedBackend === 'podman' || resolvedBackend === 'docker'
      ? `vibe-exec-${toolSlug}-${shortId}`
      : undefined;

  let innerExecutable: string;
  let innerArgs: string[];
  let env: NodeJS.ProcessEnv;
  let isolated = false;
  let containerName: string | undefined;
  let containerCleanupEnv: NodeJS.ProcessEnv | undefined;

  const preScrubbedExtraEnv = options.env
    ? (Object.fromEntries(
        Object.entries(scrubUnifiedEnv(options.env)).filter(([, v]) => typeof v === 'string'),
      ) as Record<string, string>)
    : undefined;

  if (useSandbox) {
    const built = buildSandboxCommand('/bin/bash', bashArgs, {
      profile,
      cwd: options.cwd,
      backend: resolvedBackend,
      allowNetwork,
      grantedPaths: options.grantedPaths,
      readOnlyGrantedPaths: options.readOnlyGrantedPaths,
      interactiveStdin: Boolean(options.interactiveStdin || options.input !== undefined),
      containerImage: cfg.containerImage,
      containerName: generatedContainerName,
      env: preScrubbedExtraEnv,
    });
    innerExecutable = built.executable;
    innerArgs = built.args;
    env = scrubUnifiedEnv(built.env);
    isolated = built.isolated;
    containerName = built.containerName;
    if (containerName && (resolvedBackend === 'docker' || resolvedBackend === 'podman')) {
      containerCleanupEnv = resolveContainerCleanupEnv(resolvedBackend, env);
      if (
        resolvedBackend === 'docker' &&
        containerCleanupEnv.DOCKER_CONTEXT &&
        !env.DOCKER_CONTEXT?.trim() &&
        !env.DOCKER_HOST?.trim()
      ) {
        env = { ...env, DOCKER_CONTEXT: containerCleanupEnv.DOCKER_CONTEXT };
      }
    }
  } else if (!allowNetwork) {
    // Enforce both per-call `allowNetwork: false` and inherited `allowNetworkInAgent: false`
    // on host execution via Linux `unshare --user --net` when available; otherwise fail closed.
    const unshareProbe = probeUnshareNet();
    if (!unshareProbe.available) {
      throw new Error(
        `Sandbox refused: offline execution requires bwrap, podman/docker, or unshare --user --net (${unshareProbe.reason ?? 'unavailable'}). Install bubblewrap or enable a container backend.`,
      );
    }
    innerExecutable = 'unshare';
    innerArgs = ['--user', '--net', '--', '/bin/bash', ...bashArgs];
    env = scrubUnifiedEnv(buildScrubbedEnv(preScrubbedExtraEnv));
    isolated = false;
  } else {
    // Only explicit/fallback `host` with network permitted reaches direct local execution.
    innerExecutable = '/bin/bash';
    innerArgs = [...bashArgs];
    env = scrubUnifiedEnv(buildScrubbedEnv(preScrubbedExtraEnv));
    isolated = false;
  }

  const unitCandidate = `vibe-exec-${toolSlug}-${shortId}.scope`;
  const descSession = options.sessionId ? ` session=${options.sessionId.slice(0, 12)}` : '';

  const scoped = wrapWithSystemdOomScope(innerExecutable, innerArgs, {
    slice: SYSTEMD_AGENT_SLICE,
    unitName: unitCandidate,
    description: `Vibe Agent [${options.toolId}]${descSession}`,
    forceAvailable: isSystemdUserScopeAvailable(),
  });

  return {
    executable: scoped.executable,
    args: scoped.args,
    env,
    backend: resolvedBackend,
    isolated,
    systemdScoped: scoped.isolatedWithSystemd,
    unitName: scoped.unitName,
    ...(containerName ? { containerName } : {}),
    ...(containerCleanupEnv ? { containerCleanupEnv } : {}),
  };
}

async function executeUnifiedBashArgs(
  bashArgs: string[],
  displayCommand: string,
  options: UnifiedRunOptions,
): Promise<UnifiedRunResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBuffer = Math.max(1024, options.maxBuffer ?? DEFAULT_MAX_BUFFER);
  const resolvedCwd = path.resolve(options.cwd);
  const profile: SandboxProfile = options.profile ?? 'agent-workspace';

  let uid = -1;
  let user = 'unknown';
  try {
    const info = os.userInfo();
    uid = info.uid;
    user = info.username;
  } catch {
    // ignore
  }

  let spec: ReturnType<typeof buildUnifiedSpawnSpec>;
  try {
    spec = buildUnifiedSpawnSpec(bashArgs, { ...options, cwd: resolvedCwd });
  } catch (err: unknown) {
    const refusalErr: NodeJS.ErrnoException =
      err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err));
    const message = refusalErr.message;
    const { resolvedBackend } = resolveEffectiveUnifiedBackend({
      backend: options.backend,
      profile,
      preferHostToolchain: options.preferHostToolchain,
    });
    recordAuditEntry(
      {
        ts: new Date().toISOString(),
        uid,
        user,
        sessionId: options.sessionId,
        agentId: options.agentId,
        toolId: options.toolId,
        started: false,
        backend: resolvedBackend,
        isolated: false,
        systemdScoped: false,
        cwd: resolvedCwd,
        command: displayCommand,
        exitCode: -1,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        aborted: false,
        error: message,
      },
      options,
    );
    return {
      stdout: '',
      stderr: message,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      truncated: false,
      durationMs: Date.now() - startedAt,
      backend: resolvedBackend,
      isolated: false,
      systemdScoped: false,
      error: refusalErr,
    };
  }

  if (options.signal?.aborted) {
    const durationMs = Date.now() - startedAt;
    recordAuditEntry(
      {
        ts: new Date().toISOString(),
        uid,
        user,
        sessionId: options.sessionId,
        agentId: options.agentId,
        toolId: options.toolId,
        started: false,
        backend: spec.backend,
        isolated: false,
        systemdScoped: false,
        cwd: resolvedCwd,
        command: displayCommand,
        exitCode: null,
        durationMs,
        timedOut: false,
        aborted: true,
      },
      options,
    );
    return {
      stdout: '',
      stderr: 'Aborted',
      exitCode: null,
      timedOut: false,
      aborted: true,
      truncated: false,
      durationMs,
      backend: spec.backend,
      isolated: false,
      systemdScoped: false,
    };
  }

  // Determine spawn working directory:
  // - `exploit-lab` intentionally binds a single regular file and executes from `/tmp`.
  // - Workspace/grader profiles MUST have an existing directory; never silently fall back to `/tmp`.
  let spawnCwd: string;
  if (profile === 'exploit-lab') {
    spawnCwd = os.tmpdir();
  } else {
    let isDir = false;
    try {
      isDir = fs.statSync(resolvedCwd).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      const msg = `Working directory does not exist or is not a directory: ${resolvedCwd}`;
      const cwdErr = new Error(msg) as NodeJS.ErrnoException;
      const durationMs = Date.now() - startedAt;
      recordAuditEntry(
        {
          ts: new Date().toISOString(),
          uid,
          user,
          sessionId: options.sessionId,
          agentId: options.agentId,
          toolId: options.toolId,
          started: false,
          backend: spec.backend,
          isolated: false,
          systemdScoped: false,
          cwd: resolvedCwd,
          command: displayCommand,
          exitCode: -1,
          durationMs,
          timedOut: false,
          aborted: false,
          error: msg,
        },
        options,
      );
      return {
        stdout: '',
        stderr: msg,
        exitCode: -1,
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs,
        backend: spec.backend,
        isolated: false,
        systemdScoped: false,
        error: cwdErr,
      };
    }
    spawnCwd = resolvedCwd;
  }

  return await new Promise<UnifiedRunResult>((resolve) => {
    const ownGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(spec.executable, spec.args, {
        cwd: spawnCwd,
        env: spec.env,
        stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        detached: ownGroup,
      });
    } catch (err: unknown) {
      const errnoErr = err as NodeJS.ErrnoException;
      const durationMs = Date.now() - startedAt;
      recordAuditEntry(
        {
          ts: new Date().toISOString(),
          uid,
          user,
          sessionId: options.sessionId,
          agentId: options.agentId,
          toolId: options.toolId,
          started: false,
          backend: spec.backend,
          isolated: false,
          systemdScoped: false,
          cwd: resolvedCwd,
          command: displayCommand,
          exitCode: null,
          durationMs,
          timedOut: false,
          aborted: false,
          error: errnoErr.message,
        },
        options,
      );
      resolve({
        stdout: '',
        stderr: errnoErr.message,
        exitCode: null,
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs,
        backend: spec.backend,
        isolated: false,
        systemdScoped: false,
        error: errnoErr,
      });
      return;
    }

    const containerCleanupEnv = spec.containerCleanupEnv ?? spec.env;
    const teardownContainerSync =
      spec.containerName && (spec.backend === 'docker' || spec.backend === 'podman')
        ? () => {
            spawnSync(spec.backend, ['rm', '-f', spec.containerName!], {
              env: containerCleanupEnv,
              timeout: 3_000,
              stdio: 'ignore',
            });
          }
        : undefined;
    processRegistry.register(child, teardownContainerSync);
    let childSpawned = typeof child.pid === 'number' && child.pid > 0;
    child.on('spawn', () => {
      childSpawned = true;
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      child.stdin.end(options.input);
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const killGroup = (sig: NodeJS.Signals): void => {
      if (ownGroup && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Process group already gone — fall through
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already exited
      }
    };

    const forceRemoveContainer = (): void => {
      if (spec.containerName && (spec.backend === 'docker' || spec.backend === 'podman')) {
        try {
          spawn(spec.backend, ['rm', '-f', spec.containerName], {
            stdio: 'ignore',
            env: containerCleanupEnv,
          }).on('error', () => {
            /* best effort */
          });
        } catch {
          /* best effort */
        }
      }
    };

    const terminate = (): void => {
      killGroup('SIGTERM');
      if (!killEscalationTimer) {
        // Keep the escalation timer running even if the outer wrapper exits early
        // so surviving descendants in the detached process group still receive SIGKILL.
        // If a surviving host-backend descendant kept stdout/stderr open and prevented
        // `close`, destroy the pipes and settle cleanly via idempotent `finish`.
        killEscalationTimer = setTimeout(() => {
          killGroup('SIGKILL');
          forceRemoveContainer();
          child.stdout?.destroy();
          child.stderr?.destroy();
          processRegistry.unregister(child);
          finish(child.exitCode);
        }, 400);
        if (typeof killEscalationTimer.unref === 'function') killEscalationTimer.unref();
      }
    };

    const appendCapped = (buf: Buffer, which: 'out' | 'err'): void => {
      if (which === 'out') {
        if (stdoutBytes >= maxBuffer) {
          truncated = true;
          return;
        }
        const rem = maxBuffer - stdoutBytes;
        if (buf.length > rem) {
          stdout += stdoutDecoder.write(buf.subarray(0, rem));
          stdoutBytes = maxBuffer;
          truncated = true;
        } else {
          stdout += stdoutDecoder.write(buf);
          stdoutBytes += buf.length;
        }
      } else {
        if (stderrBytes >= maxBuffer) {
          truncated = true;
          return;
        }
        const rem = maxBuffer - stderrBytes;
        if (buf.length > rem) {
          stderr += stderrDecoder.write(buf.subarray(0, rem));
          stderrBytes = maxBuffer;
          truncated = true;
        } else {
          stderr += stderrDecoder.write(buf);
          stderrBytes += buf.length;
        }
      }
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null, error?: NodeJS.ErrnoException): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);

      // Flush any trailing bytes buffered in the UTF-8 stream decoders.
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();

      // On normal exit (not timed out / aborted), unregister immediately.
      // When timedOut/aborted, keep killEscalationTimer armed so surviving
      // process-group descendants receive SIGKILL and then unregister.
      if (!killEscalationTimer) {
        processRegistry.unregister(child);
      }

      const actuallyStarted = childSpawned && (!error || exitCode !== null);
      const durationMs = Date.now() - startedAt;
      recordAuditEntry(
        {
          ts: new Date().toISOString(),
          uid,
          user,
          sessionId: options.sessionId,
          agentId: options.agentId,
          toolId: options.toolId,
          started: actuallyStarted,
          unit: actuallyStarted ? spec.unitName : undefined,
          slice: actuallyStarted && spec.systemdScoped ? SYSTEMD_AGENT_SLICE : undefined,
          backend: spec.backend,
          isolated: actuallyStarted ? spec.isolated : false,
          systemdScoped: actuallyStarted ? spec.systemdScoped : false,
          cwd: resolvedCwd,
          command: displayCommand,
          exitCode,
          durationMs,
          timedOut,
          aborted,
          ...(error ? { error: error.message } : {}),
        },
        options,
      );

      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        aborted,
        truncated,
        durationMs,
        backend: spec.backend,
        isolated: actuallyStarted ? spec.isolated : false,
        systemdScoped: actuallyStarted ? spec.systemdScoped : false,
        auditUnit: actuallyStarted ? spec.unitName : undefined,
        error,
      });
    };

    child.stdout?.on('data', (d: Buffer) => appendCapped(d, 'out'));
    child.stderr?.on('data', (d: Buffer) => appendCapped(d, 'err'));
    child.on('error', (err: NodeJS.ErrnoException) => finish(null, err));
    child.on('close', (code: number | null) => finish(code));
  });
}

/**
 * Execute a shell command string through `/bin/bash -c <command>` inside Vibe's
 * unified sandbox (`bwrap` / container + `systemd-run --user --scope` + audit log).
 */
export async function runUnifiedBashCommand(
  command: string,
  options: UnifiedRunOptions,
): Promise<UnifiedRunResult> {
  return executeUnifiedBashArgs(['-c', command], command, options);
}

/**
 * Execute a structured binary + argv array through `/bin/bash -c 'exec "$@"' _ <bin> <args...>`
 * inside Vibe's unified sandbox. Zero shell interpolation or metacharacter injection risk.
 */
export async function runUnifiedCommand(
  executable: string,
  args: string[],
  options: UnifiedRunOptions,
): Promise<UnifiedRunResult> {
  const display = [executable, ...args].join(' ');
  return executeUnifiedBashArgs(
    ['-c', 'exec "$@"', '_', executable, ...args],
    display,
    { preferHostToolchain: true, ...options },
  );
}
