/**
 * cli-bridge.ts
 *
 * What the Claude Code and Qwen Code bridges share: starting the command-line tool for one
 * turn, reading its stream of JSON events, and reporting how the turn ended.
 *
 * Both tools print one JSON object per line (`--output-format stream-json`) in the same
 * family of shapes. The rest of Vibe (the two panels and the orchestrator engines) was
 * written against an older, simpler shape, so `normalizeCliEvents` turns what the tools
 * print today into that shape rather than every consumer learning both.
 *
 * Kept free of Electron imports so it can be tested with stand-in programs.
 */

import { spawn, execFile, ChildProcess } from 'child_process';
import * as readline from 'readline';
import { EventEmitter } from 'events';

export type CliEvent = { type: string; [key: string]: unknown };

// ─── Reading the stream ──────────────────────────────────────────────────────

/** A tool's result as text. The tools send either text or a list of content blocks. */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          const b = block as Record<string, unknown>;
          if (typeof b.text === 'string') return b.text;
          if (b.type === 'image') return '[image]';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/**
 * One line of the tool's output as the events Vibe's panels and engines understand.
 *
 * - A tool's result arrives inside a `user` message (`content: [{ type: 'tool_result', … }]`).
 *   Each becomes a top-level `tool_result` event, which is what the consumers look for.
 * - A `result` always carries `result` (text), `is_error` and `total_cost_usd`, whatever
 *   the tool left out, so a failed turn has words to show.
 * - Everything else passes through untouched.
 */
export function normalizeCliEvents(raw: unknown): CliEvent[] {
  if (!raw || typeof raw !== 'object' || typeof (raw as CliEvent).type !== 'string') return [];
  const event = raw as CliEvent;

  if (event.type === 'user') {
    const message = event.message as { content?: unknown } | undefined;
    const blocks = Array.isArray(message?.content) ? (message!.content as unknown[]) : [];
    const results: CliEvent[] = [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type !== 'tool_result') continue;
      results.push({
        type: 'tool_result',
        tool_use_id: typeof b.tool_use_id === 'string' ? b.tool_use_id : '',
        content: toolResultText(b.content),
        is_error: b.is_error === true,
      });
    }
    // The user's own words (echoed back by some versions) are not something to show again.
    return results;
  }

  if (event.type === 'result') {
    const isError = event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'));
    let text = typeof event.result === 'string' ? event.result : '';
    if (!text && isError) {
      const errors = Array.isArray(event.errors) ? event.errors.map((e) => toolResultText(e)).filter(Boolean).join('\n') : '';
      text = (typeof event.error_message === 'string' && event.error_message) || errors || describeSubtype(String(event.subtype ?? ''));
    }
    const cost = typeof event.total_cost_usd === 'number' ? event.total_cost_usd
      : typeof event.cost_usd === 'number' ? event.cost_usd : undefined;
    return [{
      ...event,
      result: text,
      is_error: isError,
      ...(cost !== undefined ? { total_cost_usd: cost } : {}),
      ...(isError && !event.error_message ? { error_message: text } : {}),
    }];
  }

  return [event];
}

function describeSubtype(subtype: string): string {
  switch (subtype) {
    case 'error_max_turns': return 'The turn limit was reached before the work was finished.';
    case 'error_during_execution': return 'The tool stopped with an error while working.';
    case 'error_max_budget_usd': return 'The spending limit for this run was reached.';
    default: return subtype ? `The run ended with: ${subtype}.` : 'The run ended with an error.';
  }
}

/**
 * Tools the run asked for and was refused, as one sentence, or '' when there were none.
 * Without a terminal nobody can be asked, so a tool that is not allowed is simply refused;
 * the person should be told, because the answer they get was written without it.
 */
export function deniedTools(result: CliEvent): string {
  const denials = Array.isArray(result.permission_denials) ? result.permission_denials : [];
  const counts = new Map<string, number>();
  for (const d of denials) {
    const name = d && typeof d === 'object' && typeof (d as Record<string, unknown>).tool_name === 'string'
      ? (d as Record<string, string>).tool_name : '';
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size === 0) return '';
  const list = [...counts].map(([name, n]) => (n > 1 ? `${name} (${n} times)` : name)).join(', ');
  return `It was not allowed to use: ${list}. Pick a permission mode that allows this, or add the tool to the allowed tools, and ask again.`;
}

// ─── What the installed tool understands ─────────────────────────────────────

