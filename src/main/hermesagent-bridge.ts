/**
 * hermesagent-bridge.ts
 *
 * Runs Nous Research's `hermes` CLI one turn at a time and hands its events to the rest of
 * Vibe in the shape the Claude Code and Qwen Code bridges use.
 *
 * Hermes is not a Claude Code look-alike. A turn is
 *
 *     hermes chat --query-file - --format stream-json [--oneshot]
 *
 * with the message on standard input. Its events are flat (`text` deltas, `tool_use`,
 * `tool_result`, `result`), so they are translated here. A Hermes too old to have
 * `--format` is run as `hermes -z <message>`, which prints only the final answer.
 *
 * What Hermes does not have, and so is not passed: per-tool allow lists (it picks tools by
 * toolset, `-t`), approval modes other than "ask" and `--yolo`, session names, a thinking
 * switch, and a system-prompt flag. Each is said once when it is asked for. Extra
 * instructions are put at the top of the message instead.
 */

import type { ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';
import { processRegistry } from './process-registry';
import { CliBridge, CliEvent, CliProbe, CliStart, pickFlag, probeCli } from './cli-bridge';

// ─── Constants ─────────────────────────────────────────────────────────────────

const DOOM_LOOP_THRESHOLD = 3;
const READ_ONLY_LOOP_THRESHOLD = 15;

// ─── Tool classification ──────────────────────────────────────────────────────

/** Read-only tools: safe to always allow */
export const HA_READ_TOOLS = [
  'read_file', 'list_directory', 'file_search', 'content_search',
  'web_fetch', 'web_search',
  'memory_search', 'skill_view',
];

/** Write tools: modify files but not execute code */
export const HA_WRITE_TOOLS = ['write_file', 'edit_file'];

/** Execution tools: run code or spawn sub-processes */
export const HA_EXEC_TOOLS = [
  'execute_command', 'delegate_task',
  'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type',
];

/** All known HermesAgent tool names */
export const HA_ALL_TOOLS = [...HA_READ_TOOLS, ...HA_WRITE_TOOLS, ...HA_EXEC_TOOLS];

const HA_READ_ONLY_TOOLS = new Set(HA_READ_TOOLS);

// ─── Event types (as handed to the rest of Vibe) ─────────────────────────────

export interface HASystemEvent { type: 'system'; subtype: 'init'; session_id: string; tools: string[]; model?: string }
export interface HATextBlock { type: 'text'; text: string }
export interface HAThinkingBlock { type: 'thinking'; thinking: string }
export interface HAToolUseBlock { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
export interface HAAssistantEvent {
  type: 'assistant';
  message: { role: 'assistant'; content: Array<HATextBlock | HAThinkingBlock | HAToolUseBlock> };
}
export interface HAToolResultEvent { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean }
export interface HAResultEvent {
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
  usage?: { input_tokens: number; output_tokens: number };
}
export interface HAStreamEvent { type: 'stream_event'; event: string; data?: Record<string, unknown> }

export type HermesAgentEvent =
  | HASystemEvent
  | HAAssistantEvent
  | HAToolResultEvent
  | HAResultEvent
  | HAStreamEvent
  | { type: string; [key: string]: unknown };

// ─── Config ───────────────────────────────────────────────────────────────────

/** Hermes itself knows two: ask (the default) and yolo. The others are kept for the panel and treated as "ask". */
export type HAPermissionMode = 'default' | 'plan' | 'auto-edit' | 'yolo';

export interface HermesAgentConfig {
  /** Working directory for the hermes process */
  cwd: string;
  /** Kept for the panel. Hermes has no per-tool allow list; see `toolsets`. */
  allowedTools: string[];
  /** 'yolo' passes --yolo; every other mode leaves Hermes to refuse what it would ask about. */
  permissionMode: HAPermissionMode;
  /** Optional model override — passed as --model <value> */
  model?: string;
  /** Optional provider override — passed as --provider <value> */
  provider?: string;
  /** Kept for the panel. Hermes names sessions itself. */
  sessionName?: string;
  /** Extra CLI flags passed verbatim */
  extraArgs: string[];
  /** Kept for the panel. Hermes has no switch for this on the command line. */
  enableThinking?: boolean;
  /** Extra instructions, put at the top of the message (Hermes has no system-prompt flag). */
  appendSystemPrompt?: string;
  /** Resume the most recent session via --continue */
  continueSession?: boolean;
  /** Most tool-calling rounds in one turn, via --max-turns */
  maxSessionTurns?: number;
  /** Inference model via HERMES_INFERENCE_MODEL env var */
  inferenceModel?: string;
  /** Toolsets to enable, via --toolsets (for example web, terminal, skills) */
  toolsets?: string[];
}

export const DEFAULT_HERMES_CONFIG: HermesAgentConfig = {
  cwd: os.homedir(),
  allowedTools: [...HA_READ_TOOLS],
  permissionMode: 'default',
  extraArgs: [],
};

/** The message Hermes is given: any extra instructions first, then what the person said. */
export function hermesMessage(message: string, instructions: Array<string | null | undefined>): string {
  const extra = instructions.map((i) => (i ?? '').trim()).filter(Boolean);
  return extra.length === 0 ? message : `[Instructions for this session]\n${extra.join('\n\n')}\n\n[Request]\n${message}`;
}

export interface HermesStart { args: string[]; stdin?: string; notes: string[]; plain: boolean }

/**
 * The arguments for one turn, for the `hermes chat` this machine has (`probe` is its
 * `hermes chat --help`), and what was asked for that Hermes cannot do.
 */
export function hermesArgs(config: HermesAgentConfig, sessionId: string | null, message: string, probe: Pick<CliProbe, 'flags'>): HermesStart {
  const notes: string[] = [];
  const known = probe.flags.size > 0;
  const has = (flag: string): boolean => !known || probe.flags.has(flag);
  // Before stream-json there was only `hermes -z`, which prints the final answer and nothing else.
  const plain = known && !probe.flags.has('--format');

  const args: string[] = [];
  let stdin: string | undefined;
  if (plain) {
    notes.push('This version of hermes cannot report its steps as it works (it has no --format option), so only its final answer is shown. Updating hermes brings the tool calls back.');
  } else {
    args.push('chat', '--format', 'stream-json');
    if (has('--oneshot')) args.push('--oneshot');
    if (has('--query-file')) { args.push('--query-file', '-'); stdin = message; }
  }

  if (config.permissionMode === 'yolo') args.push('--yolo');
  else if (config.permissionMode !== 'default') notes.push(`Hermes has no "${config.permissionMode}" mode: it either asks before a risky command or, with yolo, never asks. This turn runs in its asking mode, and nobody can be asked during a turn, so such commands are refused.`);

  if (config.model?.trim()) args.push('--model', config.model.trim());
  if (config.provider?.trim()) {
    if (plain || has('--provider')) args.push('--provider', config.provider.trim());
  }
  const toolsets = (config.toolsets ?? []).map((t) => t.trim()).filter(Boolean);
  if (toolsets.length > 0) args.push('--toolsets', toolsets.join(','));

  if (sessionId) args.push('--resume', sessionId);
  else if (config.continueSession) args.push('--continue');

  if (config.maxSessionTurns !== undefined) {
    const flag = pickFlag(probe, '--max-turns');
    if (flag && !plain) args.push(flag, String(config.maxSessionTurns));
    else notes.push('This version of hermes has no --max-turns option, so the turn limit was left out.');
  }
  if (config.sessionName?.trim()) notes.push('Hermes names its sessions itself, so the session name was left out.');
  if (config.enableThinking) notes.push('Hermes has no thinking switch on the command line (it is set with /reasoning or in its config), so it was left out.');

  args.push(...(config.extraArgs ?? []));
  if (plain) args.push('-z', message);
  else if (stdin === undefined) args.push('-q', message);
  return { args, stdin, notes, plain };
}

/**
 * Turns Hermes's flat events into the ones Vibe's panels and engines read: its `text`
 * deltas become one `assistant` message per stretch of talk, each `tool_use` gets an id so
 * its `tool_result` can be matched to it, and `result` gains the fields the others carry.
 */
export class HermesTranslator {
  private text = '';
  private calls = 0;
  private waiting: Array<{ id: string; name: string }> = [];

  private flush(): CliEvent[] {
    if (!this.text) return [];
    const text = this.text;
    this.text = '';
    return [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }];
  }

  next(raw: unknown): CliEvent[] {
    if (!raw || typeof raw !== 'object' || typeof (raw as CliEvent).type !== 'string') return [];
    const event = raw as CliEvent;
    switch (event.type) {
      case 'text':
        this.text += typeof event.text === 'string' ? event.text : '';
        return [];
      case 'tool_use': {
        const id = `hermes-tool-${++this.calls}`;
        const name = typeof event.name === 'string' ? event.name : 'tool';
        this.waiting.push({ id, name });
        const input = event.input && typeof event.input === 'object' ? (event.input as Record<string, unknown>) : {};
        return [...this.flush(), { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }];
      }
      case 'tool_result': {
        // Hermes names the tool, not the call: the oldest call of that name still waiting is the one.
        const name = typeof event.name === 'string' ? event.name : '';
        let at = this.waiting.findIndex((w) => w.name === name);
        if (at < 0) at = 0;
        const call = this.waiting.splice(at, 1)[0];
        const output = typeof event.output === 'string' ? event.output : event.output == null ? '' : JSON.stringify(event.output);
        return [...this.flush(), { type: 'tool_result', tool_use_id: call?.id ?? '', content: output, is_error: event.is_error === true }];
      }
      case 'result': {
        const exit = typeof event.exit_code === 'number' ? event.exit_code : 0;
        const error = typeof event.error === 'string' ? event.error : event.error ? JSON.stringify(event.error) : '';
        const isError = !!error || exit !== 0;
        const said = typeof event.text === 'string' ? event.text : '';
        const tokens = (event.tokens && typeof event.tokens === 'object' ? event.tokens : {}) as Record<string, unknown>;
        const result = isError
          ? (error || (exit === 130 ? 'Hermes was interrupted.' : `Hermes ended with exit code ${exit}.`))
          : said;
        const out: CliEvent = {
          ...event,
          type: 'result',
          subtype: isError ? 'error' : 'success',
          result,
          is_error: isError,
          ...(isError ? { error_message: result } : {}),
          usage: { input_tokens: Number(tokens.input ?? 0) || 0, output_tokens: Number(tokens.output ?? 0) || 0 },
        };
        // What was said aloud is already shown; only talk that never arrived as deltas is added.
        const spoken = this.flush();
        return [...spoken, out];
      }
      default:
        return [event];
    }
  }
}

// ─── Bridge ───────────────────────────────────────────────────────────────────

export class HermesAgentBridge extends CliBridge {
  protected readonly label = 'Hermes Agent';
  protected readonly installHint = 'Install it with: curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash';
  private _config: HermesAgentConfig;
  private saidNotes = new Set<string>();
  private translator = new HermesTranslator();
  private plain = false;

  // Stopping a turn that is going round in circles.
  private _lastSignatures: string[] = [];
  private _consecutiveReadOnlyIters = 0;
  private _gstackDirective: string | null = null;

  constructor(config: Partial<HermesAgentConfig> = {}) {
    super('hermes');
    this._config = { ...DEFAULT_HERMES_CONFIG, ...config };
  }

  get config(): Readonly<HermesAgentConfig> { return { ...this._config }; }

  updateConfig(patch: Partial<HermesAgentConfig>): void {
    this._config = { ...this._config, ...patch };
  }

  /** Vibe's auto-approve switch: on is yolo, off is Hermes's own asking mode. */
  setAutoApprove(enabled: boolean): void {
    if (enabled) {
      this._config.permissionMode = 'yolo';
    } else if (this._config.permissionMode === 'yolo') {
      this._config.permissionMode = 'default';
    }
  }

  /**
   * Vibe's model tiers. Hermes names models per provider (`anthropic/claude-…` on one,
   * something else on another), so a tier is not turned into a name here: the model set
   * in Hermes itself is used unless the person picks one. 'local' and every other tier
   * clear a model set by an earlier tier choice.
   */
  setModelFromTier(_tier: 'opus' | 'sonnet' | 'haiku' | 'local'): void {
    this._config.model = undefined;
  }

  /** Extra instructions put at the top of each message. */
  setGstackDirective(directive: string): void {
    this._gstackDirective = directive || null;
  }

  protected cwd(): string { return this._config.cwd; }

  protected async start(message: string): Promise<CliStart> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this._config.inferenceModel) env.HERMES_INFERENCE_MODEL = this._config.inferenceModel;

    const probe = await probeCli(this.binary, env, false, ['chat', '--help']);
    if (!probe.installed) throw new Error(`The \`${this.binary}\` program was not found. ${this.installHint}`);

    const full = hermesMessage(message, [this._config.appendSystemPrompt, this._gstackDirective]);
    const plan = hermesArgs(this._config, this._sessionId, full, probe);
    this.plain = plan.plain;
    this.translator = new HermesTranslator();
    this._lastSignatures = [];
    this._consecutiveReadOnlyIters = 0;

    const fresh = plan.notes.filter((n) => !this.saidNotes.has(n));
    fresh.forEach((n) => this.saidNotes.add(n));
    return { args: plan.args, env, stdin: plan.stdin, notes: fresh };
  }

  protected translate(raw: unknown): CliEvent[] {
    const events = this.translator.next(raw);
    for (const event of events) {
      if (event.type !== 'assistant') continue;
      const blocks = ((event.message as { content?: unknown[] } | undefined)?.content ?? []) as Array<Record<string, unknown>>;
      const calls = blocks.filter((b) => b.type === 'tool_use');
      if (calls.length === 0) continue;
      const stop = this.goingInCircles(calls);
      if (stop) {
        // The events so far are still handed on; then the turn is stopped and the reason given.
        queueMicrotask(() => {
          this.abort();
          this.emit('error', new Error(stop));
        });
      }
    }
    return events;
  }

  /** A reason to stop, when the same call has come three times running or reading has gone on and on. */
  private goingInCircles(calls: Array<Record<string, unknown>>): string | null {
    const signature = calls
      .map((b) => {
        const argHash = crypto.createHash('sha256').update(JSON.stringify(b.input ?? {})).digest('hex');
        return `${String(b.name)}(${argHash})`;
      })
      .join('|');
    this._lastSignatures.push(signature);
    if (this._lastSignatures.length > DOOM_LOOP_THRESHOLD) this._lastSignatures.shift();
    if (this._lastSignatures.length === DOOM_LOOP_THRESHOLD && new Set(this._lastSignatures).size === 1) {
      return `Hermes made the same tool call ${DOOM_LOOP_THRESHOLD} times in a row, so the turn was stopped. Ask again in different words, or tell it what to try instead.`;
    }
    if (calls.every((b) => HA_READ_ONLY_TOOLS.has(String(b.name)))) {
      this._consecutiveReadOnlyIters += 1;
      if (this._consecutiveReadOnlyIters >= READ_ONLY_LOOP_THRESHOLD) {
        return `Hermes only read things for ${READ_ONLY_LOOP_THRESHOLD} steps without changing anything, so the turn was stopped.`;
      }
    } else {
      this._consecutiveReadOnlyIters = 0;
    }
    return null;
  }

  protected atEnd(code: number | null, plain: string[]): CliEvent[] {
    if (!this.plain) return [];
    // `hermes -z` printed the answer as ordinary text and nothing else.
    const text = plain.join('\n').trim();
    if (code !== 0 && !text) return [];
    const isError = code !== 0;
    return [
      ...(text ? [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } as CliEvent] : []),
      { type: 'result', subtype: isError ? 'error' : 'success', result: isError ? `Hermes ended with exit code ${code ?? 'none'}.` : text, is_error: isError, session_id: this._sessionId ?? '' },
    ];
  }

  protected onSpawn(proc: ChildProcess): void { processRegistry.register(proc); }
  protected onExit(proc: ChildProcess): void { processRegistry.unregister(proc); }
}
