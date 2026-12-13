/**
 * bg-process-manager.ts — Managed background processes for agent sessions.
 *
 * Lets agents start, inspect, send stdin to, list, and stop long-running child
 * processes (dev servers, test watchers, tailers) without blocking the tool
 * loop or leaving orphan daemons behind on quit.
 *
 * Security & resource hygiene:
 *   - Every spawned process is registered in `processRegistry` for `will-quit` cleanup.
 *   - Linux host processes are wrapped with `systemd-run --user --scope --quiet --collect --property=OOMPolicy=kill`
 *     when available so OOM kills stay isolated to the child scope.
 *   - GitHub credential env vars are scrubbed from child environments.
 *   - Output is ring-buffered (256 KB cap per process) and passed through `redactSecrets`.
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import log from 'electron-log';
import { processRegistry } from '../process-registry';
import { redactSecrets } from './secret-redactor';

const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_CONCURRENT_PER_SESSION = 8;
const GH_TOKEN_VALUE_RE = /(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/;
const GH_TOKEN_NAME_DENYLIST = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITHUB_PAT',
]);

let cachedSystemdRunAvailable: boolean | null = null;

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

/** Reset cached systemd probe (for tests). */
export function resetSystemdScopeProbeCache(override?: boolean | null): void {
  cachedSystemdRunAvailable = override === undefined ? null : override;
}

export const SYSTEMD_AGENT_SLICE = 'vibe-agent.slice';

export interface SystemdScopeMetadata {
  slice?: string;
  unitName?: string;
  description?: string;
  forceAvailable?: boolean;
}

function sanitizeSystemdToken(raw: string, maxLen = 48): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'task').slice(0, maxLen);
}

