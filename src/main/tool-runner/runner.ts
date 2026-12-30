/**
 * vibe-tool-runner — runs Vibe's file, shell and git tools as the `vibe-agent`
 * service account.
 *
 * Started by systemd (vibe-tool-runner.service, User=vibe-agent, Group=vibe).
 * The Vibe app keeps every decision — approvals, saved rules, blocklists, the
 * path jail — and sends only calls it has already allowed. This process then
 * runs them with vibe-agent's file permissions, so the operating system decides
 * what they can touch: project folders granted to the `vibe` group, /tmp, and
 * nothing in the user's home that was not granted.
 *
 * Bundled into a single file by scripts/build-tool-runner.mjs (electron-log is
 * replaced with a console logger; nothing here needs Electron).
 */

import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { ToolContext, ToolDefinition, ToolResult, AgentId } from '../orchestrator/types';
import { readFileTool } from '../orchestrator/tools/read';
import { writeFileTool } from '../orchestrator/tools/write';
import { editFileTool } from '../orchestrator/tools/edit';
import { bashTool } from '../orchestrator/tools/bash';
import { searchCodeTool } from '../orchestrator/tools/search';
import { globTool } from '../orchestrator/tools/glob';
import { listDirTool } from '../orchestrator/tools/list-dir';
import { binaryAnalyzeTool } from '../orchestrator/tools/binary-analyze';
import { decompileTool } from '../orchestrator/tools/decompile';
import { reverseEngineeringTools } from '../orchestrator/tools/reverse-engineering';
import { gitTools } from '../orchestrator/tools/git';
import {
  DEFAULT_TOOL_RUNNER_SOCKET,
  RUNNER_PASSTHROUGH_ENV,
  RUNNER_TOOL_IDS,
  TOOL_RUNNER_PROTOCOL,
  type RunnerRequest,
  type RunnerResponse,
} from './protocol';

export const RUNNER_VERSION = '1.0.0';

/** Largest request accepted (a write_file with a big file still fits). */
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

function logLine(level: 'info' | 'warn' | 'error', msg: string): void {
  // journald adds the timestamp.
  process.stderr.write(`[${level}] ${msg}\n`);
}

const TOOLS = new Map<string, ToolDefinition>();
for (const t of [readFileTool, writeFileTool, editFileTool, bashTool, searchCodeTool, globTool, listDirTool,
  binaryAnalyzeTool, decompileTool, ...reverseEngineeringTools, ...gitTools]) {
  if (RUNNER_TOOL_IDS.includes(t.id)) TOOLS.set(t.id, t);
}

/**
 * Why this account cannot work in `dir`, or null when it can. Checked before
 * every call so the model (and the user) get one clear sentence instead of a
 * spawn EACCES or a misleading "file not found".
 */
export function cwdProblem(dir: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES') return accessMessage(dir);
    return `The working directory ${dir} does not exist.`;
  }
  if (!st.isDirectory()) return `The working directory ${dir} is not a directory.`;
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
  } catch (_e: unknown) {
    return accessMessage(dir);
  }
  return null;
}

function accessMessage(dir: string): string {
  const user = os.userInfo().username;
  return `Not run: the "${user}" service account that runs agent tools has no access to ${dir}. ` +
    `Ask the user to grant it with:  vibe-agent-grant "${dir}"  (or to open a project folder that is already granted).`;
}

function send(socket: net.Socket, msg: RunnerResponse): void {
  if (!socket.destroyed) socket.end(JSON.stringify(msg) + '\n');
}

