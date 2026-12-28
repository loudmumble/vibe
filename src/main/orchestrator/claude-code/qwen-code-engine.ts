/**
 * QwenCode Engine — Orchestrator engine that wraps the QwenCodeBridge.
 *
 * Delegates to the `qwen` CLI subprocess for Qwen-specific tool calling
 * and session management.
 *
 * Flow: user -> QwenCodeBridge -> qwen CLI -> events -> renderer
 *
 * Features:
 * - Native tool calling via qwen CLI
 * - Thinking/reasoning support
 * - Ollama integration
 * - Session persistence
 */

import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type {
  AgentId,
  EngineRunOptions,
  OrchestratorStreamEvent,
} from '../types';
import { QwenCodeBridge, QC_READ_TOOLS, QC_WRITE_TOOLS, QC_EXEC_TOOLS, type QwenCodeConfig, type QwenCodeEvent } from '../../qwencode-bridge';
import { readQwenCodeConfig, qwenModel } from '../../qwencode-settings';
import { cliToolsFor, cliApproval } from './cli-tools';
import { getAgent } from '../agents';
import { resolveIterationLimit } from '../iteration-limits';
import { ContextCompactor } from '../compaction';
import type { SessionManager } from '../session-manager';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';

const DOOM_LOOP_THRESHOLD = 5;
const MAX_DOOM_RECOVERIES = 2;
const READ_ONLY_LOOP_THRESHOLD = 40;

const QC_READ_ONLY_TOOLS = new Set([
  'read_file', 'grep_search', 'glob', 'list_directory',
  'web_fetch', 'web_search',
]);

