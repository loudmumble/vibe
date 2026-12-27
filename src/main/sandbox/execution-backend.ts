/**
 * Core sandbox execution engine supporting bubblewrap (bwrap), podman, docker,
 * vibe-agent socket runner, and host fallback with environment scrubbing and
 * sensitive path exclusion.
 */

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getSandboxConfig, type SandboxBackendKind } from './sandbox-config';

export type { SandboxBackendKind } from './sandbox-config';

export type SandboxProfile = 'agent-workspace' | 'exploit-lab' | 'tutor-grader';

export type ResolvedSandboxBackend = Exclude<SandboxBackendKind, 'auto'>;

export interface SandboxDetectionResult {
  available: ResolvedSandboxBackend[];
  preferred: ResolvedSandboxBackend;
  details: Record<ResolvedSandboxBackend, { available: boolean; reason?: string; installedButBroken?: boolean }>;
}

export interface SandboxExecOptions {
  profile: SandboxProfile;
  cwd: string;
  backend?: SandboxBackendKind;
  allowNetwork?: boolean;
  grantedPaths?: string[];
  readOnlyGrantedPaths?: string[];
  containerImage?: string;
  /** Optional explicit container name for docker/podman runs (enables reliable stop/rm cleanup). */
  containerName?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  input?: string;
  interactiveStdin?: boolean;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

const DETECTION_CACHE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_VIBE_AGENT_SOCKET = '/run/vibe-agent/runner.sock';

const BACKEND_PREFERENCE_ORDER: readonly ResolvedSandboxBackend[] = [
  'bwrap',
  'podman',
  'docker',
  'vibe-agent',
  'host',
];

const SENSITIVE_ENV_SUFFIXES = ['_API_KEY', '_TOKEN', '_SECRET'];
const SENSITIVE_ENV_PREFIXES = [
  'GITHUB_',
  'GH_',
  'AWS_',
  'ANTHROPIC_',
  'OPENAI_',
  'GOOGLE_',
];

let cachedDetection: { result: SandboxDetectionResult; expiresAt: number } | null = null;
const directProbeCache = new Map<string, { available: boolean; expiresAt: number }>();

function probeCliVersion(binary: string): { available: boolean; reason?: string } {
  try {
    const res = spawnSync(binary, ['--version'], {
      timeout: PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf-8',
    });
    if (res.error) {
      return { available: false, reason: res.error.message };
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      return {
        available: false,
        reason: detail || `${binary} --version exited with code ${res.status}`,
      };
    }
    return { available: true };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function probeVibeAgentSocket(): { available: boolean; reason?: string } {
  const candidates: string[] = [];
  const envSock = process.env.VIBE_TOOL_RUNNER_SOCKET;
  if (envSock && envSock.trim().length > 0) {
    candidates.push(envSock.trim());
  }
  candidates.push(DEFAULT_VIBE_AGENT_SOCKET);

  for (const sock of candidates) {
    try {
      if (fs.existsSync(sock)) {
        return { available: true };
      }
    } catch {
      // Ignore permission or stat errors and continue checking candidates.
    }
  }

  return {
    available: false,
    reason: `Socket not found (${candidates.join(', ')})`,
  };
}

function probeBwrap(): { available: boolean; reason?: string; installedButBroken?: boolean } {
  const versionCheck = probeCliVersion('bwrap');
  if (!versionCheck.available) return versionCheck;
  try {
    const res = spawnSync(
      'bwrap',
      [
        '--unshare-pid',
        '--unshare-net',
        '--die-with-parent',
        '--new-session',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--tmpfs',
        '/tmp',
        '--ro-bind',
        '/usr',
        '/usr',
        '--ro-bind-try',
        '/lib',
        '/lib',
        '--ro-bind-try',
        '/lib64',
        '/lib64',
        '--ro-bind-try',
        '/bin',
        '/bin',
        '--ro-bind-try',
        '/sbin',
        '/sbin',
        '--',
        '/bin/true',
      ],
      {
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf-8',
      },
    );
    if (res.error) {
      return { available: false, reason: res.error.message, installedButBroken: true };
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      return {
        available: false,
        reason: detail || `bwrap namespace probe exited with code ${res.status}`,
        installedButBroken: true,
      };
    }
    return { available: true };
  } catch (err: unknown) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
      installedButBroken: true,
    };
  }
}

let cachedUnshareNet: { result: { available: boolean; reason?: string }; expiresAt: number } | null = null;

/** Test helper to override or clear the cached `unshare --user --net` probe. */
export function resetUnshareNetProbeCache(forceAvailable: boolean | null = null): void {
  if (forceAvailable === null) {
    cachedUnshareNet = null;
  } else {
    cachedUnshareNet = {
      result: forceAvailable ? { available: true } : { available: false, reason: 'disabled in test' },
      expiresAt: Date.now() + 3_600_000,
    };
  }
}

/**
 * Probe whether Linux `unshare --user --net -- /bin/true` can create an empty
 * offline network namespace without root privileges. Used as an offline-enforcing
 * fallback for host-toolchain CLIs (e.g. FFmpeg, Python ICM) when `bwrap` is absent.
 */
export function probeUnshareNet(forceRefresh = false): { available: boolean; reason?: string } {
  if (process.platform !== 'linux') {
    return { available: false, reason: 'unshare is Linux-only' };
  }
  const now = Date.now();
  if (!forceRefresh && cachedUnshareNet && now < cachedUnshareNet.expiresAt) {
    return { ...cachedUnshareNet.result };
  }
  let result: { available: boolean; reason?: string };
  try {
    const res = spawnSync('unshare', ['--user', '--net', '--', '/bin/true'], {
      timeout: PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf-8',
    });
    if (res.error) {
      result = { available: false, reason: res.error.message };
    } else if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      result = {
        available: false,
        reason: detail || `unshare --user --net exited with code ${res.status}`,
      };
    } else {
      result = { available: true };
    }
  } catch (err: unknown) {
    result = {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  cachedUnshareNet = { result, expiresAt: now + DETECTION_CACHE_TTL_MS };
  return { ...result };
}

function probeContainerRuntime(cmd: 'docker' | 'podman'): { available: boolean; reason?: string } {
  const versionCheck = probeCliVersion(cmd);
  if (!versionCheck.available) return versionCheck;
  try {
    const res = spawnSync(cmd, ['info'], {
      stdio: 'ignore',
      timeout: 2_000,
    });
    if (res.status === 0) {
      return { available: true };
    }
    return { available: false, reason: `${cmd} daemon not reachable` };
  } catch (err: unknown) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export function detectSandboxBackends(forceRefresh = false): SandboxDetectionResult {
  const now = Date.now();
  if (forceRefresh) {
    directProbeCache.clear();
  }
  if (!forceRefresh && cachedDetection && now < cachedDetection.expiresAt) {
    return {
      available: [...cachedDetection.result.available],
      preferred: cachedDetection.result.preferred,
      details: {
        bwrap: { ...cachedDetection.result.details.bwrap },
        'vibe-agent': { ...cachedDetection.result.details['vibe-agent'] },
        podman: { ...cachedDetection.result.details.podman },
        docker: { ...cachedDetection.result.details.docker },
        host: { ...cachedDetection.result.details.host },
      },
    };
  }

  const details: Record<ResolvedSandboxBackend, { available: boolean; reason?: string; installedButBroken?: boolean }> = {
    bwrap: probeBwrap(),
    'vibe-agent': probeVibeAgentSocket(),
    podman: probeContainerRuntime('podman'),
    docker: probeContainerRuntime('docker'),
    host: { available: true },
  };

  const available = BACKEND_PREFERENCE_ORDER.filter((backend) => details[backend].available);
  const preferred: ResolvedSandboxBackend = available[0] ?? 'host';

  const result: SandboxDetectionResult = {
    available,
    preferred,
    details,
  };

  let cacheExpiresAt = now + DETECTION_CACHE_TTL_MS;
  if (!forceRefresh) {
    for (const [key, entry] of directProbeCache.entries()) {
      if (now >= entry.expiresAt) {
        directProbeCache.delete(key);
        continue;
      }
      if (!entry.available && entry.expiresAt < cacheExpiresAt) {
        // Preserve the original outage-window expiry rather than letting a later
        // non-forced full probe extend negative availability past the first probe.
        cacheExpiresAt = entry.expiresAt;
      }
    }
  }

  cachedDetection = {
    result,
    expiresAt: cacheExpiresAt,
  };

  return {
    available: [...result.available],
    preferred: result.preferred,
    details: {
      bwrap: { ...details.bwrap },
      'vibe-agent': { ...details['vibe-agent'] },
      podman: { ...details.podman },
      docker: { ...details.docker },
      host: { ...details.host },
    },
  };
}

export function resolveSandboxBackend(configured: SandboxBackendKind): ResolvedSandboxBackend {
  // Fast path: host mode never needs to spawn bwrap/podman/docker probes.
  if (configured === 'host') {
    return 'host';
  }
  const now = Date.now();
  if (cachedDetection && now < cachedDetection.expiresAt) {
    if (configured === 'auto') {
      return cachedDetection.result.preferred;
    }
    return cachedDetection.result.details[configured]?.available ? configured : 'host';
  }
  // When full-detection cache is cold, probe directly requested fast backends
  // with an independent per-backend TTL without populating cachedDetection.
  if (configured === 'vibe-agent') {
    const key = `vibe-agent:${process.env.VIBE_TOOL_RUNNER_SOCKET?.trim() ?? ''}`;
    const cached = directProbeCache.get(key);
    if (cached && now < cached.expiresAt) {
      return cached.available ? 'vibe-agent' : 'host';
    }
    const available = probeVibeAgentSocket().available;
    directProbeCache.set(key, { available, expiresAt: now + DETECTION_CACHE_TTL_MS });
    return available ? 'vibe-agent' : 'host';
  }
  if (configured === 'bwrap') {
    const cached = directProbeCache.get('bwrap');
    if (cached && now < cached.expiresAt) {
      return cached.available ? 'bwrap' : 'host';
    }
    const available = probeBwrap().available;
    directProbeCache.set('bwrap', { available, expiresAt: now + DETECTION_CACHE_TTL_MS });
    return available ? 'bwrap' : 'host';
  }
  const detection = detectSandboxBackends();
  if (configured === 'auto') {
    return detection.preferred;
  }
  if (detection.details[configured]?.available) {
    return configured;
  }
  return 'host';
}

function isSensitiveEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  for (const suffix of SENSITIVE_ENV_SUFFIXES) {
    if (upper.endsWith(suffix)) {
      return true;
    }
  }
  for (const prefix of SENSITIVE_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

const SENSITIVE_ENV_VALUE_RE = /^(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})$/;

function isSensitiveEnvValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return SENSITIVE_ENV_VALUE_RE.test(trimmed);
}

export function buildScrubbedEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) };
  const scrubbed: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    if (isSensitiveEnvKey(key)) continue;
    if (isSensitiveEnvValue(value)) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') {
    return homeDir;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function isForbiddenBindPath(candidatePath: string, homeDir: string): boolean {
  const resolvedHome = path.resolve(homeDir);
  const resolved = path.resolve(expandHome(candidatePath, resolvedHome));

  const forbiddenExactOrSubtree = [
    path.resolve(resolvedHome, '.ssh'),
    path.resolve(resolvedHome, '.gnupg'),
    path.resolve(resolvedHome, '.aws'),
    path.resolve(resolvedHome, '.kube'),
    path.resolve(resolvedHome, '.config', 'gh'),
    path.resolve(resolvedHome, '.vibe'),
    path.resolve(resolvedHome, '.vibe_config.json'),
    path.resolve('/etc/shadow'),
    path.resolve('/etc/gshadow'),
    path.resolve('/etc/passwd'),
    path.resolve('/etc/ssh'),
    path.resolve('/etc/sudoers'),
    path.resolve('/etc/sudoers.d'),
  ];

  // Also disallow binding broad ancestors that would expose forbidden paths.
  const forbiddenExact = new Set<string>([
    path.resolve('/'),
    path.resolve('/etc'),
    resolvedHome,
  ]);

  const checkResolved = (p: string): boolean => {
    if (forbiddenExact.has(p)) {
      return true;
    }
    for (const forbidden of forbiddenExactOrSubtree) {
      if (
        p === forbidden ||
        p.startsWith(forbidden + path.sep) ||
        forbidden.startsWith(p + path.sep)
      ) {
        return true;
      }
    }
    return false;
  };

  if (checkResolved(resolved)) {
    return true;
  }

  try {
    const real = fs.realpathSync(resolved);
    if (checkResolved(real)) {
      return true;
    }
  } catch {
    // Path may not exist yet; lexical check above already ran.
  }

  return false;
}

