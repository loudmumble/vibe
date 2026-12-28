/**
 * qwencode-bridge.ts
 *
 * Runs the `qwen` CLI one turn at a time (`-p … --output-format stream-json`) and hands its
 * events to the rest of Vibe. The events use the same content blocks as Claude Code's.
 *
 * Qwen Code changes its flags between versions, so each turn passes only the flags the
 * installed `qwen --help` lists (see cli-bridge.ts) and says what it left out.
 *
 * Which model answers:
 *  - backend 'ollama': Vibe points qwen at the local Ollama server through its
 *    OpenAI-compatible address (OPENAI_BASE_URL = <ollama>/v1). Qwen Code does not read
 *    OLLAMA_HOST.
 *  - backend 'account': qwen is left exactly as the person set it up: Qwen OAuth, an
 *    Alibaba Cloud Coding Plan, or an API key in its own settings or environment.
 */

import type { ChildProcess } from 'child_process';
import * as os from 'os';
import { processRegistry } from './process-registry';
import { CliBridge, CliProbe, CliStart, pickFlag, probeCli } from './cli-bridge';

// ─── Tool classification ──────────────────────────────────────────────────────

/** Read-only tools: safe to always allow */
export const QC_READ_TOOLS = [
  'read_file', 'grep_search', 'glob', 'list_directory',
  'web_fetch', 'web_search',
];

/** Write tools: modify files but not execute code */
export const QC_WRITE_TOOLS = ['write_file', 'edit'];

/** Execution tools: run code or spawn sub-processes */
export const QC_EXEC_TOOLS = ['run_shell_command', 'task'];

/** All known QwenCode tool names */
export const QC_ALL_TOOLS = [...QC_READ_TOOLS, ...QC_WRITE_TOOLS, ...QC_EXEC_TOOLS];

// ─── Event types ─────────────────────────────────────────────────────────────

export interface QCSystemEvent {
  type: 'system';
  subtype: 'init';
  session_id: string;
  tools: string[];
  model?: string;
  mcp_servers?: string[];
}

export interface QCTextBlock {
  type: 'text';
  text: string;
}

export interface QCThinkingBlock {
  type: 'thinking';
  thinking: string;
}

export interface QCToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface QCToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error: boolean;
}

export interface QCAssistantEvent {
  type: 'assistant';
  message: {
    role: 'assistant';
    content: Array<QCTextBlock | QCThinkingBlock | QCToolUseBlock>;
  };
}

export interface QCToolResultEvent {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error: boolean;
}

