#!/usr/bin/env node

import * as readline from 'readline';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { execSync } from 'child_process';
import { EventEmitter } from 'events';

import type { BrowserWindow } from 'electron';
import type { OrchestratorStreamEvent, AgentId } from '../main/orchestrator/types';
import { ToolRegistry } from '../main/orchestrator/tool-registry';
import { SessionManager } from '../main/orchestrator/session-manager';
import { ModelManager } from '../main/orchestrator/model-manager';
import { ProviderRegistry } from '../main/orchestrator/providers/registry';
import { SkillRegistry } from '../main/orchestrator/skills';
import { PromptTemplateRegistry } from '../main/orchestrator/prompt-templates';
import { PiAgentLoop } from '../main/orchestrator/pi/pi-agent-loop';
import { MemoryStore } from '../main/orchestrator/memory-store';


export interface CLIConfig {
  provider: 'ollama' | 'llamacpp' | 'anthropic' | 'openai' | 'openrouter';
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

export interface CLISessionState {
  messages: Array<{ role: string; content: string; timestamp: number }>;
  iterationCount: number;
  toolsUsed: string[];
  totalTokens: number;
  startedAt: number;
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
}): BrowserWindow {
  let printedLen = 0;
  return {
    isDestroyed: () => false,
    webContents: {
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
  private state: CLISessionState;
  private rl: readline.Interface | null = null;
  private isProcessing = false;

  private toolRegistry: ToolRegistry;
  private sessionManager: SessionManager;
  private modelManager: ModelManager;
  private providerRegistry: ProviderRegistry;
  private skillRegistry: SkillRegistry;
  private templateRegistry: PromptTemplateRegistry;
  private memoryStore: MemoryStore;

  constructor(config: Partial<CLIConfig> = {}) {
    super();
    this.config = {
      provider: config.provider ?? 'ollama',
      model: config.model ?? 'qwen3-coder',
      agent: config.agent ?? 'sisyphus',
      baseUrl: config.baseUrl ?? 'http://localhost:11434',
      contextBudget: config.contextBudget ?? 32768,
      temperature: config.temperature ?? 0.7,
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
    this.providerRegistry = new ProviderRegistry();
    this.modelManager = new ModelManager(this.providerRegistry);
    this.modelManager.assignModelsToAgents();
    this.skillRegistry = new SkillRegistry();
    this.templateRegistry = new PromptTemplateRegistry();
    this.memoryStore = new MemoryStore(cwd);
  }

  async startInteractive(): Promise<void> {
    this.printBanner();
    this.printHelp();

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `${COLORS.green}vibe${COLORS.reset} > `,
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
      this.printSessionSummary();
      process.exit(0);
    });

    this.rl.prompt();
  }

  async runOneShot(prompt: string): Promise<string> {
    this.printBanner();

    this.addMessage('user', prompt);
    const response = await this.processMessage(prompt);

    console.log('\n' + COLORS.cyan + 'Response:' + COLORS.reset);
    console.log(response);

    this.printSessionSummary();
    return response;
  }

  private async handleUserMessage(input: string): Promise<void> {
    this.isProcessing = true;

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
    } catch (err: unknown) {
      this.clearLine();
      console.error(COLORS.red + 'Error: ' + (err instanceof Error ? err.message : String(err)) + COLORS.reset);
    } finally {
      this.isProcessing = false;
    }
  }

  private async processMessage(prompt: string): Promise<string> {
    let clearedThinking = false;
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
        console.log(COLORS.yellow + `⚙ Tool: ${name}` + COLORS.reset);
        this.state.toolsUsed.push(name);
      },
      onToolResult: (output, success) => {
        const color = success ? COLORS.green : COLORS.red;
        console.log(color + `  → ${success ? 'OK' : 'ERROR'}: ${output.slice(0, 200)}` + COLORS.reset);
      },
      onDone: () => {},
      onError: (error) => console.error(COLORS.red + `[Error: ${error}]` + COLORS.reset),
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

    await loop.run({
      requestId: `cli-${Date.now().toString(36)}`,
      agentId: this.config.agent as AgentId,
      userMessage: prompt,
      autoApprove: this.config.autoApprove,
    });

    this.state.iterationCount++;

    const sessionContext = this.sessionManager.buildSessionContext();
    const lastAssistant = [...sessionContext.messages]
      .reverse()
      .find(m => m.role === 'assistant');
    return lastAssistant?.content || '';
  }

  private async handleCommand(cmd: string): Promise<void> {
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
          console.log(COLORS.green + 'Model set to: ' + this.config.model + COLORS.reset);
        } else {
          console.log('Current model: ' + this.config.model);
        }
        break;

      case 'provider':
        if (args[0]) {
          this.config.provider = args[0] as CLIConfig['provider'];
          const knownProviders: Record<string, string> = {
            'ollama': 'http://localhost:11434',
            'llamacpp': 'http://localhost:11435',
          };
          this.config.baseUrl = knownProviders[args[0]] ?? `http://localhost:${args[1] ?? '11434'}`;
          console.log(COLORS.green + 'Provider set to: ' + this.config.provider + ' (' + this.config.baseUrl + ')' + COLORS.reset);
        } else {
          console.log('Current provider: ' + this.config.provider + ' → ' + this.config.baseUrl);
        }
        break;

      case 'agent':
        if (args[0]) {
          this.config.agent = args[0];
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
  ${COLORS.cyan}/provider <name>${COLORS.reset}  Change provider (ollama/llamacpp)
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
  Base URL:    ${this.config.baseUrl}
  Model:       ${this.config.model}
  Agent:       ${this.config.agent}
  Context:     ${this.config.contextBudget} tokens
  Temperature: ${this.config.temperature}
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

  private printAssistantMessage(content: string): void {
    console.log(COLORS.cyan + COLORS.bright + 'Vibe:' + COLORS.reset + ' ' + content);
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
      case '--provider':
        config.provider = args[++i] as CLIConfig['provider'];
        break;
      case '-m':
      case '--model':
        config.model = args[++i];
        break;
      case '-a':
      case '--agent':
        config.agent = args[++i];
        break;
      case '-u':
      case '--url':
        config.baseUrl = args[++i];
        break;
      case '-c':
      case '--context':
        config.contextBudget = parseInt(args[++i]) ?? 32768;
        break;
      case '-t':
      case '--temperature':
        config.temperature = parseFloat(args[++i]) ?? 0.7;
        break;
      case '--no-thinking':
        config.enableThinking = false;
        break;
      case '--auto-approve':
        config.autoApprove = true;
        break;
      case '-d':
      case '--dir':
        config.projectDir = args[++i];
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
