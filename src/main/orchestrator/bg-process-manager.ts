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
import {
  buildUnifiedSpawnSpec,
  recordExternalUnifiedAudit,
} from '../sandbox/unified-bash-runner';
export {
  SYSTEMD_AGENT_SLICE,
  isSystemdUserScopeAvailable,
  supportsSystemdNoExpandEnv,
  resetSystemdScopeProbeCache,
  wrapWithSystemdOomScope,
  type SystemdScopeMetadata,
} from '../sandbox/systemd-scope';

const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_CONCURRENT_PER_SESSION = 8;

export type ManagedProcessState = 'running' | 'stopping' | 'exited' | 'stopped' | 'error';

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
  containerName?: string;
}

interface ManagedProcessRecord {
  id: string;
  sessionId: string;
  label: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  ownGroup: boolean;
  backend: string;
  containerName?: string;
  containerCleanupEnv?: NodeJS.ProcessEnv;
  stopRequested: boolean;
  leaderExited: boolean;
  groupCleanupPending: boolean;
  containerCleanupPending: boolean;
  forceTimer?: ReturnType<typeof setTimeout>;
  auditClose: (exitCode: number | null, error?: string) => void;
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

  /**
   * Probe whether a detached POSIX process group has exited.
   * Only `ESRCH` confirms the group is gone; `EPERM` or success means it may still exist.
   */
  private isProcessGroupGone(pid: number): boolean {
    try {
      process.kill(-pid, 0);
      return false;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return code === 'ESRCH';
    }
  }

  private killProcessGroup(rec: ManagedProcessRecord, sig: NodeJS.Signals): void {
    if (rec.ownGroup && rec.child.pid) {
      try {
        process.kill(-rec.child.pid, sig);
        return;
      } catch {
        // Fallback to direct child signal below
      }
    }
    try {
      rec.child.kill(sig);
    } catch {
      // Already exited
    }
  }

  private maybeSettleStopped(rec: ManagedProcessRecord): void {
    if (!rec.stopRequested || !rec.leaderExited) return;
    if (rec.groupCleanupPending || rec.containerCleanupPending) return;
    if (rec.forceTimer) {
      clearTimeout(rec.forceTimer);
      rec.forceTimer = undefined;
    }
    rec.state = 'stopped';
    rec.endedAt = rec.endedAt ?? Date.now();
    processRegistry.unregister(rec.child);
    rec.auditClose(rec.exitCode);
  }

