/**
 * approval-gate.ts — pause a run until the user approves or denies a tool call.
 *
 * Protocol (the one OrchestratorPanel's approval card already speaks):
 *   main → renderer  'orchestrator:stream'  { type:'custom', data:{ subType:'approval_request', approvalId, toolName, args, reason } }
 *   renderer → main  'orchestrator:approval_response'  { approvalId, approved, scope?, optionId? }
 *                    — scope: 'once' (default) | 'run' | 'always'; optionId picks
 *                      which of the card's offered rules to keep for 'run'/'always'.
 *   main → renderer  'orchestrator:stream'  { type:'custom', data:{ subType:'approval_cancelled', approvalId, reason } }
 *                    — sent when the wait ends without an answer (Stop, timeout),
 *                      so the card does not stay on screen for a run that moved on.
 *
 * The returned promise settles only on the user's answer, on the run's abort
 * signal, or on an optional timeout (none by default: a run waits for as long as
 * the user takes). When there is no window to show the card in, nobody can
 * answer, so the call is denied at once instead of hanging the run.
 */

import * as crypto from 'crypto';
import { ipcMain } from 'electron';
import type { BrowserWindow, IpcMainEvent } from 'electron';
import log from 'electron-log';
import type { ApprovalMode } from './providers/types';
import { redactSecretsInValue } from './secret-redactor';

// ─── Live "Auto-approve tools" toggle ───────────────────────────────────────
//
// A run started from the chat takes its approval mode from the toggle. The
// toggle can be flipped while the run is going, so such runs read it at every
// tool call instead of keeping the value it had when the run started.

let liveAutoApprove: (() => boolean) | null = null;

/** Register where the current toggle value lives (the orchestrator IPC layer). */
export function setLiveAutoApproveSource(source: () => boolean): void {
  liveAutoApprove = source;
}

/**
 * The approval mode to apply to a tool call right now.
 * @param runMode         the mode the run started with
 * @param followsToggle   true for runs whose mode came from the toggle; runs
 *                        started by automation keep the mode they were given
 */
export function currentApprovalMode(runMode: ApprovalMode, followsToggle: boolean): ApprovalMode {
  if (!followsToggle || !liveAutoApprove) return runMode;
  if (liveAutoApprove()) return 'autoApproveAll';
  if (liveAskAll?.()) return 'allReqApproval';
  return runMode === 'autoApproveAll' ? 'destructiveReqConfirm' : runMode;
}

let liveAskAll: (() => boolean) | null = null;

/** Register where the "ask for every tool" setting lives (Settings ▸ Permissions). */
export function setLiveAskAllSource(source: () => boolean): void {
  liveAskAll = source;
}

/** Waits in progress that follow auto-approve, so switching auto-approve on can release them. */
const pendingWaits = new Map<string, () => void>();

/**
 * ALL active approval card waits (including folder-access and exfiltration cards
 * that do not follow auto-approve). Used by `waitForNoPendingApprovals` so no
 * agent loop can start a new LLM generation while an approval dialog is open.
 */
const activeApprovalWaits = new Map<string, Promise<void>>();

/** True when at least one interactive approval card is currently awaiting a user decision. */
export function hasPendingApprovals(): boolean {
  return activeApprovalWaits.size > 0;
}

/**
 * Pause until all currently open interactive approval modals have been answered
 * (or cancelled/aborted). Resolves immediately when no modal is pending or when
 * `signal` aborts.
 */