function filterGrantedPaths(
  grantedPaths: string[] | undefined,
  excluded: Set<string>,
): string[] {
  if (!grantedPaths || grantedPaths.length === 0) {
    return [];
  }
  const homeDir = os.homedir();
  const safe: string[] = [];

  for (const rawPath of grantedPaths) {
    if (!rawPath || typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      continue;
    }
    const expanded = expandHome(rawPath.trim(), homeDir);
    const resolved = path.resolve(expanded);
    if (excluded.has(resolved)) {
      continue;
    }
    if (isForbiddenBindPath(resolved, homeDir)) {
      continue;
    }
    excluded.add(resolved);
    safe.push(resolved);
  }

  return safe;
}

const PROTECTED_BWRAP_ENV_KEYS = new Set(['PATH', 'HOME', 'TERM', 'VIBE_SUDO_PASSWORD']);
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function collectScrubbedExtraEnv(extraEnv?: Record<string, string>): Array<[string, string]> {
  if (!extraEnv) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value !== 'string') continue;
    if (!SAFE_ENV_KEY_RE.test(key)) continue;
    if (PROTECTED_BWRAP_ENV_KEYS.has(key) || isSensitiveEnvKey(key)) continue;
    if (value.includes('\0') || isSensitiveEnvValue(value)) continue;
    entries.push([key, value]);
  }
  return entries;
}

