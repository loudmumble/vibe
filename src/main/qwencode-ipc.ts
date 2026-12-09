/**
 * qwencode-ipc.ts
 *
 * Electron IPC handlers that bridge the renderer to QwenCodeBridge.
 * One bridge instance per window is maintained; events are forwarded
 * to the renderer via webContents.send.
 *
 * Mirrors claudecode-ipc.ts structure but stripped of optimizer/CPEV/gstack
 * handlers — this is the lean core subprocess bridge for QwenCode mode.
 */

import { ipcMain, BrowserWindow } from 'electron';
import log from 'electron-log';
import { listCliSessions, qwenProjectDirs } from './cli-sessions';
import { readQwenCodeConfig } from './qwencode-settings';
import { probeCli } from './cli-bridge';
import {
  QwenCodeBridge,
  QwenCodeConfig,
  QC_READ_TOOLS,
  QC_WRITE_TOOLS,
  QC_EXEC_TOOLS,
  QC_ALL_TOOLS,
} from './qwencode-bridge';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let bridge: QwenCodeBridge | null = null;
let mainWindow: BrowserWindow | null = null;

// ─── Config helpers ────────────────────────────────────────────────────────────

function sendToWindow(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

export function setQwenCodeWindow(window: BrowserWindow | null): void {
  mainWindow = window;
}

// ─── Bridge lifecycle ──────────────────────────────────────────────────────────

function getOrCreateBridge(): QwenCodeBridge {
  if (!bridge) {
    bridge = new QwenCodeBridge();
    const providerConfig = readQwenCodeConfig();
    if (providerConfig.model || providerConfig.ollamaUrl) {
      bridge.updateConfig(providerConfig);
    }
    // With no local model saved in Vibe, qwen answers from its own account or key.
    wireBridgeToWindow();
  }
  return bridge;
}

function wireBridgeToWindow(): void {
  if (!bridge) return;

  bridge.on('event', (event: unknown) => {
    sendToWindow('qwencode:event', event);
  });

  bridge.on('raw', (text: string) => {
    sendToWindow('qwencode:raw', text);
  });

  bridge.on('stderr', (text: string) => {
    sendToWindow('qwencode:stderr', text);
  });

  bridge.on('status', (status: unknown) => {
    sendToWindow('qwencode:status', status);
  });

  bridge.on('session-cleared', () => {
    sendToWindow('qwencode:session-cleared');
  });

  bridge.on('error', (err: Error) => {
    log.error('QwenCode IPC error:', err);
    sendToWindow('qwencode:error', { message: err.message });
  });
}

// ─── Public API ────────────────────────────────────────────────────────────────

export function setupQwenCodeIPC(window: BrowserWindow): void {
  mainWindow = window;

  // ── Core operations ──────────────────────────────────────────────────────

  ipcMain.handle('qwencode:send', (_e, message: string) => {
    try {
      const b = getOrCreateBridge();
      if (b.isRunning) {
        return { success: false, error: 'Session already running — abort first' };
      }
      b.send(message);
      return { success: true, sessionId: b.sessionId };
    } catch (err) {
      log.error('qwencode:send', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('qwencode:abort', () => {
    getOrCreateBridge().abort();
    return { success: true };
  });

  ipcMain.handle('qwencode:new-session', () => {
    getOrCreateBridge().newSession();
    return { success: true };
  });

  // ── Config ───────────────────────────────────────────────────────────────

  ipcMain.handle('qwencode:get-config', () => {
    const b = getOrCreateBridge();
    return {
      ...b.config,
      sessionId: b.sessionId,
      running: b.isRunning,
    };
  });

  ipcMain.handle('qwencode:set-config', (_e, patch: Partial<QwenCodeConfig>) => {
    getOrCreateBridge().updateConfig(patch);
    return { success: true };
  });

  // ── Status ───────────────────────────────────────────────────────────────

  ipcMain.handle('qwencode:status', async () => {
    const b = getOrCreateBridge();
    // Whether `qwen` is there at all is the first thing the panel needs to say.
    const probe = await probeCli(b.binary).catch(() => null);
    return {
      running: b.isRunning,
      sessionId: b.sessionId,
      installed: probe?.installed ?? false,
      version: probe?.version ?? null,
    };
  });

  // ── Tool presets ─────────────────────────────────────────────────────────

  ipcMain.handle('qwencode:tool-presets', () => ({
    readOnly: QC_READ_TOOLS,
    writes: QC_WRITE_TOOLS,
    exec: QC_EXEC_TOOLS,
    all: QC_ALL_TOOLS,
  }));

  // ── Session browser ────────────────────────────────────────────────────────

  ipcMain.handle('qwencode:list-sessions', async (_e, cwd?: string) => {
    try {
      return listCliSessions(qwenProjectDirs(cwd || getOrCreateBridge().config.cwd));
    } catch (err) {
      log.warn('qwencode:list-sessions error:', err);
      return [];
    }
  });

  ipcMain.handle(
    'qwencode:resume-session',
    (_e, payload: { sessionId: string; fork?: boolean }) => {
      const b = getOrCreateBridge();
      if (b.isRunning) return { success: false, error: 'Session already running' };
      b.abort();
      b.setSessionId(payload.sessionId);
      // QwenCode handles fork via CLI flag, not config
      return { success: true, sessionId: payload.sessionId };
    },
  );

  // ── QWEN.md management ─────────────────────────────────────────────────

  ipcMain.handle('qwencode:read-project-md', async (_e, cwd?: string) => {
    const projectDir = cwd || getOrCreateBridge().config.cwd;
    const locations = [
      path.join(projectDir, 'QWEN.md'),
      path.join(os.homedir(), '.qwen', 'QWEN.md'),
    ];

    const results: Array<{ path: string; content: string; exists: boolean; charCount: number }> = [];
    for (const loc of locations) {
      try {
        if (fs.existsSync(loc)) {
          const content = fs.readFileSync(loc, 'utf-8');
          results.push({ path: loc, content, exists: true, charCount: content.length });
        } else {
          results.push({ path: loc, content: '', exists: false, charCount: 0 });
        }
      } catch (_err: unknown) { /* skip unreadable files */ }
    }
    return results;
  });

  ipcMain.handle('qwencode:write-project-md', async (_e, payload: { path: string; content: string }) => {
    try {
      const dir = path.dirname(payload.path);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(payload.path, payload.content, 'utf-8');
      return { success: true, charCount: payload.content.length };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Hooks configuration ────────────────────────────────────────────────
  const QWEN_SETTINGS_PATH = path.join(os.homedir(), '.qwen', 'settings.json');

  ipcMain.handle('qwencode:read-hooks-config', async () => {
    try {
      if (!fs.existsSync(QWEN_SETTINGS_PATH)) return { hooks: {} };
      const settings = JSON.parse(fs.readFileSync(QWEN_SETTINGS_PATH, 'utf-8'));
      return { hooks: settings.hooks ?? {} };
    } catch (err) {
      log.warn('qwencode:read-hooks-config error:', err);
      return { hooks: {} };
    }
  });

  ipcMain.handle('qwencode:write-hooks-config', async (_e, hooks: Record<string, unknown>) => {
    try {
      let settings: Record<string, unknown> = {};
      const dir = path.dirname(QWEN_SETTINGS_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(QWEN_SETTINGS_PATH)) {
        settings = JSON.parse(fs.readFileSync(QWEN_SETTINGS_PATH, 'utf-8'));
      }
      settings.hooks = hooks;
      fs.writeFileSync(QWEN_SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Optimized send ─────────────────────────────────────────────────────

  ipcMain.handle(
    'qwencode:send-optimized',
    (_e, opts: { message: string; systemPrompt?: string; allowedTools?: string[]; model?: string }) => {
      try {
        const b = getOrCreateBridge();
        if (b.isRunning) {
          return { success: false, error: 'Session already running — abort first' };
        }
        const configPatch: Partial<QwenCodeConfig> = {};
        if (opts.systemPrompt) configPatch.systemPrompt = opts.systemPrompt;
        if (opts.allowedTools && opts.allowedTools.length > 0) configPatch.allowedTools = opts.allowedTools;
        if (opts.model) configPatch.model = opts.model;
        if (Object.keys(configPatch).length > 0) b.updateConfig(configPatch);
        b.send(opts.message);
        return { success: true, sessionId: b.sessionId };
      } catch (err) {
        log.error('qwencode:send-optimized', err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}

export function teardownQwenCodeIPC(): void {
  bridge?.abort();
  bridge = null;
  const channels = [
    'qwencode:send',
    'qwencode:abort',
    'qwencode:new-session',
    'qwencode:get-config',
    'qwencode:set-config',
    'qwencode:status',
    'qwencode:tool-presets',
    'qwencode:list-sessions',
    'qwencode:resume-session',
    'qwencode:read-project-md',
    'qwencode:write-project-md',
    'qwencode:read-hooks-config',
    'qwencode:write-hooks-config',
    'qwencode:send-optimized',
  ];
  for (const ch of channels) {
    ipcMain.removeHandler(ch);
  }
}
