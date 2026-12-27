/**
 * ClaudeCode Engine — Orchestrator engine that wraps the ClaudeCodeBridge.
 *
 * Unlike legacy/Pi/Mythos which run in-process via ProviderRegistry,
 * this engine delegates to the official `claude` CLI subprocess.
 *
 * Flow: user -> ClaudeCodeBridge -> claude CLI -> events -> renderer
 *
 * Features (from ClaudeCode CLI):
 * - Native tool calling via claude CLI
 * - Session persistence via claude's built-in session management
 * - Permission modes (default, acceptEdits, auto, plan, bypassPermissions)
 * - Cost tracking via result events
 */

import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type {
  AgentId,
  AgentDefinition,
  EngineRunOptions,
  OrchestratorStreamEvent,
} from '../types';
import type { TokenUsage } from '../providers/types';
import { ClaudeCodeBridge, claudeModel, READ_ONLY_TOOLS, WRITE_TOOLS, EXEC_TOOLS, type ClaudeCodeConfig, type CCStreamEvent } from '../../claudecode-bridge';
import { cliToolsFor, cliApproval } from './cli-tools';
import { getAgent } from '../agents';
import { ContextCompactor } from '../compaction';
import type { SessionManager } from '../session-manager';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';

// ─── Constants ────────────────────────────────────────────────────────────────

const DOOM_LOOP_THRESHOLD = 5;
const MAX_DOOM_RECOVERIES = 2;
const READ_ONLY_LOOP_THRESHOLD = 40;

/** Tools that are read-only in ClaudeCode */
const CC_READ_ONLY_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch',
  'NotebookRead', 'BashOutput',
  'TaskOutput', 'TaskList', 'TaskGet',
]);

// ─── ClaudeCodeEngine ─────────────────────────────────────────────────────────

export class ClaudeCodeEngine {
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly cwd: string;
  private readonly sessionManager?: SessionManager;
  private readonly modelManager?: ModelManager;
  private readonly providerRegistry?: ProviderRegistry;
  private bridge: ClaudeCodeBridge | null = null;
  private _lastSignatures: string[] = [];
  private _doomRecoveries = 0;
  private _consecutiveReadOnlyIters = 0;
  private _resultFailed = false;
  private _lastContextUsage: number | undefined;

  constructor(options: {
    window: BrowserWindow;
    cwd: string;
    sessionManager?: SessionManager;
    modelManager?: ModelManager;
    providerRegistry?: ProviderRegistry;
    [key: string]: unknown; // Allow extra options from OrchestratorManager
  }) {
    this.window = options.window;
    this.cwd = options.cwd;
    this.sessionManager = options.sessionManager;
    this.modelManager = options.modelManager;
    this.providerRegistry = options.providerRegistry;
  }

  // ─── Public: main run loop ──────────────────────────────────────────────────

  async run(options: EngineRunOptions): Promise<void> {
    const { requestId, agentId, userMessage, signal } = options;

    log.info(`[ClaudeCodeEngine] Starting run ${requestId} for agent ${agentId}`);

    // Reset per-run state
    this._lastSignatures = [];
    this._doomRecoveries = 0;
    this._consecutiveReadOnlyIters = 0;
    this._resultFailed = false;
    this._lastContextUsage = undefined;

    // Create bridge with config derived from options
    const agent = getAgent(agentId);
    const planMode = Boolean(options.planMode);
    const permissionMode = planMode
      ? 'plan'
      : options.approvalMode === 'autoApproveAll'
        ? 'bypassPermissions'
        : 'default';

    // The agent's tools are Vibe's own names (read_file, bash, …) and its model may belong
    // to another provider. The CLI is given its own tool names for the same abilities, and
    // a model only when it is one of Claude's; otherwise the CLI uses its own default.
    const model = claudeModel(agent.defaultModel);
    const config: Partial<ClaudeCodeConfig> = {
      cwd: this.cwd,
      permissionMode: permissionMode as ClaudeCodeConfig['permissionMode'],
      ...(planMode ? { dangerouslySkipPermissions: false } : {}),
      allowedTools: cliToolsFor(
        agent.tools,
        { read: READ_ONLY_TOOLS, write: WRITE_TOOLS, exec: EXEC_TOOLS },
        planMode ? 'read' : cliApproval(options.approvalMode),
      ),
      model,
    };

    this.bridge = new ClaudeCodeBridge(config);

    // Set up event handlers
    this.bridge.on('event', (event: CCStreamEvent) => {
      this.handleBridgeEvent(event, requestId, agentId);
    });

    this.bridge.on('raw', (line: string) => {
      log.debug(`[ClaudeCodeEngine] Raw output: ${line.slice(0, 200)}`);
    });

    this.bridge.on('stderr', (text: string) => {
      log.warn(`[ClaudeCodeEngine] stderr: ${text.slice(0, 200)}`);
    });

    // What the turn ends with is decided once, here, and said once, below.
    let failed = false;
    this.bridge.on('error', (err: Error) => {
      log.error(`[ClaudeCodeEngine] Error: ${err.message}`);
      failed = true;
      this.emit({ type: 'error', requestId, error: err.message });
    });

    // NOTE: run_start is already emitted by orchestrator:prompt IPC before calling run() (D-59).

    const bridge = this.bridge;
    await new Promise<void>((resolve) => {
      bridge.on('status', (status: { running: boolean }) => {
        if (!status.running) resolve();
      });
      signal?.addEventListener('abort', () => {
        bridge.abort();
        resolve();
      }, { once: true });
      if (signal?.aborted) {
        resolve();
        return;
      }
      bridge.send(userMessage);
    });

    this.emit({
      type: 'done',
      requestId,
      doneReason: signal?.aborted ? 'aborted' : (failed || this._resultFailed) ? 'error' : 'stop',
      ...(this._lastContextUsage !== undefined ? { contextUsage: this._lastContextUsage } : {}),
    });
  }

