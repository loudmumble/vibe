import { app, BrowserWindow, dialog, Menu, Tray, shell, screen, nativeImage } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import log from 'electron-log';
import { setupIPCHandlers, teardownIPCHandlers } from './ipc';
import { setActiveWindow } from './ipc/shared';
import { lspManager } from './lsp-manager';
import { initializeOrchestrator, setOrchestratorWindow } from './orchestrator/ipc';
import { setupClaudeCodeIPC, teardownClaudeCodeIPC, setClaudeCodeWindow } from './claudecode-ipc';
import { setupQwenCodeIPC, teardownQwenCodeIPC, setQwenCodeWindow } from './qwencode-ipc';
import { setupHermesAgentIPC, teardownHermesAgentIPC, setHermesAgentWindow } from './hermesagent-ipc';
import { setupLibraryIPC } from './library-ipc';
import { teardownTMuxManager } from './tmux-manager';
import { startApiServer, stopApiServer } from './api-server';
import { loadMobileServerConfig, resolveBindHost } from './mobile-server-config';
import { ensureTailscaleServe, disableTailscaleServe } from './remote/tailscale-serve';
import { installIpcCapture, installEmitTap } from './ipc-bridge';
import { processRegistry } from './process-registry';
import { getEmailService } from './email/email-service';
import { getCalendarService } from './calendar/calendar-service';
import { muxManager } from './mux-manager';
import { sessionSlotManager } from './orchestrator/session-slot-manager';
import { comfyUIEmbedController } from './media/comfyui-embed-view';

log.transports.file.level = 'info';
log.transports.file.maxSize = 10 * 1024 * 1024;
log.info('Vibe starting...');

// Migrate legacy ~/.codegeniex data directory to ~/.vibe on first run
(function migrateDataDir() {
  const os = require('os');
  const legacyDir = path.join(os.homedir(), '.codegeniex');
  const newDir = path.join(os.homedir(), '.vibe');
  try {
    if (fs.existsSync(legacyDir) && !fs.existsSync(newDir)) {
      fs.renameSync(legacyDir, newDir);
      log.info(`[migration] Renamed ~/.codegeniex → ~/.vibe`);
    }
  } catch (e) {
    log.warn('[migration] Could not rename legacy data dir:', e);
  }
}());

process.on('uncaughtException', (err) => {
  log.error('Uncaught:', err);
  if (mainWindow) {
    dialog.showErrorBox('Unexpected Error', `Vibe encountered an error:\n\n${err.message}\n\nThe application will now close.`);
  }
  app.exit(1);
});
process.on('unhandledRejection', (r) => { log.error('Unhandled rejection:', r); });

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
// Fleet is optional/internal (absent in public builds); typed minimally so this
// file carries no dependency on the excluded fleet module.
let fleetManager: { shutdown: () => void | Promise<void> } | null = null;
const isDev = !app.isPackaged;