export function buildSandboxCommand(
  executable: string,
  args: string[],
  options: SandboxExecOptions
): {
  executable: string;
  args: string[];
  backend: ResolvedSandboxBackend;
  isolated: boolean;
  env: NodeJS.ProcessEnv;
  containerName?: string;
} {
  const resolvedCwd = path.resolve(options.cwd);
  const env = buildScrubbedEnv(options.env);

  const backend: ResolvedSandboxBackend =
    options.backend && options.backend !== 'auto'
      ? options.backend
      : resolveSandboxBackend(options.backend ?? getSandboxConfig().backend);

  const allowNetwork =
    options.profile === 'agent-workspace' ? (options.allowNetwork ?? true) : false;

  const seenMounts = new Set<string>([resolvedCwd]);
  const safeGrantedPaths = filterGrantedPaths(options.grantedPaths, seenMounts);
  const safeReadOnlyGrantedPaths = filterGrantedPaths(options.readOnlyGrantedPaths, seenMounts);
  const scrubbedExtraEnv = collectScrubbedExtraEnv(options.env);

  if ((backend === 'bwrap' || backend === 'podman' || backend === 'docker') && isForbiddenBindPath(resolvedCwd, os.homedir())) {
    throw new Error(`Sandbox refused to bind forbidden working directory: ${resolvedCwd}`);
  }

  if (backend === 'bwrap') {
    const bwrapArgs: string[] = [
      '--unshare-pid',
      '--die-with-parent',
      '--new-session',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind-try',
      '/lib',
      '/lib',
      '--ro-bind-try',
      '/lib64',
      '/lib64',
      '--ro-bind-try',
      '/bin',
      '/bin',
      '--ro-bind-try',
      '/sbin',
      '/sbin',
      '--ro-bind-try',
      '/etc/alternatives',
      '/etc/alternatives',
      '--ro-bind-try',
      '/etc/ssl',
      '/etc/ssl',
      '--ro-bind-try',
      '/etc/ca-certificates',
      '/etc/ca-certificates',
      '--ro-bind-try',
      '/etc/gitconfig',
      '/etc/gitconfig',
      '--ro-bind-try',
      '/opt',
      '/opt',
    ];

    if (!allowNetwork) {
      bwrapArgs.push('--unshare-net');
    } else {
      bwrapArgs.push('--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf');
    }

    if (options.profile === 'agent-workspace') {
      bwrapArgs.push('--bind', resolvedCwd, resolvedCwd);
      for (const granted of safeGrantedPaths) {
        bwrapArgs.push('--bind', granted, granted);
      }
      for (const roGranted of safeReadOnlyGrantedPaths) {
        bwrapArgs.push('--ro-bind', roGranted, roGranted);
      }
      bwrapArgs.push('--chdir', resolvedCwd);
    } else if (options.profile === 'tutor-grader') {
      bwrapArgs.push('--ro-bind', resolvedCwd, resolvedCwd);
      bwrapArgs.push('--chdir', resolvedCwd);
    } else {
      // exploit-lab
      bwrapArgs.push('--ro-bind', resolvedCwd, resolvedCwd);
      bwrapArgs.push('--chdir', '/tmp');
    }

    bwrapArgs.push(
      '--clearenv',
      '--setenv',
      'PATH',
      '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      '--setenv',
      'HOME',
      '/tmp',
      '--setenv',
      'TERM',
      'xterm-256color',
    );
    for (const [k, v] of scrubbedExtraEnv) {
      bwrapArgs.push('--setenv', k, v);
    }
    bwrapArgs.push('--', executable, ...args);

    return {
      executable: 'bwrap',
      args: bwrapArgs,
      backend: 'bwrap',
      isolated: true,
      env,
    };
  }

  if (backend === 'podman' || backend === 'docker') {
    const image =
      (options.containerImage && options.containerImage.trim()) ||
      getSandboxConfig().containerImage ||
      'ubuntu:24.04';

    const safeContainerName =
      options.containerName && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(options.containerName)
        ? options.containerName
        : undefined;

    const containerArgs: string[] = [
      'run',
      '--rm',
      ...(safeContainerName ? ['--name', safeContainerName] : []),
      ...(options.interactiveStdin || options.input !== undefined ? ['-i'] : []),
      '--init',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=128',
      '--memory=512m',
    ];

    if (!allowNetwork) {
      containerArgs.push('--network=none');
    }

    if (resolvedCwd !== '/tmp') {
      containerArgs.push('--tmpfs', '/tmp:rw,nosuid,size=128m');
    }
    containerArgs.push(
      '-v',
      `${resolvedCwd}:${resolvedCwd}:${options.profile === 'agent-workspace' ? 'rw' : 'ro'}`
    );

    if (options.profile === 'agent-workspace') {
      for (const granted of safeGrantedPaths) {
        containerArgs.push('-v', `${granted}:${granted}:rw`);
      }
      for (const roGranted of safeReadOnlyGrantedPaths) {
        containerArgs.push('-v', `${roGranted}:${roGranted}:ro`);
      }
    }

    for (const [k, v] of scrubbedExtraEnv) {
      containerArgs.push('-e', `${k}=${v}`);
    }

    const containerWorkdir = options.profile === 'exploit-lab' ? '/tmp' : resolvedCwd;
    containerArgs.push('-w', containerWorkdir, image, executable, ...args);

    return {
      executable: backend,
      args: containerArgs,
      backend,
      isolated: true,
      env,
      ...(safeContainerName ? { containerName: safeContainerName } : {}),
    };
  }

  // Direct host spawn (neither 'host' nor 'vibe-agent' here isolates via bwrap/container;
  // vibe-agent socket isolation is handled by ToolRunnerClient).
  return {
    executable,
    args: [...args],
    backend,
    isolated: false,
    env,
  };
}

