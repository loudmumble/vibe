import { execFile } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { isIP } from 'net';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { assertUserOwnedConfig, writeUserConfigAtomic } from '../security/config-trust';

export interface SshWorkspaceProfile {
  id: string;
  name: string;
  host: string;
  user?: string;
  port?: number;
  remotePath: string;
}

export interface SshExecResult {
  success: boolean;
  ok: boolean;
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: string;
}

export interface SshTestResult extends SshExecResult {
  remoteCwd?: string;
}

export interface SshWorkspaceManagerOptions {
  configPath?: string;
  controlDir?: string;
}

const SSH_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SSH_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const SSH_USER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/;
const FORBIDDEN_PATH_CHARS_RE = /[\0\r\n]/;

function isValidSshHost(host: string): boolean {
  if (!host || host.startsWith('-')) return false;
  if (SSH_HOST_RE.test(host)) return true;
  const unbracketed = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return isIP(unbracketed) === 6;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const TEST_CONN_TIMEOUT_MS = 15_000;
const DISCONNECT_TIMEOUT_MS = 5_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

function getDefaultConfigPath(): string {
  return join(homedir(), '.vibe', 'ssh-workspaces.json');
}

function getDefaultControlDir(): string {
  return join(homedir(), '.vibe', 'ssh-control');
}

/**
 * Strictly validate an SSH workspace profile to prevent SSH option injection
 * (e.g. hosts starting with `-`) and control-character smuggling.
 */
export function validateSshProfile(p: SshWorkspaceProfile): void {
  if (!p || typeof p !== 'object') {
    throw new Error('SSH profile must be an object');
  }
  if (typeof p.id !== 'string' || !SSH_ID_RE.test(p.id)) {
    throw new Error('Invalid SSH profile id: must match /^[a-zA-Z0-9_-]{1,64}$/');
  }
  if (typeof p.name !== 'string' || p.name.trim().length === 0) {
    throw new Error('Invalid SSH profile name: must be a non-empty string');
  }
  if (typeof p.host !== 'string' || !isValidSshHost(p.host)) {
    throw new Error(
      'Invalid SSH host: must be a valid hostname, IPv4, or IPv6 address',
    );
  }
  if (p.user !== undefined) {
    if (typeof p.user !== 'string' || !SSH_USER_RE.test(p.user)) {
      throw new Error(
        'Invalid SSH user: must match /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/',
      );
    }
  }
  if (p.port !== undefined) {
    if (
      typeof p.port !== 'number' ||
      !Number.isInteger(p.port) ||
      p.port < 1 ||
      p.port > 65535
    ) {
      throw new Error('Invalid SSH port: must be an integer between 1 and 65535');
    }
  }
  if (
    typeof p.remotePath !== 'string' ||
    p.remotePath.length === 0 ||
    FORBIDDEN_PATH_CHARS_RE.test(p.remotePath)
  ) {
    throw new Error('Invalid SSH remotePath: must be non-empty and contain no NUL/CR/LF');
  }
}

function ensureControlDir(controlDir: string): string {
  if (!existsSync(controlDir)) {
    mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(controlDir, 0o700);
  } catch {
    // Best effort on platforms that do not enforce POSIX permissions.
  }
  return controlDir;
}

function formatTarget(profile: SshWorkspaceProfile): string {
  const host = profile.host.startsWith('[') && profile.host.endsWith(']')
    ? profile.host.slice(1, -1)
    : profile.host;
  return profile.user ? `${profile.user}@${host}` : host;
}

/**
 * Build hardened argv for `ssh` (never invokes a shell and never loads private
 * keys into Vibe memory; relies on `~/.ssh/config` and `ssh-agent`).
 */
export function buildSshArgs(
  profile: SshWorkspaceProfile,
  remoteCommand?: string,
  controlDir?: string,
): string[] {
  validateSshProfile(profile);
  const ctrlDir = ensureControlDir(controlDir ?? getDefaultControlDir());
  const args: string[] = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    '-o', 'ControlMaster=auto',
    '-o', 'ControlPersist=10m',
    '-o', `ControlPath=${join(ctrlDir, '%C')}`,
  ];
  if (profile.port !== undefined) {
    args.push('-p', String(profile.port));
  }
  args.push('--', formatTarget(profile));
  if (remoteCommand !== undefined) {
    args.push(remoteCommand);
  }
  return args;
}

function runSsh(args: string[], timeoutMs: number): Promise<SshExecResult> {
  return new Promise((resolve) => {
    execFile(
      'ssh',
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errOut = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          resolve({ success: true, ok: true, output: out, stdout: out, stderr: errOut, exitCode: 0 });
          return;
        }
        const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? ((err as unknown as { code: number }).code)
          : 1;
        resolve({
          success: false,
          ok: false,
          output: out,
          stdout: out,
          stderr: errOut,
          exitCode: code,
          error: err.message,
        });
      },
    );
  });
}

export class SshWorkspaceManager {
  private readonly configPathOverride?: string;
  private readonly controlDirOverride?: string;

  constructor(opts?: SshWorkspaceManagerOptions) {
    this.configPathOverride = opts?.configPath;
    this.controlDirOverride = opts?.controlDir;
  }

