#!/usr/bin/env node

import * as readline from 'readline';
import { EventEmitter } from 'events';

import { ipcMain } from 'electron';
import type { BrowserWindow } from 'electron';
import type { OrchestratorStreamEvent, AgentId } from '../main/orchestrator/types';
import { normalizeLlamaCppUrl, normalizeOllamaEndpoint, type ProviderId, type ProviderSettings } from '../main/orchestrator/providers/types';
import { ToolRegistry } from '../main/orchestrator/tool-registry';
import { SessionManager } from '../main/orchestrator/session-manager';
import { ModelManager } from '../main/orchestrator/model-manager';
import { ProviderRegistry, createDefaultProviderSettings } from '../main/orchestrator/providers/registry';
import { loadProviderSettings } from '../main/orchestrator/settings-persistence';
import { SkillRegistry } from '../main/orchestrator/skills';
import { PromptTemplateRegistry } from '../main/orchestrator/prompt-templates';
import { PiAgentLoop } from '../main/orchestrator/pi/pi-agent-loop';
import { MemoryStore } from '../main/orchestrator/memory-store';

export type CliAgentOscState = 'working' | 'blocked' | 'idle' | 'done' | 'error';

/** Format an OSC 7501 agent state badge sequence for terminal multiplexers (vibe-mux, etc.). */
export function formatOsc7501(state: CliAgentOscState, detail?: string): string {
  const cleanDetail = detail ? detail.replace(/[\x00-\x1f\x7f;]/g, ' ').trim().slice(0, 120) : '';
  return cleanDetail ? `\x1b]7501;${state};${cleanDetail}\x07` : `\x1b]7501;${state}\x07`;
}

/** Format an OSC 7577 resumable session metadata sequence. */
export function formatOsc7577(sessionId: string, label?: string, cwd?: string): string {
  const clean = (s?: string) => (s ?? '').replace(/[\x00-\x1f\x7f;]/g, ' ').trim();
  const sid = clean(sessionId);
  if (!sid) return '';
  const parts = [sid];
  const lbl = clean(label);
  const dir = clean(cwd);
  if (lbl || dir) parts.push(lbl);
  if (dir) parts.push(dir);
  return `\x1b]7577;${parts.join(';')}\x07`;
}

/** Emit an OSC telemetry sequence to stdout when running in a TTY (opt-out via VIBE_NO_OSC_STATUS=1). */
export function emitAgentOsc(sequence: string, stream: { isTTY?: boolean; write: (s: string) => unknown } = process.stdout): boolean {
  if (!sequence || process.env.VIBE_NO_OSC_STATUS === '1' || !stream.isTTY) return false;
  try {
    stream.write(sequence);
    return true;
  } catch {
    return false;
  }
}

export interface CLIConfig {
  provider: 'ollama' | 'llamacpp' | 'anthropic' | 'openai' | 'openrouter' | 'google' | 'local_endpoint';
  model: string;
  agent: string;
  baseUrl: string;
  contextBudget: number;
  temperature: number;
  enableThinking: boolean;
  autoApprove: boolean;
  projectDir: string;
  streaming: boolean;
  agenticMode: boolean;
}

const VALID_PROVIDERS = new Set<CLIConfig['provider']>([
  'ollama',
  'llamacpp',
  'anthropic',
  'openai',
  'openrouter',
  'google',
  'local_endpoint',
]);

const DEFAULT_PROVIDER_URLS: Partial<Record<CLIConfig['provider'], string>> = {
  ollama: 'http://localhost:11434',
  llamacpp: 'http://localhost:11435',
};

export interface CLISessionState {
  messages: Array<{ role: string; content: string; timestamp: number }>;
  iterationCount: number;
  toolsUsed: string[];
  totalTokens: number;
  startedAt: number;
}

interface ApprovalRequestData {
  approvalId: string;
  toolName: string;
  args: unknown;
  reason?: string;
}

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};


