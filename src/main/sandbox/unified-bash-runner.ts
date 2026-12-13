/**
 * unified-bash-runner.ts — Single unified OS/command execution runner (Option B).
 *
 * All non-deterministic OS, git, reverse-engineering, FFmpeg media, and external
 * CLI tool calls route through this runner so they share ONE execution boundary:
 *   1. User's own UID — native read/write on workspace files with zero sudo/ACL friction.
 *   2. Bubblewrap (`bwrap`) workspace isolation (or configured podman/docker) —
 *      binds only the active workspace (+ explicitly approved paths) RW while
 *      leaving ~/.ssh, ~/.gnupg, ~/.aws, ~/.kube, ~/.config/gh, ~/.vibe unmounted.
 *   3. `systemd-run --user --scope` attribution — runs inside `vibe-agent.slice`
 *      under a per-call unit (`vibe-exec-<tool>-<id>.scope`) with `OOMPolicy=kill`,
 *      enabling `journalctl --user -u 'vibe-exec-*'` tracking.
 *   4. Argv-safe bash dispatch — structured binary invocations execute via
 *      `/bin/bash -c 'exec "$@"' _ <bin> <args...>` so every command flows through
 *      bash with ZERO shell interpolation or metacharacter injection risk.
 *   5. Secret-redacted structured audit log (`~/.vibe/logs/agent-exec-audit.jsonl`,
 *      mode 0o600, auto-rotated at 10 MiB) + in-memory ring buffer for UI inspection.
 */

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { processRegistry } from '../process-registry';
import { getSandboxConfig, type SandboxBackendKind } from './sandbox-config';
import {
  buildSandboxCommand,
  buildScrubbedEnv,
  detectSandboxBackends,
  resolveSandboxBackend,
  type ResolvedSandboxBackend,
  type SandboxProfile,
} from './execution-backend';
import {
  isSystemdUserScopeAvailable,
  SYSTEMD_AGENT_SLICE,
  wrapWithSystemdOomScope,
} from '../orchestrator/bg-process-manager';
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