async function handle(req: RunnerRequest, socket: net.Socket, abort: AbortController): Promise<void> {
  if (req.type === 'ping') {
    const me = os.userInfo();
    send(socket, { type: 'pong', protocol: TOOL_RUNNER_PROTOCOL, version: RUNNER_VERSION, user: me.username, uid: me.uid, tools: [...TOOLS.keys()] });
    return;
  }
  if (req.type !== 'execute') {
    send(socket, { type: 'error', error: 'Unknown request type' });
    return;
  }
  const tool = TOOLS.get(req.toolId);
  if (!tool) {
    send(socket, { type: 'error', error: `The tool runner does not run "${req.toolId}"` });
    return;
  }
  const c = req.ctx;
  if (!c || typeof c.cwd !== 'string' || !path.isAbsolute(c.cwd)) {
    send(socket, { type: 'error', error: 'Request has no absolute working directory' });
    return;
  }
  const problem = cwdProblem(c.cwd);
  if (problem) {
    send(socket, { type: 'result', result: { success: false, output: problem } });
    return;
  }
  if ((req.toolId === 'bash' || req.toolId.startsWith('git_')) && typeof req.args?.cwd === 'string' && req.args.cwd.trim()) {
    const argCwd = path.resolve(c.cwd, req.args.cwd);
    const argProblem = cwdProblem(argCwd);
    if (argProblem) {
      send(socket, { type: 'result', result: { success: false, output: argProblem } });
      return;
    }
  }
  const reqEnv: Record<string, string> = {};
  for (const name of RUNNER_PASSTHROUGH_ENV) {
    const v = req.env?.[name];
    if (typeof v === 'string') {
      reqEnv[name] = v;
    }
  }
  // Scope Git safe.directory strictly to the verified workspace directory (never '*')
  // so git operations succeed in human-owned folders granted via POSIX ACLs.
  if (req.toolId === 'bash' || req.toolId.startsWith('git_')) {
    let realCwd = c.cwd;
    try {
      realCwd = fs.realpathSync(c.cwd);
    } catch {
      // keep c.cwd
    }
    const existingCount = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10);
    let nextIdx = 0;
    if (Number.isFinite(existingCount) && existingCount > 0) {
      for (let i = 0; i < existingCount; i++) {
        const key = process.env[`GIT_CONFIG_KEY_${i}`];
        const value = process.env[`GIT_CONFIG_VALUE_${i}`];
        if (typeof key === 'string' && typeof value === 'string') {
          reqEnv[`GIT_CONFIG_KEY_${nextIdx}`] = key;
          reqEnv[`GIT_CONFIG_VALUE_${nextIdx}`] = value;
          nextIdx++;
        }
      }
    }
    const dirs = realCwd !== c.cwd ? [c.cwd, realCwd] : [c.cwd];
    dirs.forEach((dir) => {
      reqEnv[`GIT_CONFIG_KEY_${nextIdx}`] = 'safe.directory';
      reqEnv[`GIT_CONFIG_VALUE_${nextIdx}`] = dir;
      nextIdx++;
    });
    reqEnv.GIT_CONFIG_COUNT = String(nextIdx);
  }
  const ctx: ToolContext = {
    sessionId: String(c.sessionId ?? ''),
    messageId: String(c.messageId ?? ''),
    agentId: String(c.agentId ?? 'unknown') as AgentId,
    cwd: c.cwd,
    // The app checked the path jail (it holds the user's folder grants) before
    // sending; here the OS permissions are the limit.
    pathJailOverride: true,
    ...(typeof c.contextBudgetChars === 'number' ? { contextBudgetChars: c.contextBudgetChars } : {}),
    ...(c.unattended === true ? { unattended: true } : {}),
    ...(Object.keys(reqEnv).length > 0 ? { env: reqEnv } : {}),
    abort: abort.signal,
  };
  const started = Date.now();
  let result: ToolResult;
  try {
    result = await tool.execute(req.args ?? {}, ctx);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    result = { success: false, output: `Tool "${req.toolId}" failed: ${msg}` };
  }
  logLine('info', `${req.toolId} in ${c.cwd}: ${result.success === false ? 'failed' : 'ok'} (${Date.now() - started} ms)${abort.signal.aborted ? ' [cancelled]' : ''}`);
  send(socket, { type: 'result', result });
}

export function startRunner(socketPath: string = process.env.VIBE_TOOL_RUNNER_SOCKET || DEFAULT_TOOL_RUNNER_SOCKET): net.Server {
  // Files the agent creates stay writable by the `vibe` group (the user).
  process.umask(0o002);
  try {
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath); // stale socket from a crash
  } catch (err: unknown) {
    logLine('warn', `Could not remove stale socket ${socketPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const server = net.createServer((socket) => {
    const abort = new AbortController();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let done = false;
    socket.on('data', (chunk: Buffer) => {
      if (done) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES) {
        done = true;
        chunks.length = 0;
        send(socket, { type: 'error', error: 'Request too large' });
        return;
      }
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) {
        chunks.push(chunk);
        return;
      }
      if (nl > 0) chunks.push(chunk.subarray(0, nl));
      done = true;
      const line = Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      let req: RunnerRequest;
      try {
        req = JSON.parse(line) as RunnerRequest;
      } catch (_e: unknown) {
        send(socket, { type: 'error', error: 'Malformed request' });
        return;
      }
      handle(req, socket, abort).catch((err: unknown) => {
        send(socket, { type: 'error', error: err instanceof Error ? err.message : String(err) });
      });
    });
    // The app closes the connection on Stop: cancel the running tool.
    socket.on('close', () => abort.abort());
    socket.on('error', () => abort.abort());
  });

  // Create the socket with restrictive 0o077 umask so it is never briefly world-accessible
  // before chmodSync(socketPath, 0o660) runs.
  const prevUmask = process.umask(0o077);
  let umaskRestored = false;
  const restoreUmask = (): void => {
    if (!umaskRestored) {
      umaskRestored = true;
      process.umask(prevUmask);
    }
  };
  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o660);
    } catch (err: unknown) {
      logLine('error', `chmod ${socketPath} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      restoreUmask();
    }
    const me = os.userInfo();
    logLine('info', `vibe-tool-runner ${RUNNER_VERSION} listening on ${socketPath} as ${me.username} (uid ${me.uid}); tools: ${[...TOOLS.keys()].join(', ')}`);
  });
  server.on('error', (err) => {
    restoreUmask();
    logLine('error', `Server error: ${err.message}`);
    process.exitCode = 1;
  });
  const shutdown = (): void => { server.close(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return server;
}

if (require.main === module) {
  startRunner();
}