function createMockWindow(callbacks: {
  onText: (delta: string) => void;
  onToolCall: (name: string) => void;
  onToolResult: (output: string, success: boolean) => void;
  onDone: () => void;
  onError: (error: string) => void;
  onApprovalRequest?: (req: ApprovalRequestData) => void;
}): BrowserWindow {
  let printedLen = 0;
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (_channel: string, event: OrchestratorStreamEvent) => {
        switch (event.type) {
          case 'text':
            if (event.delta) {
              callbacks.onText(event.delta);
              printedLen += event.delta.length;
            } else if (event.accumulated && event.accumulated.length > printedLen) {
              callbacks.onText(event.accumulated.slice(printedLen));
              printedLen = event.accumulated.length;
            }
            break;
          case 'tool_call_start':
            printedLen = 0;
            callbacks.onToolCall(event.toolId ?? 'unknown');
            break;
          case 'tool_result':
            callbacks.onToolResult(event.output.slice(0, 500), !event.error);
            break;
          case 'custom': {
            const data = event.data as Record<string, unknown> | undefined;
            if (data?.subType === 'approval_request' && typeof data.approvalId === 'string') {
              callbacks.onApprovalRequest?.({
                approvalId: data.approvalId,
                toolName: String(data.toolName ?? 'tool'),
                args: data.args,
                reason: typeof data.reason === 'string' ? data.reason : undefined,
              });
            }
            break;
          }
          case 'done':
            printedLen = 0;
            callbacks.onDone();
            break;
          case 'error':
            printedLen = 0;
            callbacks.onError(event.error);
            break;
        }
      },
    },
  } as unknown as BrowserWindow;
}


export class VibeCLIAgent extends EventEmitter {
  private config: CLIConfig;
  private explicitProvider: boolean;
  private explicitBaseUrl: boolean;
  private explicitTemperature: boolean;
  private state: CLISessionState;
  private rl: readline.Interface | null = null;
  private isProcessing = false;
  private currentAbort: AbortController | null = null;
  private baseSettings: ProviderSettings;

  private toolRegistry: ToolRegistry;
  private sessionManager: SessionManager;
  private modelManager: ModelManager;
  private providerRegistry: ProviderRegistry;
  private skillRegistry: SkillRegistry;
  private templateRegistry: PromptTemplateRegistry;
  private memoryStore: MemoryStore;

  constructor(config: Partial<CLIConfig> = {}) {
    super();

    // Load persisted ~/.vibe/provider_settings.json (with sealed keys opened) as base
    let loadedSettings: ProviderSettings;
    try {
      loadedSettings = loadProviderSettings();
    } catch {
      loadedSettings = createDefaultProviderSettings();
    }
    this.baseSettings = loadedSettings;

    const resolvedProvider: CLIConfig['provider'] =
      config.provider && VALID_PROVIDERS.has(config.provider)
        ? config.provider
        : (loadedSettings.defaultProvider && VALID_PROVIDERS.has(loadedSettings.defaultProvider)
            ? loadedSettings.defaultProvider
            : 'ollama');

    const savedProviderConf = loadedSettings.providers?.[resolvedProvider];
    const savedBaseUrl =
      resolvedProvider === 'llamacpp'
        ? (savedProviderConf?.llamacpp?.baseUrl || savedProviderConf?.baseUrl || DEFAULT_PROVIDER_URLS.llamacpp || '')
        : (savedProviderConf?.baseUrl || DEFAULT_PROVIDER_URLS[resolvedProvider] || '');

    this.explicitProvider = config.provider !== undefined;
    this.explicitBaseUrl = typeof config.baseUrl === 'string' && config.baseUrl.trim().length > 0;
    this.explicitTemperature = typeof config.temperature === 'number' && Number.isFinite(config.temperature);

    this.config = {
      provider: resolvedProvider,
      model: config.model ?? (loadedSettings.defaultModel || 'qwen3-coder'),
      agent: config.agent ?? 'sisyphus',
      baseUrl: this.explicitBaseUrl ? config.baseUrl!.trim() : savedBaseUrl,
      contextBudget: config.contextBudget ?? (loadedSettings.maxContextBudget || 32768),
      temperature: this.explicitTemperature ? config.temperature! : (loadedSettings.temperatureOverride ?? 0.7),
      enableThinking: config.enableThinking ?? true,
      autoApprove: config.autoApprove ?? false,
      projectDir: config.projectDir ?? process.cwd(),
      streaming: config.streaming ?? true,
      agenticMode: config.agenticMode ?? false,
    };

    this.state = {
      messages: [],
      iterationCount: 0,
      toolsUsed: [],
      totalTokens: 0,
      startedAt: Date.now(),
    };

    const cwd = this.config.projectDir;
    this.toolRegistry = new ToolRegistry();
    this.toolRegistry.registerBuiltins();
    this.sessionManager = SessionManager.inMemory();
    this.providerRegistry = new ProviderRegistry(this.buildEffectiveSettings());
    this.modelManager = new ModelManager(this.providerRegistry);
    this.modelManager.assignModelsToAgents();
    this.skillRegistry = new SkillRegistry();
    this.templateRegistry = new PromptTemplateRegistry();
    this.memoryStore = new MemoryStore(cwd);
  }