export function execSandboxed(
  executable: string,
  args: string[],
  options: SandboxExecOptions
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  backend: ResolvedSandboxBackend;
  isolated: boolean;
}> {
  const configuredBackend = options.backend ?? getSandboxConfig().backend;
  const resolvedBackend = resolveSandboxBackend(configuredBackend);

  // Fail closed when the caller explicitly configured an isolated container/namespace
  // backend ('bwrap' | 'podman' | 'docker') and that backend is unavailable.
  if (
    (configuredBackend === 'bwrap' || configuredBackend === 'podman' || configuredBackend === 'docker') &&
    resolvedBackend !== configuredBackend
  ) {
    return Promise.resolve({
      stdout: '',
      stderr: `Sandbox refused: configured backend "${configuredBackend}" is unavailable (will not silently fall back to host).`,
      exitCode: -1,
      timedOut: false,
      backend: configuredBackend,
      isolated: false,
    });
  }

  const cmd = buildSandboxCommand(executable, args, {
    ...options,
    backend: resolvedBackend,
  });

  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

  if (options.signal?.aborted) {
    return Promise.resolve({
      stdout: '',
      stderr: 'Aborted',
      exitCode: null,
      timedOut: false,
      backend: cmd.backend,
      isolated: cmd.isolated,
    });
  }

  return new Promise((resolve) => {
    const resolvedCwd = path.resolve(options.cwd);
    const spawnCwd =
      resolvedBackend === 'host' || resolvedBackend === 'vibe-agent'
        ? resolvedCwd
        : fs.existsSync(resolvedCwd)
          ? resolvedCwd
          : undefined;

    const child = spawn(cmd.executable, cmd.args, {
      cwd: spawnCwd,
      env: cmd.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const terminateChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited.
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore if already exited.
          }
        }, 2_000);
        if (typeof killTimer.unref === 'function') {
          killTimer.unref();
        }
      }
    };

    const onAbort = () => {
      terminateChild();
    };

    const finish = (exitCode: number | null, fallbackErr?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const stderrBuf = Buffer.concat(stderrChunks).toString('utf-8');
      const stderr = stderrBuf || fallbackErr || '';
      resolve({
        stdout,
        stderr,
        exitCode,
        timedOut,
        backend: cmd.backend,
        isolated: cmd.isolated,
      });
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, options.timeoutMs);
      if (typeof timeoutTimer.unref === 'function') {
        timeoutTimer.unref();
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxBuffer) return;
      const remaining = maxBuffer - stdoutBytes;
      if (chunk.length <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes = maxBuffer;
        terminateChild();
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxBuffer) return;
      const remaining = maxBuffer - stderrBytes;
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes = maxBuffer;
        terminateChild();
      }
    });

    child.on('error', (err) => {
      finish(null, err.message);
    });

    child.on('close', (code) => {
      finish(code);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin.
      });
      if (options.input !== undefined) {
        child.stdin.end(options.input);
      } else {
        child.stdin.end();
      }
    }
  });
}