/**
 * Wrap a Linux command invocation in a transient user systemd scope with
 * `OOMPolicy=kill` and optional `vibe-agent.slice` / unit attribution when
 * available, otherwise return the original command.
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

function scrubEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [k, v] of Object.entries(safe)) {
    if (GH_TOKEN_NAME_DENYLIST.has(k) || (v && GH_TOKEN_VALUE_RE.test(v))) {
      delete safe[k];
    }
  }
  delete safe.VIBE_SUDO_PASSWORD;
  return safe;
}

export type ManagedProcessState = 'running' | 'exited' | 'stopped' | 'error';

export interface ManagedProcessSummary {
  id: string;
  sessionId: string;
  label: string;
  command: string;
  cwd: string;
  pid: number | null;
  state: ManagedProcessState;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  outputBytes: number;
  truncatedBytes: number;
  isolatedWithSystemd: boolean;
}

interface ManagedProcessRecord {
  id: string;
  sessionId: string;
  label: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  ownGroup: boolean;
  state: ManagedProcessState;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  buffer: string;
  totalBytesSeen: number;
  truncatedBytes: number;
  isolatedWithSystemd: boolean;
}

export interface StartProcessOptions {
  sessionId: string;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  label?: string;
}

export interface ProcessOutputResult {
  summary: ManagedProcessSummary;
  output: string;
  nextOffset: number;
  truncated: boolean;
}

class BgProcessManager {
  private processes = new Map<string, ManagedProcessRecord>();

  private toSummary(rec: ManagedProcessRecord): ManagedProcessSummary {
    return {
      id: rec.id,
      sessionId: rec.sessionId,
      label: rec.label,
      command: rec.command,
      cwd: rec.cwd,
      pid: rec.child.pid ?? null,
      state: rec.state,
      exitCode: rec.exitCode,
      signal: rec.signal,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      outputBytes: rec.buffer.length,
      truncatedBytes: rec.truncatedBytes,
      isolatedWithSystemd: rec.isolatedWithSystemd,
    };
  }

  private appendOutput(rec: ManagedProcessRecord, chunk: Buffer): void {
    const text = chunk.toString('utf-8');
    rec.totalBytesSeen += Buffer.byteLength(text, 'utf-8');
    rec.buffer += text;
    if (rec.buffer.length > MAX_BUFFER_BYTES) {
      const overflow = rec.buffer.length - MAX_BUFFER_BYTES;
      rec.buffer = rec.buffer.slice(overflow);
      rec.truncatedBytes += overflow;
    }
  }

  start(options: StartProcessOptions): ManagedProcessSummary {
    const runningInSession = Array.from(this.processes.values()).filter(
      (p) => p.sessionId === options.sessionId && p.state === 'running',
    ).length;
    if (runningInSession >= MAX_CONCURRENT_PER_SESSION) {
      throw new Error(
        `Maximum concurrent background processes (${MAX_CONCURRENT_PER_SESSION}) reached for this session. Stop an existing process first.`,
      );
    }
    if (!fs.existsSync(options.cwd)) {
      throw new Error(`Working directory does not exist: ${options.cwd}`);
    }

    const id = `proc_${crypto.randomBytes(4).toString('hex')}`;
    const label = (options.label?.trim() || options.command.trim().slice(0, 48));
    const safeEnv = scrubEnv({ ...process.env, ...(options.env ?? {}) });
    const wrapped = wrapWithSystemdOomScope('/bin/bash', ['-c', options.command], {
      slice: SYSTEMD_AGENT_SLICE,
      unitName: `vibe-bg-${id}.scope`,
      description: `Vibe Agent BG [${id}]: ${label.slice(0, 60)}`,
    });
    const ownGroup = process.platform !== 'win32';

    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: options.cwd,
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: ownGroup,
    });
    processRegistry.register(child);

    const rec: ManagedProcessRecord = {
      id,
      sessionId: options.sessionId,
      label,
      command: options.command,
      cwd: options.cwd,
      child,
      ownGroup,
      state: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: null,
      buffer: '',
      totalBytesSeen: 0,
      truncatedBytes: 0,
      isolatedWithSystemd: wrapped.isolatedWithSystemd,
    };
    this.processes.set(id, rec);

    child.stdout?.on('data', (chunk: Buffer) => this.appendOutput(rec, chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.appendOutput(rec, chunk));
    child.on('error', (err) => {
      rec.state = 'error';
      rec.endedAt = Date.now();
      this.appendOutput(rec, Buffer.from(`\n[process error: ${err.message}]\n`));
      processRegistry.unregister(child);
    });
    child.on('close', (code, sig) => {
      if (rec.state === 'running') {
        rec.state = 'exited';
      }
      rec.exitCode = code;
      rec.signal = sig ? String(sig) : null;
      rec.endedAt = Date.now();
      processRegistry.unregister(child);
    });

    log.info(`[BgProcessManager] Started ${id} (pid=${child.pid ?? 'n/a'}, systemd=${wrapped.isolatedWithSystemd}): ${label}`);
    return this.toSummary(rec);
  }

  getOutput(
    id: string,
    opts: { offset?: number; tailLines?: number } = {},
  ): ProcessOutputResult | null {
    const rec = this.processes.get(id);
    if (!rec) return null;

    const redacted = redactSecrets(rec.buffer);
    let output = redacted;
    if (typeof opts.offset === 'number' && opts.offset > 0) {
      const relativeOffset = Math.max(0, opts.offset - rec.truncatedBytes);
      output = redacted.slice(relativeOffset);
    } else if (typeof opts.tailLines === 'number' && opts.tailLines > 0) {
      const lines = redacted.split('\n');
      output = lines.slice(-opts.tailLines).join('\n');
    }

    return {
      summary: this.toSummary(rec),
      output,
      nextOffset: rec.truncatedBytes + redacted.length,
      truncated: rec.truncatedBytes > 0,
    };
  }

  sendInput(id: string, input: string, appendNewline = true): boolean {
    const rec = this.processes.get(id);
    if (!rec || rec.state !== 'running' || !rec.child.stdin || rec.child.stdin.destroyed) {
      return false;
    }
    const payload = appendNewline && !input.endsWith('\n') ? `${input}\n` : input;
    rec.child.stdin.write(payload, 'utf-8');
    return true;
  }

  stop(id: string): ManagedProcessSummary | null {
    const rec = this.processes.get(id);
    if (!rec) return null;
    if (rec.state === 'running') {
      rec.state = 'stopped';
      rec.endedAt = Date.now();
      const killGroup = (sig: NodeJS.Signals) => {
        if (rec.ownGroup && rec.child.pid) {
          try { process.kill(-rec.child.pid, sig); return; } catch { /* fallback */ }
        }
        try { rec.child.kill(sig); } catch { /* already gone */ }
      };
      killGroup('SIGTERM');
      const forceTimer = setTimeout(() => {
        if (rec.child.exitCode === null && !rec.child.killed) {
          killGroup('SIGKILL');
        }
      }, 2000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
      processRegistry.unregister(rec.child);
    }
    return this.toSummary(rec);
  }

  list(sessionId?: string): ManagedProcessSummary[] {
    const all = Array.from(this.processes.values());
    const filtered = sessionId ? all.filter((r) => r.sessionId === sessionId) : all;
    return filtered.map((r) => this.toSummary(r));
  }

  stopAllForSession(sessionId: string): number {
    let count = 0;
    for (const rec of this.processes.values()) {
      if (rec.sessionId === sessionId && rec.state === 'running') {
        this.stop(rec.id);
        count++;
      }
    }
    return count;
  }

  resetForTests(): void {
    for (const rec of this.processes.values()) {
      if (rec.state === 'running') this.stop(rec.id);
    }
    this.processes.clear();
  }
}

export const bgProcessManager = new BgProcessManager();