function createWindow(): void {
  // Display-aware window sizing for frameless window.
  // The header has ~20+ tabs that overflow on narrow windows, so we need to:
  // 1. Never make the window wider than the display work area
  // 2. Clamp minWidth/minHeight to fit within the display
  // 3. Position the window so it's fully visible (no negative coords)
  const primary = screen.getPrimaryDisplay();
  const { width: dw, height: dh } = primary.workAreaSize;

  // IDE layout minimums (sidebar + center + right panel)
  const IDE_MIN_W = 1530;
  const IDE_MIN_H = 700;

  // Final dimensions: never exceed display bounds, but respect IDE minimums when possible.
  // If the display is smaller than the IDE minimum, cap at display size — the renderer
  // handles cramped layouts (panels collapse, tabs scroll). The key invariant:
  // the window must ALWAYS fit within the work area.
  const finalW = Math.min(dw, Math.max(IDE_MIN_W, Math.min(1920, dw)));
  const finalH = Math.min(dh, Math.max(IDE_MIN_H, Math.min(900, dh)));

  // Clamp min constraints to display bounds so Electron doesn't override our size
  const effectiveMinW = Math.min(IDE_MIN_W, dw);
  const effectiveMinH = Math.min(IDE_MIN_H, dh);

  mainWindow = new BrowserWindow({
    width: finalW,
    height: finalH,
    minWidth: effectiveMinW,
    minHeight: effectiveMinH,
    frame: false,
    backgroundColor: '#1e1e2e',
    show: false,
    title: 'Vibe',
    icon: isDev
      ? path.join(__dirname, '../../resources/icons/png/512x512.png')
      : path.join(process.resourcesPath, 'resources/icons/png/512x512.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
    },
  });

  // Center on display, but clamp to (0,0) so window never goes off-screen
  mainWindow.setPosition(
    Math.max(0, Math.round((dw - finalW) / 2)),
    Math.max(0, Math.round((dh - finalH) / 2))
  );

  if (isDev) {
    // `npm run dev` serves the window from Vite. Started any other way (`npm start` after
    // `npm run build`), there is no such server: the built window is loaded instead, so
    // the app never sits on an empty window waiting for one.
    mainWindow.loadURL('http://localhost:5173').then(
      () => mainWindow?.webContents.openDevTools(),
      () => {
        log.warn('[index] No dev server at http://localhost:5173: loading the built window (dist/renderer). Use `npm run dev` for live reload.');
        mainWindow?.loadFile(path.join(__dirname, '../renderer/index.html')).catch((err: unknown) => {
          log.error('[index] The built window could not be loaded. Run `npm run build` first.', err instanceof Error ? err.message : String(err));
        });
      },
    );
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const appIndexUrl = new URL(pathToFileURL(path.join(__dirname, '../renderer/index.html')).href);

  mainWindow.webContents.on('will-navigate', (event, url) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      event.preventDefault();
      return;
    }
    const isAllowedDev = isDev && parsed.origin === 'http://localhost:5173';
    const isAllowedFile = parsed.protocol === 'file:' && parsed.pathname === appIndexUrl.pathname;
    if (!isAllowedDev && !isAllowedFile) {
      event.preventDefault();
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    }
  });

  createAppMenu();
  log.info('Window created');
}