  /** Build effective ProviderSettings by layering CLI flags/slash-commands over saved settings. */
  private buildEffectiveSettings(): ProviderSettings {
    const settings: ProviderSettings = JSON.parse(JSON.stringify(this.baseSettings)) as ProviderSettings;
    const pid = this.config.provider as ProviderId;
    const providerConf = settings.providers[pid] ?? { id: pid, enabled: true };
    providerConf.enabled = true;

    if (this.config.baseUrl) {
      // CLI overrides are temporary and cannot authorize moving a saved key.
      const savedUrl = pid === 'llamacpp' ? providerConf.llamacpp?.baseUrl || providerConf.baseUrl : providerConf.baseUrl;
      const normalize = pid === 'llamacpp' ? normalizeLlamaCppUrl : pid === 'ollama' ? normalizeOllamaEndpoint
        : (url?: string) => url?.trim().replace(/\/+$/, '');
      if (this.explicitBaseUrl && (!normalize(savedUrl) || normalize(savedUrl) !== normalize(this.config.baseUrl))) {
        delete providerConf.apiKey;
        delete providerConf.apiKeys;
        if (providerConf.google) delete providerConf.google.geminiApiKey;
      }
      providerConf.baseUrl = this.config.baseUrl;
      if (pid === 'llamacpp') {
        providerConf.llamacpp = {
          mode: providerConf.llamacpp?.mode ?? 'server',
          binaryPath: providerConf.llamacpp?.binaryPath ?? '',
          args: providerConf.llamacpp?.args ?? [],
          ...providerConf.llamacpp,
          baseUrl: this.config.baseUrl,
          contextSize: this.config.contextBudget,
        };
      }
    } else if (pid === 'llamacpp' && providerConf.llamacpp) {
      providerConf.llamacpp.contextSize = this.config.contextBudget;
    }

    settings.providers[pid] = providerConf;
    settings.defaultProvider = pid;
    settings.defaultModel = this.config.model;
    settings.maxContextBudget = this.config.contextBudget;
    if (this.explicitTemperature) {
      settings.temperatureOverride = this.config.temperature;
    }
    settings.autoApprove = this.config.autoApprove;
    settings.approvalMode = this.config.autoApprove ? 'autoApproveAll' : 'destructiveReqConfirm';

    if (!settings.agentModelOverrides) settings.agentModelOverrides = {};
    if (this.config.model) {
      settings.agentModelOverrides[this.config.agent] = {
        provider: pid,
        model: this.config.model,
      };
    }

    if (!settings.agentThinkingOverrides) settings.agentThinkingOverrides = {};
    if (!this.config.enableThinking) {
      settings.agentThinkingOverrides[this.config.agent] = 0;
    }

    return settings;
  }

  /** Apply current CLI config changes (flags or /model /provider /agent) to ProviderRegistry & ModelManager. */
  applyConfigToRegistry(): void {
    const effective = this.buildEffectiveSettings();
    this.providerRegistry.updateSettings(effective);
    this.modelManager.assignModelsToAgents();
  }

  /** Abort the currently running agent request, if any. */
  abortActiveRun(): boolean {
    if (this.currentAbort && !this.currentAbort.signal.aborted) {
      this.currentAbort.abort();
      return true;
    }
    return false;
  }

  getConfig(): CLIConfig {
    return { ...this.config };
  }

  getProviderRegistry(): ProviderRegistry {
    return this.providerRegistry;
  }

  getModelManager(): ModelManager {
    return this.modelManager;
  }

