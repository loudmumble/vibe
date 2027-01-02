/**
 * tool-pipeline.ts — unified single tool-call execution lifecycle shared across
 * PiAgentLoop, MythosAgentLoop, and LegacyAgentLoop.
 *
 * Lifecycle order:
 *   1. Normalize tool name via `toolRegistry.normalizeToolName`
 *   2. Enforce per-agent permissions via `isToolAllowedForAgent`
 *   3. Parse string / object arguments safely (structured error on malformed JSON)
 *   4. Look up tool definition via `toolRegistry.get(normalizedId)`
 *   5. Validate zero-argument calls (reject empty args only when the tool has >= 1 required param)
 *   6. Run `authorizeToolCall` (exfiltration screen, folder access, approval gating)
 *   7. Invoke optional `onBeforeExecute` hook (for engine-specific `tool_call_start` events)
 *   8. Snapshot target file via `undoManager` for mutating file tools (`write_file`, `edit_file`)
 *   9. Execute via `toolRegistry.execute(normalizedId, parsedArgs, toolCtx)`
 *  10. Release one-call grants in `finally` and return structured result + timing
 */

import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import log from 'electron-log';
import type { AgentDefinition, ToolContext, ToolResult } from './types';
import type { ApprovalMode } from './providers/types';
import { ToolRegistry, isToolAllowedForAgent } from './tool-registry';
import { deniedToolMessage } from './approval-gate';
import { authorizeToolCall, mightRequireInteractiveApproval, notRunError, type AuthorizeOutcome } from './permissions';
import type { UndoManager } from './undo-manager';
import { fileStateTracker } from './tools/file-state-tracker';
import { maybeSpillToolOutput } from './tools/output-spiller';
import { runPostEditDiagnostics } from './tools/post-edit-diagnostics';
import { stripInvisibleUnicode, suggestSimilarToolNames, validateToolArgs } from './tool-sanitize';
import { redactSecrets } from './secret-redactor';
import { checkUnattendedShippingGuard } from './unattended-guard';
import { auditLedger } from '../security/audit-ledger';

function expandHomePath(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/** File-mutating tools whose target file should be snapshotted before execution. */
const MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);

/**
 * Strictly read-only / independent tools that are safe to execute concurrently
 * within a single turn without risking file or state races.
 */
export const PARALLEL_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'search_code',
  'glob',
  'semantic_search',
  'git_status',
  'git_diff',
  'git_log',
  'wiki_search',
  'wiki_read',
  'graphify_query',
  'graphify_path',
  'graphify_explain',
  'binary_analyze',
  'decompile',
  'callgraph_analyze',
  'hex_inspect',
  'rop_gadgets',
  'tool_search',
  'get_diagnostics',
  'find_references',
  'go_to_definition',
  'mojodojo_kb_search',
  'mojodojo_kb_stats',
  'mojodojo_list_models',
  'mojodojo_specialize_check',
  'autoresearch_status',
  'autoresearch_history',
  'autoresearch_program_read',
  'library_list',
  'library_search',
  'library_read',
  'benchmark_status',
  'benchmark_history',
  'read_skill_resource',
]);

/** Returns true if a normalized tool ID is safe to run in parallel with other parallel-safe tools. */
export function isParallelSafeTool(normalizedId: string): boolean {
  return PARALLEL_SAFE_TOOLS.has(normalizedId);
}

/**
 * Tools permitted while Plan Mode (read-only) is active: all parallel-safe
 * read-only tools plus non-mutating planning, control, and lookup tools
 * (e.g. `task_complete`, `update_task_list`).
 */
export const PLAN_MODE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...PARALLEL_SAFE_TOOLS,
  'task_complete',
  'update_task_list',
  'read_task_list',
  'compact_context',
  'web_search',
  'web_fetch',
  'youtube_transcript',
  'browser_navigate',
  'browser_inspect',
  'browser_screenshot',
  'memory_search',
  'memory_read',
]);