  /** Stops the CLI if it is running (called when the orchestrator replaces its engines). */
  abort(): void {
    this.bridge?.abort();
  }

  async forceCompact(requestId: string, contextLimit: number, signal: AbortSignal, agentId: AgentId): Promise<void> {
    if (this.sessionManager && this.modelManager && this.providerRegistry) {
      const compactor = new ContextCompactor({
        sessionManager: this.sessionManager,
        modelManager: this.modelManager,
        providerRegistry: this.providerRegistry,
        emit: (evt) => this.emit(evt),
      });
      await compactor.forceCompact(requestId, contextLimit, signal, agentId);
      return;
    }
    this.emit({
      type: 'compaction',
      requestId,
      summary: '(ClaudeCode CLI manages its own internal session context)',
      contextUsage: this._lastContextUsage ?? 0,
    });
  }

  // ─── Private: handle bridge events ──────────────────────────────────────────

  private handleBridgeEvent(event: CCStreamEvent, requestId: string, agentId: AgentId): void {
    switch (event.type) {
      case 'system': {
        const sysEvent = event as import('../../claudecode-bridge').CCSystemEvent;
        if (sysEvent.subtype === 'init') {
          log.info(`[ClaudeCodeEngine] Session initialized: ${sysEvent.session_id}`);
        }
        break;
      }

      case 'assistant': {
        const asstEvent = event as import('../../claudecode-bridge').CCAssistantEvent;
        const msg = asstEvent.message;
        if (msg?.content) {
          let text = '';
          const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

          for (const block of msg.content) {
            if (block.type === 'text') {
              text += (block as import('../../claudecode-bridge').CCTextBlock).text;
            } else if (block.type === 'tool_use') {
              const toolBlock = block as import('../../claudecode-bridge').CCToolUseBlock;
              toolCalls.push({
                id: toolBlock.id,
                name: toolBlock.name,
                arguments: toolBlock.input,
              });
            }
          }

          if (text) {
            this.emit({ type: 'text', requestId, accumulated: text });
          }

          if (toolCalls.length > 0) {
            // Doom loop detection
            if (this.isDoomLoop(toolCalls)) {
              this._doomRecoveries++;
              if (this._doomRecoveries > MAX_DOOM_RECOVERIES) {
                log.warn('[ClaudeCodeEngine] Doom loop hard-stop');
                this._resultFailed = true;
                this.bridge?.abort();
                this.emit({ type: 'error', requestId, error: 'Doom loop detected' });
                return;
              }
              log.warn(`[ClaudeCodeEngine] Doom loop recovery ${this._doomRecoveries}/${MAX_DOOM_RECOVERIES}`);
              this._lastSignatures = [];
            }

            // Read-only loop detection
            const allReadOnly = toolCalls.every(tc => CC_READ_ONLY_TOOLS.has(tc.name));
            if (allReadOnly) {
              this._consecutiveReadOnlyIters++;
              if (this._consecutiveReadOnlyIters >= READ_ONLY_LOOP_THRESHOLD) {
                log.warn('[ClaudeCodeEngine] Read-only loop detected');
                this._resultFailed = true;
                this.bridge?.abort();
                this.emit({ type: 'error', requestId, error: 'Read-only loop detected' });
                return;
              }
            } else {
              this._consecutiveReadOnlyIters = 0;
            }

            this.emit({
              type: 'tool_calls',
              requestId,
              toolCalls: toolCalls.map(tc => ({
                id: tc.id,
                function: { name: tc.name, arguments: tc.arguments },
              })),
            });
          }
        }
        break;
      }

      case 'tool_result': {
        const trEvent = event as import('../../claudecode-bridge').CCToolResultEvent;
        this.emit({
          type: 'tool_call_end',
          requestId,
          toolCallId: trEvent.tool_use_id,
          result: {
            output: trEvent.content,
            error: trEvent.is_error ? trEvent.content : undefined,
          },
        });
        break;
      }

      case 'result': {
        const resEvent = event as import('../../claudecode-bridge').CCResultEvent & {
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        if (resEvent.usage && typeof resEvent.usage.input_tokens === 'number' && resEvent.usage.input_tokens > 0) {
          this._lastContextUsage = resEvent.usage.input_tokens;
        }
        if (resEvent.is_error) {
          this._resultFailed = true;
          this.emit({ type: 'error', requestId, error: resEvent.error_message || resEvent.result || 'Claude Code ended the run with an error.' });
        }
        const cost = resEvent.total_cost_usd ?? resEvent.cost_usd;
        if (cost != null) {
          log.info(`[ClaudeCodeEngine] Cost: $${cost.toFixed(4)}`);
        }
        break;
      }
    }
  }

  // ─── Private: doom loop detection ───────────────────────────────────────────

  private isDoomLoop(toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): boolean {
    const sig = toolCalls
      .map(tc => {
        const argHash = crypto.createHash('sha256').update(JSON.stringify(tc.arguments ?? {})).digest('hex');
        return `${tc.name}:${argHash}`;
      })
      .sort()
      .join('|');

    this._lastSignatures.push(sig);
    if (this._lastSignatures.length > DOOM_LOOP_THRESHOLD) {
      this._lastSignatures.shift();
    }
    if (this._lastSignatures.length < DOOM_LOOP_THRESHOLD) return false;
    return this._lastSignatures.every(s => s === this._lastSignatures[0]);
  }

  // ─── Private: emit event ────────────────────────────────────────────────────

  private emit(event: OrchestratorStreamEvent): void {
    try {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:stream', event);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[ClaudeCodeEngine] Failed to emit:', msg);
    }
  }
}
