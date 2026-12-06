/**
 * claudecode-bridge.ts
 *
 * Runs the official `claude` CLI one turn at a time (`--print --output-format stream-json
 * --verbose`) and hands its events to the rest of Vibe. Which tools run without asking is
 * set with --allowedTools and --permission-mode.
 *
 * Who pays: the CLI uses whatever it is signed in with. That is a Claude subscription after
 * `claude auth login`, unless ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) is set in the
 * environment, in which case the CLI bills that key instead. `auth: 'subscription'` keeps
 * those two out of the CLI's environment so the subscription is what gets used.
 */

import type { ChildProcess } from 'child_process';
import { execFile } from 'child_process';
import * as os from 'os';
import { processRegistry } from './process-registry';
import { CliBridge, CliStart, probeCli } from './cli-bridge';

// ─── Tool classification ──────────────────────────────────────────────────────

/** Read-only tools: safe to always allow */
export const READ_ONLY_TOOLS = [
  'Read', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch',
  'NotebookRead', 'BashOutput',
  'TaskOutput', 'TaskList', 'TaskGet',
];

/** Write tools: modify files but not execute code */
export const WRITE_TOOLS = [
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
];

/** Execution tools: run code or spawn sub-processes */
export const EXEC_TOOLS = [
  'Bash', 'Task', 'TaskCreate', 'TaskUpdate', 'TaskStop',
];

/** All known tool names */
export const ALL_TOOLS = [...READ_ONLY_TOOLS, ...WRITE_TOOLS, ...EXEC_TOOLS];

// ─── Event types ─────────────────────────────────────────────────────────────

export interface CCSystemEvent {
  type: 'system';
  subtype: 'init';
  session_id: string;
  tools: string[];
  model?: string;
}

export interface CCTextBlock {
  type: 'text';
  text: string;
}

export interface CCToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface CCAssistantEvent {
  type: 'assistant';
  message: {
    role: 'assistant';
    content: Array<CCTextBlock | CCToolUseBlock>;
  };
}

export interface CCToolResultEvent {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error: boolean;
}

export interface CCResultEvent {
  type: 'result';
  subtype: 'success' | 'error' | string;
  result: string;
  session_id: string;
  cost_usd?: number;
  total_cost_usd?: number;
  is_error: boolean;
  error_type?: string;
  error_message?: string;
  num_turns?: number;
}

export type CCStreamEvent =
  | CCSystemEvent
  | CCAssistantEvent
  | CCToolResultEvent
  | CCResultEvent
  | { type: string; [key: string]: unknown };

// ─── Config ───────────────────────────────────────────────────────────────────

/** `dontAsk` refuses anything not already allowed, without asking; the right mode for unattended runs. */
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'plan' | 'dontAsk' | 'bypassPermissions';

export const PERMISSION_MODES: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];

export interface ClaudeCodeConfig {
  /** Working directory for the claude process */
  cwd: string;
  /** Tool names Claude is allowed to use */
  allowedTools: string[];
  /** Skip ALL permission checks (grants exec tools implicitly) — kept for backward compat */
  dangerouslySkipPermissions: boolean;
  /** Permission mode — maps to --permission-mode / --dangerously-skip-permissions CLI flags */
  permissionMode: PermissionMode;
  /** Extra CLI flags passed verbatim */
  extraArgs: string[];
  /** Optional model override — passed as --model <value> to the claude CLI */
  model?: string;
  /** Optional display name — passed as --name <value> to the claude CLI */
  sessionName?: string;
  /** Fork the session on resume (creates new branch from existing session) */
  forkOnResume?: boolean;
  /**
   * 'inherit' (the default) gives the CLI Vibe's own environment, so an ANTHROPIC_API_KEY
   * there is what gets billed. 'subscription' keeps API keys out, so the CLI uses the
   * account it is signed in with.
   */
  auth?: 'inherit' | 'subscription';
}

export const DEFAULT_CLAUDE_CONFIG: ClaudeCodeConfig = {
  cwd: os.homedir(),
  allowedTools: [...READ_ONLY_TOOLS],
  dangerouslySkipPermissions: false,
  permissionMode: 'auto',
  extraArgs: [],
  auth: 'inherit',
};

/** Environment names that make the CLI bill an API key instead of the signed-in account. */
export const CLAUDE_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * A model name the `claude` CLI accepts, or undefined to let it use its own default.
 * Vibe's agents carry model names for other providers too (`qwen3-coder`, an Ollama tag);
 * handing one of those to the CLI fails the turn.
 */
export function claudeModel(name: string | undefined | null): string | undefined {
  const n = (name ?? '').trim();
  if (!n) return undefined;
  return /^(claude[-_.]|anthropic[./]|sonnet|opus|haiku|fable|mythos|default$|best$)/i.test(n) ? n : undefined;
}

