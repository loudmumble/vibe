/**
 * loop-manager.ts — the fleet loop registry.
 *
 * Each marshald-dispatched loop gets its own attenuated child identity (minted via
 * darkwarden, capabilities ⊆ vibe's) and its own ClaudeCodeBridge instance. The
 * child's granted capabilities are translated into the claude CLI's --allowedTools,
 * so a loop can never use a tool darkwarden did not grant. Per-turn progress is
 * pushed to marshald's notification bus for live monitoring; the child name is the
 * handle an operator revokes to reap exactly that loop.
 */

import * as https from 'https';
import { randomBytes } from 'crypto';
import log from 'electron-log';
import {
  ClaudeCodeBridge,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  EXEC_TOOLS,
  type CCStreamEvent,
  type CCAssistantEvent,
  type CCResultEvent,
  type CCTextBlock,
} from '../claudecode-bridge';
import * as dw from './darkwarden-client';
import {
  CAP_LOOP_EXECUTE,
  CAP_TOOLS_READ,
  CAP_TOOLS_WRITE,
  CAP_TOOLS_EXEC,
  type FleetConfig,
  type LoopParams,
  type LoopSnapshot,
  type LoopStatus,
} from './types';

interface LoopRecord {
  loopId: string;
  childName: string;
  taskId: string;
  bridge: ClaudeCodeBridge;
  status: LoopStatus;
  workspace: string;
  capabilities: string[];
  allowedTools: string[];
  startedAt: number;
  endedAt?: number;
  output: string;
  error?: string;
  exitCode?: number | null;
  numTurns?: number;
}

/** Map a granted capability set to the concrete claude tool names it authorizes. */
export function deriveAllowedTools(caps: string[]): string[] {
  const tools = new Set<string>();
  if (caps.includes(CAP_TOOLS_READ)) READ_ONLY_TOOLS.forEach((t) => tools.add(t));
  if (caps.includes(CAP_TOOLS_WRITE)) WRITE_TOOLS.forEach((t) => tools.add(t));
  if (caps.includes(CAP_TOOLS_EXEC)) EXEC_TOOLS.forEach((t) => tools.add(t));
  return [...tools];
}

const MAX_TERMINAL_LOOPS = 100;

export class LoopManager {
  private readonly loops = new Map<string, LoopRecord>();
  private readonly maxTerminalLoops: number;

  constructor(
    private readonly cfg: FleetConfig,
    /** Accessor for vibe's current SVID (rotates on renewal). */
    private readonly getSVID: () => dw.SVID | null,
    options?: { maxTerminalLoops?: number },
  ) {
    this.maxTerminalLoops = options?.maxTerminalLoops ?? MAX_TERMINAL_LOOPS;
  }

  /** Identity name of the parent (this agent), used by the reaper for whole-agent revoke. */
  parentName(): string | null {
    return this.getSVID()?.name ?? null;
  }

  /**
   * Launch a new loop: mint an attenuated child identity, derive its allowed tools,
   * and start a dedicated claude-code bridge. Returns immediately (async dispatch);
   * the caller polls status() / watches the marshald notification stream.
   */
  async launch(params: LoopParams): Promise<{ loopId: string; childName: string }> {
    const svid = this.getSVID();
    if (!svid) {
      throw new Error('fleet: no SVID — vibe is not enrolled with darkwarden');
    }
    if (!svid.capabilities.includes(CAP_LOOP_EXECUTE)) {
      throw new Error(`fleet: identity ${svid.name} lacks ${CAP_LOOP_EXECUTE} capability`);
    }
    if (!params.workspace || !params.prompt) {
      throw new Error('fleet: workspace and prompt are required');
    }

    // Requested child caps default to the tool caps vibe itself holds. darkwarden
    // rejects (403) any request exceeding the parent's grant — attenuation is the
    // authority's call, not ours.
    const parentToolCaps = svid.capabilities.filter(
      (c) => c === CAP_TOOLS_READ || c === CAP_TOOLS_WRITE || c === CAP_TOOLS_EXEC,
    );
    const requested = params.capabilities && params.capabilities.length > 0
      ? params.capabilities
      : parentToolCaps;

    const childName = `${svid.name}-loop-${randomBytes(4).toString('hex')}`;
    const grant = await dw.mintChild(this.cfg.darkwardenURL, svid, childName, requested);
    const allowedTools = deriveAllowedTools(grant.capabilities);

    const loopId = childName;
    const taskId = params.taskId || loopId;

    const bridge = new ClaudeCodeBridge({
      cwd: params.workspace,
      allowedTools,
      // 'default' (not bypass): only the granted tools are auto-approved; the
      // capability grant is the security boundary, never circumvented.
      permissionMode: 'default',
      model: params.model,
      sessionName: childName,
    });

    const rec: LoopRecord = {
      loopId,
      childName,
      taskId,
      bridge,
      status: 'running',
      workspace: params.workspace,
      capabilities: grant.capabilities,
      allowedTools,
      startedAt: Date.now(),
      output: '',
    };
    this.loops.set(loopId, rec);
    this.wire(rec);
    this.pruneTerminalLoops();

    log.info(`[fleet] launching loop ${loopId} caps=[${grant.capabilities.join(',')}] tools=[${allowedTools.join(',')}]`);
    this.ingest(rec, 'loop.started', `Loop ${loopId} started in ${params.workspace}`);
    bridge.send(params.prompt);

    return { loopId, childName };
  }