function sendToMainWindow(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

function rebindWindowReferences(win: BrowserWindow): void {
  installEmitTap(win);
  setActiveWindow(win);
  setOrchestratorWindow(win);
  lspManager.setWindow(win);
  setClaudeCodeWindow(win);
  setQwenCodeWindow(win);
  setHermesAgentWindow(win);
  comfyUIEmbedController.attachWindow(win);
}

function createAppMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'New File',    accelerator: 'CmdOrCtrl+N',       click: () => sendToMainWindow('menu:new-file') },
        { label: 'Open File',   accelerator: 'CmdOrCtrl+O',       click: async () => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'All Files', extensions: ['*'] }] });
          if (!r.canceled && r.filePaths.length > 0) sendToMainWindow('file:open', r.filePaths[0]);
        }},
        { label: 'Open Project', accelerator: 'CmdOrCtrl+Alt+O', click: async () => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
          if (!r.canceled && r.filePaths.length > 0) sendToMainWindow('folder:open', r.filePaths[0]);
        }},
        { type: 'separator' },
        { label: 'Save',        accelerator: 'CmdOrCtrl+S',       click: () => sendToMainWindow('menu:save') },
        { label: 'Save As',     accelerator: 'CmdOrCtrl+Shift+S', click: () => sendToMainWindow('menu:save-as') },
        { type: 'separator' },
        { label: 'Close Tab',   accelerator: 'CmdOrCtrl+W',       click: () => sendToMainWindow('menu:close-tab') },
        { type: 'separator' },
        { label: 'Exit',        accelerator: 'Alt+F4',             click: () => app.quit() },
      ],
    },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
    ]},
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
      { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { type: 'separator' },
      { label: 'Toggle Sidebar',  accelerator: 'CmdOrCtrl+B',       click: () => sendToMainWindow('view:toggle-sidebar') },
      { label: 'Toggle Terminal', accelerator: 'CmdOrCtrl+`',       click: () => sendToMainWindow('view:toggle-terminal') },
      { label: 'Find in Files',   accelerator: 'CmdOrCtrl+Shift+F', click: () => sendToMainWindow('view:search-panel') },
      { label: 'Go to Line',      accelerator: 'CmdOrCtrl+G',       click: () => sendToMainWindow('view:goto-line') },
    ]},
    { label: 'AI', submenu: [
      { label: 'Toggle AI Panel',      accelerator: 'CmdOrCtrl+Shift+G', click: () => sendToMainWindow('ai:toggle-panel') },
      { label: 'Toggle Autocomplete',  accelerator: 'CmdOrCtrl+Shift+Space', click: () => sendToMainWindow('editor:toggle-autocomplete') },
    ]},
    { label: 'Binary', submenu: [
      { label: 'Open Binary',          accelerator: 'CmdOrCtrl+Shift+D', click: async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'Executables', extensions: ['elf', 'exe', 'bin', 'so', 'dll'] }] });
        if (!r.canceled && r.filePaths.length > 0) sendToMainWindow('decompiler:open', r.filePaths[0]);
      }},
    ]},
    { label: 'Terminal', submenu: [
      { label: 'New Terminal',  click: () => sendToMainWindow('terminal:new') },
    ]},
    { label: 'Help', submenu: [
      { label: 'About Vibe', click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const iconFile = isDev
          ? path.join(__dirname, '../../resources/icons/png/512x512.png')
          : path.join(process.resourcesPath, 'resources/icons/png/512x512.png');
        const icon = fs.existsSync(iconFile) ? nativeImage.createFromPath(iconFile) : undefined;
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'About Vibe',
          icon,
          message: `Vibe v${app.getVersion()}`,
          detail:
            'Local-first AI coding IDE & security workbench.\n\n' +
            '• Multi-agent orchestrator (Pi engine) — persistent memory, tool approval, context compaction\n' +
            '• AI providers: Claude, OpenAI, OpenRouter, Ollama, llama.cpp\n' +
            '• Monaco editor — AI completions, Ctrl+K edit, real LSP, in-editor git\n' +
            '• Binary analysis (Ghidra/objdump) + exploitation toolkit (ROP, shellcode, format strings)\n' +
            '• CTF challenges, Tutor (155 lessons), gamification; VibeMux; knowledge graph; benchmarks\n' +
            '• Sanitized GitLab→GitHub publish with a credential-enforced push gate\n\n' +
            'Built with Electron + React + Monaco.',
        });
      }},
    ]},
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray(): void {
  const iconPath = isDev
    ? path.join(__dirname, '../../resources/icon.png')
    : path.join(process.resourcesPath, 'resources/icon.png');
  if (!fs.existsSync(iconPath)) { log.warn('No tray icon found'); return; }
  tray = new Tray(iconPath);
  tray.setToolTip('Vibe');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
  tray.on('click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.commandLine.appendSwitch('ozone-platform-hint', 'auto');

app.setName('Vibe');

// Says in the log when the main process was held up, and for how long, so that a freeze
// can be traced to its moment. (A frozen window with no such line means the window
// itself was busy, not this process.)
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const late = now - lastTick - 250;
  lastTick = now;
  if (late > 400) log.warn(`[stall] the main process was held up for ${late} ms`);
}, 250).unref();