/** The arguments for one turn. The message itself goes in on standard input. */
export function claudeArgs(config: ClaudeCodeConfig, sessionId: string | null): string[] {
  // --verbose is not optional: with --print, the CLI refuses stream-json without it.
  const args: string[] = ['--print', '--output-format', 'stream-json', '--verbose'];

  const mode = config.dangerouslySkipPermissions ? 'bypassPermissions' : config.permissionMode;
  if (mode === 'bypassPermissions') {
    args.push('--dangerously-skip-permissions');
  } else if (mode && mode !== 'default' && PERMISSION_MODES.includes(mode)) {
    args.push('--permission-mode', mode);
  }

  // Tools that run without asking. Nobody can be asked during a turn, so in every mode
  // but bypass a tool that is not allowed here (or by the mode) is refused.
  const tools = (config.allowedTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (tools.length > 0 && mode !== 'bypassPermissions') {
    args.push('--allowedTools', tools.join(','));
  }

  const model = (config.model ?? '').trim();
  if (model) args.push('--model', model);
  if (config.sessionName?.trim()) args.push('--name', config.sessionName.trim());

  if (sessionId) {
    args.push('--resume', sessionId);
    if (config.forkOnResume) args.push('--fork-session');
  }

  args.push(...(config.extraArgs ?? []));
  return args;
}

/** The environment the CLI is started with. */
export function claudeEnv(config: Pick<ClaudeCodeConfig, 'auth'>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (config.auth === 'subscription') for (const name of CLAUDE_KEY_VARS) delete env[name];
  return env;
}

export interface ClaudeAuthStatus {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  /** As the CLI names it: 'none', 'api_key', or the kind of account sign-in. */
  method: string;
  /** Where an API key came from (for example ANTHROPIC_API_KEY), when one is in use. */
  apiKeySource: string | null;
  /** One sentence for the person: what will be used and billed. */
  summary: string;
}

/** What `claude auth status` printed, as words. Exported for tests. */
export function describeClaudeAuth(version: string | null, printed: string, auth: ClaudeCodeConfig['auth']): ClaudeAuthStatus {
  let info: Record<string, unknown> = {};
  try { info = JSON.parse(printed) as Record<string, unknown>; } catch { /* an older CLI: no JSON */ }
  const loggedIn = info.loggedIn === true;
  const method = typeof info.authMethod === 'string' ? info.authMethod : (loggedIn ? 'unknown' : 'none');
  const apiKeySource = typeof info.apiKeySource === 'string' ? info.apiKeySource : null;
  let summary: string;
  if (!loggedIn) {
    summary = auth === 'subscription' && CLAUDE_KEY_VARS.some((v) => process.env[v])
      ? 'Claude Code is not signed in to an account, and Vibe is set to ignore the API key in the environment. Run `claude auth login` in a terminal, or switch back to using the key.'
      : 'Claude Code is not signed in. Run `claude auth login` in a terminal to use your Claude subscription.';
  } else if (method === 'api_key' || apiKeySource) {
    summary = `Claude Code will bill the API key${apiKeySource ? ` from ${apiKeySource}` : ''}, not a Claude subscription. To use a subscription instead, choose "Use my Claude account" here and sign in with \`claude auth login\`.`;
  } else {
    summary = 'Claude Code is signed in to a Claude account; its usage counts against that subscription.';
  }
  return { installed: true, version, loggedIn, method, apiKeySource, summary };
}

/** Whether the CLI is installed, and what it would use to answer. Runs nothing that costs. */
export async function claudeAuthStatus(config: Pick<ClaudeCodeConfig, 'auth'>, binary = 'claude'): Promise<ClaudeAuthStatus> {
  const env = claudeEnv(config);
  const probe = await probeCli(binary, env);
  if (!probe.installed) {
    return { installed: false, version: null, loggedIn: false, method: 'none', apiKeySource: null, summary: 'The `claude` program was not found. Install Claude Code, then run `claude auth login`.' };
  }
  const printed = await new Promise<string>((resolve) => {
    execFile(binary, ['auth', 'status'], { env, timeout: 20_000, windowsHide: true }, (_err, stdout) => resolve(String(stdout ?? '')));
  });
  return describeClaudeAuth(probe.version, printed, config.auth);
}

// ─── Bridge ───────────────────────────────────────────────────────────────────

export class ClaudeCodeBridge extends CliBridge {
  protected readonly label = 'Claude Code';
  protected readonly installHint = 'Install Claude Code (https://code.claude.com/docs/en/setup), then run `claude auth login`.';
  private _config: ClaudeCodeConfig;

  constructor(config: Partial<ClaudeCodeConfig> = {}) {
    super('claude');
    this._config = { ...DEFAULT_CLAUDE_CONFIG, ...config };
  }

  get config(): Readonly<ClaudeCodeConfig> { return { ...this._config }; }

  updateConfig(patch: Partial<ClaudeCodeConfig>): void {
    this._config = { ...this._config, ...patch };
  }

  protected cwd(): string { return this._config.cwd; }

  protected async start(message: string): Promise<CliStart> {
    // The message goes in on standard input: it may be long, and it may start with a dash.
    return { args: claudeArgs(this._config, this._sessionId), env: claudeEnv(this._config), stdin: message };
  }

  protected onSpawn(proc: ChildProcess): void { processRegistry.register(proc); }
  protected onExit(proc: ChildProcess): void { processRegistry.unregister(proc); }
}
