/**
 * claudecode-ipc.ts
 *
 * Electron IPC handlers that bridge the renderer to ClaudeCodeBridge.
 * One bridge instance per window is maintained; events are forwarded
 * to the renderer via webContents.send.
 */

import { ipcMain, BrowserWindow } from 'electron';
import {
  ClaudeCodeBridge,
  ClaudeCodeConfig,
  claudeAuthStatus,
  READ_ONLY_TOOLS,
  WRITE_TOOLS,
  EXEC_TOOLS,
  ALL_TOOLS,
} from './claudecode-bridge';
import log from 'electron-log';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  gstackTransform,
  classifyCpev,
  verifyCpev,
  writeSystemPromptFile,
  deleteSystemPromptFile,
  parseVibeMarkers,
  buildRalphRetryMessage,
  buildPlanHint,
  CpevClassifyResult,
} from './claudecode-optimizer';
import { openSecret } from './orchestrator/settings-persistence';
import { listCliSessions, claudeProjectDir } from './cli-sessions';

let bridge: ClaudeCodeBridge | null = null;
let mainWindow: BrowserWindow | null = null;

// ─── Config helpers ────────────────────────────────────────────────────────────

const CONFIG_PATH = path.join(os.homedir(), '.vibe_config.json');
const PROVIDER_SETTINGS_PATH = path.join(os.homedir(), '.vibe', 'provider_settings.json');

function readApiKey(): string {
  // Primary: orchestrator provider settings (~/.vibe/provider_settings.json)
  try {
    if (fs.existsSync(PROVIDER_SETTINGS_PATH)) {
      const provSettings = JSON.parse(fs.readFileSync(PROVIDER_SETTINGS_PATH, 'utf-8')) as Record<string, unknown>;
      const providers = provSettings.providers as Record<string, Record<string, unknown>> | undefined;
      if (providers?.anthropic?.apiKey) {
        return openSecret(providers.anthropic.apiKey as string);
      }
    }
  } catch (_e: unknown) { void _e; }
  // Fallback: legacy config (~/.vibe_config.json)
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')) as Record<string, string>;
      return cfg.anthropicApiKey ?? '';
    }
  } catch (_e: unknown) { void _e; }
  return '';
}

