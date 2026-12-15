import log from 'electron-log';
import { BrowserWindow } from 'electron';
import { LegacyAgentLoop } from './pi/legacy-agent-loop';
import { PiAgentLoop } from './pi/pi-agent-loop';
import { MythosAgentLoop } from './mythos/mythos-agent-loop';
import { ClaudeCodeEngine } from './claude-code/claude-code-engine';
import { QwenCodeEngine } from './claude-code/qwen-code-engine';
import { HermesAgentEngine } from './claude-code/hermes-agent-engine';
import { ToolRegistry } from './tool-registry';
import { SessionManager } from './session-manager';
import { ModelManager } from './model-manager';
import { ProviderRegistry } from './providers/registry';
import { SkillRegistry } from './skills';
import { PromptTemplateRegistry } from './prompt-templates';
import { UndoManager } from './undo-manager';
import { MemoryStore } from './memory-store';
import { PassiveOptimizer } from './passive-optimizer';
import type { OrchestratorEngine, EngineRunOptions } from './types';

export interface OrchestratorEngineInstance {
  run(options: EngineRunOptions): Promise<void>;
  forceCompact?(requestId: string, contextLimit: number, signal: AbortSignal, agentId: string): Promise<void>;
}

export class OrchestratorManager {
  /**
   * ─────────────────────────────────────────────────────────────────────
   * ENGINE DISCLOSURE — READ THIS BEFORE CHANGING ANYTHING BELOW
   * ─────────────────────────────────────────────────────────────────────
   *
   * 'pi'     → PiAgentLoop. THE DEFAULT orchestrator engine.
   *           Vibe's customized, production-grade loop. Full-featured:
   *           tool calls, Ralph-Loop, compaction, doom loop recovery,
   *           wiki read-back, memory injection, task persistence.
   *
   * 'legacy' → LegacyAgentLoop. Deprecated, backward-compat only.
   *           Retained for users who explicitly select it via engine picker.
   *
   * 'mythos' → MythosAgentLoop. OpenMythos recurrence reasoning engine.
   *           Functionally different from Pi — uses n_loops
   *           internal recurrence passes for deep reasoning.
   *
   * 'claude_code', 'qwen_code', 'hermes_agent' → CLI bridge engines.
   *           Spawn external CLI processes. Not in-process loops.
   *
   * ─────────────────────────────────────────────────────────────────────
   * DEFAULT ENGINE: 'pi' (PiAgentLoop)
   * ─────────────────────────────────────────────────────────────────────
   */
  private engines: {
    legacy?: LegacyAgentLoop;
    pi?: PiAgentLoop;
    mythos?: MythosAgentLoop;
    claude_code?: ClaudeCodeEngine;
    qwen_code?: QwenCodeEngine;
    hermes_agent?: HermesAgentEngine;
  } = {};

  constructor(private options: {
    window: BrowserWindow;
    toolRegistry: ToolRegistry;
    sessionManager: SessionManager;
    modelManager: ModelManager;
    providerRegistry: ProviderRegistry;
    skillRegistry: SkillRegistry;
    templateRegistry: PromptTemplateRegistry;
    cwd: string;
    undoManager?: UndoManager;
    memoryStore?: MemoryStore;
    passiveOptimizer?: PassiveOptimizer;
  }) {
    this.rebuildAll();
  }

  /** Access provider registry for settings lookups */
  getProviderRegistry(): ProviderRegistry {
    return this.options.providerRegistry;
  }

  /** Rebind window reference across OrchestratorManager and all active engines without disposing them. */
  public setWindow(window: BrowserWindow): void {
    this.options.window = window;
    for (const engine of Object.values(this.engines)) {
      if (engine && typeof (engine as { setWindow?: (w: BrowserWindow) => void }).setWindow === 'function') {
        (engine as { setWindow: (w: BrowserWindow) => void }).setWindow(window);
      }
    }
  }

  public rebuildAll(): void {
    const oldEngines = this.engines;

    // Only pass the fields each engine's constructor actually declares.
    // OrchestratorManager receives extras (undoManager, passiveOptimizer) that
    // the in-process loops don't accept — passing them via `as any` silently drops
    // the type guarantee. Destructure to a compatible subset instead.
    const engineOpts = {
      window: this.options.window,
      toolRegistry: this.options.toolRegistry,
      sessionManager: this.options.sessionManager,
      modelManager: this.options.modelManager,
      providerRegistry: this.options.providerRegistry,
      skillRegistry: this.options.skillRegistry,
      templateRegistry: this.options.templateRegistry,
      cwd: this.options.cwd,
      memoryStore: this.options.memoryStore,
    };

    const inProcessOpts = {
      ...engineOpts,
      undoManager: this.options.undoManager,
      passiveOptimizer: this.options.passiveOptimizer,
    };

    // CLI bridge engines — these spawn external CLIs instead of using ProviderRegistry
    // for inference, but share sessionManager/modelManager/providerRegistry so manual
    // compaction (forceCompact) works consistently across every engine endpoint.
    const cliBridgeOptions = {
      window: this.options.window,
      cwd: this.options.cwd,
      sessionManager: this.options.sessionManager,
      modelManager: this.options.modelManager,
      providerRegistry: this.options.providerRegistry,
    };
    this.engines = {
      legacy: new LegacyAgentLoop(inProcessOpts),
      pi: new PiAgentLoop(inProcessOpts),
      mythos: new MythosAgentLoop(inProcessOpts),
      claude_code: new ClaudeCodeEngine(cliBridgeOptions),
      qwen_code: new QwenCodeEngine(cliBridgeOptions),
      hermes_agent: new HermesAgentEngine(cliBridgeOptions),
    };

    this.disposeEngines(oldEngines).catch(err => {
      log.warn('[OrchestratorManager] Error disposing old engines:', err);
    });
  }

  private async disposeEngines(engines: typeof this.engines): Promise<void> {
    for (const key of Object.keys(engines) as (keyof typeof this.engines)[]) {
      const engine = engines[key];
      if (engine) {
        try {
          if ('dispose' in engine && typeof engine.dispose === 'function') {
            await (engine as unknown as { dispose: () => Promise<void> }).dispose();
          } else if ('abort' in engine && typeof engine.abort === 'function') {
            (engine as unknown as { abort: () => void }).abort();
          }
        } catch (err) {
          log.warn(`[OrchestratorManager] Error disposing engine ${key}:`, err);
        }
      }
    }
  }

  public async dispose(): Promise<void> {
    await this.disposeEngines(this.engines);
    this.engines = {};
  }

  public getEngine(type: OrchestratorEngine = 'pi'): OrchestratorEngineInstance {
    const engine = this.engines[type] ?? this.engines.pi;
    if (!engine) {
      throw new Error(`Engine "${type}" not initialized`);
    }
    return engine;
  }

  public getEngineInfo(): Array<{ id: OrchestratorEngine; name: string; type: string }> {
    return [
      { id: 'pi', name: 'Pi Agent Loop (PiAgentLoop)', type: 'in-process' },
      { id: 'mythos', name: 'OpenMythos (MythosAgentLoop)', type: 'in-process' },
      { id: 'legacy', name: 'Legacy Harness (LegacyAgentLoop)', type: 'in-process' },
      { id: 'claude_code', name: 'ClaudeCode (CLI Bridge)', type: 'cli-bridge' },
      { id: 'qwen_code', name: 'QwenCode (CLI Bridge)', type: 'cli-bridge' },
      { id: 'hermes_agent', name: 'HermesAgent (CLI Bridge)', type: 'cli-bridge' },
    ];
  }
}
