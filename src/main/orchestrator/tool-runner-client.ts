/**
 * tool-runner-client.ts — sends file, shell and git tool calls to the
 * vibe-agent tool runner service, so they run with that account's permissions.
 *
 * Modes (Settings ▸ Permissions ▸ Tool runner, stored in permissions.json):
 *   auto     — default. If the service is installed (/etc/vibe/tool-runner.json),
 *              these tools ALWAYS go through it; when it cannot be reached the
 *              call is refused, never silently run as the user. If it is not
 *              installed, tools run in the app as before.
 *   required — like auto, but refuses even when the service is not installed.
 *   off      — run in the app as the user (the behaviour before the runner).
 *
 * The app still makes every decision (approvals, rules, blocklists, the path
 * jail with the user's folder grants); the runner adds the OS boundary.
 */

import * as fs from 'fs';
import * as net from 'net';
import log from 'electron-log';
import type { ToolContext, ToolDefinition, ToolResult } from './types';
import { isPathAllowed, pathDeniedMessage } from './tools/path-jail';
import { checkHardenedShellFloor, checkUnattendedShippingGuard } from './unattended-guard';
import type { PathAccess } from './permission-store';
import {
  DEFAULT_TOOL_RUNNER_SOCKET,
  RUNNER_PASSTHROUGH_ENV,
  RUNNER_TOOL_IDS,
  TOOL_RUNNER_CONFIG_PATH,
  TOOL_RUNNER_PROTOCOL,
  type RunnerPong,
  type RunnerRequest,
  type RunnerResponse,
} from '../tool-runner/protocol';

export type ToolRunnerMode = 'auto' | 'required' | 'off';

export interface ToolRunnerStatus {
  /** The setup script has installed the service. */
  installed: boolean;
  /** A ping got an answer. */
  available: boolean;
  socketPath: string;
  user?: string;
  uid?: number;
  version?: string;
  /** Why it is not available, in words for the user. */
  error?: string;
}

const RUNNER_TOOLS = new Set(RUNNER_TOOL_IDS);

/** Which argument names the path a tool works on (checked against the jail here). */
const TOOL_PATHS: Readonly<Record<string, { arg: string; access: PathAccess; kind: 'path' | 'directory' }>> = {
  read_file: { arg: 'path', access: 'read', kind: 'path' },
  write_file: { arg: 'path', access: 'write', kind: 'path' },
  edit_file: { arg: 'path', access: 'write', kind: 'path' },
  list_dir: { arg: 'path', access: 'read', kind: 'directory' },
  glob: { arg: 'path', access: 'read', kind: 'directory' },
  search_code: { arg: 'directory', access: 'read', kind: 'directory' },
  binary_analyze: { arg: 'path', access: 'read', kind: 'path' },
  decompile: { arg: 'path', access: 'read', kind: 'path' },
  callgraph_analyze: { arg: 'path', access: 'read', kind: 'path' },
  hex_inspect: { arg: 'path', access: 'read', kind: 'path' },
  rop_gadgets: { arg: 'path', access: 'read', kind: 'path' },
  gdb_run: { arg: 'path', access: 'read', kind: 'path' },
};

interface RunnerConfigFile { socket?: string; user?: string }

const configFileCache = new Map<string, { mtimeMs: number; size: number; value: RunnerConfigFile | null }>();