  private spawnContainerRm(rec: ManagedProcessRecord, runtime: 'docker' | 'podman', cname: string): void {
    try {
      const rmProc = spawn(runtime, ['rm', '-f', cname], {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: rec.containerCleanupEnv,
      });
      let rmStderr = '';
      rmProc.stderr?.on('data', (chunk: Buffer) => {
        if (rmStderr.length < 512) rmStderr += chunk.toString('utf-8');
      });
      rmProc.on('error', () => {
        /* keep containerCleanupPending true so forceTimer/will-quit can retry */
      });
      rmProc.on('close', (code) => {
        if (code === 0 || /no such container/i.test(rmStderr)) {
          rec.containerCleanupPending = false;
          this.maybeSettleStopped(rec);
        }
      });
    } catch {
      /* keep containerCleanupPending true */
    }
  }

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
      ...(rec.containerName ? { containerName: rec.containerName } : {}),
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
      (p) => p.sessionId === options.sessionId && (p.state === 'running' || p.state === 'stopping'),
    ).length;
    if (runningInSession >= MAX_CONCURRENT_PER_SESSION) {
      throw new Error(
        `Maximum concurrent background processes (${MAX_CONCURRENT_PER_SESSION}) reached for this session. Stop an existing process first.`,
      );
    }
    let cwdIsDir = false;
    try {
      cwdIsDir = fs.statSync(options.cwd).isDirectory();
    } catch {
      cwdIsDir = false;
    }
    if (!cwdIsDir) {
      throw new Error(`Working directory does not exist: ${options.cwd}`);
    }

    const id = `proc_${crypto.randomBytes(4).toString('hex')}`;
    const label = (options.label?.trim() || options.command.trim().slice(0, 48));

    // Route background commands through the unified runner's sandbox + systemd + audit boundary.
    // Fails closed if the configured isolation backend is unavailable or cwd is forbidden.
    // Systemd unit description intentionally omits command text (uses toolId + sessionId only).
    let spec: ReturnType<typeof buildUnifiedSpawnSpec>;
    try {
      spec = buildUnifiedSpawnSpec(['-c', options.command], {
        toolId: `process_start`,
        cwd: options.cwd,
        sessionId: options.sessionId,
        env: options.env,
        interactiveStdin: true,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      recordExternalUnifiedAudit({
        sessionId: options.sessionId,
        toolId: 'process_start',
        started: false,
        backend: 'host',
        isolated: false,
        systemdScoped: false,
        cwd: options.cwd,
        command: options.command,
        exitCode: -1,
        durationMs: 0,
        timedOut: false,
        aborted: false,
        error: message,
      });
      throw err;
    }

    const ownGroup = process.platform !== 'win32';
    const child = spawn(spec.executable, spec.args, {
      cwd: options.cwd,
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: ownGroup,
    });

    const containerCleanupEnv =
      spec.containerName && (spec.backend === 'docker' || spec.backend === 'podman')
        ? (spec.containerCleanupEnv ?? { ...spec.env })
        : undefined;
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

    const startedAt = Date.now();
    let auditedClose = false;
    const rec: ManagedProcessRecord = {
      id,
      sessionId: options.sessionId,
      label,
      command: options.command,
      cwd: options.cwd,
      child,
      ownGroup,
      backend: spec.backend,
      containerName: spec.containerName,
      containerCleanupEnv,
      stopRequested: false,
      leaderExited: false,
      groupCleanupPending: false,
      containerCleanupPending: false,
      auditClose: () => {},
      state: 'running',
      exitCode: null,
      signal: null,
      startedAt,
      endedAt: null,
      buffer: '',
      totalBytesSeen: 0,
      truncatedBytes: 0,
      isolatedWithSystemd: spec.systemdScoped,
    };

    const auditOnce = (exitCode: number | null, error?: string): void => {
      if (auditedClose) return;
      auditedClose = true;
      const actuallyStarted = typeof child.pid === 'number' && child.pid > 0 && (!error || exitCode !== null);
      recordExternalUnifiedAudit({
        sessionId: options.sessionId,
        toolId: 'process_start',
        started: actuallyStarted,
        unit: actuallyStarted ? spec.unitName : undefined,
        slice: actuallyStarted && spec.systemdScoped ? 'vibe-agent.slice' : undefined,
        backend: spec.backend,
        isolated: actuallyStarted ? spec.isolated : false,
        systemdScoped: actuallyStarted ? spec.systemdScoped : false,
        cwd: options.cwd,
        command: options.command,
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        aborted: rec.stopRequested || rec.state === 'stopped',
        ...(error ? { error } : {}),
      });
    };
    rec.auditClose = auditOnce;
    this.processes.set(id, rec);

    // Record startup audit entry immediately so running background processes are
    // visible in the audit log right away without suppressing the close-time entry.
    if (typeof child.pid === 'number' && child.pid > 0) {
      recordExternalUnifiedAudit({
        sessionId: options.sessionId,
        toolId: 'process_start',
        started: true,
        unit: spec.unitName,
        slice: spec.systemdScoped ? 'vibe-agent.slice' : undefined,
        backend: spec.backend,
        isolated: spec.isolated,
        systemdScoped: spec.systemdScoped,
        cwd: options.cwd,
        command: options.command,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        aborted: false,
      });
    }

    child.stdout?.on('data', (chunk: Buffer) => this.appendOutput(rec, chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.appendOutput(rec, chunk));
    child.on('error', (err) => {
      rec.leaderExited = true;
      rec.groupCleanupPending = false;
      this.appendOutput(rec, Buffer.from(`\n[process error: ${err.message}]\n`));
      if (rec.containerCleanupPending) {
        rec.endedAt = rec.endedAt ?? Date.now();
        return;
      }
      if (rec.forceTimer) {
        clearTimeout(rec.forceTimer);
        rec.forceTimer = undefined;
      }
      rec.state = rec.stopRequested ? 'stopped' : 'error';
      rec.endedAt = Date.now();
      processRegistry.unregister(child);
      auditOnce(null, err.message);
    });
    child.on('exit', (code, sig) => {
      rec.leaderExited = true;
      rec.exitCode = code;
      rec.signal = sig ? String(sig) : null;
      if (rec.stopRequested) {
        if (rec.groupCleanupPending) {
          if (!rec.ownGroup || !rec.child.pid || this.isProcessGroupGone(rec.child.pid)) {
            rec.groupCleanupPending = false;
          }
        }
        // Settle once leader exited AND both group & container cleanup are confirmed,
        // even if a descendant kept stdio pipes open preventing Node's `close` event.
        this.maybeSettleStopped(rec);
      }
    });
    child.on('close', (code, sig) => {
      rec.leaderExited = true;
      rec.exitCode = code;
      rec.signal = sig ? String(sig) : null;
      if (rec.stopRequested) {
        if (rec.groupCleanupPending) {
          if (!rec.ownGroup || !rec.child.pid || this.isProcessGroupGone(rec.child.pid)) {
            rec.groupCleanupPending = false;
          }
        }
        // Do not clear `groupCleanupPending` or `containerCleanupPending` on `close`:
        // if descendants or a runtime container are still active, `forceTimer` remains
        // armed independently of `rec.state` to escalate SIGKILL / `rm -f`.
        if (!rec.containerCleanupPending && !rec.groupCleanupPending) {
          this.maybeSettleStopped(rec);
        } else if (!rec.containerCleanupPending) {
          // Local stdio closed and no container pending, but process group still alive:
          // mark stopped only once `forceTimer` finishes group cleanup, or if already settled.
          rec.endedAt = rec.endedAt ?? Date.now();
        }
        return;
      }
      if (rec.forceTimer) {
        clearTimeout(rec.forceTimer);
        rec.forceTimer = undefined;
      }
      rec.state = 'exited';
      rec.endedAt = Date.now();
      processRegistry.unregister(child);
      auditOnce(code);
    });

    log.info(
      `[BgProcessManager] Started ${id} (pid=${child.pid ?? 'n/a'}, backend=${spec.backend}, isolated=${spec.isolated}, systemd=${spec.systemdScoped}${spec.containerName ? `, container=${spec.containerName}` : ''})`,
    );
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
    if (rec.state === 'running' || rec.state === 'stopping') {
      rec.stopRequested = true;
      rec.state = 'stopping';
      if (rec.ownGroup && rec.child.pid) {
        rec.groupCleanupPending = !this.isProcessGroupGone(rec.child.pid);
      } else {
        rec.groupCleanupPending = !rec.leaderExited;
      }

      // If backed by a runtime-owned container (docker/podman), target the named
      // container using the launch environment/context so stopping/killing the local
      // client never orphans a running container and never treats local signals as
      // confirmation that the container stopped.
      const isContainer = Boolean(
        rec.containerName && (rec.backend === 'docker' || rec.backend === 'podman'),
      );
      if (isContainer) {
        rec.containerCleanupPending = true;
        const runtime = rec.backend as 'docker' | 'podman';
        const cname = rec.containerName!;
        try {
          const stopProc = spawn(runtime, ['stop', '-t', '2', cname], {
            stdio: 'ignore',
            env: rec.containerCleanupEnv,
          });
          stopProc.on('error', () => {
            this.spawnContainerRm(rec, runtime, cname);
          });
          stopProc.on('close', (code) => {
            if (code === 0) {
              rec.containerCleanupPending = false;
              this.maybeSettleStopped(rec);
            } else {
              this.spawnContainerRm(rec, runtime, cname);
            }
          });
        } catch {
          this.spawnContainerRm(rec, runtime, cname);
        }
      }

      this.killProcessGroup(rec, 'SIGTERM');

      if (!rec.forceTimer) {
        // Track pending process-group and container cleanup independently of `rec.state`
        // and `rec.child.exitCode`: even if the leader has already exited or `close` fired,
        // surviving group descendants still receive SIGKILL and lingering pipes are destroyed
        // so stopped records stop counting toward `MAX_CONCURRENT_PER_SESSION`.
        rec.forceTimer = setTimeout(() => {
          rec.forceTimer = undefined;
          if (rec.containerCleanupPending && rec.containerName && (rec.backend === 'docker' || rec.backend === 'podman')) {
            this.spawnContainerRm(rec, rec.backend, rec.containerName);
          }
          if (rec.groupCleanupPending) {
            const gone =
              rec.ownGroup && rec.child.pid
                ? this.isProcessGroupGone(rec.child.pid)
                : rec.leaderExited;
            if (!gone) {
              this.killProcessGroup(rec, 'SIGKILL');
            }
            rec.groupCleanupPending = false;
          }
          rec.child.stdin?.destroy();
          rec.child.stdout?.destroy();
          rec.child.stderr?.destroy();
          if (rec.leaderExited) {
            this.maybeSettleStopped(rec);
          }
        }, 2000);
        if (typeof rec.forceTimer.unref === 'function') rec.forceTimer.unref();
      }
      // Do NOT unregister rec.child or mark terminal 'stopped' until exit and
      // group/container cleanup are confirmed so repeated stop() calls can retry
      // termination and will-quit cleanup stays armed.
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
      if (rec.sessionId === sessionId && (rec.state === 'running' || rec.state === 'stopping')) {
        this.stop(rec.id);
        count++;
      }
    }
    return count;
  }

  resetForTests(): void {
    for (const rec of this.processes.values()) {
      if (rec.forceTimer) {
        clearTimeout(rec.forceTimer);
        rec.forceTimer = undefined;
      }
      if (rec.state === 'running' || rec.state === 'stopping') this.stop(rec.id);
      if (rec.forceTimer) {
        clearTimeout(rec.forceTimer);
        rec.forceTimer = undefined;
      }
    }
    this.processes.clear();
  }
}

export const bgProcessManager = new BgProcessManager();
