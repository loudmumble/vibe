#!/usr/bin/env node

import { spawnSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';

function printUsage(): void {
  console.log(`Usage: vibe [command] [options]

Commands:
  cli                Start interactive Vibe CLI agent (default)
  tui                Launch VibeMux TUI (if built) or fallback to interactive CLI
  -h, --help         Show this help message
  -v, --version      Show Vibe version

Options:
  -p, --provider <name>   Provider (ollama, llamacpp, anthropic, openai, openrouter)
  -m, --model <name>      Model name
  -a, --agent <id>        Agent ID (sisyphus, atlas, build, plan, ...)
  -u, --url <url>         Provider base URL
  -c, --context <tokens>  Context budget in tokens
  -t, --temperature <n>   Sampling temperature
  -d, --dir <path>        Working directory
  --no-thinking           Disable thinking tokens
  --auto-approve          Auto-approve tool calls
  --prompt <text>         Run a single one-shot prompt and exit
`);
}

function getVersion(): string {
  try {
    const pkgPath = path.resolve(__dirname, '../../package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      return pkg.version || '1.1.2';
    }
  } catch {
    // ignore
  }
  return '1.1.2';
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('-h') || rawArgs.includes('--help')) {
    printUsage();
    return;
  }
  if (rawArgs.includes('-v') || rawArgs.includes('--version')) {
    console.log(`vibe v${getVersion()}`);
    return;
  }

  let subcommand = 'cli';
  let args = rawArgs;
  if (rawArgs[0] === 'cli' || rawArgs[0] === 'tui') {
    subcommand = rawArgs[0];
    args = rawArgs.slice(1);
  }

  if (subcommand === 'tui') {
    const muxBinary = path.resolve(__dirname, '../../src/mux/target/release/vibe-mux');
    if (fs.existsSync(muxBinary)) {
      const res = spawnSync(muxBinary, args, { stdio: 'inherit' });
      process.exit(res.status ?? 0);
    }
    console.warn('vibe-mux binary not built; falling back to interactive CLI mode.');
  }

  // Extract optional one-shot --prompt
  let oneShotPrompt: string | null = null;
  const filteredArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prompt' && args[i + 1] !== undefined) {
      oneShotPrompt = args[++i];
    } else {
      filteredArgs.push(args[i]);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { VibeCLIAgent, parseCLIArgs } = require('./vibe-cli') as typeof import('./vibe-cli');
  const config = parseCLIArgs(filteredArgs);
  const agent = new VibeCLIAgent(config);
  if (oneShotPrompt) {
    await agent.runOneShot(oneShotPrompt);
  } else {
    await agent.startInteractive();
  }
}

main().catch((err) => {
  console.error('Vibe CLI Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
