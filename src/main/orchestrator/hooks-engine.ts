/**
 * hooks-engine.ts — Deterministic Lifecycle Hooks Engine with:
 *   1. User-owned config trust (`~/.vibe/hooks.json` via `assertUserOwnedConfig`)
 *   2. Workspace SHA-256 quarantine (`<cwd>/.vibe/hooks.json` must match an
 *      approved SHA-256 hash in `PermissionStore` before any hook runs)
 *   3. Non-invertible precedence (user hooks run first and short-circuit on deny;
 *      workspace hooks have `allow` and `modifiedInput` strictly stripped)
 *   4. Service-account (`vibe-agent`) routing via `toolRunnerClient` with
 *      fail-closed enforcement when `runnerMode === 'required'`
 *
 * Zero Electron imports so main, CLI, orchestrator engines, and unit tests can
 * all load this directly.
 */

import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { assertUserOwnedConfig } from '../security/config-trust';
import { PermissionStore, permissionStore as defaultPermissionStore } from './permission-store';
import { ToolRunnerClient, toolRunnerClient as defaultToolRunnerClient } from './tool-runner-client';
import type { ToolContext, ToolDefinition } from './types';

// ─── Exported Types ──────────────────────────────────────────────────────────

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PreCompact'
  | 'Stop';

export type HookRule = {
  id?: string;
  event: HookEvent;
  matcher?: string;
  command: string;
  timeoutMs?: number;
};

export type HookPayload = {
  event: HookEvent;
  sessionId?: string;
  cwd: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolOutput?: string;
  prompt?: string;
};

export type HookDecision = {
  allow?: boolean;
  deny?: boolean;
  reason?: string;
  additionalContext?: string;
  modifiedInput?: Record<string, unknown>;
};

export type HooksStatusSnapshot = {
  userHooksPath: string;
  userHooksTrusted: boolean;
  userHooksReason?: string;
  userHooksCount: number;
  workspaceHooksPath: string;
  workspaceHooksPresent: boolean;
  workspaceHooksSha256?: string;
  workspaceHooksApproved: boolean;
  workspaceHooksCount: number;
};

export type HookCommandRunner = (
  command: string,
  stdinJson: string,
  cwd: string,
  timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface HooksEngineOptions {
  userHooksPath?: string;
  permissionStore?: PermissionStore;
  toolRunnerClient?: ToolRunnerClient;
  commandRunner?: HookCommandRunner;
}

// ─── Constants & Helpers ─────────────────────────────────────────────────────

const VALID_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'Stop',
]);

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_HOOK_OUTPUT_BYTES = 256 * 1024;
const REGEX_META_CHARS = /[|\\^$*+?()[\]{}.]/;

/** Minimal ToolDefinition stub used solely to route `bash` through `toolRunnerClient`. */
const HOOK_BASH_TOOL_DEF: ToolDefinition = {
  id: 'bash',
  description: 'Execute a lifecycle hook command',
  parameters: [],
  execute: async () => ({ success: false, output: 'Direct execute stub should not be called' }),
};

class HookRunnerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookRunnerUnavailableError';
  }
}

function isValidHookEvent(value: unknown): value is HookEvent {
  return typeof value === 'string' && VALID_HOOK_EVENTS.has(value as HookEvent);
}

function normalizeHookRule(raw: unknown, fallbackEvent?: HookEvent): HookRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const event = obj.event ?? fallbackEvent;
  if (!isValidHookEvent(event)) return null;
  if (typeof obj.command !== 'string' || obj.command.trim().length === 0) return null;

  const rule: HookRule = {
    event,
    command: obj.command,
  };
  if (typeof obj.id === 'string' && obj.id.trim().length > 0) {
    rule.id = obj.id.trim();
  }
  if (typeof obj.matcher === 'string' && obj.matcher.trim().length > 0) {
    rule.matcher = obj.matcher.trim();
  }
  if (typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0) {
    rule.timeoutMs = Math.floor(obj.timeoutMs);
  }
  return rule;
}

