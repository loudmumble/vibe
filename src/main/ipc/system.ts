import { app, ipcMain, BrowserWindow, shell, clipboard, systemPreferences, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { restartApiServer, stopApiServer, apiServerStatus } from '../api-server';
import {
  loadMobileServerConfig,
  saveMobileServerConfig,
  resolveBindHost,
  lanAddresses,
  generateToken,
  type MobileServerConfig,
} from '../mobile-server-config';
import { lspManager, fileUri } from '../lsp-manager';
import { getSandboxConfig, setSandboxConfig, type SandboxConfig } from '../sandbox/sandbox-config';
import { detectSandboxBackends, resolveSandboxBackend } from '../sandbox/execution-backend';
import { writeCrashReport, type CrashReportInput } from '../security/crash-reporter';
import { STATS_PATH, errMsg, setActiveWindow, getActiveWindow } from './shared';

function isDesktopMainFrame(event: IpcMainInvokeEvent): boolean {
  const window = getActiveWindow();
  return Boolean(window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame);
}

export function registerSystemHandlers(mainWindow: BrowserWindow): void {
  if (mainWindow) {
    setActiveWindow(mainWindow);
    lspManager.setWindow(mainWindow);
  }
  // ─── Real LSP (roadmap L1) ────────────────────────────────────────────────
  ipcMain.handle('lsp:available', async (_e, language: string) => ({ available: lspManager.available(language) }));
  ipcMain.handle('lsp:ensure', async (_e, language: string, absPath: string) => ({ ok: await lspManager.ensure(language, absPath) }));
  ipcMain.handle('lsp:sync', async (_e, language: string, absPath: string, text: string) => {
    lspManager.get(language, absPath)?.didOpenOrChange(fileUri(absPath), language, text);
    return { ok: true };
  });
  ipcMain.handle('lsp:request', async (_e, language: string, absPath: string, method: string, params: unknown) => {
    const srv = lspManager.get(language, absPath);
    if (!srv) return { ok: false };
    // Inject the canonical file URI so it always matches the one didOpen sent.
    const p: Record<string, unknown> = (params && typeof params === 'object') ? { ...(params as Record<string, unknown>) } : {};
    p.textDocument = { uri: fileUri(absPath) };
    try { return { ok: true, result: await srv.request(method, p) }; }
    catch (err: unknown) { return { ok: false, error: errMsg(err) }; }
  });
  app.on('before-quit', () => lspManager.disposeAll());

  // ─── Gamification stats ────────────────────────────────────────────────────

  ipcMain.handle('game:get-stats', async () => {
    try {
      if (fs.existsSync(STATS_PATH)) {
        const data = JSON.parse(fs.readFileSync(STATS_PATH, 'utf-8'));
        return { success: true, stats: data };
      }
      return { success: true, stats: null };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('game:save-stats', async (_e, stats: Record<string, unknown>) => {
    try {
      fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Window controls ──────────────────────────────────────────────────────

  ipcMain.handle('window:minimize',     () => getActiveWindow()?.minimize());
  ipcMain.handle('window:maximize',     () => {
    const win = getActiveWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle('window:close',        () => getActiveWindow()?.close());
  ipcMain.handle('window:is-maximized', () => getActiveWindow()?.isMaximized() ?? false);
  ipcMain.handle('shell:open-external', async (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) return;
    return shell.openExternal(url);
  });

  // ─── Mobile API server config (Settings → Mobile; no env/launch command) ────
  const mobileStatusPayload = (c: MobileServerConfig) => ({
    config: c,
    status: apiServerStatus(),
    lanUrls: lanAddresses().map((ip) => `http://${ip}:${c.apiPort}`),
  });

  ipcMain.handle('mobile:get-config', async () => {
    try { return { success: true, ...mobileStatusPayload(loadMobileServerConfig()) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mobile:set-config', async (_e, partial: Partial<MobileServerConfig>) => {
    try {
      const c: MobileServerConfig = { ...loadMobileServerConfig(), ...partial };
      // Never expose on LAN without a token — auto-generate one if missing.
      if (c.exposeLan && !c.token) c.token = generateToken();
      saveMobileServerConfig(c);
      if (c.enabled) await restartApiServer({ host: resolveBindHost(c), apiPort: c.apiPort, wsPort: c.wsPort, token: c.token });
      else await stopApiServer();
      return { success: true, ...mobileStatusPayload(c) };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mobile:generate-token', async () => {
    try { return { success: true, token: generateToken() }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  // ─── Optional tool detection ────────────────────────────────────────────
  ipcMain.handle('tools:detect', async () => {
    const TOOLS = ['ghidra', 'gdb', 'r2', 'checksec', 'strace', 'ltrace', 'pwndbg', 'radare2', 'pwntools', 'objdump', 'nm', 'strings', 'file'];
    const entries = await Promise.all(
      TOOLS.map(
        (tool) =>
          new Promise<[string, { found: boolean; path: string | null }]>((resolve) => {
            execFile('which', [tool], { encoding: 'utf-8', timeout: 5_000 }, (err, stdout) => {
              if (err) {
                resolve([tool, { found: false, path: null }]);
              } else {
                const p = (stdout || '').trim();
                resolve([tool, { found: p.length > 0, path: p || null }]);
              }
            });
          }),
      ),
    );
    const results: Record<string, { found: boolean; path: string | null }> = Object.fromEntries(entries);
    return { success: true, tools: results };
  });

  // ─── Clipboard ─────────────────────────────────────────────────────────────
  ipcMain.handle('clipboard:read-image', async () => {
    try {
      // Electron 45 replaced the synchronous clipboard.readImage() with the
      // W3C-style async clipboard.read() -> ClipboardItem[]. Find the first
      // item carrying an image payload and return it as a base64 data URL,
      // preserving the previous { hasImage, dataUrl } contract.
      const items = await clipboard.read();
      const imageItem = items.find((it) => it.types.some((t) => t.startsWith('image/')));
      const mime = imageItem?.types.find((t) => t === 'image/png')
        ?? imageItem?.types.find((t) => t.startsWith('image/'));
      if (!imageItem || !mime) {
        return { success: true, hasImage: false };
      }
      const blob = (await imageItem.getType(mime)) as Blob;
      const dataUrl = `data:${mime};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
      return { success: true, hasImage: true, dataUrl };
    } catch (err: unknown) {
      return { success: false, hasImage: false, error: String(err) };
    }
  });

  // ── Voice Dictation (Whisper) ──────────────────────────────────────────────
  ipcMain.handle('whisper:microphone-access', async (event) => {
    if (!isDesktopMainFrame(event)) {
      return { allowed: false, error: 'Voice recording is available in the desktop window.' };
    }
    if (process.platform !== 'darwin') return { allowed: true };

    try {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return { allowed: true };
      if (status === 'denied' || status === 'restricted') return { allowed: false };
      return { allowed: await systemPreferences.askForMediaAccess('microphone') };
    } catch {
      return { allowed: false, error: 'Vibe could not request microphone access from macOS.' };
    }
  });

  ipcMain.handle('whisper:transcribe-recording', async (event, wav: Uint8Array) => {
    if (!isDesktopMainFrame(event)) {
      return { success: false, error: 'Voice recording is available in the desktop window.' };
    }
    if (!(wav instanceof Uint8Array) || wav.byteLength <= 44 || wav.byteLength > 2 * 1024 * 1024) {
      return { success: false, error: 'The recording is empty or too long.' };
    }

    let directory: string | undefined;
    try {
      const { whisperManager } = await import('../whisper-manager');
      if (!whisperManager.available) {
        return { success: false, error: 'Install whisper.cpp and its local model to use dictation.' };
      }
      directory = await fs.promises.mkdtemp(join(tmpdir(), 'vibe-dictation-'));
      const audioPath = join(directory, 'recording.wav');
      await fs.promises.writeFile(audioPath, wav, { mode: 0o600 });
      const { text, error } = await whisperManager.transcribe(audioPath);
      return { success: !error, text, error };
    } catch (_err) {
      return { success: false, error: 'Vibe could not transcribe this recording.' };
    } finally {
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  });

  ipcMain.handle('whisper:transcribe', async (_event, audioPath: string) => {
    try {
      const { whisperManager } = await import('../whisper-manager');
      if (!whisperManager.available) {
        return { success: false, error: 'Whisper not available — install whisper-cpp and download a model' };
      }
      const result = await whisperManager.transcribe(audioPath);
      return { success: !result.error, text: result.text, error: result.error };
    } catch (err: unknown) {
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle('whisper:status', async () => {
    try {
      const { whisperManager } = await import('../whisper-manager');
      return { success: true, available: whisperManager.available };
    } catch (err: unknown) {
      return { success: false, available: false, error: String(err) };
    }
  });

  // ── Execution Sandbox ──────────────────────────────────────────────────────
  ipcMain.handle('sandbox:status', async (_event, forceRefresh?: boolean) => {
    const config = getSandboxConfig();
    return {
      ...detectSandboxBackends(Boolean(forceRefresh)),
      config,
      resolved: resolveSandboxBackend(config.backend),
    };
  });

  ipcMain.handle('sandbox:get-config', async () => {
    return getSandboxConfig();
  });

  ipcMain.handle('sandbox:set-config', async (_event, partial: Partial<SandboxConfig>) => {
    const config = setSandboxConfig(partial);
    return {
      config,
      resolved: resolveSandboxBackend(config.backend),
    };
  });

  // ── Crash Reporting (local redacted ~/.vibe/crash.log) ─────────────────────
  ipcMain.handle('system:report-crash', async (_event, input: CrashReportInput) => {
    return writeCrashReport(input);
  });
}