export interface CliProbe {
  installed: boolean;
  version: string | null;
  /** Every `--flag` the tool's own help lists. Empty when the help could not be read. */
  flags: Set<string>;
  help: string;
  error?: string;
}

/** The long flags a help text lists. */
export function helpFlags(help: string): Set<string> {
  const flags = new Set<string>();
  for (const m of help.matchAll(/(?<![\w-])--[a-zA-Z][\w-]*/g)) flags.add(m[0]);
  return flags;
}

function run(binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string; err: string; missing: boolean }> {
  return new Promise((resolve) => {
    execFile(binary, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({
        code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
        out: String(stdout ?? ''),
        err: String(stderr ?? ''),
        missing: !!e && e.code === 'ENOENT',
      });
    });
  });
}

const probes = new Map<string, Promise<CliProbe>>();

/**
 * Asks the tool what it is (`--version`) and what it accepts (`--help`). Asked once per
 * program and remembered; `fresh` asks again (after an install or an update).
 *
 * The flags matter because these tools change quickly and differ between versions: a flag
 * one version needs, another refuses, and a refused flag fails the whole turn. Passing only
 * what the installed tool lists keeps a turn working across versions.
 */
export function probeCli(binary: string, env: NodeJS.ProcessEnv = process.env, fresh = false, helpArgs: string[] = ['--help']): Promise<CliProbe> {
  const key = `${binary} ${helpArgs.join(' ')}`;
  if (fresh) probes.delete(key);
  let p = probes.get(key);
  if (!p) {
    p = (async (): Promise<CliProbe> => {
      const v = await run(binary, ['--version'], env, 15_000);
      if (v.missing) return { installed: false, version: null, flags: new Set(), help: '', error: `The \`${binary}\` program was not found.` };
      const h = await run(binary, helpArgs, env, 15_000);
      const help = `${h.out}\n${h.err}`;
      return { installed: true, version: (v.out || v.err).trim().split('\n')[0] || null, flags: helpFlags(help), help };
    })();
    probes.set(key, p);
    // A failed look is not remembered: the tool may be installed a minute later.
    void p.then((r) => { if (!r.installed && probes.get(key) === p) probes.delete(key); });
  }
  return p;
}

/** The first of `names` the tool lists, or the first name when its help could not be read. */
export function pickFlag(probe: Pick<CliProbe, 'flags'>, ...names: string[]): string | null {
  if (probe.flags.size === 0) return names[0];
  return names.find((n) => probe.flags.has(n)) ?? null;
}

// ─── The bridge ──────────────────────────────────────────────────────────────

export interface CliStart {
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Written to the tool's standard input, which is then closed. */
  stdin?: string;
  /** Things left out or changed for this version of the tool, said to the person once. */
  notes?: string[];
}

export interface CliStatus {
  running: boolean;
  exitCode?: number | null;
  error?: string;
  aborted?: boolean;
}

/**
 * Runs a command-line coding tool one turn at a time.
 *
 * Emits: `event` (a normalized CliEvent), `raw` (a line that was not JSON), `stderr`,
 * `status` (CliStatus, once when a turn starts and once when it ends), `error` (an Error
 * with words fit to show a person) and `session-cleared`.
 */
export abstract class CliBridge extends EventEmitter {
  /** The program to start. A test may point this at a stand-in. */
  binary: string;
  protected abstract readonly label: string;
  protected abstract readonly installHint: string;

  private proc: ChildProcess | null = null;
  private turn = 0;
  protected _sessionId: string | null = null;
  protected _running = false;

  constructor(binary: string) {
    super();
    this.binary = binary;
  }

  get isRunning(): boolean { return this._running; }
  get sessionId(): string | null { return this._sessionId; }
  setSessionId(id: string | null): void { this._sessionId = id; }

  /** Where to run. */
  protected abstract cwd(): string;
  /** The arguments, environment and input for one turn. */
  protected abstract start(message: string): Promise<CliStart>;

  /** Sends one message. Returns at once; the turn's progress arrives as events. */
  send(message: string): void {
    if (this._running) return;
    this._running = true;
    const turn = ++this.turn;
    this.emit('status', { running: true } satisfies CliStatus);
    void this.runTurn(message, turn);
  }

  private finish(turn: number, status: CliStatus, problem?: string): void {
    if (turn !== this.turn || !this._running) return; // aborted, or a newer turn has begun
    this._running = false;
    this.proc = null;
    if (problem) this.emit('error', new Error(problem));
    this.emit('status', problem ? { ...status, error: problem } : status);
  }