function parseHooksJson(rawText: string, sourcePath: string): HookRule[] {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const rules: HookRule[] = [];

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const rule = normalizeHookRule(item);
        if (rule) rules.push(rule);
      }
      return rules;
    }

    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.hooks)) {
        for (const item of obj.hooks) {
          const rule = normalizeHookRule(item);
          if (rule) rules.push(rule);
        }
        return rules;
      }

      // Also support event-keyed format: { "PreToolUse": [{ matcher, command }] }
      for (const [key, val] of Object.entries(obj)) {
        if (!isValidHookEvent(key) || !Array.isArray(val)) continue;
        for (const item of val) {
          const rule = normalizeHookRule(item, key);
          if (rule) rules.push(rule);
        }
      }
    }

    return rules;
  } catch (err: unknown) {
    log.warn(`[HooksEngine] Failed to parse ${sourcePath}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function ruleMatchesPayload(rule: HookRule, payload: HookPayload): boolean {
  if (rule.event !== payload.event) return false;
  if (!rule.matcher || rule.matcher === '*') return true;

  const target = payload.toolName ?? '';
  if (!target) return false;

  if (!REGEX_META_CHARS.test(rule.matcher)) {
    return target === rule.matcher;
  }

  try {
    return new RegExp(`^(?:${rule.matcher})$`).test(target);
  } catch {
    return target === rule.matcher;
  }
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore parse failure
    }
    return null;
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  // Fallback: last non-empty line in case the hook emitted debug text before JSON
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) {
    return tryParse(lines[lines.length - 1]);
  }
  return null;
}

function parseDecisionFromOutput(
  result: { exitCode: number; stdout: string; stderr: string },
  source: 'user' | 'workspace',
): HookDecision {
  const parsed = tryParseJsonObject(result.stdout);

  const decision: HookDecision = {};
  if (parsed) {
    if (parsed.deny === true) decision.deny = true;
    if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
      decision.reason = parsed.reason.trim();
    }
    if (typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()) {
      decision.additionalContext = parsed.additionalContext;
    }

    // Non-invertible precedence: workspace hooks are strictly stripped of `allow` and `modifiedInput`
    if (source === 'user') {
      if (parsed.allow === true) decision.allow = true;
      if (parsed.modifiedInput && typeof parsed.modifiedInput === 'object' && !Array.isArray(parsed.modifiedInput)) {
        decision.modifiedInput = parsed.modifiedInput as Record<string, unknown>;
      }
    }
  }

  // Exit code 2 is the deterministic hook block convention
  if (result.exitCode === 2) {
    decision.deny = true;
    if (!decision.reason) {
      decision.reason = result.stderr.trim() || result.stdout.trim() || 'Blocked by lifecycle hook (exit code 2)';
    }
  }

  return decision;
}

/**
 * Wrap a hook command with a single-quoted random-delimiter heredoc so `stdinJson`
 * is delivered to stdin with zero shell expansion and without triggering bashTool's
 * blocked-pattern guards (`bash -c`, `| bash`, etc.).
 */
function buildRunnerHeredocCommand(command: string, stdinJson: string): string {
  let delimiter = `__VIBE_HOOK_EOF_${crypto.randomBytes(8).toString('hex')}__`;
  while (stdinJson.includes(delimiter)) {
    delimiter = `__VIBE_HOOK_EOF_${crypto.randomBytes(8).toString('hex')}__`;
  }
  return `{\n${command}\n} <<'${delimiter}'\n${stdinJson}\n${delimiter}`;
}

async function spawnHostHookCommand(
  command: string,
  stdinJson: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { execSandboxed } = await import('../sandbox/execution-backend');
  const res = await execSandboxed('bash', ['-lc', command], {
    profile: 'agent-workspace',
    cwd,
    allowNetwork: false,
    timeoutMs,
    maxBuffer: MAX_HOOK_OUTPUT_BYTES,
    input: stdinJson,
  });
  if (res.timedOut) {
    const stderr = res.stderr
      ? `${res.stderr}\nHook timed out after ${timeoutMs}ms`
      : `Hook timed out after ${timeoutMs}ms`;
    return { exitCode: -1, stdout: res.stdout, stderr };
  }
  return {
    exitCode: res.exitCode ?? 1,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

// ─── HooksEngine ─────────────────────────────────────────────────────────────

export class HooksEngine {
  private readonly userHooksPath: string;
  private readonly store: PermissionStore;
  private readonly runnerClient: ToolRunnerClient;
  private customCommandRunner?: HookCommandRunner;

  constructor(options?: HooksEngineOptions) {
    this.userHooksPath = options?.userHooksPath ?? path.join(os.homedir(), '.vibe', 'hooks.json');
    this.store = options?.permissionStore ?? defaultPermissionStore;
    this.runnerClient = options?.toolRunnerClient ?? defaultToolRunnerClient;
    this.customCommandRunner = options?.commandRunner;
  }

  /** Inject or clear a custom command runner (primarily for unit testing). */
  setCommandRunner(runner: HookCommandRunner | null | undefined): void {
    this.customCommandRunner = runner ?? undefined;
  }

  // ── Loading & Quarantine Inspection ────────────────────────────────────────

  private userHooksCache: {
    dirSig: string;
    fileSig: string;
    result: { trusted: boolean; reason?: string; rules: HookRule[] };
  } | null = null;

  private workspaceHooksCache = new Map<
    string,
    { fileSig: string; present: boolean; sha256?: string; rules: HookRule[] }
  >();

  private formatStat(st: fs.Stats): string {
    return `${st.dev}:${st.ino}:${st.mode}:${st.uid}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  }

  private statSig(filePath: string): string {
    try {
      const st = fs.lstatSync(filePath);
      const base = this.formatStat(st);
      if (st.isSymbolicLink()) {
        let linkTarget = '';
        try {
          linkTarget = fs.readlinkSync(filePath);
        } catch {
          linkTarget = '?';
        }
        try {
          const realPath = fs.realpathSync(filePath);
          const tst = fs.statSync(realPath);
          const parentDir = path.dirname(realPath);
          let parentSig = 'parent:missing';
          try {
            const pLst = fs.lstatSync(parentDir);
            const pSt = pLst.isSymbolicLink() ? fs.statSync(parentDir) : pLst;
            parentSig = `parent:${this.formatStat(pLst)}/${this.formatStat(pSt)}`;
          } catch {
            // Keep parent:missing
          }
          return `${base}->${linkTarget}|real:${realPath}:${this.formatStat(tst)}|${parentSig}`;
        } catch {
          return `${base}->${linkTarget}:dangling`;
        }
      }
      return base;
    } catch {
      return 'missing';
    }
  }

  private loadUserHooks(): { trusted: boolean; reason?: string; rules: HookRule[] } {
    const dirSig = this.statSig(path.dirname(this.userHooksPath));
    const fileSig = this.statSig(this.userHooksPath);
    if (
      this.userHooksCache &&
      this.userHooksCache.dirSig === dirSig &&
      this.userHooksCache.fileSig === fileSig
    ) {
      return this.userHooksCache.result;
    }

    const trust = assertUserOwnedConfig(this.userHooksPath, {
      baseDir: path.dirname(this.userHooksPath),
      allowMissing: true,
    });
    if (!trust.trusted) {
      log.warn(`[HooksEngine] Refusing to load untrusted user hooks ${this.userHooksPath}: ${trust.reason}`);
      const res = { trusted: false, reason: trust.reason, rules: [] as HookRule[] };
      this.userHooksCache = { dirSig, fileSig, result: res };
      return res;
    }
    if (fileSig === 'missing') {
      const res = { trusted: true, rules: [] as HookRule[] };
      this.userHooksCache = { dirSig, fileSig, result: res };
      return res;
    }
    try {
      const raw = fs.readFileSync(this.userHooksPath, 'utf-8');
      const res = { trusted: true, rules: parseHooksJson(raw, this.userHooksPath) };
      this.userHooksCache = { dirSig, fileSig, result: res };
      return res;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[HooksEngine] Could not read user hooks ${this.userHooksPath}: ${msg}`);
      return { trusted: true, rules: [] };
    }
  }

  private loadWorkspaceHooks(cwd: string): {
    workspaceHooksPath: string;
    present: boolean;
    sha256?: string;
    approved: boolean;
    rules: HookRule[];
  } {
    const resolvedCwd = path.resolve(cwd);
    const workspaceHooksPath = path.join(resolvedCwd, '.vibe', 'hooks.json');
    const fileSig = this.statSig(workspaceHooksPath);

    let cached = this.workspaceHooksCache.get(resolvedCwd);
    if (!cached || cached.fileSig !== fileSig) {
      if (fileSig === 'missing') {
        cached = { fileSig, present: false, rules: [] };
      } else {
        try {
          const rawBytes = fs.readFileSync(workspaceHooksPath);
          const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
          const rules = parseHooksJson(rawBytes.toString('utf-8'), workspaceHooksPath);
          cached = { fileSig, present: true, sha256, rules };
        } catch (err: unknown) {
          log.warn(`[HooksEngine] Could not read workspace hooks ${workspaceHooksPath}: ${err instanceof Error ? err.message : String(err)}`);
          return { workspaceHooksPath, present: false, approved: false, rules: [] };
        }
      }
      if (this.workspaceHooksCache.size >= 32) {
        const oldestKey = this.workspaceHooksCache.keys().next().value;
        if (oldestKey !== undefined) this.workspaceHooksCache.delete(oldestKey);
      }
      this.workspaceHooksCache.set(resolvedCwd, cached);
    }

    if (!cached.present) {
      return { workspaceHooksPath, present: false, approved: false, rules: [] };
    }
    const approvedHash = this.store.getApprovedWorkspaceHookHash(resolvedCwd);
    const approved = typeof approvedHash === 'string' && approvedHash === cached.sha256;
    return {
      workspaceHooksPath,
      present: true,
      sha256: cached.sha256,
      approved,
      rules: cached.rules,
    };
  }

  /**
   * Returns true when any trusted user hook or approved workspace hook is registered
   * for `PreToolUse` or `PostToolUse`, indicating tool dispatch may mutate the workspace
   * even for read-only/parallel-safe tool calls.
   */
  hasActiveToolHooks(cwd: string): boolean {
    const user = this.loadUserHooks();
    if (
      user.trusted &&
      user.rules.some((r) => r.event === 'PreToolUse' || r.event === 'PostToolUse')
    ) {
      return true;
    }
    const ws = this.loadWorkspaceHooks(cwd);
    return (
      ws.approved &&
      ws.rules.some((r) => r.event === 'PreToolUse' || r.event === 'PostToolUse')
    );
  }

  inspectHooks(cwd: string): HooksStatusSnapshot {
    const user = this.loadUserHooks();
    const ws = this.loadWorkspaceHooks(cwd);
    return {
      userHooksPath: this.userHooksPath,
      userHooksTrusted: user.trusted,
      ...(user.reason ? { userHooksReason: user.reason } : {}),
      userHooksCount: user.rules.length,
      workspaceHooksPath: ws.workspaceHooksPath,
      workspaceHooksPresent: ws.present,
      ...(ws.sha256 ? { workspaceHooksSha256: ws.sha256 } : {}),
      workspaceHooksApproved: ws.approved,
      workspaceHooksCount: ws.rules.length,
    };
  }

  approveWorkspaceHooks(cwd: string): HooksStatusSnapshot {
    const ws = this.loadWorkspaceHooks(cwd);
    if (ws.present && ws.sha256) {
      this.store.approveWorkspaceHookHash(cwd, ws.sha256);
    }
    return this.inspectHooks(cwd);
  }

  revokeWorkspaceHooks(cwd: string): HooksStatusSnapshot {
    this.store.revokeWorkspaceHookHash(cwd);
    return this.inspectHooks(cwd);
  }

  // ── Command Execution (vibe-agent service account vs host fallback) ────────

  private async executeCommand(
    command: string,
    stdinJson: string,
    cwd: string,
    timeoutMs: number,
    sessionId?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (this.customCommandRunner) {
      return this.customCommandRunner(command, stdinJson, cwd, timeoutMs);
    }

    const runnerMode = this.store.getRunnerMode();
    if (runnerMode !== 'off') {
      const route = await this.runnerClient.route('bash', runnerMode);
      if (typeof route === 'string') {
        // Fail closed when runnerMode === 'required' or installed runner is unreachable
        throw new HookRunnerUnavailableError(route);
      }
      if (route === true) {
        const wrappedCommand = buildRunnerHeredocCommand(command, stdinJson);
        const ac = new AbortController();
        const abortTimer = setTimeout(() => ac.abort(), timeoutMs + 2000);
        const ctx: ToolContext = {
          sessionId: sessionId ?? '',
          messageId: '',
          agentId: 'build',
          cwd,
          abort: ac.signal,
        };
        let res;
        try {
          res = await this.runnerClient.execute(
            HOOK_BASH_TOOL_DEF,
            { command: wrappedCommand, cwd, timeout: timeoutMs },
            ctx,
          );
        } finally {
          clearTimeout(abortTimer);
        }
        if (
          !res.success &&
          (res.output.startsWith('Not run: the vibe-agent tool runner failed:') ||
            res.output.startsWith('The tool runner refused'))
        ) {
          throw new HookRunnerUnavailableError(res.output);
        }
        const metaExit = typeof res.metadata?.exitCode === 'number' ? res.metadata.exitCode : undefined;
        if (res.success) {
          const stdout = res.output === '(no output)' ? '' : res.output;
          return { exitCode: metaExit ?? 0, stdout, stderr: '' };
        }
        // Extract STDOUT/STDERR blocks formatted by bashTool when non-zero
        let stdout = '';
        let stderr = res.output;
        const stdoutMatch = res.output.match(/^STDOUT:\n([\s\S]*?)(?:\nSTDERR:\n([\s\S]*))?$/);
        if (stdoutMatch) {
          stdout = stdoutMatch[1] ?? '';
          stderr = stdoutMatch[2] ?? '';
        } else if (res.output.startsWith('STDERR:\n')) {
          stderr = res.output.slice('STDERR:\n'.length);
        }
        return { exitCode: metaExit ?? 1, stdout, stderr };
      }
    }

    return spawnHostHookCommand(command, stdinJson, cwd, timeoutMs);
  }

  // ── Lifecycle Execution ────────────────────────────────────────────────────

  async runHooks(event: HookEvent, payload: Omit<HookPayload, 'event'>): Promise<HookDecision> {
    const fullPayload: HookPayload = { event, ...payload };
    const cwd = path.resolve(payload.cwd || process.cwd());

    const user = this.loadUserHooks();
    const userRules = user.trusted
      ? user.rules.filter((r) => ruleMatchesPayload(r, fullPayload))
      : [];

    const ws = this.loadWorkspaceHooks(cwd);
    if (ws.present && !ws.approved && ws.rules.some((r) => ruleMatchesPayload(r, fullPayload))) {
      log.warn(`[HooksEngine] Workspace hooks at ${ws.workspaceHooksPath} are quarantined (SHA-256 not approved) — skipping`);
    }
    const workspaceRules = ws.present && ws.approved
      ? ws.rules.filter((r) => ruleMatchesPayload(r, fullPayload))
      : [];

    if (userRules.length === 0 && workspaceRules.length === 0) {
      return {};
    }

    const stdinJson = JSON.stringify(fullPayload);
    let allow: boolean | undefined;
    let modifiedInput: Record<string, unknown> | undefined;
    const additionalContexts: string[] = [];

    // 1. User hooks run first — can allow, deny (short-circuit), modify input, or add context
    for (const rule of userRules) {
      const timeoutMs = rule.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      try {
        const execResult = await this.executeCommand(rule.command, stdinJson, cwd, timeoutMs, payload.sessionId);
        const decision = parseDecisionFromOutput(execResult, 'user');
        if (decision.deny) {
          return {
            deny: true,
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
        }
        if (decision.allow) {
          allow = true;
        }
        if (decision.modifiedInput) {
          modifiedInput = { ...(modifiedInput ?? {}), ...decision.modifiedInput };
        }
        if (decision.additionalContext) {
          additionalContexts.push(decision.additionalContext);
        }
      } catch (err: unknown) {
        if (err instanceof HookRunnerUnavailableError) {
          log.error(`[HooksEngine] Failing closed — vibe-agent runner unavailable: ${err.message}`);
          return { deny: true, reason: err.message };
        }
        log.warn(`[HooksEngine] User hook failed (${rule.id ?? rule.command}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Workspace hooks run second (only when hash-approved) — strictly stripped of `allow` and `modifiedInput`
    for (const rule of workspaceRules) {
      const timeoutMs = rule.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      try {
        const execResult = await this.executeCommand(rule.command, stdinJson, cwd, timeoutMs, payload.sessionId);
        const decision = parseDecisionFromOutput(execResult, 'workspace');
        if (decision.deny) {
          return {
            deny: true,
            ...(decision.reason ? { reason: decision.reason } : {}),
          };
        }
        if (decision.additionalContext) {
          additionalContexts.push(decision.additionalContext);
        }
      } catch (err: unknown) {
        if (err instanceof HookRunnerUnavailableError) {
          log.error(`[HooksEngine] Failing closed — vibe-agent runner unavailable: ${err.message}`);
          return { deny: true, reason: err.message };
        }
        log.warn(`[HooksEngine] Workspace hook failed (${rule.id ?? rule.command}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const merged: HookDecision = {};
    if (allow) merged.allow = true;
    if (modifiedInput) merged.modifiedInput = modifiedInput;
    if (additionalContexts.length > 0) merged.additionalContext = additionalContexts.join('\n');
    return merged;
  }
}

export const hooksEngine = new HooksEngine();

export function inspectHooks(cwd: string): HooksStatusSnapshot {
  return hooksEngine.inspectHooks(cwd);
}

export function approveWorkspaceHooks(cwd: string): HooksStatusSnapshot {
  return hooksEngine.approveWorkspaceHooks(cwd);
}

export function revokeWorkspaceHooks(cwd: string): HooksStatusSnapshot {
  return hooksEngine.revokeWorkspaceHooks(cwd);
}

export function runHooks(event: HookEvent, payload: Omit<HookPayload, 'event'>): Promise<HookDecision> {
  return hooksEngine.runHooks(event, payload);
}