export class QwenCodeEngine {
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly cwd: string;
  private readonly sessionManager?: SessionManager;
  private readonly modelManager?: ModelManager;
  private readonly providerRegistry?: ProviderRegistry;
  private bridge: QwenCodeBridge | null = null;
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
    [key: string]: unknown;
  }) {
    this.window = options.window;
    this.cwd = options.cwd;
    this.sessionManager = options.sessionManager;
    this.modelManager = options.modelManager;
    this.providerRegistry = options.providerRegistry;
  }

  async run(options: EngineRunOptions): Promise<void> {
    const { requestId, agentId, userMessage, signal } = options;

    log.info(`[QwenCodeEngine] Starting run ${requestId} for agent ${agentId}`);

    this._lastSignatures = [];
    this._doomRecoveries = 0;
    this._consecutiveReadOnlyIters = 0;
    this._resultFailed = false;
    this._lastContextUsage = undefined;

    const agent = getAgent(agentId);
    const { displayMax, isUnlimited } = resolveIterationLimit(
      options.maxIterOverride,
      agent.maxIterations,
      options.maxIterations,
    );
    const maxSessionTurns = isUnlimited ? undefined : displayMax;
    const planMode = Boolean(options.planMode);
    const permissionMode = planMode
      ? 'plan'
      : options.approvalMode === 'autoApproveAll'
        ? 'yolo'
        : 'default';

    // The same local model the Qwen Code panel uses (Vibe's Ollama settings), when there
    // is one; otherwise qwen's own account. The agent's tools are Vibe's own names, so the
    // CLI is given its own names for the same abilities.
    const saved = readQwenCodeConfig();
    const model = qwenModel(saved.model, agent.defaultModel);
    const config: Partial<QwenCodeConfig> = {
      cwd: this.cwd,
      ...saved,
      permissionMode: permissionMode as QwenCodeConfig['permissionMode'],
      allowedTools: cliToolsFor(
        agent.tools,
        { read: QC_READ_TOOLS, write: QC_WRITE_TOOLS, exec: QC_EXEC_TOOLS },
        planMode ? 'read' : cliApproval(options.approvalMode),
      ),
      ...(planMode
        ? { excludeTools: [...new Set([...(saved.excludeTools ?? []), ...QC_WRITE_TOOLS, ...QC_EXEC_TOOLS])] }
        : {}),
      model,
      enableThinking: (agent.thinkingBudget ?? 0) > 0,
      maxSessionTurns,
    };

    this.bridge = new QwenCodeBridge(config);

    this.bridge.on('event', (event: QwenCodeEvent) => {
      this.handleBridgeEvent(event, requestId, agentId);
    });

    this.bridge.on('raw', (line: string) => {
      log.debug(`[QwenCodeEngine] Raw output: ${line.slice(0, 200)}`);
    });

    this.bridge.on('stderr', (text: string) => {
      log.warn(`[QwenCodeEngine] stderr: ${text.slice(0, 200)}`);
    });

    // What the turn ends with is decided once, here, and said once, below.
    let failed = false;
    this.bridge.on('error', (err: Error) => {
      log.error(`[QwenCodeEngine] Error: ${err.message}`);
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
      summary: '(QwenCode CLI manages its own internal session context)',
      contextUsage: this._lastContextUsage ?? 0,
    });
  }

  private handleBridgeEvent(event: QwenCodeEvent, requestId: string, agentId: AgentId): void {
    switch (event.type) {
      case 'system': {
        const sysEvent = event as import('../../qwencode-bridge').QCSystemEvent;
        if (sysEvent.subtype === 'init') {
          log.info(`[QwenCodeEngine] Session initialized: ${sysEvent.session_id}`);
        }
        break;
      }

      case 'assistant': {
        const asstEvent = event as import('../../qwencode-bridge').QCAssistantEvent;
        const msg = asstEvent.message;
        if (msg?.content) {
          let text = '';
          let thinking = '';
          const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

          for (const block of msg.content) {
            if (block.type === 'text') {
              text += (block as import('../../qwencode-bridge').QCTextBlock).text;
            } else if (block.type === 'thinking') {
              thinking += (block as import('../../qwencode-bridge').QCThinkingBlock).thinking;
            } else if (block.type === 'tool_use') {
              const toolBlock = block as import('../../qwencode-bridge').QCToolUseBlock;
              toolCalls.push({
                id: toolBlock.id,
                name: toolBlock.name,
                arguments: toolBlock.input,
              });
            }
          }

          if (thinking) {
            this.emit({ type: 'thought_delta', requestId, accumulated: thinking });
          }

          if (text) {
            this.emit({ type: 'text', requestId, accumulated: text });
          }

          if (toolCalls.length > 0) {
            if (this.isDoomLoop(toolCalls)) {
              this._doomRecoveries++;
              if (this._doomRecoveries > MAX_DOOM_RECOVERIES) {
                log.warn('[QwenCodeEngine] Doom loop hard-stop');
                this._resultFailed = true;
                this.bridge?.abort();
                this.emit({ type: 'error', requestId, error: 'Doom loop detected' });
                return;
              }
              this._lastSignatures = [];
            }

            const allReadOnly = toolCalls.every(tc => QC_READ_ONLY_TOOLS.has(tc.name));
            if (allReadOnly) {
              this._consecutiveReadOnlyIters++;
              if (this._consecutiveReadOnlyIters >= READ_ONLY_LOOP_THRESHOLD) {
                log.warn('[QwenCodeEngine] Read-only loop detected');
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
        const trEvent = event as import('../../qwencode-bridge').QCToolResultEvent;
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
        const resEvent = event as import('../../qwencode-bridge').QCResultEvent;
        if (resEvent.usage && typeof resEvent.usage.input_tokens === 'number' && resEvent.usage.input_tokens > 0) {
          this._lastContextUsage = resEvent.usage.input_tokens;
        }
        if (resEvent.is_error) {
          this._resultFailed = true;
          this.emit({ type: 'error', requestId, error: resEvent.error_message || resEvent.result || 'Qwen Code ended the run with an error.' });
        }
        break;
      }
    }
  }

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

  private emit(event: OrchestratorStreamEvent): void {
    try {
      if (!this.window.isDestroyed()) {
        this.window.webContents.send('orchestrator:stream', event);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('[QwenCodeEngine] Failed to emit:', msg);
    }
  }
}
