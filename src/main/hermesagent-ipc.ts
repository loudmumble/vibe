/**
 * hermesagent-ipc.ts
 *
 * Electron IPC handlers that bridge the renderer to HermesAgentBridge.
 * One bridge instance per window is maintained; events are forwarded
 * to the renderer via webContents.send.
 *
 * Mirrors qwencode-ipc.ts structure — lean core subprocess bridge
 * for HermesAgent mode (Nous Research's self-improving AI agent).
 */

import { ipcMain, BrowserWindow } from 'electron';
import log from 'electron-log';
import {
  HermesAgentBridge,
  HermesAgentConfig,
  HA_READ_TOOLS,
  HA_WRITE_TOOLS,
  HA_EXEC_TOOLS,
  HA_ALL_TOOLS,
} from './hermesagent-bridge';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let bridge: HermesAgentBridge | null = null;
let mainWindow: BrowserWindow | null = null;

// ─── Config helpers ────────────────────────────────────────────────────────────

const PROVIDER_SETTINGS_PATH = path.join(os.homedir(), '.vibe', 'provider_settings.json');
const HA_SESSIONS_DIR = path.join(os.homedir(), '.vibe', 'hermes-sessions');

function readProviderConfig(): Partial<HermesAgentConfig> {
  try {
    if (fs.existsSync(PROVIDER_SETTINGS_PATH)) {
      const provSettings = JSON.parse(
        fs.readFileSync(PROVIDER_SETTINGS_PATH, 'utf-8'),
      ) as Record<string, unknown>;
      const providers = provSettings.providers as
        | Record<string, Record<string, unknown>>
        | undefined;

      const config: Partial<HermesAgentConfig> = {};
      if (provSettings.autoApprove === true) {
        config.permissionMode = 'yolo';
      }
      if (providers?.ollama) {
        config.model = (providers.ollama.model as string) ?? config.model;
      }
      if (providers?.anthropic) {
        config.model = config.model ?? (providers.anthropic.model as string) ?? undefined;
      }
      return config;
    }
  } catch (_e: unknown) {
    void _e;
  }
  return {};
}

function sendToWindow(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

export function setHermesAgentWindow(window: BrowserWindow | null): void {
  mainWindow = window;
}

const VALID_SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function isValidHermesSessionId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 128 &&
    VALID_SESSION_ID_RE.test(sessionId) &&
    sessionId !== '.' &&
    sessionId !== '..' &&
    !sessionId.includes('..')
  );
}

// ─── Bridge lifecycle ──────────────────────────────────────────────────────────

function getOrCreateBridge(): HermesAgentBridge {
  if (!bridge) {
    bridge = new HermesAgentBridge();
    const providerConfig = readProviderConfig();
    bridge.updateConfig(providerConfig);
    wireBridgeToWindow();
  }
  return bridge;
}

function wireBridgeToWindow(): void {
  if (!bridge) return;

  bridge.on('event', (event: unknown) => {
    sendToWindow('hermesagent:event', event);
  });

  bridge.on('raw', (text: string) => {
    sendToWindow('hermesagent:raw', text);
  });

  bridge.on('stderr', (text: string) => {
    sendToWindow('hermesagent:stderr', text);
  });

  bridge.on('status', (status: unknown) => {
    sendToWindow('hermesagent:status', status);
  });

  bridge.on('session-cleared', () => {
    sendToWindow('hermesagent:session-cleared');
  });

  bridge.on('error', (err: Error) => {
    log.error('HermesAgent IPC error:', err);
    sendToWindow('hermesagent:error', { message: err.message });
  });
}

// ─── Public API ────────────────────────────────────────────────────────────────