/** Returns true if a normalized tool ID is allowed in read-only Plan Mode. */
export function isPlanModeAllowedTool(normalizedId: string): boolean {
  return PLAN_MODE_ALLOWED_TOOLS.has(normalizedId);
}

/** Tool-call shape accepted by the pipeline (compatible with `ToolCallRef` and raw string args). */
export interface ToolCallInput {
  id: string;
  function: {
    name: string;
    arguments: unknown;
  };
}

export interface ExecuteSingleToolCallOptions {
  toolCall: ToolCallInput;
  toolRegistry: ToolRegistry;
  toolCtx: ToolContext;
  requestId: string;
  window?: BrowserWindow | null;
  agent?: AgentDefinition;
  cwd: string;
  approvalMode?: ApprovalMode;
  followsToggle?: boolean;
  signal?: AbortSignal;
  undoManager?: Pick<UndoManager, 'captureBeforeToolExecution'> | null;
  /** Harness-enforced read-only Plan Mode: deterministically blocks mutating tools. */
  planMode?: boolean;
  /** Active compaction mode for enforcing model-only `compact_context` access. */
  compactionMode?: 'deterministic' | 'hybrid' | 'model';
  /** Optional ICM stage-scoped tool allowlist enforced at dispatch time (never widens permissions). */
  stageAllowedTools?: ReadonlySet<string> | null;
  /** Optional PreToolUse hook invoked before tool execution; can deny, modify input, or add context. */
  onPreToolUse?: (
    normalizedId: string,
    parsedArgs: Record<string, unknown>,
  ) => Promise<{
    deny?: boolean;
    allow?: boolean;
    reason?: string;
    additionalContext?: string;
    modifiedInput?: Record<string, unknown>;
  } | null>;
  /** Optional PostToolUse hook invoked after tool execution; can append additional context. */
  onPostToolUse?: (
    normalizedId: string,
    parsedArgs: Record<string, unknown>,
    result: ToolResult,
  ) => Promise<{ additionalContext?: string } | null>;
  /** Called immediately before execution (after all validation and authorization pass). */
  onBeforeExecute?: (normalizedId: string, parsedArgs: Record<string, unknown>) => void;
  /** Engine log prefix (e.g. '[PiAgent]', '[OpenMythos]', '[Pi]'). */
  logPrefix?: string;
  /** Optional authorization function override (defaults to `authorizeToolCall`). */
  authorize?: typeof authorizeToolCall;
}

export interface ToolCallPipelineResult {
  toolCallId?: string;
  normalizedId: string;
  parsedArgs: Record<string, unknown>;
  result: ToolResult;
  denied: boolean;
  aborted: boolean;
  authOutcome?: AuthorizeOutcome;
  durationMs: number;
  startedAt: number;
}

export type ParseToolArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Safely parse tool-call arguments from either a JSON string or an object.
 * Rejects malformed JSON, JSON arrays, and non-object primitives.
 */
export function parseToolArguments(rawArgs: unknown, toolName: string): ParseToolArgsResult {
  if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Tool arguments JSON must be an object');
      }
      return { ok: true, args: parsed as Record<string, unknown> };
    } catch (parseErr: unknown) {
      const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      return { ok: false, error: `Error: Malformed JSON arguments for \`${toolName}\`: ${parseMsg}` };
    }
  }

  if (rawArgs === undefined || rawArgs === null) {
    return { ok: true, args: {} };
  }

  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { ok: true, args: rawArgs as Record<string, unknown> };
  }

  return {
    ok: false,
    error: `Error: Malformed JSON arguments for \`${toolName}\`: Tool arguments must be an object`,
  };
}

/**
 * Execute a single tool call through the unified security, validation,
 * authorization, undo-snapshot, and registry execution pipeline.
 */