  async startInteractive(): Promise<void> {
    this.printBanner();
    this.printHelp();

    emitAgentOsc(formatOsc7577(this.sessionManager.getSessionId(), this.config.agent, this.config.projectDir));
    emitAgentOsc(formatOsc7501('idle', 'ready'));

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `${COLORS.green}vibe${COLORS.reset} > `,
    });

    // Esc Esc (within 600ms while idle) recalls the previous user prompt into the
    // readline buffer for quick inline editing & resending.
    let lastEscAt = 0;
    const onKeypress = (_str: string, key?: { name?: string }) => {
      if (this.isProcessing || key?.name !== 'escape') return;
      const now = Date.now();
      if (now - lastEscAt <= 600) {
        lastEscAt = 0;
        const lastUserMsg = [...this.state.messages].reverse().find((m) => m.role === 'user');
        if (lastUserMsg && this.rl) {
          this.rl.write(null, { ctrl: true, name: 'u' });
          this.rl.write(lastUserMsg.content);
        }
      } else {
        lastEscAt = now;
      }
    };
    if (process.stdin.isTTY) {
      readline.emitKeypressEvents(process.stdin, this.rl);
      process.stdin.on('keypress', onKeypress);
    }

    this.rl.on('SIGINT', () => {
      if (this.abortActiveRun()) {
        emitAgentOsc(formatOsc7501('idle', 'aborted'));
        console.log('\n' + COLORS.yellow + 'Aborted current request.' + COLORS.reset);
        return;
      }
      this.printSessionSummary();
      this.rl?.close();
    });

    this.rl.on('line', async (input: string) => {
      const trimmed = input.trim();
      if (!trimmed) {
        this.rl?.prompt();
        return;
      }

      if (trimmed.startsWith('/')) {
        await this.handleCommand(trimmed);
        this.rl?.prompt();
        return;
      }

      if (!this.isProcessing) {
        await this.handleUserMessage(trimmed);
      }
      this.rl?.prompt();
    });

    this.rl.on('close', () => {
      process.stdin.off('keypress', onKeypress);
      emitAgentOsc(formatOsc7501('done', 'exit'));
      this.printSessionSummary();
      process.exit(0);
    });

    this.rl.prompt();
  }

  async runOneShot(prompt: string): Promise<string> {
    this.printBanner();
    emitAgentOsc(formatOsc7577(this.sessionManager.getSessionId(), this.config.agent, this.config.projectDir));
    emitAgentOsc(formatOsc7501('working', 'oneshot'));

    const onSigInt = () => {
      if (this.abortActiveRun()) {
        emitAgentOsc(formatOsc7501('idle', 'aborted'));
        console.log('\n' + COLORS.yellow + 'Aborted.' + COLORS.reset);
      } else {
        process.exit(130);
      }
    };
    process.on('SIGINT', onSigInt);

    try {
      this.addMessage('user', prompt);
      const response = await this.processMessage(prompt);

      console.log('\n' + COLORS.cyan + 'Response:' + COLORS.reset);
      console.log(response);

      emitAgentOsc(formatOsc7501('done', 'oneshot'));
      this.printSessionSummary();
      return response;
    } catch (err) {
      emitAgentOsc(formatOsc7501('error', err instanceof Error ? err.message : 'failed'));
      throw err;
    } finally {
      process.off('SIGINT', onSigInt);
    }
  }

  private respondToApproval(approvalId: string, approved: boolean): void {
    emitAgentOsc(formatOsc7501('working', approved ? 'approved' : 'denied'));
    const emitter = ipcMain as unknown as { emit?: (channel: string, ...args: unknown[]) => boolean };
    if (typeof emitter?.emit === 'function') {
      emitter.emit('orchestrator:approval_response', {}, { approvalId, approved, scope: 'once' });
    }
  }

  private promptApproval(req: ApprovalRequestData, signal: AbortSignal): void {
    if (signal.aborted) {
      this.respondToApproval(req.approvalId, false);
      return;
    }

    const argsPreview = (() => {
      try {
        const s = typeof req.args === 'string' ? req.args : JSON.stringify(req.args);
        return s && s.length > 160 ? s.slice(0, 160) + '…' : s;
      } catch {
        return '';
      }
    })();

    const reasonSuffix = req.reason ? ` (${req.reason})` : '';
    const question =
      `\n${COLORS.yellow}${COLORS.bright}Approve tool "${req.toolName}"${reasonSuffix}?${COLORS.reset}` +
      (argsPreview ? `\n${COLORS.dim}  args: ${argsPreview}${COLORS.reset}` : '') +
      `\nAllow? [y/N]: `;

    const finish = (approved: boolean) => {
      this.respondToApproval(req.approvalId, approved);
    };

    if (this.rl) {
      const onAbort = () => finish(false);
      signal.addEventListener('abort', onAbort, { once: true });
      this.rl.question(question, (answer) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) return;
        const normalized = answer.trim().toLowerCase();
        finish(normalized === 'y' || normalized === 'yes');
      });
      return;
    }

    if (!process.stdin.isTTY) {
      console.warn(COLORS.yellow + `[Approval] Non-interactive stdin — denying "${req.toolName}". Pass --auto-approve to allow.` + COLORS.reset);
      finish(false);
      return;
    }

    const tmpRl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const onAbort = () => {
      tmpRl.close();
      finish(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    tmpRl.question(question, (answer) => {
      signal.removeEventListener('abort', onAbort);
      tmpRl.close();
      if (signal.aborted) return;
      const normalized = answer.trim().toLowerCase();
      finish(normalized === 'y' || normalized === 'yes');
    });
  }

  private async handleUserMessage(input: string): Promise<void> {
    this.isProcessing = true;
    emitAgentOsc(formatOsc7501('working', this.config.agent));

    try {
      this.addMessage('user', input);

      console.log();
      this.showThinking();

      const response = await this.processMessage(input);

      this.clearLine();
      if (response) {
        console.log();
      }

      this.addMessage('assistant', response);
      emitAgentOsc(formatOsc7501('idle', 'ready'));
    } catch (err: unknown) {
      this.clearLine();
      const msg = err instanceof Error ? err.message : String(err);
      emitAgentOsc(formatOsc7501('error', msg));
      console.error(COLORS.red + 'Error: ' + msg + COLORS.reset);
    } finally {
      this.isProcessing = false;
    }
  }

  private async processMessage(prompt: string): Promise<string> {
    if ((this.explicitProvider || this.explicitBaseUrl) && !this.providerRegistry.getProvider(this.config.provider)?.isConfigured()) {
      throw new Error(`Configure ${this.config.provider} for the selected endpoint in Vibe before sending a prompt.`);
    }
    let clearedThinking = false;
    const abortController = new AbortController();
    this.currentAbort = abortController;

    const mockWindow = createMockWindow({
      onText: (delta) => {
        if (!clearedThinking) {
          this.clearLine();
          process.stdout.write(COLORS.cyan + COLORS.bright + 'Vibe:' + COLORS.reset + ' ');
          clearedThinking = true;
        }
        process.stdout.write(delta);
      },
      onToolCall: (name) => {
        this.clearLine();
        clearedThinking = false;
        emitAgentOsc(formatOsc7501('working', `tool:${name}`));
        console.log(COLORS.yellow + `⚙ Tool: ${name}` + COLORS.reset);
        this.state.toolsUsed.push(name);
      },
      onToolResult: (output, success) => {
        const color = success ? COLORS.green : COLORS.red;
        console.log(color + `  → ${success ? 'OK' : 'ERROR'}: ${output.slice(0, 200)}` + COLORS.reset);
      },
      onDone: () => {},
      onError: (error) => {
        emitAgentOsc(formatOsc7501('error', error));
        console.error(COLORS.red + `[Error: ${error}]` + COLORS.reset);
      },
      onApprovalRequest: (req) => {
        this.clearLine();
        clearedThinking = false;
        emitAgentOsc(formatOsc7501('blocked', `approval:${req.toolName}`));
        this.promptApproval(req, abortController.signal);
      },
    });

    const loop = new PiAgentLoop({
      window: mockWindow,
      toolRegistry: this.toolRegistry,
      sessionManager: this.sessionManager,
      modelManager: this.modelManager,
      providerRegistry: this.providerRegistry,
      skillRegistry: this.skillRegistry,
      templateRegistry: this.templateRegistry,
      cwd: this.config.projectDir,
      memoryStore: this.memoryStore,
    });

    try {
      await loop.run({
        requestId: `cli-${Date.now().toString(36)}`,
        agentId: this.config.agent as AgentId,
        userMessage: prompt,
        autoApprove: this.config.autoApprove,
        approvalMode: this.config.autoApprove ? 'autoApproveAll' : 'destructiveReqConfirm',
        signal: abortController.signal,
      });
    } finally {
      if (this.currentAbort === abortController) {
        this.currentAbort = null;
      }
    }

    this.state.iterationCount++;

    const sessionContext = this.sessionManager.buildSessionContext();
    const lastAssistant = [...sessionContext.messages]
      .reverse()
      .find(m => m.role === 'assistant');
    return lastAssistant?.content || '';
  }

  async handleCommand(cmd: string): Promise<void> {
    const parts = cmd.slice(1).split(' ');
    const command = parts[0].toLowerCase();
    const args = parts.slice(1);

    switch (command) {
      case 'help':
      case '?':
        this.printHelp();
        break;

      case 'exit':
      case 'quit':
      case 'q':
        this.printSessionSummary();
        process.exit(0);
        break;

      case 'clear':
      case 'cls':
        console.clear();
        this.printBanner();
        break;

      case 'config':
      case 'cfg':
        this.printConfig();
        break;

      case 'model':
        if (args[0]) {
          this.config.model = args.join(' ');
          this.applyConfigToRegistry();
          console.log(COLORS.green + 'Model set to: ' + this.config.model + COLORS.reset);
        } else {
          console.log('Current model: ' + this.config.model);
        }
        break;

      case 'provider':
        if (args[0]) {
          const nextProvider = args[0].toLowerCase() as CLIConfig['provider'];
          if (!VALID_PROVIDERS.has(nextProvider)) {
            console.log(COLORS.red + `Unknown provider "${args[0]}". Valid: ${[...VALID_PROVIDERS].join(', ')}` + COLORS.reset);
            break;
          }
          this.explicitProvider = true;
          this.config.provider = nextProvider;
          if (args[1]) {
            this.config.baseUrl = /^https?:\/\//i.test(args[1]) ? args[1] : `http://localhost:${args[1]}`;
            this.explicitBaseUrl = true;
          } else {
            const savedConf = this.baseSettings.providers?.[nextProvider];
            this.config.baseUrl =
              nextProvider === 'llamacpp'
                ? (savedConf?.llamacpp?.baseUrl || savedConf?.baseUrl || DEFAULT_PROVIDER_URLS.llamacpp || '')
                : (savedConf?.baseUrl || DEFAULT_PROVIDER_URLS[nextProvider] || '');
            this.explicitBaseUrl = false;
          }
          this.applyConfigToRegistry();
          console.log(COLORS.green + 'Provider set to: ' + this.config.provider + (this.config.baseUrl ? ' (' + this.config.baseUrl + ')' : '') + COLORS.reset);
        } else {
          console.log('Current provider: ' + this.config.provider + (this.config.baseUrl ? ' → ' + this.config.baseUrl : ''));
        }
        break;

      case 'agent':
        if (args[0]) {
          this.config.agent = args[0];
          this.applyConfigToRegistry();
          console.log(COLORS.green + 'Agent set to: ' + this.config.agent + COLORS.reset);
        } else {
          console.log('Current agent: ' + this.config.agent);
        }
        break;

      case 'status':
      case 'stats':
        this.printSessionSummary();
        break;

      case 'history':
        this.printHistory();
        break;

      case 'reset':
        this.state.messages = [];
        this.state.iterationCount = 0;
        this.state.toolsUsed = [];
        this.sessionManager = SessionManager.inMemory();
        console.log(COLORS.green + 'Session reset.' + COLORS.reset);
        break;

      default:
        console.log(COLORS.yellow + 'Unknown command: ' + command + '. Type /help for available commands.' + COLORS.reset);
    }
  }

  private printBanner(): void {
    console.log(`
${COLORS.cyan}${COLORS.bright}╔═══════════════════════════════════════════════════════════════╗
║  V I B E   C L I  —  Agentic Terminal Experience              ║
╚═══════════════════════════════════════════════════════════════╝${COLORS.reset}

${COLORS.dim}Provider: ${this.config.provider} | Model: ${this.config.model} | Agent: ${this.config.agent}${COLORS.reset}
${COLORS.dim}Project: ${this.config.projectDir}${COLORS.reset}
`);
  }

  private printHelp(): void {
    console.log(`
${COLORS.bright}Commands:${COLORS.reset}
  ${COLORS.cyan}/help${COLORS.reset}            Show this help message
  ${COLORS.cyan}/exit${COLORS.reset}            Exit the session
  ${COLORS.cyan}/clear${COLORS.reset}           Clear the screen
  ${COLORS.cyan}/config${COLORS.reset}          Show current configuration
  ${COLORS.cyan}/model <name>${COLORS.reset}     Change the model
  ${COLORS.cyan}/provider <name>${COLORS.reset}  Change provider (ollama/llamacpp/anthropic/openai/openrouter/google)
  ${COLORS.cyan}/agent <name>${COLORS.reset}     Change agent (sisyphus/atlas/etc)
  ${COLORS.cyan}/history${COLORS.reset}          Show conversation history
  ${COLORS.cyan}/stats${COLORS.reset}            Show session statistics
  ${COLORS.cyan}/reset${COLORS.reset}            Reset session

${COLORS.bright}Tips:${COLORS.reset}
  • Just type your message to chat with the agent
  • Use ${COLORS.cyan}Ctrl+C${COLORS.reset} to abort a running request
  • Press ${COLORS.cyan}Enter${COLORS.reset} on empty line to skip
`);
  }

  private printConfig(): void {
    console.log(`
${COLORS.bright}Current Configuration:${COLORS.reset}
  Provider:    ${this.config.provider}
  Base URL:    ${this.config.baseUrl || '(default)'}
  Model:       ${this.config.model}
  Agent:       ${this.config.agent}
  Context:     ${this.config.contextBudget} tokens
  Temperature: ${this.config.temperature}
  Thinking:    ${this.config.enableThinking ? 'enabled' : 'disabled'}
  AutoApprove: ${this.config.autoApprove ? 'yes' : 'no (interactive prompt)'}
  Project Dir: ${this.config.projectDir}
`);
  }

  private printSessionSummary(): void {
    const duration = Math.round((Date.now() - this.state.startedAt) / 1000);
    const minutes = Math.floor(duration / 60);
    const seconds = duration % 60;

    console.log(`
${COLORS.bright}Session Statistics:${COLORS.reset}
  Duration:     ${minutes}m ${seconds}s
  Iterations:   ${this.state.iterationCount}
  Tools Used:   ${this.state.toolsUsed.length > 0 ? this.state.toolsUsed.join(', ') : 'none'}
  Messages:     ${this.state.messages.length}
`);
  }

  private printHistory(): void {
    console.log(`\n${COLORS.bright}Conversation History:${COLORS.reset}\n`);
    for (const msg of this.state.messages) {
      const roleColor = msg.role === 'user' ? COLORS.green : COLORS.cyan;
      console.log(roleColor + `[${msg.role}]${COLORS.reset} ${msg.content.slice(0, 200)}${msg.content.length > 200 ? '...' : ''}`);
      console.log();
    }
  }

  private showThinking(): void {
    process.stdout.write(COLORS.dim + COLORS.yellow + 'Thinking...' + COLORS.reset);
  }

  private clearLine(): void {
    process.stdout.write('\r' + ' '.repeat(50) + '\r');
  }

  private addMessage(role: string, content: string): void {
    this.state.messages.push({
      role,
      content,
      timestamp: Date.now(),
    });

    while (this.state.messages.length > 100) {
      this.state.messages.shift();
    }
  }
}