  private getConfigPath(): string {
    return this.configPathOverride ?? getDefaultConfigPath();
  }

  private getControlDir(): string {
    return this.controlDirOverride ?? getDefaultControlDir();
  }

  private readProfiles(): SshWorkspaceProfile[] {
    const configPath = this.getConfigPath();
    const trust = assertUserOwnedConfig(configPath, {
      baseDir: dirname(configPath),
      allowMissing: true,
    });
    if (!trust.trusted) {
      return [];
    }
    if (!existsSync(configPath)) return [];
    try {
      const raw = readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && Array.isArray(parsed.profiles)
          ? parsed.profiles
          : [];
      return list as SshWorkspaceProfile[];
    } catch {
      return [];
    }
  }

  private writeProfiles(profiles: SshWorkspaceProfile[]): void {
    const configPath = this.getConfigPath();
    writeUserConfigAtomic(configPath, JSON.stringify({ profiles }, null, 2) + '\n');
  }

  listProfiles(): SshWorkspaceProfile[] {
    return this.readProfiles().map((p) => ({ ...p }));
  }

  getProfile(id: string): SshWorkspaceProfile | undefined {
    const found = this.readProfiles().find((p) => p.id === id);
    return found ? { ...found } : undefined;
  }

  upsertProfile(p: SshWorkspaceProfile): SshWorkspaceProfile {
    const normalized: SshWorkspaceProfile = {
      id: p.id,
      name: p.name,
      host: p.host,
      ...(p.user !== undefined ? { user: p.user } : {}),
      ...(p.port !== undefined ? { port: p.port } : {}),
      remotePath: p.remotePath,
    };
    validateSshProfile(normalized);

    const profiles = this.readProfiles();
    const idx = profiles.findIndex((existing) => existing.id === normalized.id);
    if (idx >= 0) {
      profiles[idx] = normalized;
    } else {
      profiles.push(normalized);
    }
    this.writeProfiles(profiles);
    return { ...normalized };
  }

  removeProfile(id: string): boolean {
    const profiles = this.readProfiles();
    const next = profiles.filter((p) => p.id !== id);
    if (next.length === profiles.length) return false;
    this.writeProfiles(next);
    return true;
  }

  async testConnection(id: string): Promise<SshTestResult> {
    const profile = this.getProfile(id);
    if (!profile) {
      return {
        success: false,
        ok: false,
        output: '',
        stdout: '',
        stderr: '',
        exitCode: 1,
        error: `SSH profile not found: ${id}`,
      };
    }
    const args = buildSshArgs(profile, `cd ${shellQuote(profile.remotePath)} && echo VIBE_SSH_OK && pwd`, this.getControlDir());
    const res = await runSsh(args, TEST_CONN_TIMEOUT_MS);
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const okIdx = lines.indexOf('VIBE_SSH_OK');
    const ok = res.ok && okIdx >= 0;
    const remoteCwd = okIdx >= 0 && lines[okIdx + 1] ? lines[okIdx + 1] : undefined;
    return {
      ...res,
      success: ok,
      ok,
      output: remoteCwd ?? res.stdout.trim(),
      ...(remoteCwd ? { remoteCwd } : {}),
      ...(!ok && !res.error ? { error: 'Remote did not return VIBE_SSH_OK' } : {}),
    };
  }

  async execRemote(
    id: string,
    command: string,
    timeoutMs: number = DEFAULT_EXEC_TIMEOUT_MS,
  ): Promise<SshExecResult> {
    if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
      return {
        success: false,
        ok: false,
        output: '',
        stdout: '',
        stderr: '',
        exitCode: 1,
        error: 'Invalid remote command',
      };
    }
    const profile = this.getProfile(id);
    if (!profile) {
      return {
        success: false,
        ok: false,
        output: '',
        stdout: '',
        stderr: '',
        exitCode: 1,
        error: `SSH profile not found: ${id}`,
      };
    }
    const wrappedCommand = `cd ${shellQuote(profile.remotePath)} && ${command}`;
    const args = buildSshArgs(profile, wrappedCommand, this.getControlDir());
    return runSsh(args, timeoutMs);
  }

  async disconnect(id: string): Promise<{ success: boolean; ok: boolean; error?: string }> {
    const profile = this.getProfile(id);
    if (!profile) {
      return { success: false, ok: false, error: `SSH profile not found: ${id}` };
    }
    validateSshProfile(profile);
    const ctrlDir = ensureControlDir(this.getControlDir());
    const args: string[] = [
      '-O', 'exit',
      '-o', `ControlPath=${join(ctrlDir, '%C')}`,
    ];
    if (profile.port !== undefined) {
      args.push('-p', String(profile.port));
    }
    args.push('--', formatTarget(profile));
    const res = await runSsh(args, DISCONNECT_TIMEOUT_MS);
    return res.ok
      ? { success: true, ok: true }
      : { success: false, ok: false, error: res.stderr.trim() || res.error };
  }

  async disconnectAll(): Promise<void> {
    const profiles = this.listProfiles();
    await Promise.allSettled(profiles.map((p) => this.disconnect(p.id)));
  }
}

export const sshWorkspaceManager = new SshWorkspaceManager();
