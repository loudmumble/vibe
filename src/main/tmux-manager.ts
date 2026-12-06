/**
 * tmux-manager.ts
 *
 * TMUX-based subprocess management for isolated subagent execution.
 *
 * Provides: create session, send keys, capture output, list sessions, kill session.
 * Falls back to direct spawn() when TMUX is not installed.
 *
 * Part C1: TMUX Subprocess Manager (Phase 1 of TMUX subagent integration)
 */

import { execFileSync } from 'child_process';
import log from 'electron-log';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface TMSessionConfig {
  /** Session name — becomes tmux session name (sanitized) */
  name: string;
  /** Working directory */
  cwd: string;
  /** Environment variables */
  env?: Record<string, string>;
  /** Max lifetime in ms (auto-kill after timeout) */
  timeoutMs?: number;
}

export interface TMSessionInfo {
  name: string;
  createdAt: number;
  attached: boolean;
  windows: number;
}

export interface TMCaptureResult {
  lines: string[];
  lastCaptureTime: number;
}

// ─── Constants ─────────────────────────────────────────────────────────────────

const TMUX_SOCKET = 'vibe-subagent';
const DEFAULT_TIMEOUT_MS = 600_000; // 10 minutes
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ─── Helpers ───────────────────────────────────────────────────────────────────

let _tmuxAvailable: boolean | null = null;

function isTmuxAvailable(): boolean {
  if (_tmuxAvailable !== null) return _tmuxAvailable;
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    _tmuxAvailable = true;
  } catch {
    log.warn('[TMUX Manager] tmux not found — falling back to direct spawn');
    _tmuxAvailable = false;
  }
  return _tmuxAvailable;
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32);
}

function tmux(args: string[]): string {
  return execFileSync('tmux', ['-L', TMUX_SOCKET, ...args], {
    encoding: 'utf-8',
    timeout: 5000,
  }).trim();
}

// ─── TMUX Manager ──────────────────────────────────────────────────────────────

export class TMuxManager {
  private sessions: Map<string, { config: TMSessionConfig; createdAt: number }> = new Map();
  private timeouts: Map<string, NodeJS.Timeout> = new Map();
  private lastBufferSizes: Map<string, number> = new Map();
  private _available: boolean;

  constructor() {
    this._available = isTmuxAvailable();
    if (this._available) {
      try {
        tmux(['start-server']);
      } catch {
        // Server may already be running
      }
    }
  }

  get isAvailable(): boolean {
    return this._available;
  }

  // ─── Session lifecycle ───────────────────────────────────────────────────────