app.whenReady().then(async () => {
  // Capture every invoke handler for the network RPC bridge — MUST run before any
  // setup*IPC / initializeOrchestrator registers handlers.
  installIpcCapture();
  createWindow();
  // Tap the window's push events for the network event bus — install before the
  // orchestrator wraps webContents.send so our tap sits inside that chain.
  if (mainWindow) installEmitTap(mainWindow);
  createTray();
  if (mainWindow) setupIPCHandlers(mainWindow);
  if (mainWindow) setupClaudeCodeIPC(mainWindow);
  if (mainWindow) setupQwenCodeIPC(mainWindow);
  if (mainWindow) setupHermesAgentIPC(mainWindow);
  // The Library starts nothing here: it is made when its panel first asks for something.
  setupLibraryIPC();

  // Initialize the orchestrator FIRST and independently — it must never be gated
  // by optional identity-provider reachability.
  if (mainWindow) {
    const defaultCwd = app.getPath('home');
    initializeOrchestrator(mainWindow, defaultCwd).catch((err) => {
      log.error('Failed to initialize orchestrator:', err);
    });
  }

  // Fleet identity (optional/internal; absent in public builds). Loaded via an
  // absent-safe require so this file has no static dependency on the excluded
  // fleet module. Bootstrapped before the API server so it can serve mutual TLS
  // from that identity — but it never blocks the orchestrator above, so a slow or
  // unreachable identity authority can't stall startup.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fleetApi = require('./fleet/fleet-api') as { startFleet: () => Promise<{ shutdown: () => void | Promise<void> } | null> };
    fleetManager = await fleetApi.startFleet();
  } catch (err) {
    fleetManager = null;
    log.info('Fleet module not present or failed to start (expected in public builds):', err instanceof Error ? err.message : String(err));
  }

  // Start the mobile API server from saved in-app settings (Settings → Mobile) —
  // no env var or separate launch command required. Disabled = don't bind.
  const mobileCfg = loadMobileServerConfig();
  if (mobileCfg.enabled) {
    startApiServer({ host: resolveBindHost(mobileCfg), apiPort: mobileCfg.apiPort, wsPort: mobileCfg.wsPort, token: mobileCfg.token });
    void ensureTailscaleServe(mobileCfg.apiPort).catch((err) => {
      log.debug('[index] Tailscale Serve auto-setup skipped:', err instanceof Error ? err.message : String(err));
    });
  } else {
    log.info('[index] Remote Access server disabled in Settings → Remote Access');
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      if (mainWindow) {
        rebindWindowReferences(mainWindow);
      }
    }
  });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
const QUIT_CLEANUP_DEADLINE_MS = 5000;
let slotCleanupDone = false;
let slotCleaningUp = false;
app.on('before-quit', (event) => {
  if (slotCleanupDone) return;
  event.preventDefault();
  if (slotCleaningUp) return;
  slotCleaningUp = true;
  void (async () => {
    const controller = new AbortController();
    const deadlineTimer = setTimeout(() => {
      controller.abort();
      sessionSlotManager.cancelPendingGitOperations();
    }, QUIT_CLEANUP_DEADLINE_MS);
    try {
      await sessionSlotManager.cleanupAllOrphans({
        timeoutMs: QUIT_CLEANUP_DEADLINE_MS,
        signal: controller.signal,
      });
    } catch {
      /* best-effort cleanup */
    } finally {
      clearTimeout(deadlineTimer);
      slotCleanupDone = true;
      slotCleaningUp = false;
      app.quit();
    }
  })();
});
app.on('will-quit', () => {
  try { teardownIPCHandlers(); } catch { /* ignore */ }
  teardownClaudeCodeIPC();
  teardownQwenCodeIPC();
  teardownHermesAgentIPC();
  teardownTMuxManager();
  try { muxManager.socketClient.disconnect(); muxManager.getPty()?.kill(); } catch { /* ignore */ }
  try { void getEmailService().dispose().catch(() => { /* ignore */ }); } catch { /* ignore */ }
  try { void getCalendarService().dispose().catch(() => { /* ignore */ }); } catch { /* ignore */ }
  fleetManager?.shutdown();
  void disableTailscaleServe();
  void stopApiServer();
  // Catch-all: kill any child process still registered after the graceful
  // per-feature teardowns above, so nothing orphans (FIX_PLAN §X1).
  processRegistry.killAll();
  // Close session database
  try { globalThis.__sessionDb?.close?.(); } catch { /* ignore */ }
  tray?.destroy();
  tray = null;
});