function readConfig(configPath: string): RunnerConfigFile | null {
  try {
    let st: fs.Stats;
    try {
      st = fs.statSync(configPath);
    } catch {
      configFileCache.set(configPath, { mtimeMs: -1, size: -1, value: null });
      return null;
    }
    const cached = configFileCache.get(configPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.value;
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as RunnerConfigFile;
    configFileCache.set(configPath, { mtimeMs: st.mtimeMs, size: st.size, value: parsed });
    return parsed;
  } catch (err: unknown) {
    log.warn(`[ToolRunner] Could not read ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

function describeConnectError(err: unknown, socketPath: string): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES') {
    return `permission denied on ${socketPath}. Your account is not in the "vibe" group yet in this session — ` +
      `log out and back in (or reboot) after installing the service`;
  }
  if (code === 'ENOENT' || code === 'ECONNREFUSED') {
    return `the service is not running (${socketPath} is missing). Start it with: sudo systemctl start vibe-tool-runner`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** One request over one connection. `signal` aborting closes it, which cancels the call. */
function request(
  socketPath: string,
  req: RunnerRequest,
  signal?: AbortSignal,
  connectTimeoutMs = 3000,
  replyTimeoutMs?: number,
): Promise<RunnerResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    let settled = false;
    let replyTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (replyTimer) clearTimeout(replyTimer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => { socket.destroy(); finish(() => reject(new Error('aborted'))); };
    const connectTimer = setTimeout(() => {
      socket.destroy();
      finish(() => reject(new Error('timed out connecting to the tool runner')));
    }, connectTimeoutMs);
    if (typeof replyTimeoutMs === 'number' && replyTimeoutMs > 0) {
      replyTimer = setTimeout(() => {
        socket.destroy();
        finish(() => reject(new Error('timed out waiting for a reply from the tool runner')));
      }, replyTimeoutMs);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('connect', () => {
      clearTimeout(connectTimer);
      socket.write(JSON.stringify(req) + '\n');
    });
    socket.on('data', (chunk: Buffer) => {
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) {
        chunks.push(chunk);
        return;
      }
      if (nl > 0) chunks.push(chunk.subarray(0, nl));
      const line = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      socket.destroy();
      finish(() => {
        try { resolve(JSON.parse(line) as RunnerResponse); } catch (_e: unknown) { reject(new Error('Malformed reply from the tool runner')); }
      });
    });
    socket.on('error', (err) => finish(() => reject(err)));
    socket.on('close', () => finish(() => reject(new Error('The tool runner closed the connection without a reply'))));
  });
}

export class ToolRunnerClient {
  private cached: { at: number; status: ToolRunnerStatus } | null = null;
  private statusInFlight: Promise<ToolRunnerStatus> | null = null;
  private warnedFallback = false;

  constructor(
    private readonly configPath: string = TOOL_RUNNER_CONFIG_PATH,
    private readonly defaultSocket: string = DEFAULT_TOOL_RUNNER_SOCKET,
  ) {}

  private socketPath(): string {
    return process.env.VIBE_TOOL_RUNNER_SOCKET || readConfig(this.configPath)?.socket || this.defaultSocket;
  }

  /** Whether the setup script installed the service on this machine. */
  isInstalled(): boolean {
    return !!process.env.VIBE_TOOL_RUNNER_SOCKET || readConfig(this.configPath) !== null;
  }

  /** Ping the service (cached for a few seconds, deduplicated across concurrent callers). */
  async status(force = false): Promise<ToolRunnerStatus> {
    if (!force && this.cached && Date.now() - this.cached.at < 5000) return this.cached.status;
    if (!force && this.statusInFlight) return this.statusInFlight;
    const promise = this._probeStatus();
    this.statusInFlight = promise;
    try {
      return await promise;
    } finally {
      if (this.statusInFlight === promise) {
        this.statusInFlight = null;
      }
    }
  }

  private async _probeStatus(): Promise<ToolRunnerStatus> {
    const socketPath = this.socketPath();
    const installed = this.isInstalled();
    let status: ToolRunnerStatus;
    try {
      const res = await request(socketPath, { type: 'ping' }, undefined, 1500, 1500);
      if (res.type !== 'pong') throw new Error('Unexpected reply to ping');
      const pong = res as RunnerPong;
      status = pong.protocol === TOOL_RUNNER_PROTOCOL
        ? { installed, available: true, socketPath, user: pong.user, uid: pong.uid, version: pong.version }
        : { installed, available: false, socketPath, user: pong.user, version: pong.version,
            error: `the service speaks protocol ${pong.protocol}, this app ${TOOL_RUNNER_PROTOCOL} — re-run the installer to update it` };
    } catch (err: unknown) {
      status = { installed, available: false, socketPath, error: describeConnectError(err, socketPath) };
    }
    this.cached = { at: Date.now(), status };
    return status;
  }

  /** Should this tool go to the runner? true / false, or a refusal message. */
  async route(toolId: string, mode: ToolRunnerMode): Promise<true | false | string> {
    if (mode === 'off' || !RUNNER_TOOLS.has(toolId)) return false;
    if (mode === 'auto' && !this.isInstalled()) return false;
    const st = await this.status();
    if (st.available) return true;
    if (st.installed || mode === 'required') {
      return `Not run: Vibe runs file, shell and git tools as the vibe-agent service account, but could not reach it: ${st.error ?? 'unknown error'}. ` +
        `Tell the user; they can fix the service or set Settings ▸ Permissions ▸ Tool runner to "off".`;
    }
    if (!this.warnedFallback) {
      this.warnedFallback = true;
      log.warn('[ToolRunner] Service not installed — tools run in the app as the current user');
    }
    return false;
  }

  /** Run a tool in the service. The path jail and non-waivable guards are checked here before crossing the socket. */
  async execute(tool: ToolDefinition, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (tool.id === 'bash' && typeof args.command === 'string') {
      const floor = checkHardenedShellFloor(args.command);
      if (floor.blocked) {
        return { success: false, output: `${floor.reason}\nDo not retry the same command — it will be blocked again.` };
      }
    }
    const unattendedVerdict = checkUnattendedShippingGuard(tool.id, args, ctx.unattended);
    if (unattendedVerdict.blocked) {
      return { success: false, output: unattendedVerdict.reason ?? 'Command blocked in unattended mode.' };
    }
    const p = TOOL_PATHS[tool.id];
    if (p) {
      const raw = typeof args[p.arg] === 'string' && (args[p.arg] as string) ? (args[p.arg] as string) : '.';
      if (!isPathAllowed(raw, ctx, p.access)) return { success: false, output: pathDeniedMessage(raw, ctx, p.kind) };
    }
    if ((tool.id === 'bash' || tool.id.startsWith('git_')) && typeof args.cwd === 'string' && args.cwd.trim()) {
      const readOnlyGitTools = new Set(['git_status', 'git_diff', 'git_log', 'git_fetch']);
      const requiredAccess: PathAccess = readOnlyGitTools.has(tool.id) ? 'read' : 'write';
      if (!isPathAllowed(args.cwd, ctx, requiredAccess)) {
        return { success: false, output: pathDeniedMessage(args.cwd, ctx, 'directory') };
      }
    }
    const env: Record<string, string> = {};
    for (const name of RUNNER_PASSTHROUGH_ENV) {
      const v = process.env[name];
      if (v) env[name] = v;
    }
    let res: RunnerResponse;
    try {
      res = await request(this.socketPath(), {
        type: 'execute',
        toolId: tool.id,
        args,
        ctx: {
          sessionId: String(ctx.sessionId ?? ''),
          messageId: ctx.messageId,
          agentId: String(ctx.agentId),
          cwd: ctx.cwd,
          pathJailOverride: ctx.pathJailOverride,
          ...(typeof ctx.contextBudgetChars === 'number' ? { contextBudgetChars: ctx.contextBudgetChars } : {}),
          ...(ctx.unattended === true ? { unattended: true } : {}),
        },
        ...(Object.keys(env).length ? { env } : {}),
      }, ctx.abort);
    } catch (err: unknown) {
      if (ctx.abort?.aborted) return { success: false, output: `${tool.id} was stopped.` };
      this.cached = null;
      const socketPath = this.socketPath();
      return { success: false, output: `Not run: the vibe-agent tool runner failed: ${describeConnectError(err, socketPath)}.` };
    }
    if (res.type === 'result') return res.result;
    if (res.type === 'error') return { success: false, output: `The tool runner refused ${tool.id}: ${res.error}` };
    return { success: false, output: `Unexpected reply from the tool runner for ${tool.id}` };
  }
}

export const toolRunnerClient = new ToolRunnerClient();

/** Wrap a built-in tool so it runs in the service whenever the mode says so. */
export function viaToolRunner(tool: ToolDefinition, getMode: () => ToolRunnerMode, client: ToolRunnerClient = toolRunnerClient): ToolDefinition {
  if (!RUNNER_TOOLS.has(tool.id)) return tool;
  return {
    ...tool,
    execute: async (args, ctx) => {
      const route = await client.route(tool.id, getMode());
      if (route === false) return tool.execute(args, ctx);
      if (typeof route === 'string') return { success: false, output: route };
      return client.execute(tool, args, ctx);
    },
  };
}