export interface QCResultEvent {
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
  duration_ms?: number;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

export interface QCStreamEvent {
  type: 'stream_event';
  event: string;
  data?: Record<string, unknown>;
}

export type QwenCodeEvent =
  | QCSystemEvent
  | QCAssistantEvent
  | QCToolResultEvent
  | QCResultEvent
  | QCStreamEvent
  | { type: string; [key: string]: unknown };

// ─── Config ───────────────────────────────────────────────────────────────────

export type QCPermissionMode = 'default' | 'plan' | 'auto-edit' | 'yolo';

export interface QwenCodeConfig {
  /** Working directory for the qwen process */
  cwd: string;
  /** Tool names QwenCode is allowed to use */
  allowedTools: string[];
  /** Approval mode — maps to --approval-mode CLI flag */
  permissionMode: QCPermissionMode;
  /** Optional model override — passed as --model <value> */
  model?: string;
  /** Optional session display name */
  sessionName?: string;
  /** Extra CLI flags passed verbatim */
  extraArgs: string[];
  /** The local Ollama server (defaults to http://localhost:11434). Used when backend is 'ollama'. */
  ollamaUrl?: string;
  /**
   * Which model service answers. 'ollama' points qwen at `ollamaUrl`; 'account' leaves qwen
   * to use its own sign-in or key. When unset: 'ollama' if `ollamaUrl` is set, else 'account'.
   */
  backend?: 'ollama' | 'account';
  /** Enable thinking/reasoning for supported models */
  enableThinking?: boolean;
  /** System prompt passed directly via --system-prompt */
  systemPrompt?: string;
  /** Appended system prompt via --append-system-prompt */
  appendSystemPrompt?: string;
  /** Resume the most recent session via --continue */
  continueSession?: boolean;
  /** Tools to exclude via --exclude-tools */
  excludeTools?: string[];
  /** Max session turns via --max-session-turns */
  maxSessionTurns?: number;
  /** Auth type via --auth-type (openai, anthropic, qwen-oauth, gemini, vertex-ai) */
  authType?: string;
  /** Input format via --input-format */
  inputFormat?: 'text' | 'stream-json';
  /** Directories to include via --include-directories */
  includeDirectories?: string[];
}

export const DEFAULT_QWENCODE_CONFIG: QwenCodeConfig = {
  cwd: os.homedir(),
  allowedTools: [...QC_READ_TOOLS],
  permissionMode: 'default',
  extraArgs: [],
};

/** Which service a config means (see `QwenCodeConfig.backend`). */
export function qwenBackend(config: Pick<QwenCodeConfig, 'backend' | 'ollamaUrl'>): 'ollama' | 'account' {
  return config.backend ?? (config.ollamaUrl?.trim() ? 'ollama' : 'account');
}

/** An Ollama address as the OpenAI-compatible address qwen needs: scheme, port, and /v1. */
export function ollamaOpenAiUrl(raw: string | undefined): string {
  let url = (raw ?? '').trim().replace(/\/+$/, '') || 'http://localhost:11434';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  url = url.replace(/^(https?:\/\/)0\.0\.0\.0(?=[:/]|$)/i, '$1127.0.0.1');
  if (!/:\d+(\/|$)/.test(url.replace(/^https?:\/\//i, ''))) url += ':11434';
  return /\/v1$/.test(url) ? url : `${url}/v1`;
}

/** The environment qwen is started with. */
export function qwenEnv(config: QwenCodeConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (qwenBackend(config) === 'ollama') {
    env.OPENAI_BASE_URL = ollamaOpenAiUrl(config.ollamaUrl);
    // Ollama asks for no key, but qwen only talks to an OpenAI-compatible server when one is set.
    env.OPENAI_API_KEY = 'ollama';
    if (config.model?.trim()) env.OPENAI_MODEL = config.model.trim();
  }
  return env;
}

/**
 * The arguments for one turn, using only flags this `qwen` lists in its help, and what was
 * left out because it does not.
 */
export function qwenArgs(config: QwenCodeConfig, sessionId: string | null, message: string, probe: Pick<CliProbe, 'flags' | 'help'>): { args: string[]; notes: string[] } {
  const args: string[] = [];
  const notes: string[] = [];
  const add = (wanted: string, names: string[], ...values: string[]): boolean => {
    const flag = pickFlag(probe, ...names);
    if (!flag) { notes.push(`This version of qwen has no ${names[0]} option, so ${wanted} was left out.`); return false; }
    args.push(flag, ...values);
    return true;
  };

  args.push('--output-format', 'stream-json');
  if (pickFlag(probe, '--include-partial-messages')) args.push('--include-partial-messages');

  // Approval mode. Versions spell the edit-only mode `auto-edit` or `auto_edit`.
  const mode = config.permissionMode;
  if (mode && mode !== 'default') {
    const spelled = mode === 'auto-edit' && /auto_edit/.test(probe.help) && !/auto-edit/.test(probe.help) ? 'auto_edit' : mode;
    if (pickFlag(probe, '--approval-mode')) args.push('--approval-mode', spelled);
    else if (mode === 'yolo') add('approving everything', ['--yolo']);
    else notes.push(`This version of qwen has no --approval-mode option, so the "${mode}" mode was left out.`);
  }

  const tools = (config.allowedTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (tools.length > 0 && mode !== 'yolo') add('the list of allowed tools', ['--allowed-tools', '--allowedTools'], tools.join(','));

  const model = (config.model ?? '').trim();
  if (model) args.push('--model', model);

  if (config.sessionName?.trim()) add('the session name', ['--name', '--session-name'], config.sessionName.trim());

  if (sessionId) args.push('--resume', sessionId);
  else if (config.continueSession) add('continuing the last session', ['--continue']);

  if (config.enableThinking) add('thinking', ['--thinking']);
  if (config.systemPrompt) add('the system prompt', ['--system-prompt'], config.systemPrompt);
  if (config.appendSystemPrompt) add('the added system prompt', ['--append-system-prompt'], config.appendSystemPrompt);

  const excluded = (config.excludeTools ?? []).map((t) => t.trim()).filter(Boolean);
  if (excluded.length > 0) add('the list of excluded tools', ['--exclude-tools', '--disallowed-tools', '--disallowedTools'], excluded.join(','));

  if (config.maxSessionTurns !== undefined) add('the turn limit', ['--max-session-turns'], String(config.maxSessionTurns));

  // Talking to Ollama means the OpenAI-compatible protocol, whatever qwen was last set to.
  const authType = config.authType?.trim() || (qwenBackend(config) === 'ollama' ? 'openai' : '');
  if (authType) {
    const flag = pickFlag(probe, '--auth-type');
    if (flag) args.push(flag, authType);
    else if (config.authType?.trim()) notes.push('This version of qwen has no --auth-type option, so the auth type was left out.');
  }

  if (config.inputFormat) add('the input format', ['--input-format'], config.inputFormat);
  const dirs = (config.includeDirectories ?? []).filter(Boolean);
  if (dirs.length > 0) add('the extra folders', ['--include-directories'], dirs.join(','));

  args.push(...(config.extraArgs ?? []));
  // Last. Joined to its flag, so a message that starts with a dash is still the message;
  // a version that takes the message without a flag gets it after `--` for the same reason.
  if (pickFlag(probe, '--prompt')) args.push(`--prompt=${message}`);
  else args.push('--', message);
  return { args, notes };
}

/**
 * Verify that an installed `qwen` CLI supports the flags needed to enforce read-only
 * Plan Mode before spawning. Returns an error message when enforcement cannot be
 * guaranteed, or `null` when enforced (or when not in `plan` mode).
 */
export function qwenPlanModeEnforcementError(
  config: QwenCodeConfig,
  probe: Pick<CliProbe, 'flags' | 'help'>,
): string | null {
  if (config.permissionMode !== 'plan') return null;
  const missing: string[] = [];
  if (probe.flags.size === 0) {
    return 'Read-only Plan Mode (/plan) requires verifiable Qwen Code CLI flags, but `qwen --help` did not report supported flags. Update Qwen Code or switch engines for /plan.';
  }
  if (!pickFlag(probe, '--approval-mode')) {
    missing.push('--approval-mode');
  }
  const hasAllowed = (config.allowedTools ?? []).some((t) => t.trim().length > 0);
  if (hasAllowed && !pickFlag(probe, '--allowed-tools', '--allowedTools')) {
    missing.push('--allowed-tools');
  }
  const hasExcluded = (config.excludeTools ?? []).some((t) => t.trim().length > 0);
  if (hasExcluded && !pickFlag(probe, '--exclude-tools', '--disallowed-tools', '--disallowedTools')) {
    missing.push('--exclude-tools');
  }
  if (missing.length === 0) return null;
  return `Read-only Plan Mode (/plan) cannot be enforced because this version of \`qwen\` does not support required flag(s): ${missing.join(', ')}. Update Qwen Code or switch engines for /plan.`;
}

// ─── Bridge ───────────────────────────────────────────────────────────────────

export class QwenCodeBridge extends CliBridge {
  protected readonly label = 'Qwen Code';
  protected readonly installHint = 'Install it with: npm install -g @qwen-code/qwen-code';
  private _config: QwenCodeConfig;
  private saidNotes = new Set<string>();

  constructor(config: Partial<QwenCodeConfig> = {}) {
    super('qwen');
    this._config = { ...DEFAULT_QWENCODE_CONFIG, ...config };
  }

  get config(): Readonly<QwenCodeConfig> { return { ...this._config }; }

  updateConfig(patch: Partial<QwenCodeConfig>): void {
    this._config = { ...this._config, ...patch };
  }

  protected cwd(): string { return this._config.cwd; }

  protected async start(message: string): Promise<CliStart> {
    const env = qwenEnv(this._config);
    const probe = await probeCli(this.binary, env);
    if (!probe.installed) throw new Error(`The \`${this.binary}\` program was not found. ${this.installHint}`);
    const { args, notes } = qwenArgs(this._config, this._sessionId, message, probe);
    const planErr = qwenPlanModeEnforcementError(this._config, probe);
    if (planErr) throw new Error(planErr);
    // Each thing left out is said once, not on every turn.
    const fresh = notes.filter((n) => !this.saidNotes.has(n));
    fresh.forEach((n) => this.saidNotes.add(n));
    return { args, env, notes: fresh };
  }

  protected onSpawn(proc: ChildProcess): void { processRegistry.register(proc); }
  protected onExit(proc: ChildProcess): void { processRegistry.unregister(proc); }
}
