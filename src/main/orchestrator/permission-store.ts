/**
 * permission-store.ts — what the user has allowed the agent to do without asking.
 *
 * Three kinds of rule, each saved "always" (to ~/.vibe/permissions.json) or kept
 * for the current run only:
 *   - tool     — every call of one tool (e.g. any write_file call);
 *   - command  — shell commands that start with a prefix (e.g. "npm test").
 *                A command matches only when it has no chaining, piping,
 *                redirection or substitution, so "npm test && rm -rf ~" does
 *                not ride on an "npm test" rule;
 *   - path     — a folder the agent may read (or read and write) even when it is
 *                outside the working directory. A write grant also counts as
 *                approval for write_file/edit_file inside that folder.
 *
 * The store also holds the approval settings shown in Settings ▸ Permissions:
 * the ask mode ('risky' = ask for the tools in the risky list, 'all' = ask for
 * every tool) and the risky-tool list itself (defaults to DESTRUCTIVE_TOOLS).
 *
 * Hard-blocked locations (~/.ssh, /etc/shadow, …) are enforced by the tool
 * registry before any tool runs; no rule here can unlock them.
 *
 * No Electron imports: the engines, the tools and the tests all load this.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { DESTRUCTIVE_TOOLS } from './providers/types';
import { assertUserOwnedConfig, writeUserConfigAtomic } from '../security/config-trust';

// Visual browser computer_use interacts with web pages and must require approval in risky mode.
DESTRUCTIVE_TOOLS.add('computer_use');
// Dynamic debugging and live /proc/<pid>/mem inspection execute/attach to processes and require approval in risky mode.
DESTRUCTIVE_TOOLS.add('gdb_run');
DESTRUCTIVE_TOOLS.add('heap_analyze');
// Managed background processes spawn/signal host processes and require approval in risky mode.
DESTRUCTIVE_TOOLS.add('process_start');
DESTRUCTIVE_TOOLS.add('process_input');
DESTRUCTIVE_TOOLS.add('process_stop');
// Pushing a side branch and opening a GitHub PR requires explicit approval in risky mode.
DESTRUCTIVE_TOOLS.add('land_side_branch_pr');
// Media generation and FFmpeg writes consume GPU/external compute or write workspace assets and require approval in risky mode.
DESTRUCTIVE_TOOLS.add('comfyui_generate_image');
DESTRUCTIVE_TOOLS.add('comfyui_generate_video');
DESTRUCTIVE_TOOLS.add('comfyui_run_workflow');
DESTRUCTIVE_TOOLS.add('media_edit_video');

export type AskMode = 'risky' | 'all';
/** Where file, shell and git tools run: see tool-runner-client.ts. */
export type RunnerMode = 'auto' | 'required' | 'off';
export type PathAccess = 'read' | 'write';

export type PermissionRule =
  | { kind: 'tool'; tool: string }
  | { kind: 'command'; tool: 'bash'; prefix: string }
  | { kind: 'path'; root: string; access: PathAccess };

export type SavedRule = PermissionRule & { id: string; createdAt: number };

interface PermissionsFile {
  version: 1;
  askMode: AskMode;
  /** Omitted = the default list (DESTRUCTIVE_TOOLS). */
  riskyTools?: string[];
  /** Default risky tools that were present when `riskyTools` was saved; newly introduced defaults not listed here still require approval until explicitly waived. */
  acknowledgedRiskyDefaults?: string[];
  /** Omitted = 'auto'. */
  runnerMode?: RunnerMode;
  /** Omitted = true (still gated by DESTRUCTIVE_TOOLS approval cards). */
  computerUseEnabled?: boolean;
  /** Mapping of path.resolve(cwd) -> approved SHA-256 hex digest of <cwd>/.vibe/hooks.json. */
  approvedWorkspaceHookHashes?: Record<string, string>;
  rules: SavedRule[];
}

/** Tools that write files; a path rule with write access approves them inside its folder. */
export const WRITE_FILE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);