  /**
   * Create a new named TMUX session in detached mode.
   * Returns the sanitized session name used with tmux.
   */
  createSession(config: TMSessionConfig): string {
    const name = sanitizeName(config.name);

    if (!this._available) {
      log.info('[TMUX Manager] Creating virtual session (no tmux):', name);
      this.sessions.set(name, { config, createdAt: Date.now() });
      if (config.timeoutMs ?? DEFAULT_TIMEOUT_MS > 0) {
        this.setTimeout(name, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      }
      return name;
    }

    // Kill existing session with same name
    try { tmux(['kill-session', '-t', name]); } catch { /* ok */ }

    const envEntries = config.env
      ? Object.entries(config.env).filter(
          ([k, v]) => VALID_ENV_KEY_RE.test(k) && typeof v === 'string',
        )
      : [];

    // Pass environment variables directly via `tmux new-session -e KEY=VALUE`
    // using execFileSync (no host shell, no session shell evaluation, and no
    // `send-keys` echo of secrets into pane scrollback).
    const newSessionArgs = ['new-session', '-d', '-s', name, '-c', config.cwd];
    for (const [k, v] of envEntries) {
      newSessionArgs.push('-e', `${k}=${v}`);
    }
    tmux(newSessionArgs);

    this.sessions.set(name, { config, createdAt: Date.now() });
    this.lastBufferSizes.set(name, 0);

    if (config.timeoutMs ?? DEFAULT_TIMEOUT_MS > 0) {
      this.setTimeout(name, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    }

    log.info('[TMUX Manager] Created session:', name);
    return name;
  }

  /**
   * Send a command (keys) to a TMUX session window.
   */
  sendKeys(sessionName: string, keys: string): void {
    if (!this._available) return;
    try {
      tmux(['send-keys', '-t', sessionName, '-l', keys]);
      tmux(['send-keys', '-t', sessionName, 'Enter']);
    } catch (err) {
      log.error('[TMUX Manager] sendKeys failed:', sessionName, err);
    }
  }

  /**
   * Capture visible pane content from a session.
   * Returns only new lines since last capture.
   */
  captureOutput(sessionName: string): TMCaptureResult {
    if (!this._available) {
      return { lines: [], lastCaptureTime: Date.now() };
    }

    try {
      const raw = tmux(['capture-pane', '-t', sessionName, '-p', '-S', '-']);
      const lines = raw.split('\n');
      const prevSize = this.lastBufferSizes.get(sessionName) ?? 0;
      const currentSize = lines.length;

      this.lastBufferSizes.set(sessionName, currentSize);

      if (currentSize <= prevSize) {
        return { lines: [], lastCaptureTime: Date.now() };
      }

      const newLines = lines.slice(prevSize);
      return { lines: newLines, lastCaptureTime: Date.now() };
    } catch {
      return { lines: [], lastCaptureTime: Date.now() };
    }
  }

  /**
   * Capture ALL visible pane content (not diff-based).
   */
  captureAll(sessionName: string): string[] {
    if (!this._available) return [];
    try {
      const raw = tmux(['capture-pane', '-t', sessionName, '-p', '-S', '-']);
      return raw.split('\n');
    } catch {
      return [];
    }
  }

  /**
   * Kill a session and clean up resources.
   */
  killSession(sessionName: string): void {
    if (this._available) {
      try { tmux(['kill-session', '-t', sessionName]); } catch { /* already dead */ }
    }

    this.sessions.delete(sessionName);
    this.lastBufferSizes.delete(sessionName);

    const timeout = this.timeouts.get(sessionName);
    if (timeout) {
      clearTimeout(timeout);
      this.timeouts.delete(sessionName);
    }

    log.info('[TMUX Manager] Killed session:', sessionName);
  }

  /**
   * List all active TMUX sessions owned by this manager.
   */
  listSessions(): TMSessionInfo[] {
    if (!this._available) {
      return Array.from(this.sessions.entries()).map(([name, { createdAt }]) => ({
        name,
        createdAt,
        attached: false,
        windows: 1,
      }));
    }

    try {
      const raw = tmux(['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_attached}|#{session_windows}']);
      return raw.split('\n')
        .filter(line => line.trim())
        .map(line => {
          const [name, created, attached, windows] = line.split('|');
          return {
            name,
            createdAt: parseInt(created, 10) * 1000 || Date.now(),
            attached: attached === '1',
            windows: parseInt(windows, 10) || 1,
          };
        })
        .filter(s => this.sessions.has(s.name));
    } catch {
      return [];
    }
  }

  /**
   * Kill all sessions and stop the TMUX server.
   */
  killAll(): void {
    for (const name of this.sessions.keys()) {
      this.killSession(name);
    }
    if (this._available) {
      try { tmux(['kill-server']); } catch { /* ok */ }
    }
  }

  // ─── Internal ─────────────────────────────────────────────────────────────────

  private setTimeout(name: string, timeoutMs: number): void {
    const existing = this.timeouts.get(name);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      log.warn('[TMUX Manager] Session timeout:', name);
      this.killSession(name);
    }, timeoutMs);

    this.timeouts.set(name, timer);
  }
}

// Singleton
let _instance: TMuxManager | null = null;

export function getTMuxManager(): TMuxManager {
  if (!_instance) {
    _instance = new TMuxManager();
  }
  return _instance;
}

export function teardownTMuxManager(): void {
  _instance?.killAll();
  _instance = null;
}