  private async runTurn(message: string, turn: number): Promise<void> {
    let plan: CliStart;
    try {
      plan = await this.start(message);
    } catch (e) {
      this.finish(turn, { running: false }, e instanceof Error ? e.message : String(e));
      return;
    }
    if (turn !== this.turn || !this._running) return;
    for (const note of plan.notes ?? []) this.emit('stderr', `${note}\n`);

    let proc: ChildProcess;
    try {
      proc = spawn(this.binary, plan.args, { cwd: this.cwd(), env: plan.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      this.finish(turn, { running: false }, `${this.label} could not be started: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.proc = proc;
    this.onSpawn(proc);

    // The tool waits for its input to end before it starts, so it is always closed, even
    // when there is nothing to send.
    proc.stdin?.on('error', () => { /* the tool went away before reading it all */ });
    proc.stdin?.end(plan.stdin ?? '');

    let sawResult = false;
    let errTail = '';
    const plain: string[] = [];
    const hand = (events: CliEvent[]): void => {
      for (const event of events) {
        if (turn !== this.turn) return; // the turn was stopped while its events were being handed on
        this.emit('event', event);
        if (event.type === 'result') {
          sawResult = true;
          const denied = deniedTools(event);
          if (denied) this.emit('error', new Error(`${this.label}: ${denied}`));
        }
      }
    };
    const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (turn !== this.turn || !line.trim()) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { plain.push(line); this.emit('raw', line); return; }
      if (!parsed || typeof parsed !== 'object') { plain.push(line); this.emit('raw', line); return; }
      const sid = (parsed as { session_id?: unknown }).session_id;
      if (typeof sid === 'string' && sid) this._sessionId = sid;
      hand(this.translate(parsed));
    });

    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      errTail = (errTail + text).slice(-4000);
      if (turn === this.turn) this.emit('stderr', text);
    });

    let ended = false;
    const end = (status: CliStatus, problem?: string): void => {
      if (ended) return;
      ended = true;
      rl.close();
      this.onExit(proc);
      this.finish(turn, status, problem);
    };

    proc.on('error', (err: NodeJS.ErrnoException) => {
      end({ running: false }, err.code === 'ENOENT'
        ? `The \`${this.binary}\` program was not found. ${this.installHint}`
        : `${this.label} could not be started: ${err.message}`);
    });

    proc.on('close', (code) => {
      if (turn === this.turn) hand(this.atEnd(code, plain));
      // A turn that ends without a result and with a failing exit said why on stderr only
      // (a refused flag, not being signed in). That must reach the person.
      const silent = !sawResult && code !== 0;
      const said = errTail.trim().split('\n').filter(Boolean).slice(-6).join('\n');
      end({ running: false, exitCode: code }, silent
        ? `${this.label} stopped before giving an answer (exit code ${code ?? 'none'}).${said ? `\n${said}` : ''}`
        : undefined);
    });
  }

  /**
   * One parsed line of the tool's output as the events to hand on. A tool whose own events
   * are shaped differently overrides this to translate them.
   */
  protected translate(raw: unknown): CliEvent[] { return normalizeCliEvents(raw); }

  /**
   * Called when the process has ended, with what it printed that was not JSON. A tool run
   * in a plain-text mode answers this with the events that stand for its answer.
   */
  protected atEnd(_code: number | null, _plain: string[]): CliEvent[] { return []; }

  /** Hooks for the app to keep track of the process (so it is not left behind on quit). */
  protected onSpawn(_proc: ChildProcess): void { /* nothing by default */ }
  protected onExit(_proc: ChildProcess): void { /* nothing by default */ }

  /** Stops the turn that is running, if there is one. */
  abort(): void {
    const p = this.proc;
    const wasRunning = this._running;
    this._running = false;
    this.proc = null;
    this.turn += 1; // whatever the old process still prints or reports is ignored
    if (p && p.exitCode === null) {
      try { p.kill('SIGTERM'); } catch { /* already gone */ }
      const hard = setTimeout(() => { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
      hard.unref?.();
      p.once('close', () => { clearTimeout(hard); this.onExit(p); });
    }
    if (wasRunning || p) this.emit('status', { running: false, aborted: true } satisfies CliStatus);
  }

  /** Stops and forgets the session, so the next message starts a new one. */
  newSession(): void {
    this.abort();
    this._sessionId = null;
    this.emit('session-cleared');
  }
}
