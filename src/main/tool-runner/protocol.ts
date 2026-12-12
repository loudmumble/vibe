/**
 * Tool-runner protocol — shared by the Vibe app (client) and the vibe-agent
 * tool runner service (server). No imports: both sides load this file.
 *
 * Transport: a Unix socket (default /run/vibe-agent/runner.sock), one request
 * per connection, one JSON object per line in each direction.
 *
 *   client → runner  { type:'ping' }
 *   runner → client  { type:'pong', protocol, version, user, uid, tools }
 *
 *   client → runner  { type:'execute', toolId, args, ctx, env? }
 *   runner → client  { type:'result', result }   or   { type:'error', error }
 *
 * Closing the connection before the result arrives cancels the call (Stop).
 * Who may connect is decided by the socket's file permissions: the socket is
 * group `vibe`, mode 0660, so only members of that group reach it.
 */

export const TOOL_RUNNER_PROTOCOL = 1;

/** Default socket path (the systemd unit's RuntimeDirectory is /run/vibe-agent). */
export const DEFAULT_TOOL_RUNNER_SOCKET = '/run/vibe-agent/runner.sock';

/** Written by the setup script; its presence means the service is installed. */
export const TOOL_RUNNER_CONFIG_PATH = '/etc/vibe/tool-runner.json';

/** Tools that run as the service account when the runner is in use. */
export const RUNNER_TOOL_IDS: readonly string[] = [
  'bash',
  'read_file', 'write_file', 'edit_file',
  'list_dir', 'glob', 'search_code',
  'git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push',
  'binary_analyze', 'decompile',
  'callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run',
];

/** The serializable part of a ToolContext (the abort signal becomes "close the socket"). */
export interface RunnerToolContext {
  sessionId: string;
  messageId: string;
  agentId: string;
  cwd: string;
  pathJailOverride?: boolean;
  contextBudgetChars?: number;
  unattended?: boolean;
}

export interface RunnerPingRequest { type: 'ping' }
export interface RunnerExecuteRequest {
  type: 'execute';
  toolId: string;
  args: Record<string, unknown>;
  ctx: RunnerToolContext;
  /** A few settings tools read from the environment (e.g. GHIDRA_HOME). */
  env?: Record<string, string>;
}
export type RunnerRequest = RunnerPingRequest | RunnerExecuteRequest;

export interface RunnerPong {
  type: 'pong';
  protocol: number;
  version: string;
  user: string;
  uid: number;
  tools: string[];
}
export interface RunnerToolResult {
  success?: boolean;
  output: string;
  metadata?: Record<string, unknown>;
  truncated?: boolean;
  error?: string;
  fullOutputPath?: string;
  diff?: string;
  terminate?: boolean;
}
export interface RunnerResultResponse { type: 'result'; result: RunnerToolResult }
export interface RunnerErrorResponse { type: 'error'; error: string }
export type RunnerResponse = RunnerPong | RunnerResultResponse | RunnerErrorResponse;

/** Environment variables a request may set for the call (nothing else is accepted). */
export const RUNNER_PASSTHROUGH_ENV: readonly string[] = ['GHIDRA_HOME'];