export async function executeSingleToolCall(
  options: ExecuteSingleToolCallOptions,
): Promise<ToolCallPipelineResult> {
  const {
    toolCall,
    toolRegistry,
    toolCtx,
    requestId,
    window,
    agent,
    cwd,
    approvalMode = 'destructiveReqConfirm',
    followsToggle = false,
    signal,
    undoManager,
    planMode = false,
    compactionMode,
    stageAllowedTools,
    onPreToolUse,
    onPostToolUse,
    onBeforeExecute,
    logPrefix = '[ToolPipeline]',
    authorize = authorizeToolCall,
  } = options;

  const rawToolName = toolCall.function.name;
  const normalizedId = toolRegistry.normalizeToolName(rawToolName);
  const now = Date.now();

  if (signal?.aborted) {
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: {},
      result: { success: false, output: 'Aborted by user.', error: 'Aborted', terminate: false },
      denied: true,
      aborted: true,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 1. Enforce per-agent tool and capability restrictions before parsing or executing.
  const agentCheck = isToolAllowedForAgent(agent, normalizedId, { compactionMode });
  if (!agentCheck.allowed) {
    const errOut = `Permission denied: ${agentCheck.reason ?? `Tool "${normalizedId}" is not allowed for this agent.`}`;
    log.warn(`${logPrefix} Blocked unauthorized tool call: ${errOut}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: {},
      result: { success: false, output: errOut, error: 'AgentToolDenied', terminate: false },
      denied: true,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 1b. Harness-enforced Plan Mode (read-only): deterministically block mutating tools.
  if (planMode === true && !isPlanModeAllowedTool(normalizedId)) {
    const errOut = `Plan Mode (read-only) is active: mutating tool "${normalizedId}" is blocked until you exit Plan Mode.`;
    log.warn(`${logPrefix} Blocked mutating tool in Plan Mode: ${normalizedId}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: {},
      result: { success: false, output: errOut, error: 'PlanModeReadOnly', terminate: false },
      denied: true,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 1c. Harness-enforced ICM stage tool allowlist: deterministically block tools outside the stage contract.
  if (stageAllowedTools && stageAllowedTools.size > 0 && !stageAllowedTools.has(normalizedId)) {
    const errOut = `ICM stage restriction: tool "${normalizedId}" is not permitted by the active stage contract.`;
    log.warn(`${logPrefix} Blocked tool outside ICM stage allowlist: ${normalizedId}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: {},
      result: { success: false, output: errOut, error: 'IcmStageToolDenied', terminate: false },
      denied: true,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 2. Parse arguments safely.
  const parsed = parseToolArguments(toolCall.function.arguments, rawToolName);
  if (!parsed.ok) {
    log.warn(`${logPrefix} ${parsed.error}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: {},
      result: { success: false, output: parsed.error, error: 'MalformedArgs', terminate: false },
      denied: false,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }
  const parsedArgs = parsed.args;

  // 3. Look up tool definition (refuse mistyped tool names with closest suggestions).
  const toolDef = toolRegistry.get(normalizedId);
  if (!toolDef) {
    const suggestions = suggestSimilarToolNames(rawToolName, toolRegistry.list().map((t) => t.id));
    const hint = suggestions.length > 0 ? `. Did you mean: ${suggestions.join(', ')}?` : '';
    const errOut = `Error: Tool "${rawToolName}" not found${hint}`;
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs,
      result: { success: false, output: errOut, error: 'ToolNotFound', terminate: false },
      denied: false,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 4. Validate required parameters and reject unknown/misspelled parameter names.
  const validation = validateToolArgs(toolDef, parsedArgs, rawToolName);
  if (!validation.valid) {
    const isMissingOnly = (validation.missingRequired?.length ?? 0) > 0 && (validation.unknownKeys?.length ?? 0) === 0;
    const errCode = isMissingOnly ? 'MissingArgs' : 'InvalidArgs';
    const errOut = isMissingOnly
      ? `Error: Missing required parameters: ${validation.missingRequired!.join(', ')}. ${validation.error ?? ''}`.trim()
      : (validation.error ?? `Invalid arguments for \`${rawToolName}\`.`);
    log.warn(`${logPrefix} Tool call rejected: ${rawToolName} — ${errOut}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs,
      result: { success: false, output: errOut, error: errCode, terminate: false },
      denied: false,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  // 5. Run PreToolUse hooks BEFORE authorization so any hook-rewritten arguments
  // (modifiedInput) are screened by authorizeToolCall (exfiltration, folder jail,
  // sensitive paths, and approval gating) rather than bypassing security checks.
  let effectiveArgs = parsedArgs;
  let preContext: string | undefined;
  let hookAllowsApproval = false;
  if (onPreToolUse) {
    const preStartedAt = Date.now();
    const preOutcome = await onPreToolUse(normalizedId, effectiveArgs);
    if (preOutcome?.deny) {
      const durationMs = Date.now() - preStartedAt;
      const errOut = preOutcome.reason ?? `Tool "${normalizedId}" denied by PreToolUse hook.`;
      log.warn(`${logPrefix} PreToolUse hook denied ${normalizedId}: ${errOut}`);
      return {
        toolCallId: toolCall.id,
        normalizedId,
        parsedArgs: effectiveArgs,
        result: { success: false, output: errOut, error: 'HookDenied', terminate: false },
        denied: true,
        aborted: Boolean(signal?.aborted),
        durationMs,
        startedAt: preStartedAt,
      };
    }
    if (preOutcome?.modifiedInput && typeof preOutcome.modifiedInput === 'object' && !Array.isArray(preOutcome.modifiedInput)) {
      effectiveArgs = { ...effectiveArgs, ...preOutcome.modifiedInput };
    }
    if (preOutcome?.additionalContext) {
      preContext = preOutcome.additionalContext;
    }
    if (preOutcome?.allow === true) {
      hookAllowsApproval = true;
    }
  }

  // 5b. Unattended-turn "cannot ship code" hard guardrail (runs AFTER PreToolUse
  // modifiedInput and CANNOT be waived by autoApproveAll or hooks).
  const unattendedVerdict = checkUnattendedShippingGuard(normalizedId, effectiveArgs, toolCtx.unattended);
  if (unattendedVerdict.blocked) {
    const errOut = unattendedVerdict.reason ?? `Tool "${normalizedId}" is blocked in unattended mode.`;
    log.warn(`${logPrefix} Unattended guardrail blocked ${normalizedId}: ${errOut}`);
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: effectiveArgs,
      result: { success: false, output: errOut, error: 'UnattendedGuardBlocked', terminate: false },
      denied: true,
      aborted: false,
      durationMs: 0,
      startedAt: now,
    };
  }

  if (signal?.aborted) {
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: effectiveArgs,
      result: { success: false, output: 'Aborted by user.', error: 'Aborted', terminate: false },
      denied: true,
      aborted: true,
      durationMs: 0,
      startedAt: Date.now(),
    };
  }

  // 6. Exfiltration screen, folder access, and tool approval on effectiveArgs.
  // Note: hookAllowsApproval may relax interactive confirmation ONLY, never
  // hard-blocked paths or exfiltration screens (authorizeToolCall always runs).
  const auth = await authorize({
    window,
    requestId,
    toolName: normalizedId,
    args: effectiveArgs,
    signal,
    runMode: hookAllowsApproval ? 'autoApproveAll' : approvalMode,
    followsToggle: hookAllowsApproval ? false : followsToggle,
    agent,
    cwd,
    pathJailOverride: toolCtx.pathJailOverride,
    sensitivePathReason: (p) => toolRegistry.sensitivePathReason(p, cwd),
  });
  if (!auth.allowed) {
    auth.release();
    const errOut = auth.message ?? deniedToolMessage(normalizedId, 'denied');
    log.info(`${logPrefix} Tool "${normalizedId}" not run: ${auth.outcome}`);
    try {
      auditLedger.record({
        category: 'approval',
        action: normalizedId,
        outcome: auth.outcome === 'aborted' ? 'aborted' : 'denied',
        summary: `Tool "${normalizedId}" blocked (${auth.outcome})`,
        actor: { agentId: toolCtx.agentId, sessionId: toolCtx.sessionId },
        details: { cwd: toolCtx.cwd, authOutcome: auth.outcome },
      });
    } catch {
      // Denial itself already blocks execution
    }
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: effectiveArgs,
      result: {
        success: false,
        output: errOut,
        error: notRunError(auth.outcome),
        terminate: false,
      },
      denied: true,
      aborted: auth.outcome === 'aborted' || Boolean(signal?.aborted),
      authOutcome: auth.outcome,
      durationMs: 0,
      startedAt: Date.now(),
    };
  }

  // 7. Notify caller before execution (e.g. to emit tool_call_start).
  onBeforeExecute?.(normalizedId, effectiveArgs);

  // 8. Snapshot mutating file targets & execute via ToolRegistry.
  const execStartedAt = Date.now();
  try {
    const rawTargetPath = typeof effectiveArgs.path === 'string' ? expandHomePath(effectiveArgs.path) : undefined;
    const resolvedTargetPath = rawTargetPath
      ? (path.isAbsolute(rawTargetPath) ? rawTargetPath : path.resolve(toolCtx.cwd, rawTargetPath))
      : undefined;

    if (resolvedTargetPath && MUTATING_FILE_TOOLS.has(normalizedId)) {
      const staleness = fileStateTracker.checkFileStaleness(toolCtx.sessionId, resolvedTargetPath);
      if (staleness.stale) {
        const durationMs = Date.now() - execStartedAt;
        log.warn(`${logPrefix} Blocked stale ${normalizedId} on ${resolvedTargetPath}`);
        return {
          toolCallId: toolCall.id,
          normalizedId,
          parsedArgs: effectiveArgs,
          result: {
            success: false,
            output: staleness.reason ?? `File "${resolvedTargetPath}" changed on disk; call read_file first.`,
            error: 'FileStale',
            terminate: false,
          },
          denied: false,
          aborted: false,
          authOutcome: auth.outcome,
          durationMs,
          startedAt: execStartedAt,
        };
      }
    }

    if (undoManager && MUTATING_FILE_TOOLS.has(normalizedId)) {
      undoManager.captureBeforeToolExecution(normalizedId, effectiveArgs, toolCtx.cwd);
    }

    // Fail-closed pre-execution audit check when Hardened Mode + failClosed is active:
    // if the audit ledger cannot be written, refuse tool execution before it starts.
    const auditCfg = auditLedger.getConfig();
    const auditCategory = MUTATING_FILE_TOOLS.has(normalizedId)
      ? 'file_mutation'
      : normalizedId === 'bash'
        ? 'bash_exec'
        : 'tool_call';
    if (auditCfg.hardenedMode && auditCfg.failClosed) {
      auditLedger.record({
        category: auditCategory,
        action: `${normalizedId}:start`,
        outcome: 'ok',
        summary: `Starting ${normalizedId}${resolvedTargetPath ? ` on ${resolvedTargetPath}` : ''}`,
        actor: {
          agentId: toolCtx.agentId,
          sessionId: toolCtx.sessionId,
          backend: 'vibe-agent',
          isolated: true,
        },
        details: {
          cwd: toolCtx.cwd,
          ...(resolvedTargetPath ? { path: resolvedTargetPath } : {}),
        },
      });
    }

    // Always route through toolRegistry.execute so sensitive-path, path-jail,
    // command blocklist, ~ expansion, and canary checks are enforced uniformly.
    const effectiveToolCtx: ToolContext = {
      ...toolCtx,
      approvalMode: toolCtx.approvalMode ?? approvalMode,
      approvalFollowsToggle: toolCtx.approvalFollowsToggle ?? followsToggle,
    };
    const rawResult = await toolRegistry.execute(normalizedId, effectiveArgs, effectiveToolCtx);
    const durationMs = Date.now() - execStartedAt;

    if (resolvedTargetPath && (rawResult.success ?? true) && (normalizedId === 'read_file' || MUTATING_FILE_TOOLS.has(normalizedId))) {
      fileStateTracker.recordFileState(toolCtx.sessionId, resolvedTargetPath);
    }

    let autoDiagSuffix = '';
    if (resolvedTargetPath && (rawResult.success ?? true) && MUTATING_FILE_TOOLS.has(normalizedId)) {
      const diag = await runPostEditDiagnostics(resolvedTargetPath, toolCtx.cwd, {
        sessionId: toolCtx.sessionId,
        maxErrors: 8,
        timeoutMs: 450,
      });
      if (diag) autoDiagSuffix = diag;
    }

    let postContext: string | undefined;
    if (onPostToolUse && !signal?.aborted) {
      const postOutcome = await onPostToolUse(normalizedId, effectiveArgs, rawResult);
      if (postOutcome?.additionalContext) {
        postContext = postOutcome.additionalContext;
      }
    }

    const contextSuffix = [preContext, postContext].filter(Boolean).join('\n\n');
    const baseOutput = (rawResult.output ?? '') + autoDiagSuffix;
    const rawOutput = contextSuffix
      ? (baseOutput ? `${baseOutput}\n\n${contextSuffix}` : contextSuffix)
      : baseOutput;
    const cleanedOutput = redactSecrets(stripInvisibleUnicode(rawOutput));
    const spilled = maybeSpillToolOutput(cleanedOutput, {
      sessionId: toolCtx.sessionId,
      callId: toolCall.id,
      toolName: normalizedId,
      alreadyRedacted: true,
    });
    const finalMetadata = spilled.spilled
      ? { ...(rawResult.metadata ?? {}), spillPath: spilled.spillPath, originalChars: spilled.originalChars }
      : rawResult.metadata;
    const wasAborted = Boolean(signal?.aborted || rawResult.metadata?.aborted);

    try {
      auditLedger.record({
        category: auditCategory,
        action: normalizedId,
        outcome: wasAborted ? 'aborted' : (rawResult.success ?? true) ? 'ok' : 'error',
        summary: `${normalizedId}${resolvedTargetPath ? ` (${resolvedTargetPath})` : ''} — ${wasAborted ? 'aborted' : (rawResult.success ?? true) ? 'ok' : 'failed'} (${durationMs}ms)`,
        actor: {
          agentId: toolCtx.agentId,
          sessionId: toolCtx.sessionId,
        },
        details: {
          cwd: toolCtx.cwd,
          durationMs,
          ...(resolvedTargetPath ? { path: resolvedTargetPath } : {}),
          ...(rawResult.error ? { error: rawResult.error } : {}),
        },
      });
    } catch {
      // Pre-exec fail-closed check already enforced before execution
    }

    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: effectiveArgs,
      result: {
        ...rawResult,
        output: spilled.output,
        metadata: finalMetadata,
        truncated: rawResult.truncated || spilled.spilled || undefined,
        success: rawResult.success ?? true,
        terminate: rawResult.terminate ?? false,
      },
      denied: false,
      aborted: wasAborted,
      authOutcome: auth.outcome,
      durationMs,
      startedAt: execStartedAt,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const errOut = `Error: ${msg}`;
    const durationMs = Date.now() - execStartedAt;
    return {
      toolCallId: toolCall.id,
      normalizedId,
      parsedArgs: effectiveArgs,
      result: { success: false, output: errOut, error: msg, terminate: false },
      denied: false,
      aborted: Boolean(signal?.aborted),
      authOutcome: auth.outcome,
      durationMs,
      startedAt: execStartedAt,
    };
  } finally {
    auth.release();
  }
}

export interface ExecuteToolCallBatchOptions {
  toolCalls: ToolCallInput[];
  maxConcurrency?: number;
  buildOptions: (tc: ToolCallInput, index: number) => Omit<ExecuteSingleToolCallOptions, 'toolCall'>;
}

/**
 * Execute a batch of tool calls with deterministic output ordering:
 * - Contiguous parallel-safe tools run concurrently via a bounded worker pool
 *   (`maxConcurrency`, default 4), writing results into their exact original index.
 * - Any non-parallel-safe (mutating / side-effecting) tool acts as a strict barrier
 *   and runs sequentially after the preceding segment finishes.
 * - If `signal?.aborted` becomes true between segments (or an authorization/call aborts),
 *   remaining calls short-circuit cleanly.
 */
export async function executeToolCallBatch(
  options: ExecuteToolCallBatchOptions,
): Promise<ToolCallPipelineResult[]> {
  const { toolCalls, buildOptions } = options;
  if (toolCalls.length === 0) return [];

  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 4));

  type PreparedItem = {
    tc: ToolCallInput;
    index: number;
    opts: Omit<ExecuteSingleToolCallOptions, 'toolCall'>;
    parallelSafe: boolean;
  };

  const prepared: PreparedItem[] = toolCalls.map((tc, index) => {
    const opts = buildOptions(tc, index);
    const normalizedId = opts.toolRegistry.normalizeToolName(tc.function.name);
    let parallelSafe = isParallelSafeTool(normalizedId);
    if (parallelSafe && (!opts.authorize || opts.authorize === authorizeToolCall)) {
      const parsed = parseToolArguments(tc.function.arguments, tc.function.name);
      if (parsed.ok) {
        const needsPrompt = mightRequireInteractiveApproval({
          toolName: normalizedId,
          args: parsed.args,
          runMode: opts.approvalMode ?? 'destructiveReqConfirm',
          followsToggle: opts.followsToggle ?? false,
          agent: opts.agent,
          cwd: opts.cwd,
          pathJailOverride: opts.toolCtx.pathJailOverride,
          sensitivePathReason: (p) => opts.toolRegistry.sensitivePathReason(p, opts.cwd),
        });
        if (needsPrompt) parallelSafe = false;
      }
    }
    return {
      tc,
      index,
      opts,
      parallelSafe,
    };
  });

  // Partition into contiguous segments: parallel-safe runs vs single-item barriers.
  type Segment = { parallel: boolean; items: PreparedItem[] };
  const segments: Segment[] = [];
  for (const item of prepared) {
    if (item.parallelSafe) {
      const prev = segments[segments.length - 1];
      if (prev && prev.parallel) {
        prev.items.push(item);
      } else {
        segments.push({ parallel: true, items: [item] });
      }
    } else {
      segments.push({ parallel: false, items: [item] });
    }
  }

  const results: Array<ToolCallPipelineResult | undefined> = new Array(toolCalls.length);
  let aborted = false;

  for (const segment of segments) {
    if (aborted || segment.items[0].opts.signal?.aborted) {
      break;
    }

    if (!segment.parallel || segment.items.length === 1) {
      const item = segment.items[0];
      if (item.opts.signal?.aborted) {
        aborted = true;
        break;
      }
      const outcome = await executeSingleToolCall({
        ...item.opts,
        toolCall: item.tc,
      });
      results[item.index] = outcome;
      if (outcome.aborted || item.opts.signal?.aborted) {
        aborted = true;
        break;
      }
    } else {
      const workerCount = Math.min(maxConcurrency, segment.items.length);
      let cursor = 0;

      const worker = async (): Promise<void> => {
        while (true) {
          const pos = cursor++;
          if (pos >= segment.items.length) return;
          const item = segment.items[pos];
          if (aborted || item.opts.signal?.aborted) {
            aborted = true;
            return;
          }
          const outcome = await executeSingleToolCall({
            ...item.opts,
            toolCall: item.tc,
          });
          results[item.index] = outcome;
          if (outcome.aborted || item.opts.signal?.aborted) {
            aborted = true;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (aborted) break;
    }
  }

  return results.filter((r): r is ToolCallPipelineResult => r !== undefined);
}

