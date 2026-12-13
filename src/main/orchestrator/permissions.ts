/**
 * permissions.ts — the one decision every engine (Pi, Pi-Legacy, OpenMythos)
 * makes before it runs a tool call.
 *
 * In order:
 *   1. Exfiltration screen (MCPDefense, as the native AgentLoop uses). A call
 *      whose arguments look like they carry a secret (API key, private key,
 *      token, large base64 blob) is held, and the user sees what was found.
 *      Only "Allow once" is offered, auto-approve does not release it, and with
 *      no window to ask in it is blocked.
 *   2. Folder access. A file tool pointed outside the working directory, the
 *      temp folder and the folders already granted shows a folder card
 *      (Allow once / for this run / always for that folder). Hard-blocked
 *      locations (~/.ssh, /etc/shadow, …) are refused without a card.
 *      Approving write access for a write_file/edit_file call also approves
 *      that call, so the user is not asked twice.
 *   3. Tool approval, by mode: auto-approve → run; otherwise the tools in the
 *      risky list (or every tool, in "ask for everything" mode) and the agent's
 *      own requireConfirmation list need approval, unless a saved or this-run
 *      rule already allows the call.
 *
 * The caller must call `release()` after the tool has run: it ends any
 * one-call folder grant.
 */

import { execFileSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { ApprovalMode } from './providers/types';
import type { AgentDefinition } from './types';
import {
  currentApprovalMode,
  deniedToolMessage,
  waitForApprovalDecision,
  type ApprovalDecision,
  type ApprovalOutcome,
  type ApprovalPrompt,
} from './approval-gate';
import {
  permissionStore,
  describeRule,
  suggestCommandPrefix,
  WRITE_FILE_TOOLS,
  type PathAccess,
  type PermissionRule,
} from './permission-store';
import { isBlockedPrivateWorktree, isPathAllowed } from './tools/path-jail';
import { MCPDefense } from './security/mcp-defense';
import { UPDATE_TASK_LIST_TOOL_ID } from './tools/task-list';
import { getMcpServer } from '../mcp/mcp-config';

/** The argument(s) each tool takes its filesystem path or working directory from. */
const FILE_TOOL_PATH_ARG: Readonly<Record<string, string | readonly string[]>> = {
  read_file: 'path',
  write_file: 'path',
  edit_file: 'path',
  list_dir: 'path',
  glob: 'path',
  search_code: 'directory',
  decompile: 'path',
  binary_analyze: 'path',
  callgraph_analyze: 'path',
  hex_inspect: 'path',
  rop_gadgets: 'path',
  gdb_run: 'path',
  bash: 'cwd',
  git_status: 'cwd',
  git_diff: 'cwd',
  git_log: 'cwd',
  git_stage: 'cwd',
  git_commit: 'cwd',
  git_fetch: 'cwd',
  git_pull: 'cwd',
  git_push: 'cwd',
  autoresearch_program_read: 'workspacePath',
  autoresearch_program_write: 'workspacePath',
  autoresearch_start: 'workspacePath',
  library_add_file: 'path',
  benchmark_generate_tasks: 'sourceDir',
  comfyui_generate_image: ['sourceImagePath', 'outputDir'],
  comfyui_generate_video: ['sourceImagePath', 'outputDir'],
  comfyui_run_workflow: ['workflowPath', 'outputDir'],
  media_probe: 'path',
  media_edit_video: ['inputPath', 'outputPath'],
};

/** Tools whose path argument names a folder to work in (grant the folder itself). */
const DIRECTORY_TOOLS: ReadonlySet<string> = new Set([
  'list_dir', 'glob', 'search_code', 'bash',
  'git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push',
  'autoresearch_start', 'benchmark_generate_tasks',
]);

/** Tools whose folder-access check requires write permission (without letting a folder rule waive risky-tool approval). */
const WRITE_PATH_TOOLS: ReadonlySet<string> = new Set([
  ...WRITE_FILE_TOOLS,
  'autoresearch_program_write',
  'autoresearch_start',
  'comfyui_generate_image',
  'comfyui_generate_video',
  'comfyui_run_workflow',
  'media_edit_video',
]);

const AUTORESEARCH_PROGRAM_TOOLS: ReadonlySet<string> = new Set([
  'autoresearch_program_read',
  'autoresearch_program_write',
]);

function resolveToolTargetPath(toolName: string, rawPath: string | undefined, cwd: string): string | undefined {
  if (AUTORESEARCH_PROGRAM_TOOLS.has(toolName)) {
    const baseDir = rawPath ? path.resolve(cwd, expandHome(rawPath)) : path.resolve(cwd);
    return path.join(baseDir, 'program.md');
  }
  return rawPath ? path.resolve(cwd, expandHome(rawPath)) : undefined;
}

const mcpDefense = new MCPDefense();

export interface AuthorizeRequest {
  window: BrowserWindow | null | undefined;
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  /** The approval mode the run started with. */
  runMode: ApprovalMode;
  /** The run follows the chat's live Auto-approve toggle. */
  followsToggle: boolean;
  agent?: AgentDefinition;
  cwd: string;
  pathJailOverride?: boolean;
  /** Why a path is hard-blocked, or null (ToolRegistry.sensitivePathReason). */
  sensitivePathReason?: (absPath: string) => string | null;
}

export type AuthorizeOutcome = ApprovalOutcome | 'allowed' | 'blocked';

export interface AuthorizeResult {
  allowed: boolean;
  outcome: AuthorizeOutcome;
  /** What to tell the model when the call does not run. */
  message?: string;
  /** End one-call grants. Call after the tool has run (or was skipped). */
  release: () => void;
}

/** The error label a tool_call_end event carries for a call that did not run. */
export function notRunError(outcome: AuthorizeOutcome): string {
  if (outcome === 'denied') return 'Denied';
  if (outcome === 'blocked') return 'SecurityBlocked';
  return 'NotApproved';
}

interface RuleOption {
  id: string;
  label: string;
  rule: PermissionRule;
}

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isFilesystemRoot(p: string): boolean {
  return path.parse(p).root === p;
}

/** The rules a tool card offers to keep for this call. */
export function ruleOptionsFor(toolName: string, args: Record<string, unknown>, writePath?: string): RuleOption[] {
  const options: RuleOption[] = [];
  if (toolName === 'bash') {
    const command = typeof args.command === 'string' ? args.command : '';
    const prefix = suggestCommandPrefix(command);
    if (prefix) {
      const rule: PermissionRule = { kind: 'command', tool: 'bash', prefix };
      options.push({ id: 'command', label: describeRule(rule), rule });
    }
  }
  if (writePath && WRITE_FILE_TOOLS.has(toolName)) {
    const folder = path.dirname(writePath);
    if (!isFilesystemRoot(folder)) {
      const rule: PermissionRule = { kind: 'path', root: folder, access: 'write' };
      options.push({ id: 'folder', label: describeRule(rule), rule });
    }
  }
  const toolRule: PermissionRule = { kind: 'tool', tool: toolName };
  options.push({ id: 'tool', label: describeRule(toolRule), rule: toolRule });
  return options;
}

/** Keep the rule the user picked for 'run' / 'always'. */
function keepRule(decision: ApprovalDecision, options: RuleOption[]): void {
  if (decision.scope === 'once' || !decision.optionId) return;
  const chosen = options.find((o) => o.id === decision.optionId);
  if (!chosen) return;
  if (decision.scope === 'always') permissionStore.addRule(chosen.rule);
  else permissionStore.addRunRule(chosen.rule);
  log.info(`[Permissions] ${decision.scope === 'always' ? 'Saved' : 'Allowed for this run'}: ${describeRule(chosen.rule)}`);
}

function toPrompt(toolName: string, args: Record<string, unknown>, extra: Omit<ApprovalPrompt, 'toolName' | 'args'>, options: RuleOption[]): ApprovalPrompt {
  return { toolName, args, ...extra, options: options.map(({ id, label }) => ({ id, label })) };
}

function extractRawPathArg(toolName: string, args: Record<string, unknown>): string {
  const pathArgSpec = FILE_TOOL_PATH_ARG[toolName];
  if (typeof pathArgSpec === 'string') {
    return typeof args[pathArgSpec] === 'string' ? (args[pathArgSpec] as string).trim() : '';
  }
  if (Array.isArray(pathArgSpec)) {
    for (const key of pathArgSpec) {
      if (typeof args[key] === 'string' && (args[key] as string).trim()) {
        return (args[key] as string).trim();
      }
    }
  }
  return '';
}

/**
 * Fast synchronous check for whether `authorizeToolCall` might open an
 * interactive approval modal (`waitForApprovalDecision`). Used by
 * `StreamingToolExecutor` and `executeToolCallBatch` so calls that need user
 * approval NEVER run speculatively while the model is streaming or concurrently
 * alongside other tools — execution strictly pauses until the user responds.
 */
export function mightRequireInteractiveApproval(req: {
  toolName: string;
  args: Record<string, unknown>;
  runMode: ApprovalMode;
  followsToggle: boolean;
  agent?: AgentDefinition;
  cwd: string;
  pathJailOverride?: boolean;
  sensitivePathReason?: (absPath: string) => string | null;
}): boolean {
  const { toolName, args } = req;
  if (toolName === UPDATE_TASK_LIST_TOOL_ID) return false;

  // 1. Exfiltration screen & unwaivable remote-publish gate
  if (toolName === 'land_side_branch_pr') return true;
  if (mcpDefense.analyze(args).length > 0) return true;

  // 2. Folder access outside allowed roots (excluding hard-blocked / malformed multiline / bare root paths)
  const rawPath = extractRawPathArg(toolName, args);
  const absTargetPath = (!rawPath || !/[\r\n]/.test(rawPath)) ? resolveToolTargetPath(toolName, rawPath, req.cwd) : undefined;
  if (absTargetPath) {
    const access: PathAccess = WRITE_PATH_TOOLS.has(toolName) ? 'write' : 'read';
    const blocked = req.sensitivePathReason?.(absTargetPath) ?? null;
    if (
      !blocked &&
      !isBlockedPrivateWorktree(absTargetPath, req.cwd) &&
      !isFilesystemRoot(absTargetPath) &&
      !isPathAllowed(absTargetPath, { cwd: req.cwd, pathJailOverride: req.pathJailOverride }, access)
    ) {
      return true;
    }
  }

  // 3. Tool approval by mode
  const liveMode = currentApprovalMode(req.runMode, req.followsToggle);
  if (liveMode === 'autoApproveAll') return false;

  const risky = permissionStore.getRiskyTools();
  const isUntrustedMcpTool =
    toolName.startsWith('mcp__') &&
    getMcpServer(toolName.split('__')[1] ?? '')?.trusted !== true;
  const agentRequires = req.agent?.permissions?.requireConfirmation?.some((t) => t === toolName) ?? false;
  const needsApproval = liveMode === 'allReqApproval' || permissionStore.getAskMode() === 'all' ||
    risky.has(toolName) || isUntrustedMcpTool || agentRequires;
  if (!needsApproval) return false;

  const writePath = WRITE_FILE_TOOLS.has(toolName) ? absTargetPath : undefined;
  return permissionStore.findMatchingRule(toolName, args, writePath) === null;
}

export async function authorizeToolCall(req: AuthorizeRequest): Promise<AuthorizeResult> {
  const releases: Array<() => void> = [];
  const result = (allowed: boolean, outcome: AuthorizeOutcome, message?: string): AuthorizeResult => ({
    allowed,
    outcome,
    ...(message ? { message } : {}),
    release: () => { while (releases.length) releases.pop()?.(); },
  });
  const { toolName, args, signal } = req;
  let writeFolderApproved = false;
  let pendingOnceGrant: { target: string; access: PathAccess } | null = null;
  const allowWithPendingGrant = (): AuthorizeResult => {
    if (pendingOnceGrant) {
      releases.push(permissionStore.grantOnce(pendingOnceGrant.target, pendingOnceGrant.access));
      pendingOnceGrant = null;
    }
    return result(true, 'allowed');
  };

  // Only updates the task drawer; nothing runs and nothing leaves the app.
  if (toolName === UPDATE_TASK_LIST_TOOL_ID) return result(true, 'allowed');

  // ── 1. Exfiltration screen ──────────────────────────────────────────────
  // Approving an exfiltration warning does NOT bypass folder-access or
  // destructive-tool approval below.
  const threats = mcpDefense.analyze(args);
  if (threats.length > 0) {
    const decision = await waitForApprovalDecision(req.window, req.requestId, toPrompt(toolName, args, {
      kind: 'tool',
      reason: 'exfiltration',
      warning: `These arguments look like they contain sensitive data (${threats.join(', ')}). ` +
        `Allow only if you expected this tool to send or write it.`,
    }, []), { signal, followsToggle: false });
    if (decision.outcome !== 'approved') {
      if (decision.outcome === 'aborted') return result(false, 'aborted', deniedToolMessage(toolName, 'aborted'));
      return result(false, 'blocked',
        `Security Alert: Potential data exfiltration detected (${threats.join(', ')}). ` +
        `The ${toolName} call was blocked and not run. Do not retry it with the same data.`);
    }
  }

  // ── 1b. Unwaivable remote-publish confirmation for /land side-branch push ──
  // Auto-approve mode and saved tool rules must NEVER waive remote Git pushes.
  // Confirm the exact repository, remote URL, local side branch, and PR base.
  if (toolName === 'land_side_branch_pr') {
    let branchLabel = '(unknown)';
    let pushDestinations: string[] = [];
    try {
      branchLabel = execFileSync('git', ['branch', '--show-current'], { cwd: req.cwd, encoding: 'utf-8', timeout: 3000 }).trim() || '(detached HEAD)';
    } catch { /* ignore */ }
    try {
      const rawUrls = execFileSync('git', ['remote', 'get-url', '--push', '--all', 'origin'], { cwd: req.cwd, encoding: 'utf-8', timeout: 3000 });
      pushDestinations = Array.from(
        new Set(rawUrls.split(/\r?\n/).map((u) => u.trim()).filter(Boolean)),
      );
    } catch { /* ignore */ }
    const remoteLabel = pushDestinations.length > 0 ? pushDestinations.join(', ') : '(no origin remote)';
    const baseLabel = typeof args.base_branch === 'string' && args.base_branch.trim() ? args.base_branch.trim() : 'main';
    const previewArgs = {
      ...args,
      repository: req.cwd,
      remote: remoteLabel,
      push_urls: pushDestinations,
      branch: branchLabel,
      base_branch: baseLabel,
    };
    const decision = await waitForApprovalDecision(req.window, req.requestId, toPrompt(toolName, previewArgs, {
      kind: 'tool',
      reason: 'risky',
      warning: `Confirm publishing side branch "${branchLabel}" from ${req.cwd} to push destination(s) "${remoteLabel}"` +
        `${args.create_pr === false ? '' : ` and opening a PR against "${baseLabel}"`}. ` +
        `Auto-approve does not waive remote publishing.`,
    }, []), { signal, followsToggle: false });
    if (decision.outcome !== 'approved') {
      if (decision.outcome === 'aborted') return result(false, 'aborted', deniedToolMessage(toolName, 'aborted'));
      return result(false, 'denied', deniedToolMessage(toolName, decision.outcome));
    }
    return allowWithPendingGrant();
  }

  // ── 2. Folder access ────────────────────────────────────────────────────
  const rawPath = extractRawPathArg(toolName, args);
  if (rawPath && /[\r\n]/.test(rawPath)) {
    // Multiline text (e.g. a shell command or snippet) is never a valid filesystem path.
    // Return a structured error to the model instead of popping a bogus Folder Access card.
    return result(false, 'blocked',
      `Invalid path argument for ${toolName}: path must be a single-line file or directory path, not multiline text.`);
  }
  const absPath = resolveToolTargetPath(toolName, rawPath, req.cwd);
  if (absPath) {
    const access: PathAccess = WRITE_PATH_TOOLS.has(toolName) ? 'write' : 'read';
    const blocked = req.sensitivePathReason?.(absPath) ?? null;
    if (blocked) {
      return result(false, 'blocked',
        `Access to ${blocked} is blocked for every tool and cannot be approved. Do not retry; continue without it.`);
    }
    if (isBlockedPrivateWorktree(absPath, req.cwd)) {
      return result(false, 'blocked',
        `Access to active isolated experiment worktree ("${absPath}") is private to that run and cannot be approved from another session.`);
    }
    if (!isPathAllowed(absPath, { cwd: req.cwd, pathJailOverride: req.pathJailOverride }, access)) {
      if (isFilesystemRoot(absPath)) {
        // Models often pass "/" mistakenly thinking it means the project root.
        // Never pop a Folder Access modal for the entire OS root filesystem — reject
        // cleanly and point the model to "." (the project working directory).
        return result(false, 'blocked',
          `Access to the filesystem root ("${absPath}") is blocked and cannot be approved. ` +
          `If you meant the project root, use "." or a relative path inside the working directory (${req.cwd}).`);
      }
      const folder = DIRECTORY_TOOLS.has(toolName) ? absPath : path.dirname(absPath);
      const folderRule: PermissionRule = { kind: 'path', root: folder, access };
      const options: RuleOption[] = isFilesystemRoot(folder) ? [] : [{ id: 'folder', label: describeRule(folderRule), rule: folderRule }];
      const decision = await waitForApprovalDecision(req.window, req.requestId, toPrompt(toolName, args, {
        kind: 'path',
        reason: 'folder',
        path: absPath,
        access,
      }, options), { signal, followsToggle: false });
      if (decision.outcome !== 'approved') {
        const why = decision.outcome === 'denied'
          ? `The user did not allow ${access} access to ${absPath}, so ${toolName} was not run. ` +
            `Do not retry that path; work inside the project or the temp folder, or ask the user.`
          : deniedToolMessage(toolName, decision.outcome);
        return result(false, decision.outcome, why);
      }
      if (decision.scope === 'once') {
        // autoresearch_program_read/write validate both the workspace directory and workspace/program.md
        // while keeping the sensitive-path check on the final program.md target above.
        // Defer registering the grant until all subsequent approval checks succeed so no grant
        // is live while a follow-up tool approval card is pending (or if it is denied/aborted).
        const onceTarget =
          toolName === 'autoresearch_program_read' || toolName === 'autoresearch_program_write'
            ? path.dirname(absPath)
            : absPath;
        pendingOnceGrant = { target: onceTarget, access };
      } else {
        keepRule(decision, options);
      }
      // Only plain file-write tools (write_file/edit_file) treat folder write approval as full tool approval;
      // engine launchers (e.g. autoresearch_start) must still pass risky-tool approval below.
      if (access === 'write' && WRITE_FILE_TOOLS.has(toolName)) writeFolderApproved = true;
    }
  }

  if (writeFolderApproved) return allowWithPendingGrant();

  // ── 3. Tool approval ────────────────────────────────────────────────────
  const liveMode = currentApprovalMode(req.runMode, req.followsToggle);
  if (liveMode === 'autoApproveAll') return allowWithPendingGrant();

  const risky = permissionStore.getRiskyTools();
  const isUntrustedMcpTool =
    toolName.startsWith('mcp__') &&
    getMcpServer(toolName.split('__')[1] ?? '')?.trusted !== true;
  const agentRequires = req.agent?.permissions?.requireConfirmation?.some((t) => t === toolName) ?? false;
  const needsApproval = liveMode === 'allReqApproval' || permissionStore.getAskMode() === 'all' ||
    risky.has(toolName) || isUntrustedMcpTool || agentRequires;
  if (!needsApproval) return allowWithPendingGrant();

  const writePath = WRITE_FILE_TOOLS.has(toolName) ? absPath : undefined;
  const matched = permissionStore.findMatchingRule(toolName, args, writePath);
  if (matched) {
    log.info(`[Permissions] "${toolName}" allowed by rule: ${describeRule(matched)}`);
    return allowWithPendingGrant();
  }

  const options = ruleOptionsFor(toolName, args, writePath);
  const decision = await waitForApprovalDecision(req.window, req.requestId, toPrompt(toolName, args, {
    kind: 'tool',
    reason: risky.has(toolName) || isUntrustedMcpTool ? 'destructive' : 'permission',
  }, options), { signal, followsToggle: req.followsToggle });
  if (decision.outcome !== 'approved') {
    return result(false, decision.outcome, deniedToolMessage(toolName, decision.outcome));
  }
  keepRule(decision, options);
  return allowWithPendingGrant();
}