export function setupHermesAgentIPC(window: BrowserWindow): void {
  mainWindow = window;

  // ── Core operations ──────────────────────────────────────────────────────

  ipcMain.handle('hermesagent:send', (_e, message: string) => {
    try {
      const b = getOrCreateBridge();
      if (b.isRunning) {
        return { success: false, error: 'Session already running — abort first' };
      }
      b.send(message);
      return { success: true, sessionId: b.sessionId };
    } catch (err) {
      log.error('hermesagent:send', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('hermesagent:abort', () => {
    getOrCreateBridge().abort();
    return { success: true };
  });

  ipcMain.handle('hermesagent:new-session', () => {
    getOrCreateBridge().newSession();
    return { success: true };
  });

  // ── Config ───────────────────────────────────────────────────────────────

  ipcMain.handle('hermesagent:get-config', () => {
    const b = getOrCreateBridge();
    return {
      ...b.config,
      sessionId: b.sessionId,
      running: b.isRunning,
    };
  });

  ipcMain.handle('hermesagent:set-config', (_e, patch: Partial<HermesAgentConfig>) => {
    getOrCreateBridge().updateConfig(patch);
    return { success: true };
  });

  // ── Status ───────────────────────────────────────────────────────────────

  ipcMain.handle('hermesagent:status', () => {
    const b = getOrCreateBridge();
    return {
      running: b.isRunning,
      sessionId: b.sessionId,
    };
  });

  // ── Tool presets ─────────────────────────────────────────────────────────

  ipcMain.handle('hermesagent:tool-presets', () => ({
    readOnly: HA_READ_TOOLS,
    writes: HA_WRITE_TOOLS,
    exec: HA_EXEC_TOOLS,
    all: HA_ALL_TOOLS,
  }));

  // ── Session browser ────────────────────────────────────────────────────────

  ipcMain.handle('hermesagent:list-sessions', async (_e, cwd?: string) => {
    const projectDir = cwd || getOrCreateBridge().config.cwd;
    const hashed = projectDir.replace(/\//g, '-').replace(/^-/, '');
    const sessionsDir = path.join(os.homedir(), '.hermes', 'projects', hashed);

    try {
      if (!fs.existsSync(sessionsDir)) return [];
      const files = fs
        .readdirSync(sessionsDir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => {
          const sessionId = f.replace('.jsonl', '');
          const filePath = path.join(sessionsDir, f);
          const stat = fs.statSync(filePath);

          let firstMessage = '';
          let sessionName = '';
          try {
            const content = fs.readFileSync(filePath, 'utf-8');
            const lines = content.split('\n').filter((l) => l.trim());
            if (lines.length > 0) {
              const first = JSON.parse(lines[0]) as Record<string, unknown>;
              if (first.type === 'summary') {
                sessionName = (first.name as string) || '';
                firstMessage = (first.summary as string) || '';
              } else if (first.message) {
                firstMessage =
                  typeof first.message === 'string'
                    ? first.message.slice(0, 100)
                    : JSON.stringify(first.message).slice(0, 100);
              }
            }
          } catch (_parseErr: unknown) {
            /* ignore parse errors for individual session files */
          }

          return {
            id: sessionId,
            name: sessionName,
            preview: firstMessage,
            modifiedAt: stat.mtimeMs,
            sizeBytes: stat.size,
          };
        })
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .slice(0, 25);

      return files;
    } catch (err) {
      log.warn('hermesagent:list-sessions error:', err);
      return [];
    }
  });

  ipcMain.handle(
    'hermesagent:resume-session',
    (_e, payload: { sessionId: string }) => {
      const b = getOrCreateBridge();
      if (b.isRunning) return { success: false, error: 'Session already running' };
      b.abort();
      b.setSessionId(payload.sessionId);
      return { success: true, sessionId: payload.sessionId };
    },
  );

  // ── Optimized send ─────────────────────────────────────────────────────

  ipcMain.handle(
    'hermesagent:send-optimized',
    (_e, opts: { message: string; systemPrompt?: string; allowedTools?: string[]; model?: string; provider?: string }) => {
      try {
        const b = getOrCreateBridge();
        if (b.isRunning) {
          return { success: false, error: 'Session already running — abort first' };
        }
        const configPatch: Partial<HermesAgentConfig> = {};
        if (opts.systemPrompt) configPatch.appendSystemPrompt = opts.systemPrompt;
        if (opts.allowedTools && opts.allowedTools.length > 0) configPatch.allowedTools = opts.allowedTools;
        if (opts.model) configPatch.model = opts.model;
        if (opts.provider) configPatch.provider = opts.provider;
        if (Object.keys(configPatch).length > 0) b.updateConfig(configPatch);
        b.send(opts.message);
        return { success: true, sessionId: b.sessionId };
      } catch (err) {
        log.error('hermesagent:send-optimized', err);
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  // B1: Provider-aware model assignment by agent tier
  ipcMain.handle('hermesagent:set-model-tier', (_e, tier: 'opus' | 'sonnet' | 'haiku' | 'local') => {
    getOrCreateBridge().setModelFromTier(tier);
    return { success: true };
  });

  // B3: Auto-approve toggling — persist to provider_settings.json
  ipcMain.handle('hermesagent:set-auto-approve', (_e, enabled: boolean) => {
    const { saveProviderSettings, loadProviderSettings } = require('./orchestrator/settings-persistence');
    const settings = loadProviderSettings();
    settings.autoApprove = enabled;
    saveProviderSettings(settings);
    getOrCreateBridge().setAutoApprove(enabled);
    return { success: true };
  });

  // B4: GStack directive injection
  ipcMain.handle('hermesagent:set-gstack', (_e, directive: string) => {
    getOrCreateBridge().setGstackDirective(directive || '');
    return { success: true };
  });

  // B7: Session persistence — save/load/list for Vibe session manager
  ipcMain.handle('hermesagent:save-session', async (_e, payload: { sessionId: string; entries: unknown[] }) => {
    try {
      if (!isValidHermesSessionId(payload?.sessionId)) {
        return { success: false, error: 'Invalid sessionId' };
      }
      if (!fs.existsSync(HA_SESSIONS_DIR)) {
        fs.mkdirSync(HA_SESSIONS_DIR, { recursive: true, mode: 0o700 });
      }
      const rootDir = path.resolve(HA_SESSIONS_DIR);
      const filePath = path.resolve(rootDir, `${payload.sessionId}.json`);
      if (!filePath.startsWith(rootDir + path.sep)) {
        return { success: false, error: 'Invalid sessionId' };
      }
      fs.writeFileSync(filePath, JSON.stringify({
        sessionId: payload.sessionId,
        updatedAt: new Date().toISOString(),
        entries: payload.entries,
      }, null, 2), { encoding: 'utf-8', mode: 0o600 });
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('hermesagent:load-session', async (_e, sessionId: string) => {
    try {
      if (!isValidHermesSessionId(sessionId)) {
        return { success: false, error: 'Invalid sessionId' };
      }
      const rootDir = path.resolve(HA_SESSIONS_DIR);
      const filePath = path.resolve(rootDir, `${sessionId}.json`);
      if (!filePath.startsWith(rootDir + path.sep)) {
        return { success: false, error: 'Invalid sessionId' };
      }
      if (!fs.existsSync(filePath)) {
        return { success: false, error: 'Session not found' };
      }
      const raw = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(raw);
      return { success: true, entries: data.entries ?? [] };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('hermesagent:list-vibe-sessions', async () => {
    try {
      if (!fs.existsSync(HA_SESSIONS_DIR)) return [];
      return fs.readdirSync(HA_SESSIONS_DIR)
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const filePath = path.join(HA_SESSIONS_DIR, f);
          const stat = fs.statSync(filePath);
          return {
            id: f.replace('.json', ''),
            modifiedAt: stat.mtimeMs,
            sizeBytes: stat.size,
          };
        })
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .slice(0, 25);
    } catch (err) {
      log.warn('hermesagent:list-vibe-sessions error:', err);
      return [];
    }
  });
}

export function teardownHermesAgentIPC(): void {
  bridge?.abort();
  bridge = null;
  const channels = [
    'hermesagent:send',
    'hermesagent:abort',
    'hermesagent:new-session',
    'hermesagent:get-config',
    'hermesagent:set-config',
    'hermesagent:status',
    'hermesagent:tool-presets',
    'hermesagent:list-sessions',
    'hermesagent:resume-session',
    'hermesagent:send-optimized',
    'hermesagent:set-model-tier',
    'hermesagent:set-auto-approve',
    'hermesagent:set-gstack',
    'hermesagent:save-session',
    'hermesagent:load-session',
    'hermesagent:list-vibe-sessions',
  ];
  for (const ch of channels) {
    ipcMain.removeHandler(ch);
  }
}
