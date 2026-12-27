import * as crypto from 'crypto';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import type {
  AgentId,
  EngineRunOptions,
  OrchestratorStreamEvent,
} from '../types';
import { HermesAgentBridge, type HermesAgentConfig, type HermesAgentEvent } from '../../hermesagent-bridge';
import { getAgent } from '../agents';
import { resolveIterationLimit } from '../iteration-limits';
import { ContextCompactor } from '../compaction';
import type { SessionManager } from '../session-manager';
import type { ModelManager } from '../model-manager';
import type { ProviderRegistry } from '../providers/registry';

const DOOM_LOOP_THRESHOLD = 5;
const MAX_DOOM_RECOVERIES = 2;
const READ_ONLY_LOOP_THRESHOLD = 40;

const HA_READ_ONLY_TOOLS = new Set([
  'read_file', 'list_directory', 'file_search', 'content_search',
  'web_fetch', 'web_search', 'memory_search', 'skill_view',
]);

export class HermesAgentEngine {
  private window: BrowserWindow;

  public setWindow(window: BrowserWindow): void {
    this.window = window;
  }
  private readonly cwd: string;
  private readonly sessionManager?: SessionManager;
  private readonly modelManager?: ModelManager;
  private readonly providerRegistry?: ProviderRegistry;
  private bridge: HermesAgentBridge | null = null;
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

    log.info(`[HermesAgentEngine] Starting run ${requestId} for agent ${agentId}`);

    this._lastSignatures = [];
    this._doomRecoveries = 0;
    this._consecutiveReadOnlyIters = 0;
    this._resultFailed = false;
    this._lastContextUsage = undefined;

    if (options.planMode) {
      const msg = 'Read-only Plan Mode (/plan) is not supported on the Hermes engine because Hermes CLI does not enforce read-only tool permissions. Switch to Pi, Legacy, Mythos, Claude Code, or Qwen Code for /plan.';
      log.warn(`[HermesAgentEngine] Refusing planMode run ${requestId}: ${msg}`);
      this.emit({ type: 'error', requestId, error: msg });
      this.emit({ type: 'done', requestId, doneReason: 'error' });
      return;
    }

    const agent = getAgent(agentId);
    const { displayMax, isUnlimited } = resolveIterationLimit(
      options.maxIterOverride,
      agent.maxIterations,
      options.maxIterations,
    );
    const maxSessionTurns = isUnlimited ? undefined : displayMax;
    const permissionMode = options.approvalMode === 'autoApproveAll' ? 'yolo'
      : options.approvalMode === 'allReqApproval' ? 'default'
      : 'default';

    // Hermes answers with the model and provider set up in Hermes itself. An agent's model
    // name belongs to one of Vibe's own providers and would be refused, and Hermes picks
    // tools by toolset rather than by the agent's tool names, so neither is passed on.
    const config: Partial<HermesAgentConfig> = {
      cwd: this.cwd,
      permissionMode: permissionMode as HermesAgentConfig['permissionMode'],
      maxSessionTurns,
    };

    this.bridge = new HermesAgentBridge(config);

    this.bridge.on('event', (event: HermesAgentEvent) => {
      this.handleBridgeEvent(event, requestId, agentId);
    });

    this.bridge.on('raw', (line: string) => {
      log.debug(`[HermesAgentEngine] Raw output: ${line.slice(0, 200)}`);
    });

    this.bridge.on('stderr', (text: string) => {
      log.warn(`[HermesAgentEngine] stderr: ${text.slice(0, 200)}`);
    });

    // What the turn ends with is decided once, here, and said once, below.
    let failed = false;
    this.bridge.on('error', (err: Error) => {
      log.error(`[HermesAgentEngine] Error: ${err.message}`);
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
    // A turn the bridge stopped for going in circles says why just after it stops.
    await new Promise<void>((resolve) => setImmediate(resolve));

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
      summary: '(HermesAgent CLI manages its own internal session context)',
      contextUsage: this._lastContextUsage ?? 0,
    });
  }

  private handleBridgeEvent(event: HermesAgentEvent, requestId: string, agentId: AgentId): void {
    switch (event.type) {
      case 'system': {
        const sysEvent = event as import('../../hermesagent-bridge').HASystemEvent;
        if (sysEvent.subtype === 'init') {
          log.info(`[HermesAgentEngine] Session initialized: ${sysEvent.session_id}`);
        }
        break;
      }

      case 'assistant': {
        const asstEvent = event as import('../../hermesagent-bridge').HAAssistantEvent;
        const msg = asstEvent.message;
        if (msg?.content) {
          let text = '';
          let thinking = '';
          const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

          for (const block of msg.content) {
            if (block.type === 'text') {
              text += (block as import('../../hermesagent-bridge').HATextBlock).text;
            } else if (block.type === 'thinking') {
              thinking += (block as import('../../hermesagent-bridge').HAThinkingBlock).thinking;
            } else if (block.type === 'tool_use') {
              const toolBlock = block as import('../../hermesagent-bridge').HAToolUseBlock;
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
                log.warn('[HermesAgentEngine] Doom loop hard-stop');
                this._resultFailed = true;
                this.bridge?.abort();
                this.emit({ type: 'error', requestId, error: 'Doom loop detected' });
                return;
              }
              this._lastSignatures = [];
            }

            const allReadOnly = toolCalls.every(tc => HA_READ_ONLY_TOOLS.has(tc.name));
            if (allReadOnly) {
              this._consecutiveReadOnlyIters++;
              if (this._consecutiveReadOnlyIters >= READ_ONLY_LOOP_THRESHOLD) {
                log.warn('[HermesAgentEngine] Read-only loop detected');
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
        const trEvent = event as import('../../hermesagent-bridge').HAToolResultEvent;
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
        const resEvent = event as import('../../hermesagent-bridge').HAResultEvent;
        if (resEvent.usage && typeof resEvent.usage.input_tokens === 'number' && resEvent.usage.input_tokens > 0) {
          this._lastContextUsage = resEvent.usage.input_tokens;
        }
        if (resEvent.is_error) {
          this._resultFailed = true;
          this.emit({ type: 'error', requestId, error: resEvent.error_message || resEvent.result || 'Hermes ended the run with an error.' });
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
      log.warn('[HermesAgentEngine] Failed to emit:', msg);
    }
  }
}