export function parseCLIArgs(args: string[]): Partial<CLIConfig> {
  const config: Partial<CLIConfig> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '-p':
      case '--provider': {
        const p = args[++i]?.toLowerCase() as CLIConfig['provider'] | undefined;
        if (p && VALID_PROVIDERS.has(p)) {
          config.provider = p;
        }
        break;
      }
      case '-m':
      case '--model':
        if (args[i + 1] !== undefined) config.model = args[++i];
        break;
      case '-a':
      case '--agent':
        if (args[i + 1] !== undefined) config.agent = args[++i];
        break;
      case '-u':
      case '--url':
        if (args[i + 1] !== undefined) config.baseUrl = args[++i];
        break;
      case '-c':
      case '--context': {
        const parsed = parseInt(args[++i], 10);
        config.contextBudget = Number.isFinite(parsed) && parsed > 0 ? parsed : 32768;
        break;
      }
      case '-t':
      case '--temperature': {
        const parsed = parseFloat(args[++i]);
        config.temperature = Number.isFinite(parsed) ? parsed : 0.7;
        break;
      }
      case '--no-thinking':
        config.enableThinking = false;
        break;
      case '--auto-approve':
        config.autoApprove = true;
        break;
      case '-d':
      case '--dir':
        if (args[i + 1] !== undefined) config.projectDir = args[++i];
        break;
      case '--agentic':
        config.agenticMode = true;
        break;
    }
  }

  return config;
}

export default VibeCLIAgent;

if (require.main === module) {
  const args = process.argv.slice(2);
  const config = parseCLIArgs(args);
  const agent = new VibeCLIAgent(config);
  agent.startInteractive().catch(err => {
    console.error('CLI Agent Error:', err);
    process.exit(1);
  });
}