export async function waitForNoPendingApprovals(signal?: AbortSignal): Promise<void> {
  while (activeApprovalWaits.size > 0 && !signal?.aborted) {
    const waits = [...activeApprovalWaits.values()];
    if (!signal) {
      await Promise.allSettled(waits);
      continue;
    }
    await new Promise<void>((resolve) => {
      const onAbort = (): void => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void Promise.allSettled(waits).then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }
}

/**
 * Approve every approval card currently waiting (auto-approve was just switched
 * on). Returns how many were released.
 */
export function approveAllPending(): number {
  const waiting = [...pendingWaits.values()];
  for (const approve of waiting) approve();
  return waiting.length;
}

/** A rule the card offers to keep ("Allow for this run" / "Always allow"). */
export interface ApprovalRuleOption {
  id: string;
  label: string;
}

export interface ApprovalPrompt {
  toolName: string;
  args: unknown;
  /** Why approval is needed, shown with the card (e.g. 'destructive', 'permission', 'folder', 'exfiltration'). */
  reason?: string;
  /** 'tool' (run this tool) or 'path' (use a folder outside the allowed ones). */
  kind?: 'tool' | 'path';
  /** For path cards: the path and the access asked for. */
  path?: string;
  access?: 'read' | 'write';
  /** Rules the user can keep; empty or absent = the card offers "Allow once" only. */
  options?: ApprovalRuleOption[];
  /** A short warning shown on the card (e.g. what the exfiltration screen found). */
  warning?: string;
}

export type ApprovalScope = 'once' | 'run' | 'always';

export interface ApprovalDecision {
  outcome: ApprovalOutcome;
  /** For 'approved': how long the approval lasts. */
  scope: ApprovalScope;
  /** For 'run'/'always': which offered option the user picked. */
  optionId?: string;
}

export interface ApprovalWaitOptions {
  /** The run's abort signal: Stop ends the wait as a denial. */
  signal?: AbortSignal;
  /** Deny after this long without an answer. Omit (or 0) to wait indefinitely. */
  timeoutMs?: number;
  /** The run follows the live auto-approve toggle: switching it on approves this card. */
  followsToggle?: boolean;
}

export type ApprovalOutcome = 'approved' | 'denied' | 'aborted' | 'timeout' | 'no_window';
/** Internal: released by approveAllPending(); reported to callers as 'approved'. */
type WaitOutcome = ApprovalOutcome | 'auto_approved';

function emitToRenderer(window: BrowserWindow | null | undefined, event: Record<string, unknown>): boolean {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
  window.webContents.send('orchestrator:stream', event);
  return true;
}

/**
 * Show the approval card and wait for the user's answer.
 * Resolves to how the wait ended; only 'approved' means the tool may run.
 */
export async function waitForToolApproval(
  window: BrowserWindow | null | undefined,
  requestId: string,
  prompt: ApprovalPrompt,
  options: ApprovalWaitOptions = {},
): Promise<ApprovalOutcome> {
  return (await waitForApprovalDecision(window, requestId, prompt, options)).outcome;
}

/** Like waitForToolApproval, and also reports the scope the user chose. */
export function waitForApprovalDecision(
  window: BrowserWindow | null | undefined,
  requestId: string,
  prompt: ApprovalPrompt,
  options: ApprovalWaitOptions = {},
): Promise<ApprovalDecision> {
  const { signal, timeoutMs, followsToggle } = options;
  const once = (outcome: ApprovalOutcome): ApprovalDecision => ({ outcome, scope: 'once' });
  if (signal?.aborted) return Promise.resolve(once('aborted'));
  // Switched on between the engine's check and this call.
  if (followsToggle && liveAutoApprove?.()) return Promise.resolve(once('approved'));

  const approvalId = crypto.randomUUID().slice(0, 8);
  const shown = emitToRenderer(window, {
    type: 'custom',
    requestId,
    data: {
      subType: 'approval_request',
      approvalId,
      toolName: prompt.toolName,
      args: redactSecretsInValue(prompt.args),
      ...(prompt.reason ? { reason: prompt.reason } : {}),
      kind: prompt.kind ?? 'tool',
      ...(prompt.path ? { path: prompt.path, access: prompt.access ?? 'read' } : {}),
      options: prompt.options ?? [],
      ...(prompt.warning ? { warning: prompt.warning } : {}),
      // The card understands Allow once / for this run / always.
      supportsScopes: true,
      // Switching auto-approve on releases this card only for runs that follow the toggle.
      autoReleasable: followsToggle === true,
    },
  });
  if (!shown) {
    log.warn(`[ApprovalGate] No window to ask in — denying "${prompt.toolName}"`);
    return Promise.resolve(once('no_window'));
  }
  log.info(`[ApprovalGate] Waiting for the user to approve "${prompt.toolName}" (approvalId=${approvalId})`);

  const offered = new Set((prompt.options ?? []).map((o) => o.id));

  let resolveActiveWait!: () => void;
  const activeWaitPromise = new Promise<void>((res) => {
    resolveActiveWait = res;
  });
  activeApprovalWaits.set(approvalId, activeWaitPromise);

  return new Promise<ApprovalDecision>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const win = window;
    const wc = window?.webContents;

    const finish = (outcome: WaitOutcome, scope: ApprovalScope = 'once', optionId?: string): void => {
      if (settled) return;
      settled = true;
      pendingWaits.delete(approvalId);
      activeApprovalWaits.delete(approvalId);
      resolveActiveWait();
      ipcMain.removeListener('orchestrator:approval_response', onResponse);
      signal?.removeEventListener('abort', onAbort);
      if (win && typeof win.removeListener === 'function') {
        win.removeListener('closed', onWindowGone);
      }
      if (wc && typeof wc.removeListener === 'function') {
        wc.removeListener('destroyed', onWindowGone);
        wc.removeListener('render-process-gone', onWindowGone);
      }
      if (timer) clearTimeout(timer);
      if (outcome === 'aborted' || outcome === 'timeout' || outcome === 'auto_approved') {
        emitToRenderer(window, { type: 'custom', requestId, data: { subType: 'approval_cancelled', approvalId, reason: outcome } });
      }
      log.info(`[ApprovalGate] "${prompt.toolName}" (approvalId=${approvalId}): ${outcome}${scope !== 'once' ? ` (${scope}${optionId ? ': ' + optionId : ''})` : ''}`);
      resolve({ outcome: outcome === 'auto_approved' ? 'approved' : outcome, scope, ...(optionId ? { optionId } : {}) });
    };

    const onResponse = (
      _event: IpcMainEvent,
      resp: { approvalId?: string; approved?: boolean; scope?: string; optionId?: string } | undefined,
    ): void => {
      if (resp?.approvalId !== approvalId) return; // another run's card
      if (resp.approved !== true) { finish('denied'); return; }
      // Keep a rule only if it is one this card offered; anything else is "once".
      const wantsRule = (resp.scope === 'run' || resp.scope === 'always') &&
        typeof resp.optionId === 'string' && offered.has(resp.optionId);
      if (wantsRule) finish('approved', resp.scope as ApprovalScope, resp.optionId);
      else finish('approved');
    };
    const onAbort = (): void => finish('aborted');
    const onWindowGone = (): void => finish('no_window');

    ipcMain.on('orchestrator:approval_response', onResponse);
    if (followsToggle) pendingWaits.set(approvalId, () => finish('auto_approved'));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (win && typeof win.once === 'function') {
      win.once('closed', onWindowGone);
    }
    if (wc && typeof wc.once === 'function') {
      wc.once('destroyed', onWindowGone);
      wc.once('render-process-gone', onWindowGone);
    }
    if (timeoutMs && timeoutMs > 0) timer = setTimeout(() => finish('timeout'), timeoutMs);
  });
}

/**
 * What to tell the model when a tool did not run. Worded so the model does not
 * immediately retry the same call (a denial is a decision, not a glitch).
 */
export function deniedToolMessage(toolName: string, outcome: ApprovalOutcome): string {
  switch (outcome) {
    case 'denied':
      return `The user DENIED this ${toolName} call, so it was not run. Do not retry the same call. ` +
        `Continue without it, take a different approach, or ask the user how to proceed.`;
    case 'aborted':
      return `The run was stopped while waiting for approval to run ${toolName}; it was not run.`;
    case 'timeout':
      return `No answer to the approval request for ${toolName}, so it was not run. Ask the user before trying again.`;
    case 'no_window':
      return `${toolName} needs the user's approval, but this run has no window to ask in, so it was not run.`;
    default:
      return `${toolName} was not run.`;
  }
}