export function getUnifiedRunnerStatus(): {
  uid: number;
  user: string;
  configuredBackend: SandboxBackendKind;
  resolvedBackend: ResolvedSandboxBackend;
  bwrapAvailable: boolean;
  systemdUserScope: boolean;
  slice: string;
  auditLogPath: string;
  recentCount: number;
} {
  const cfg = getSandboxConfig();
  const det = detectSandboxBackends();
  let resolved = resolveSandboxBackend(cfg.backend);
  if (cfg.backend === 'auto' && (resolved === 'docker' || resolved === 'podman')) {
    resolved = 'host';
  }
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
    resolvedBackend: resolved,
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

function recordAuditEntry(entry: UnifiedAuditEntry, options: UnifiedRunOptions): void {
  recentAuditRing.push(entry);
  if (recentAuditRing.length > RING_BUFFER_LIMIT) {
    recentAuditRing.splice(0, recentAuditRing.length - RING_BUFFER_LIMIT);
  }

  log.info(
    `[UnifiedBash] tool=${entry.toolId} backend=${entry.backend} isolated=${entry.isolated} ` +
      `systemd=${entry.systemdScoped}${entry.unit ? ` unit=${entry.unit}` : ''} ` +
      `exit=${entry.exitCode ?? 'null'} dur=${entry.durationMs}ms cmd=${entry.command.slice(0, 160)}`,
  );

  if (options.skipAuditFile) return;

  const targetPath = options.auditLogPath ?? getAuditLogPath();
  try {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(targetPath);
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
    const line = JSON.stringify(entry) + '\n';
    const fd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);
    try {
      fs.writeSync(fd, line, undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Audit file write is best-effort and must never crash tool execution
  }
}

function formatAuditCommand(displayCommand: string): string {
  const redacted = redactSecrets(displayCommand);
  return redacted.replace(/[\r\n]+/g, ' \\n ').slice(0, 600);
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
} {
  const cfg = getSandboxConfig();
  const configuredBackend = options.backend ?? cfg.backend;
  const profile: SandboxProfile = options.profile ?? 'agent-workspace';
  let resolvedBackend = resolveSandboxBackend(configuredBackend);

  // Fail closed if caller explicitly requested a strict isolation backend that isn't available
  if (
    (configuredBackend === 'bwrap' || configuredBackend === 'podman' || configuredBackend === 'docker') &&
    resolvedBackend !== configuredBackend
  ) {
    throw new Error(
      `Sandbox refused: configured backend "${configuredBackend}" is unavailable (will not silently fall back to host).`,
    );
  }

  // In `auto` mode for `agent-workspace`, prefer `bwrap` (which shares host /usr, /bin, /opt
  // read-only so host toolchains like git, python3, node, ffmpeg, objdump work seamlessly).
  // Do NOT silently hijack host-toolchain commands into a bare `ubuntu:24.04` container image
  // just because Docker/Podman is installed; honor container runtimes when explicitly selected
  // or when running isolated profiles (e.g. `exploit-lab`, `tutor-test`).
  if (
    configuredBackend === 'auto' &&
    profile === 'agent-workspace' &&
    (resolvedBackend === 'docker' || resolvedBackend === 'podman')
  ) {
    resolvedBackend = 'host';
  }

  const useSandbox = resolvedBackend === 'bwrap' || resolvedBackend === 'podman' || resolvedBackend === 'docker';
  const allowNetwork = options.allowNetwork ?? cfg.allowNetworkInAgent;

  let innerExecutable: string;
  let innerArgs: string[];
  let env: NodeJS.ProcessEnv;
  let isolated = false;

  if (useSandbox) {
    const built = buildSandboxCommand('/bin/bash', bashArgs, {
      profile,
      cwd: options.cwd,
      backend: resolvedBackend,
      allowNetwork,
      grantedPaths: options.grantedPaths,
      containerImage: cfg.containerImage,
      env: options.env,
    });
    innerExecutable = built.executable;
    innerArgs = built.args;
    env = scrubUnifiedEnv(built.env);
    isolated = built.isolated;
  } else {
    innerExecutable = '/bin/bash';
    innerArgs = [...bashArgs];
    env = scrubUnifiedEnv(buildScrubbedEnv(options.env));
    isolated = false;
  }

  const shortId = crypto.randomBytes(4).toString('hex');
  const toolSlug = (options.toolId || 'cmd').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 28);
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
    const message = err instanceof Error ? err.message : String(err);
    recordAuditEntry(
      {
        ts: new Date().toISOString(),
        uid,
        user,
        sessionId: options.sessionId,
        agentId: options.agentId,
        toolId: options.toolId,
        backend: resolveSandboxBackend(options.backend ?? getSandboxConfig().backend),
        isolated: false,
        systemdScoped: false,
        cwd: resolvedCwd,
        command: formatAuditCommand(displayCommand),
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
      backend: resolveSandboxBackend(options.backend ?? getSandboxConfig().backend),
      isolated: false,
      systemdScoped: false,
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
        unit: spec.unitName,
        slice: spec.systemdScoped ? SYSTEMD_AGENT_SLICE : undefined,
        backend: spec.backend,
        isolated: spec.isolated,
        systemdScoped: spec.systemdScoped,
        cwd: resolvedCwd,
        command: formatAuditCommand(displayCommand),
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
      isolated: spec.isolated,
      systemdScoped: spec.systemdScoped,
      auditUnit: spec.unitName,
    };
  }

  return await new Promise<UnifiedRunResult>((resolve) => {
    const ownGroup = process.platform !== 'win32';
    let spawnCwd = os.tmpdir();
    try {
      if (fs.statSync(resolvedCwd).isDirectory()) {
        spawnCwd = resolvedCwd;
      }
    } catch {
      // Fall back to os.tmpdir()
    }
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
          unit: spec.unitName,
          slice: spec.systemdScoped ? SYSTEMD_AGENT_SLICE : undefined,
          backend: spec.backend,
          isolated: spec.isolated,
          systemdScoped: spec.systemdScoped,
          cwd: resolvedCwd,
          command: formatAuditCommand(displayCommand),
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
        isolated: spec.isolated,
        systemdScoped: spec.systemdScoped,
        auditUnit: spec.unitName,
        error: errnoErr,
      });
      return;
    }

    processRegistry.register(child);

    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      child.stdin.end(options.input);
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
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

    const terminate = (): void => {
      killGroup('SIGTERM');
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => killGroup('SIGKILL'), 400);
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
          stdout += buf.toString('utf-8', 0, rem);
          stdoutBytes = maxBuffer;
          truncated = true;
        } else {
          stdout += buf.toString('utf-8');
          stdoutBytes += buf.length;
        }
      } else {
        if (stderrBytes >= maxBuffer) {
          truncated = true;
          return;
        }
        const rem = maxBuffer - stderrBytes;
        if (buf.length > rem) {
          stderr += buf.toString('utf-8', 0, rem);
          stderrBytes = maxBuffer;
          truncated = true;
        } else {
          stderr += buf.toString('utf-8');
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
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      processRegistry.unregister(child);
      options.signal?.removeEventListener('abort', onAbort);

      const durationMs = Date.now() - startedAt;
      recordAuditEntry(
        {
          ts: new Date().toISOString(),
          uid,
          user,
          sessionId: options.sessionId,
          agentId: options.agentId,
          toolId: options.toolId,
          unit: spec.unitName,
          slice: spec.systemdScoped ? SYSTEMD_AGENT_SLICE : undefined,
          backend: spec.backend,
          isolated: spec.isolated,
          systemdScoped: spec.systemdScoped,
          cwd: resolvedCwd,
          command: formatAuditCommand(displayCommand),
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
        isolated: spec.isolated,
        systemdScoped: spec.systemdScoped,
        auditUnit: spec.unitName,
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
 * unified sandbox (`bwrap` + `systemd-run --user --scope` + audit log).
 */
export function runUnifiedBashCommand(
  command: string,
  options: UnifiedRunOptions,
): Promise<UnifiedRunResult> {
  return executeUnifiedBashArgs(['-c', command], command, options);
}

/**
 * Execute a structured `[executable, ...args]` invocation through `/bin/bash -c 'exec "$@"' _`
 * inside Vibe's unified sandbox (`bwrap` + `systemd-run --user --scope` + audit log).
 *
 * Because arguments are passed as POSIX positional parameters (`"$@"`), there is zero
 * shell interpolation or metacharacter injection risk even for untrusted filenames.
 */
export function runUnifiedCommand(
  executable: string,
  args: string[],
  options: UnifiedRunOptions,
): Promise<UnifiedRunResult> {
  const display = [executable, ...args].join(' ');
  return executeUnifiedBashArgs(['-c', 'exec "$@"', '_', executable, ...args], display, options);
}
