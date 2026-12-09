import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { BrowserWindow } from 'electron';
import type * as pty from 'node-pty';
import log from 'electron-log';
import { resolveOllamaUrl } from '../ollama-client';

// Shared active BrowserWindow reference (rebound on macOS activate when window is recreated)
let activeMainWindow: BrowserWindow | null = null;

export function setActiveWindow(win: BrowserWindow | null): void {
  activeMainWindow = win;
}

export function getActiveWindow(): BrowserWindow | null {
  if (activeMainWindow && !activeMainWindow.isDestroyed()) {
    return activeMainWindow;
  }
  return null;
}

export function sendToActiveWindow(channel: string, ...args: unknown[]): void {
  const win = getActiveWindow();
  if (win && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, ...args);
  }
}

// Map of active PTY processes
export const ptyMap = new Map<string, pty.IPty>();

// Map of active Ollama abort controllers (keyed by request ID)
export const ollamaAbortMap = new Map<string, AbortController>();

// Legacy config file path (written with mode 0o600; provider secrets are sealed in ~/.vibe/provider_settings.json)
export const CONFIG_PATH = path.join(os.homedir(), '.vibe_config.json');
export const STATS_PATH = path.join(os.homedir(), '.vibe_stats.json');
export const TMUX_CONFIG_PATH = path.join(os.homedir(), '.vibe', 'terminal-config.json');
export const TERMINAL_PREFS_PATH = path.join(os.homedir(), '.vibe', 'terminal-prefs.json');
export const TMUX_CONF_PATH = path.join(os.homedir(), '.tmux.conf');

/** Extract error message from unknown catch value */
export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function loadConfig(): Record<string, string> {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    }
  } catch (_configErr: unknown) { log.warn('Failed to load config:', _configErr); }
  return {};
}

export function saveConfig(data: Record<string, string>): void {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2), { mode: 0o600 });
}

/**
 * Resolve the Ollama base URL: explicit override → orchestrator settings →
 * legacy config → OLLAMA_HOST → default. Every source is normalised, so a bare
 * "127.0.0.1:11434" / "0.0.0.0:11434" / "ollama.lan" works the same as a full URL.
 */
export function getOllamaUrl(override?: string): string {
  return resolveOllamaUrl(override, loadConfig().ollamaUrl);
}

export function ensureVibeDir(): void {
  const vibeDir = path.join(os.homedir(), '.vibe');
  if (!fs.existsSync(vibeDir)) fs.mkdirSync(vibeDir, { recursive: true, mode: 0o700 });
}

/**
 * Build a scrubbed environment for interactive PTY shells.
 * Strips API keys, secrets, and tokens for defense-in-depth.
 */
export function buildSafePtyEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const sensitivePattern = /^(VIBE_API_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|GOOGLE_API_KEY|OLLAMA_API_KEY|.*_SECRET$|.*_TOKEN$)/i;
  for (const key of Object.keys(env)) {
    if (sensitivePattern.test(key)) delete env[key];
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}