  private wire(rec: LoopRecord): void {
    rec.bridge.on('event', (event: CCStreamEvent) => {
      if (event.type === 'assistant') {
        const text = (event as CCAssistantEvent).message.content
          .filter((b): b is CCTextBlock => b.type === 'text')
          .map((b) => b.text)
          .join('');
        if (text) {
          rec.output += text;
          this.ingest(rec, 'loop.turn', text.slice(0, 2000));
        }
      } else if (event.type === 'result') {
        const r = event as CCResultEvent;
        rec.numTurns = r.num_turns;
        if (r.result) rec.output = r.result;
      }
    });

    rec.bridge.on('stderr', (text: string) => {
      log.debug(`[fleet] loop ${rec.loopId} stderr: ${text.trim()}`);
    });

    // Always attach an error listener so EventEmitter never throws an unhandled
    // 'error' exception and crashes the Electron main process (D-33).
    rec.bridge.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[fleet] loop ${rec.loopId} bridge error: ${msg}`);
      if (!rec.error) rec.error = msg;
    });

    rec.bridge.on('status', (status: { running: boolean; exitCode?: number | null; error?: string; aborted?: boolean }) => {
      if (status.running) return;
      // Terminal: finalize once.
      if (rec.status !== 'running') return;
      rec.endedAt = Date.now();
      rec.exitCode = status.exitCode ?? null;
      if (status.aborted) {
        rec.status = 'aborted';
        rec.error = rec.error || 'aborted';
      } else if (status.error || rec.error || (status.exitCode != null && status.exitCode !== 0)) {
        rec.status = 'failed';
        rec.error = status.error || rec.error || `claude exited with code ${status.exitCode}`;
      } else {
        rec.status = 'completed';
      }
      log.info(`[fleet] loop ${rec.loopId} → ${rec.status}`);
      this.ingest(
        rec,
        `loop.${rec.status}`,
        rec.error ? `Loop ${rec.loopId} ${rec.status}: ${rec.error}` : `Loop ${rec.loopId} completed`,
      );
      this.pruneTerminalLoops();
    });
  }

  /** Evict oldest finished (non-running) loop records so memory stays bounded. */
  private pruneTerminalLoops(): void {
    const terminal: LoopRecord[] = [];
    for (const rec of this.loops.values()) {
      if (rec.status !== 'running') terminal.push(rec);
    }
    if (terminal.length <= this.maxTerminalLoops) return;
    terminal.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    const toEvict = terminal.length - this.maxTerminalLoops;
    for (let i = 0; i < toEvict; i++) {
      this.loops.delete(terminal[i].loopId);
    }
  }

  status(loopId: string): LoopSnapshot | null {
    const rec = this.loops.get(loopId);
    return rec ? this.snapshot(rec) : null;
  }

  list(): LoopSnapshot[] {
    return [...this.loops.values()].map((r) => this.snapshot(r));
  }

  /** Abort a single loop (SIGTERM via the bridge → reaped through ProcessRegistry). */
  abort(loopId: string): boolean {
    const rec = this.loops.get(loopId);
    if (!rec || rec.status !== 'running') return false;
    log.info(`[fleet] aborting loop ${loopId}`);
    rec.bridge.abort();
    return true;
  }

  /**
   * Reap loops whose child identity (or vibe itself) appears on the denylist. This
   * is the operator kill path: revoke → the poller calls reap → the loop's claude
   * process is terminated. Revoking the parent reaps every loop.
   */
  reap(deniedNames: Set<string>): void {
    const parent = this.parentName();
    const parentRevoked = parent != null && deniedNames.has(parent);
    for (const rec of this.loops.values()) {
      if (rec.status !== 'running') continue;
      if (parentRevoked || deniedNames.has(rec.childName)) {
        log.warn(`[fleet] revocation reap: loop ${rec.loopId} (parentRevoked=${parentRevoked})`);
        rec.bridge.abort();
      }
    }
  }

  /** Abort every running loop (called on app teardown). */
  abortAll(): void {
    for (const rec of this.loops.values()) {
      if (rec.status === 'running') rec.bridge.abort();
    }
  }

  private snapshot(r: LoopRecord): LoopSnapshot {
    return {
      loopId: r.loopId,
      childName: r.childName,
      taskId: r.taskId,
      status: r.status,
      workspace: r.workspace,
      capabilities: r.capabilities,
      allowedTools: r.allowedTools,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      output: r.output,
      error: r.error,
      exitCode: r.exitCode,
      numTurns: r.numTurns,
    };
  }

  /** Best-effort push of a progress event to marshald's notification bus (mutual TLS). */
  private ingest(rec: LoopRecord, eventType: string, message: string): void {
    const svid = this.getSVID();
    if (!this.cfg.marshaldURL || !svid) return;
    let target: URL;
    try {
      target = new URL(this.cfg.marshaldURL + '/notifications');
    } catch {
      return;
    }
    const level = rec.status === 'failed' ? 'critical' : 'info';
    const payload = JSON.stringify({
      source: svid.name,
      level,
      title: `${eventType}: ${rec.loopId}`,
      message,
      metadata: { task_id: rec.taskId, loop_id: rec.loopId, event_type: eventType, status: rec.status },
    });
    const req = https.request(
      {
        method: 'POST',
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        minVersion: 'TLSv1.3',
        cert: svid.certPEM,
        key: svid.keyPEM,
        ca: [svid.caPEM],
        headers: { 'Content-Type': 'application/json' },
        timeout: 10_000,
      },
      (res) => {
        res.resume();
      },
    );
    req.on('error', (e) => log.debug(`[fleet] ingest failed: ${e.message}`));
    req.on('timeout', () => req.destroy());
    req.write(payload);
    req.end();
  }
}