/** Shell operators that make a command more than "the command its prefix names". */
const COMPOUND_COMMAND = /[;&|`<>\n\r]|\$\(/;

/** Runners whose first argument says what actually runs ("npm test", "git status"). */
const RUNNERS = new Set([
  'npm', 'npx', 'yarn', 'pnpm', 'bun', 'git', 'cargo', 'go', 'make', 'python', 'python3',
  'pip', 'pip3', 'docker', 'kubectl', 'node', 'uv', 'deno', 'dotnet', 'mvn', 'gradle',
]);

function isWithin(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Fold standard POSIX backslash-newline line continuations (`\` followed by `\n`)
 * outside single quotes so multiline single commands match saved command rules
 * while genuine multi-command newlines (`cmd1\ncmd2`) remain compound.
 */
function foldLineContinuations(command: string): string {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" && (i === 0 || command[i - 1] !== '\\')) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '\\') {
      if (command[i + 1] === '\n') {
        i += 1;
        out += ' ';
        continue;
      }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') {
        i += 2;
        out += ' ';
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/** True when `command` is a single simple command (no chaining, pipes, redirects or substitution). */
export function isSimpleCommand(command: string): boolean {
  return !COMPOUND_COMMAND.test(foldLineContinuations(command));
}

/** The prefix an "always allow commands like this" rule should use, or null for compound commands. */
export function suggestCommandPrefix(command: string): string | null {
  const trimmed = foldLineContinuations(command).trim();
  if (!trimmed || !isSimpleCommand(trimmed)) return null;
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0];
  // An environment assignment or a sudo prefix would make the rule mean something else.
  if (first.includes('=') || first === 'sudo') return null;
  if (RUNNERS.has(first)) {
    // Never create a bare interpreter/runner rule (e.g. "python3", "node") when the
    // subcommand is missing or starts with a flag (e.g. `python3 -m ...`, `node -e ...`).
    if (!tokens[1] || tokens[1].startsWith('-')) return null;
    return `${first} ${tokens[1]}`;
  }
  return first;
}

/** Does `command` fall under a command rule with `prefix`? */
export function commandMatchesPrefix(command: string, prefix: string): boolean {
  const cmd = foldLineContinuations(command).trim();
  const pre = prefix.trim();
  if (!pre || !isSimpleCommand(cmd)) return false;
  return cmd === pre || cmd.startsWith(pre + ' ') || cmd.startsWith(pre + '\t');
}

function sameRule(a: PermissionRule, b: PermissionRule): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'tool' && b.kind === 'tool') return a.tool === b.tool;
  if (a.kind === 'command' && b.kind === 'command') return a.prefix.trim() === b.prefix.trim();
  if (a.kind === 'path' && b.kind === 'path') return path.resolve(a.root) === path.resolve(b.root) && a.access === b.access;
  return false;
}

function isValidRule(value: unknown): value is SavedRule {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (typeof r.id !== 'string') return false;
  if (r.kind === 'tool') return typeof r.tool === 'string' && r.tool.length > 0;
  if (r.kind === 'command') return r.tool === 'bash' && typeof r.prefix === 'string' && r.prefix.trim().length > 0;
  if (r.kind === 'path') return typeof r.root === 'string' && path.isAbsolute(r.root) && (r.access === 'read' || r.access === 'write');
  return false;
}

/** A short human description of a rule, for the approval card and Settings. */
export function describeRule(rule: PermissionRule): string {
  switch (rule.kind) {
    case 'tool': return rule.tool === 'bash' ? 'Any shell command' : `Any ${rule.tool} call`;
    case 'command': return `Shell commands starting with "${rule.prefix}"`;
    case 'path': return rule.access === 'write' ? `Read and write in ${rule.root}` : `Read in ${rule.root}`;
  }
}

export class PermissionStore {
  private data: PermissionsFile = { version: 1, askMode: 'risky', rules: [] };
  private loaded = false;
  private runRules: PermissionRule[] = [];
  private activeRuns = 0;
  /** One-call path grants ("Allow once" on a folder card), released after the tool runs. */
  private transient = new Map<number, { root: string; access: PathAccess }>();
  private nextTransientId = 1;

  constructor(private readonly filePath: string = path.join(os.homedir(), '.vibe', 'permissions.json')) {}

  // ── Persistence ────────────────────────────────────────────────────────────

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const trust = assertUserOwnedConfig(this.filePath, {
        baseDir: path.dirname(this.filePath),
        allowMissing: true,
      });
      if (!trust.trusted) {
        log.warn(`[Permissions] Refusing to load untrusted config ${this.filePath}: ${trust.reason}`);
        return;
      }
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<PermissionsFile>;
      let approvedWorkspaceHookHashes: Record<string, string> | undefined;
      if (
        raw.approvedWorkspaceHookHashes &&
        typeof raw.approvedWorkspaceHookHashes === 'object' &&
        !Array.isArray(raw.approvedWorkspaceHookHashes)
      ) {
        const cleaned: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw.approvedWorkspaceHookHashes as Record<string, unknown>)) {
          if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
            cleaned[path.resolve(k)] = v;
          }
        }
        if (Object.keys(cleaned).length > 0) {
          approvedWorkspaceHookHashes = cleaned;
        }
      }
      this.data = {
        version: 1,
        askMode: raw.askMode === 'all' ? 'all' : 'risky',
        riskyTools: Array.isArray(raw.riskyTools) ? raw.riskyTools.filter((t): t is string => typeof t === 'string') : undefined,
        acknowledgedRiskyDefaults: Array.isArray(raw.acknowledgedRiskyDefaults)
          ? raw.acknowledgedRiskyDefaults.filter((t): t is string => typeof t === 'string')
          : undefined,
        runnerMode: raw.runnerMode === 'required' || raw.runnerMode === 'off' ? raw.runnerMode : undefined,
        computerUseEnabled: typeof raw.computerUseEnabled === 'boolean' ? raw.computerUseEnabled : undefined,
        approvedWorkspaceHookHashes,
        rules: Array.isArray(raw.rules) ? raw.rules.filter(isValidRule) : [],
      };
    } catch (err: unknown) {
      log.warn(`[Permissions] Could not read ${this.filePath} — starting with no saved rules: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private save(): void {
    try {
      writeUserConfigAtomic(this.filePath, JSON.stringify(this.data, null, 2));
    } catch (err: unknown) {
      log.error(`[Permissions] Could not save ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  getAskMode(): AskMode {
    this.ensureLoaded();
    return this.data.askMode;
  }

  setAskMode(mode: AskMode): void {
    this.ensureLoaded();
    this.data.askMode = mode === 'all' ? 'all' : 'risky';
    this.save();
  }

  getRunnerMode(): RunnerMode {
    this.ensureLoaded();
    return this.data.runnerMode ?? 'auto';
  }

  setRunnerMode(mode: RunnerMode): void {
    this.ensureLoaded();
    this.data.runnerMode = mode === 'required' || mode === 'off' ? mode : undefined;
    this.save();
  }

  getComputerUseEnabled(): boolean {
    this.ensureLoaded();
    return this.data.computerUseEnabled ?? true;
  }

  setComputerUseEnabled(enabled: boolean): void {
    this.ensureLoaded();
    this.data.computerUseEnabled = Boolean(enabled);
    this.save();
  }

  /** The tools that need approval in 'risky' mode. */
  getRiskyTools(): Set<string> {
    this.ensureLoaded();
    if (!this.data.riskyTools) {
      return new Set([...DESTRUCTIVE_TOOLS]);
    }
    const result = new Set(this.data.riskyTools);
    // Newly introduced dynamic authority tools (RE, managed processes, /land, IDE engines)
    // are not treated as waived by a saved custom riskyTools list created before they existed.
    const acknowledged = new Set(this.data.acknowledgedRiskyDefaults ?? []);
    const newlyIntroducedDefaults = [
      'gdb_run',
      'heap_analyze',
      'process_start',
      'process_input',
      'process_stop',
      'land_side_branch_pr',
      'autoresearch_start',
      'autoresearch_stop',
      'autoresearch_program_write',
      'library_add_page',
      'library_add_wikipedia',
      'library_add_file',
      'benchmark_run',
      'benchmark_stop',
      'benchmark_generate_tasks',
      'mojodojo_evaluate',
    ];
    for (const tool of newlyIntroducedDefaults) {
      if (DESTRUCTIVE_TOOLS.has(tool) && !acknowledged.has(tool)) {
        result.add(tool);
      }
    }
    return result;
  }

  isCustomRiskyList(): boolean {
    this.ensureLoaded();
    return this.data.riskyTools !== undefined;
  }

  /** Replace the risky list; null restores the default. */
  setRiskyTools(tools: string[] | null): void {
    this.ensureLoaded();
    if (tools === null) {
      this.data.riskyTools = undefined;
      this.data.acknowledgedRiskyDefaults = undefined;
    } else {
      this.data.riskyTools = [...new Set(tools.filter((t) => typeof t === 'string' && t))];
      this.data.acknowledgedRiskyDefaults = [...DESTRUCTIVE_TOOLS];
    }
    this.save();
  }

  // ── Workspace Hook Quarantine Approvals ────────────────────────────────────

  /** Return the approved SHA-256 hex hash for `<cwd>/.vibe/hooks.json`, if any. */
  getApprovedWorkspaceHookHash(cwd: string): string | undefined {
    this.ensureLoaded();
    return this.data.approvedWorkspaceHookHashes?.[path.resolve(cwd)];
  }

  /** Record a user-approved SHA-256 hex hash for `<cwd>/.vibe/hooks.json`. */
  approveWorkspaceHookHash(cwd: string, sha256: string): void {
    this.ensureLoaded();
    if (!this.data.approvedWorkspaceHookHashes) {
      this.data.approvedWorkspaceHookHashes = {};
    }
    this.data.approvedWorkspaceHookHashes[path.resolve(cwd)] = sha256;
    this.save();
  }

  /** Revoke an approved workspace hook hash for `cwd`. Returns true if an entry was removed. */
  revokeWorkspaceHookHash(cwd: string): boolean {
    this.ensureLoaded();
    const key = path.resolve(cwd);
    if (!this.data.approvedWorkspaceHookHashes || !(key in this.data.approvedWorkspaceHookHashes)) {
      return false;
    }
    delete this.data.approvedWorkspaceHookHashes[key];
    if (Object.keys(this.data.approvedWorkspaceHookHashes).length === 0) {
      this.data.approvedWorkspaceHookHashes = undefined;
    }
    this.save();
    return true;
  }

  // ── Rules ──────────────────────────────────────────────────────────────────

  listRules(): SavedRule[] {
    this.ensureLoaded();
    return this.data.rules.map((r) => ({ ...r }));
  }

  /** Save a rule for good. Returns the stored rule (an existing identical one is reused). */
  addRule(rule: PermissionRule): SavedRule {
    this.ensureLoaded();
    const normalized = normalizeRule(rule);
    const existing = this.data.rules.find((r) => sameRule(r, normalized));
    if (existing) return { ...existing };
    const saved = { ...normalized, id: crypto.randomUUID().slice(0, 12), createdAt: Date.now() } as SavedRule;
    this.data.rules.push(saved);
    this.save();
    log.info(`[Permissions] Saved rule: ${describeRule(saved)}`);
    return { ...saved };
  }

  removeRule(id: string): boolean {
    this.ensureLoaded();
    const before = this.data.rules.length;
    this.data.rules = this.data.rules.filter((r) => r.id !== id);
    if (this.data.rules.length === before) return false;
    this.save();
    return true;
  }

  clearRules(): void {
    this.ensureLoaded();
    this.data.rules = [];
    this.save();
  }

  /** Allow something until the current run (and any run going alongside it) ends. */
  addRunRule(rule: PermissionRule): void {
    const normalized = normalizeRule(rule);
    if (!this.runRules.some((r) => sameRule(r, normalized))) this.runRules.push(normalized);
  }

  listRunRules(): PermissionRule[] {
    return this.runRules.map((r) => ({ ...r }));
  }

  /**
   * Called when a run starts. Starting from no active run also drops run rules
   * left by a run that was not bracketed by beginRun/endRun.
   */
  beginRun(): void {
    if (this.activeRuns === 0) this.runRules = [];
    this.activeRuns++;
  }

  /** Called when a run ends; run rules are dropped once no run is going. */
  endRun(): void {
    this.activeRuns = Math.max(0, this.activeRuns - 1);
    if (this.activeRuns === 0) this.runRules = [];
  }

  /** Grant one path for one tool call. Call the returned function once the tool has run. */
  grantOnce(root: string, access: PathAccess): () => void {
    const id = this.nextTransientId++;
    this.transient.set(id, { root: path.resolve(root), access });
    return () => { this.transient.delete(id); };
  }

  private allRules(): PermissionRule[] {
    this.ensureLoaded();
    return [...this.data.rules, ...this.runRules];
  }

  /** Is `absPath` inside a folder the user granted (saved, this run, or this call)? */
  isPathGranted(absPath: string, access: PathAccess): boolean {
    const target = path.resolve(absPath);
    const fits = (root: string, granted: PathAccess) =>
      (granted === 'write' || access === 'read') && isWithin(target, path.resolve(root));
    for (const g of this.transient.values()) if (fits(g.root, g.access)) return true;
    for (const r of this.allRules()) if (r.kind === 'path' && fits(r.root, r.access)) return true;
    return false;
  }

  /**
   * The rule that already allows this tool call, if any.
   * @param filePath  for write_file/edit_file: the absolute target path
   */
  findMatchingRule(toolName: string, args: Record<string, unknown>, filePath?: string): PermissionRule | null {
    for (const rule of this.allRules()) {
      if (rule.kind === 'tool' && rule.tool === toolName) return rule;
      if (rule.kind === 'command' && toolName === 'bash') {
        const command = typeof args.command === 'string' ? args.command : '';
        if (commandMatchesPrefix(command, rule.prefix)) return rule;
      }
      if (rule.kind === 'path' && rule.access === 'write' && filePath && WRITE_FILE_TOOLS.has(toolName)) {
        if (isWithin(path.resolve(filePath), path.resolve(rule.root))) return rule;
      }
    }
    return null;
  }
}

function normalizeRule(rule: PermissionRule): PermissionRule {
  if (rule.kind === 'path') return { kind: 'path', root: path.resolve(rule.root), access: rule.access };
  if (rule.kind === 'command') return { kind: 'command', tool: 'bash', prefix: rule.prefix.trim() };
  return { kind: 'tool', tool: rule.tool };
}

/** The app-wide store. */
export const permissionStore = new PermissionStore();