function sendToWindow(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

export function setClaudeCodeWindow(window: BrowserWindow | null): void {
  mainWindow = window;
}

function getOrCreateBridge(): ClaudeCodeBridge {
  if (!bridge) {
    bridge = new ClaudeCodeBridge();
    wireBridgeToWindow();
  }
  return bridge;
}

function wireBridgeToWindow(): void {
  if (!bridge) return;

  bridge.on('event', (event: unknown) => {
    sendToWindow('claudecode:event', event);
  });

  bridge.on('raw', (text: string) => {
    sendToWindow('claudecode:raw', text);
  });

  bridge.on('stderr', (text: string) => {
    sendToWindow('claudecode:stderr', text);
  });

  bridge.on('status', (status: unknown) => {
    sendToWindow('claudecode:status', status);
  });

  bridge.on('session-cleared', () => {
    sendToWindow('claudecode:session-cleared');
  });

  bridge.on('error', (err: Error) => {
    log.error('ClaudeCode IPC error:', err);
    sendToWindow('claudecode:error', { message: err.message });
  });
}

export function setupClaudeCodeIPC(window: BrowserWindow): void {
  mainWindow = window;

  // ── Core operations ──────────────────────────────────────────────────────

  ipcMain.handle('claudecode:send', (_e, message: string) => {
    try {
      const b = getOrCreateBridge();
      if (b.isRunning) {
        return { success: false, error: 'Session already running — abort first' };
      }
      b.send(message);
      return { success: true, sessionId: b.sessionId };
    } catch (err) {
      log.error('claudecode:send', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('claudecode:abort', () => {
    getOrCreateBridge().abort();
    return { success: true };
  });

  ipcMain.handle('claudecode:new-session', () => {
    getOrCreateBridge().newSession();
    return { success: true };
  });

  // ── Config ───────────────────────────────────────────────────────────────

  ipcMain.handle('claudecode:get-config', () => {
    const b = getOrCreateBridge();
    return {
      ...b.config,
      sessionId: b.sessionId,
      running: b.isRunning,
    };
  });

  ipcMain.handle('claudecode:set-config', (_e, patch: Partial<ClaudeCodeConfig>) => {
    getOrCreateBridge().updateConfig(patch);
    return { success: true };
  });

  // ── Status ───────────────────────────────────────────────────────────────

  ipcMain.handle('claudecode:status', () => {
    const b = getOrCreateBridge();
    return {
      running: b.isRunning,
      sessionId: b.sessionId,
    };
  });

  // Whether the CLI is installed and what it will use to answer: a Claude account
  // (subscription) or an API key from the environment. Starts nothing that costs.
  ipcMain.handle('claudecode:auth-status', async () => {
    try {
      return await claudeAuthStatus(getOrCreateBridge().config);
    } catch (err) {
      return { installed: false, version: null, loggedIn: false, method: 'none', apiKeySource: null, summary: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Tool presets ─────────────────────────────────────────────────────────

  ipcMain.handle('claudecode:tool-presets', () => ({
    readOnly: READ_ONLY_TOOLS,
    writes:   WRITE_TOOLS,
    exec:     EXEC_TOOLS,
    all:      ALL_TOOLS,
  }));

  // ── Session browser ────────────────────────────────────────────────────────
  ipcMain.handle('claudecode:list-sessions', async (_e, cwd?: string) => {
    try {
      return listCliSessions([claudeProjectDir(cwd || getOrCreateBridge().config.cwd)]);
    } catch (err) {
      log.warn('claudecode:list-sessions error:', err);
      return [];
    }
  });

  ipcMain.handle('claudecode:resume-session', (_e, payload: { sessionId: string; fork?: boolean }) => {
    const b = getOrCreateBridge();
    if (b.isRunning) return { success: false, error: 'Session already running' };
    b.abort();
    b.setSessionId(payload.sessionId);
    b.updateConfig({ forkOnResume: payload.fork ?? false });
    return { success: true, sessionId: payload.sessionId };
  });

  // ── Optimized send (modes: passive / hybrid-deep / orchestrated) ───────────

  interface SendOptPayload {
    message: string;
    mode: string;
    gstackEnabled: boolean;
    cpevEnabled: boolean;
    cpevClassifyModel: string;
    cpevVerifyModel: string;
    allowedTools: string[];
    isResume: boolean;
  }

  ipcMain.handle('claudecode:send-optimized', async (_e, payload: SendOptPayload) => {
    const b = getOrCreateBridge();
    if (b.isRunning) {
      return { success: false, error: 'Session already running — abort first' };
    }

    const {
      message, mode, gstackEnabled, cpevEnabled,
      cpevClassifyModel, cpevVerifyModel, allowedTools, isResume,
    } = payload;

    const apiKey = readApiKey();

    // 1. gstack transform
    let augmented = gstackEnabled ? gstackTransform(message, '', allowedTools) : message;

    // 2. CPEV classify
    let classify: CpevClassifyResult | null = null;
    if (cpevEnabled && mode !== 'vanilla') {
      classify = await classifyCpev(message, cpevClassifyModel, apiKey);
      if (classify) {
        const planHint = buildPlanHint(classify);
        if (isResume) {
          augmented = `${planHint}\n\n${augmented}`;
        }
        if (classify.model && classify.model !== b.config.model) {
          b.updateConfig({ model: classify.model });
        }
      }
    }

    // 3. System prompt temp file (only for fresh sessions, not resumes)
    let tmpPath: string | null = null;
    if (!isResume && mode !== 'vanilla') {
      const planHint = classify ? `\n\n${buildPlanHint(classify)}` : '';
      tmpPath = writeSystemPromptFile(mode, planHint);
      if (tmpPath) {
        b.updateConfig({ extraArgs: [...(b.config.extraArgs ?? []), '--system-prompt-file', tmpPath] });
      }
    }

    const cleanupTempPrompt = () => {
      if (!tmpPath) return;
      const toRemove = tmpPath;
      tmpPath = null;
      deleteSystemPromptFile(toRemove);
      const args = b.config.extraArgs ?? [];
      b.updateConfig({
        extraArgs: args.filter((a, i) => {
          if (a === '--system-prompt-file' && args[i + 1] === toRemove) return false;
          if (a === toRemove && i > 0 && args[i - 1] === '--system-prompt-file') return false;
          return true;
        }),
      });
    };

    // 4. Wire result listener for verify + marker parsing
    const onResult = async (event: unknown) => {
      const ev = event as { type?: string; result?: string };
      if (ev.type !== 'result') return;

      b.off('event', onResult);
      b.off('status', onStopped);
      cleanupTempPrompt();

      const resultText = ev.result ?? '';

      const { markers } = parseVibeMarkers(resultText);
      if (markers.length > 0) {
        sendToWindow('claudecode:opt-chips', markers);
      }

      if (cpevEnabled && classify?.successCriteria) {
        try {
          const verified = await verifyCpev(classify.successCriteria, resultText, cpevVerifyModel, apiKey);
          sendToWindow('claudecode:opt-verify-result', {
            pass: verified.pass,
            reason: verified.reason,
            successCriteria: classify.successCriteria,
          });
        } catch (verifyErr) {
          log.warn('claudecode:send-optimized verifyCpev error:', verifyErr);
        }
      }
    };

    // Safety net: if bridge process exits without emitting a 'result' event
    // (crash, abort, or signal kill), clean up the listeners, temp file, and extraArgs.
    const onStopped = (status: unknown) => {
      const s = status as { running?: boolean };
      if (s.running === false) {
        b.off('event', onResult);
        b.off('status', onStopped);
        cleanupTempPrompt();
      }
    };

    b.on('event', onResult);
    b.on('status', onStopped);

    try {
      b.send(augmented);
      return { success: true, sessionId: b.sessionId };
    } catch (err) {
      b.off('event', onResult);
      b.off('status', onStopped);
      cleanupTempPrompt();
      log.error('claudecode:send-optimized', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Orchestration loop (orchestrated mode) ─────────────────────────────────

  interface OrchTask { id: string; text: string; }
  interface OrchPayload {
    tasks: OrchTask[];
    cpevClassifyModel: string;
    cpevVerifyModel: string;
    ralphMaxIterations: number;
    taskSessionMode: 'independent' | 'chain';
    gstackEnabled: boolean;
    allowedTools: string[];
  }

  let orchAbortFlag = false;

  ipcMain.handle('claudecode:orchestrate', async (_e, payload: OrchPayload) => {
    const { tasks, cpevClassifyModel, cpevVerifyModel, ralphMaxIterations, taskSessionMode, gstackEnabled, allowedTools } = payload;
    const apiKey = readApiKey();
    orchAbortFlag = false;

    sendToWindow('claudecode:orch-running', true);

    try {
      for (const task of tasks) {
        if (orchAbortFlag) break;
        sendToWindow('claudecode:orch-progress', { taskId: task.id, status: 'running', phase: 'classify' });

        if (taskSessionMode === 'independent') {
          getOrCreateBridge().newSession();
        }

        const b = getOrCreateBridge();
        const classify: CpevClassifyResult | null = await classifyCpev(task.text, cpevClassifyModel, apiKey);

        let attempts = 0;
        let lastFailReason = '';
        let taskDone = false;

        while (attempts < ralphMaxIterations && !taskDone && !orchAbortFlag) {
          attempts++;
          sendToWindow('claudecode:orch-progress', { taskId: task.id, status: 'running', phase: 'execute' });

          const isRetry = attempts > 1;
          let augmented = isRetry
            ? buildRalphRetryMessage(task.text, lastFailReason, attempts, ralphMaxIterations)
            : (gstackEnabled ? gstackTransform(task.text, '', allowedTools) : task.text);

          const planHint = classify ? buildPlanHint(classify) : null;
          const isResume = b.sessionId !== null && taskSessionMode === 'chain';
          let tmpPath: string | null = null;

          if (!isResume) {
            tmpPath = writeSystemPromptFile('orchestrated', planHint ?? undefined);
            if (tmpPath) {
              b.updateConfig({ extraArgs: [...(b.config.extraArgs ?? []), '--system-prompt-file', tmpPath] });
            }
          } else if (planHint) {
            augmented = `${planHint}\n\n${augmented}`;
          }

          let resultText = '';
          try {
            resultText = await new Promise<string>((resolve, reject) => {
              const cleanup = () => {
                b.off('event', onEv);
                b.off('error', onErr);
                b.off('status', onStatus);
              };
              const onEv = (event: unknown) => {
                const ev = event as { type?: string; result?: string };
                if (ev.type === 'result') {
                  cleanup();
                  resolve(ev.result ?? '');
                }
              };
              const onErr = (err: unknown) => {
                cleanup();
                reject(err instanceof Error ? err : new Error(String(err)));
              };
              const onStatus = (status: unknown) => {
                const s = status as { running?: boolean; aborted?: boolean };
                if (s.running === false) {
                  cleanup();
                  resolve('');
                }
              };
              b.on('event', onEv);
              b.on('error', onErr);
              b.on('status', onStatus);
              b.send(augmented);
            });
          } finally {
            if (tmpPath) {
              const toRemove = tmpPath;
              tmpPath = null;
              deleteSystemPromptFile(toRemove);
              const args = b.config.extraArgs ?? [];
              b.updateConfig({
                extraArgs: args.filter((a, i) => {
                  if (a === '--system-prompt-file' && args[i + 1] === toRemove) return false;
                  if (a === toRemove && i > 0 && args[i - 1] === '--system-prompt-file') return false;
                  return true;
                }),
              });
            }
          }

          const { markers } = parseVibeMarkers(resultText);
          if (markers.length > 0) {
            sendToWindow('claudecode:opt-chips', markers);
          }

          sendToWindow('claudecode:orch-progress', {
            taskId: task.id, status: 'running', phase: 'verify', sessionId: b.sessionId ?? undefined,
          });

          const verified = classify?.successCriteria
            ? await verifyCpev(classify.successCriteria, resultText, cpevVerifyModel, apiKey)
            : { pass: true, reason: '' };

          if (verified.pass) {
            taskDone = true;
            sendToWindow('claudecode:orch-progress', {
              taskId: task.id, status: 'done', phase: 'verify', sessionId: b.sessionId ?? undefined,
            });
          } else {
            lastFailReason = verified.reason;
            if (attempts >= ralphMaxIterations) {
              sendToWindow('claudecode:orch-progress', { taskId: task.id, status: 'failed', phase: 'verify' });
            }
          }
        }
      }

      return { success: true };
    } catch (err) {
      log.error('claudecode:orchestrate error:', err);
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      sendToWindow('claudecode:orch-running', false);
    }
  });

  ipcMain.handle('claudecode:orchestrate-abort', () => {
    orchAbortFlag = true;
    getOrCreateBridge().abort();
    sendToWindow('claudecode:orch-running', false);
    return { success: true };
  });

  // ── Standalone CPEV handlers (AC13) ───────────────────────────────────────

  ipcMain.handle('claudeCodeOptClassify', async (_e, payload: {
    message: string;
    model: string;
  }) => {
    const apiKey = readApiKey();
    const result = await classifyCpev(payload.message, payload.model, apiKey);
    if (!result) throw new Error('Classify failed or no API key');
    return result;
  });

  ipcMain.handle('claudeCodeOptVerify', async (_e, payload: {
    successCriteria: string;
    output: string;
    model: string;
  }) => {
    const apiKey = readApiKey();
    return verifyCpev(payload.successCriteria, payload.output, payload.model, apiKey);
  });

  // ── CLAUDE.md management ────────────────────────────────────────────────
  ipcMain.handle('claudecode:read-claude-md', async (_e, cwd?: string) => {
    const projectDir = cwd || getOrCreateBridge().config.cwd;
    const locations = [
      path.join(projectDir, 'CLAUDE.md'),
      path.join(os.homedir(), '.claude', 'CLAUDE.md'),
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
      } catch (_err: unknown) { /* skip unreadable files (permission errors, broken symlinks) */ }
    }
    return results;
  });

  ipcMain.handle('claudecode:write-claude-md', async (_e, payload: { path: string; content: string }) => {
    try {
      const dir = path.dirname(payload.path);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(payload.path, payload.content, 'utf-8');
      return { success: true, charCount: payload.content.length };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ── Hooks configuration ─────────────────────────────────────────────────
  const SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');

  ipcMain.handle('claudecode:read-hooks-config', async () => {
    try {
      if (!fs.existsSync(SETTINGS_PATH)) return { hooks: {} };
      const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
      return { hooks: settings.hooks ?? {} };
    } catch (err) {
      log.warn('claudecode:read-hooks-config error:', err);
      return { hooks: {} };
    }
  });

  ipcMain.handle('claudecode:write-hooks-config', async (_e, hooks: Record<string, unknown>) => {
    try {
      const dir = path.dirname(SETTINGS_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let settings: Record<string, unknown> = {};
      if (fs.existsSync(SETTINGS_PATH)) {
        settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
      }
      settings.hooks = hooks;
      fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

export function teardownClaudeCodeIPC(): void {
  bridge?.abort();
  bridge = null;
  const channels = [
    'claudecode:send',
    'claudecode:abort',
    'claudecode:new-session',
    'claudecode:get-config',
    'claudecode:set-config',
    'claudecode:status',
    'claudecode:auth-status',
    'claudecode:tool-presets',
    'claudecode:list-sessions',
    'claudecode:resume-session',
    'claudecode:send-optimized',
    'claudecode:orchestrate',
    'claudecode:orchestrate-abort',
    'claudeCodeOptClassify',
    'claudeCodeOptVerify',
    'claudecode:read-claude-md',
    'claudecode:write-claude-md',
    'claudecode:read-hooks-config',
    'claudecode:write-hooks-config',
  ];
  for (const ch of channels) {
    ipcMain.removeHandler(ch);
  }
}
