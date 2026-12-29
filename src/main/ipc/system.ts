import { app, ipcMain, BrowserWindow, shell, clipboard, systemPreferences, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { recordingFiles } from './recording-files';
import { restartApiServer, stopApiServer, apiServerStatus, disconnectRemoteSession } from '../api-server';
import {
  loadMobileServerConfig,
  saveMobileServerConfig,
  resolveBindHost,
  lanAddresses,
  generateToken,
  type MobileServerConfig,
} from '../mobile-server-config';
import {
  remoteAuthManager,
  parsePairingInput,
  validateRemoteEndpointUrl,
  type RemoteSessionScope,
} from '../remote/remote-auth';
import {
  detectTailscaleStatus,
  ensureTailscaleServe,
  disableTailscaleServe,
  type TailscaleStatusInfo,
} from '../remote/tailscale-serve';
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

  // ─── Mobile API server config (legacy IPC retained for backward compat) ────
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

  // ─── Unified Remote Access (t3code-style pairing, scoped sessions & Tailscale) ─
  const computeRecommendedRemoteUrl = (
    c: MobileServerConfig,
    tailscale: TailscaleStatusInfo,
    lanUrls: string[],
  ): string => {
    if (tailscale.serveActive && tailscale.httpsUrl) return tailscale.httpsUrl;
    if (tailscale.running && tailscale.tailscaleIp && c.exposeLan) {
      return `http://${tailscale.tailscaleIp}:${c.apiPort}`;
    }
    if (c.exposeLan && lanUrls.length > 0) return lanUrls[0];
    if (tailscale.httpsUrl && tailscale.running) return tailscale.httpsUrl;
    return `http://127.0.0.1:${c.apiPort}`;
  };

  const buildRemoteState = async (tailscaleOverride?: TailscaleStatusInfo) => {
    const c = loadMobileServerConfig();
    const status = apiServerStatus();
    const lanUrls = lanAddresses().map((ip) => `http://${ip}:${c.apiPort}`);
    const tailscale = tailscaleOverride ?? await detectTailscaleStatus(c.apiPort);
    const recommendedUrl = computeRecommendedRemoteUrl(c, tailscale, lanUrls);
    return {
      success: true,
      enabled: c.enabled,
      exposeLan: c.exposeLan,
      apiPort: c.apiPort,
      wsPort: c.wsPort,
      running: status.running,
      identity: remoteAuthManager.getIdentity(),
      tailscale,
      lanUrls,
      recommendedUrl,
      sessions: remoteAuthManager.listActiveSessions(),
      pendingPairings: remoteAuthManager.listPendingPairings(),
      savedEnvironments: remoteAuthManager.listSavedEnvironments(),
    };
  };

  ipcMain.handle('remote:get-state', async () => {
    try {
      return await buildRemoteState();
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:set-enabled', async (_e, opts: { enabled: boolean; exposeLan?: boolean; apiPort?: number; wsPort?: number }) => {
    try {
      const prev = loadMobileServerConfig();
      const next: MobileServerConfig = {
        ...prev,
        enabled: Boolean(opts?.enabled),
        exposeLan: typeof opts?.exposeLan === 'boolean' ? opts.exposeLan : prev.exposeLan,
        apiPort: typeof opts?.apiPort === 'number' && opts.apiPort >= 1024 && opts.apiPort <= 65535 ? opts.apiPort : prev.apiPort,
        wsPort: typeof opts?.wsPort === 'number' && opts.wsPort >= 1024 && opts.wsPort <= 65535 ? opts.wsPort : prev.wsPort,
      };
      if (!next.token) next.token = generateToken();
      saveMobileServerConfig(next);

      let tailscale: TailscaleStatusInfo | undefined;
      if (next.enabled) {
        await restartApiServer({
          host: resolveBindHost(next),
          apiPort: next.apiPort,
          wsPort: next.wsPort,
          token: next.token,
        });
        // Zero-friction Tailscale HTTPS: automatically configure `tailscale serve --bg`
        // whenever Tailscale is running on this machine.
        tailscale = await ensureTailscaleServe(next.apiPort);
      } else {
        await disableTailscaleServe(prev.apiPort);
        await stopApiServer();
        tailscale = await detectTailscaleStatus(next.apiPort);
      }
      return await buildRemoteState(tailscale);
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:create-pairing', async (_e, opts?: { scope?: RemoteSessionScope; baseUrl?: string }) => {
    try {
      const c = loadMobileServerConfig();
      let tailscale = await detectTailscaleStatus(c.apiPort);
      if (!apiServerStatus().running) {
        const updated: MobileServerConfig = { ...c, enabled: true, token: c.token || generateToken() };
        saveMobileServerConfig(updated);
        await restartApiServer({
          host: resolveBindHost(updated),
          apiPort: updated.apiPort,
          wsPort: updated.wsPort,
          token: updated.token,
        });
        tailscale = await ensureTailscaleServe(updated.apiPort);
      }
      const lanUrls = lanAddresses().map((ip) => `http://${ip}:${c.apiPort}`);
      const baseUrl = (opts?.baseUrl && opts.baseUrl.trim())
        ? opts.baseUrl.trim()
        : computeRecommendedRemoteUrl(loadMobileServerConfig(), tailscale, lanUrls);
      const pairing = remoteAuthManager.createPairingLink({
        scope: opts?.scope ?? 'standard',
        baseUrl,
      });
      return { success: true, pairing, state: await buildRemoteState(tailscale) };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:revoke-session', async (_e, sessionId: string) => {
    try {
      const revoked = remoteAuthManager.revokeSession(String(sessionId || ''));
      if (revoked) disconnectRemoteSession(String(sessionId || ''));
      return { success: true, revoked, sessions: remoteAuthManager.listActiveSessions() };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:revoke-all-others', async (_e, exceptSessionId?: string) => {
    try {
      const count = remoteAuthManager.revokeAllOtherSessions(exceptSessionId);
      disconnectRemoteSession();
      return { success: true, revokedCount: count, sessions: remoteAuthManager.listActiveSessions() };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:pair-environment', async (_e, input: string) => {
    try {
      const parsed = parsePairingInput(String(input || ''));
      if (!parsed.ok) return { success: false, error: parsed.error };

      const resp = await fetch(`${parsed.baseUrl}/api/remote/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: parsed.code,
          deviceName: os.hostname(),
          clientType: 'desktop',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await resp.json().catch(() => ({})) as {
        success?: boolean;
        error?: string;
        environmentId?: string;
        machineName?: string;
        token?: string;
        session?: { id: string; scope: RemoteSessionScope; pairedViaHttps: boolean };
      };
      if (!resp.ok || !data.success || !data.token || !data.environmentId || !data.session) {
        return { success: false, error: data.error || `Pairing failed (HTTP ${resp.status})` };
      }
      if (parsed.environmentId && parsed.environmentId !== data.environmentId) {
        return { success: false, error: 'Environment ID mismatch — pairing aborted for safety' };
      }
      const saved = remoteAuthManager.savePairedEnvironment({
        environmentId: data.environmentId,
        name: parsed.name || data.machineName || parsed.baseUrl,
        url: parsed.baseUrl,
        scope: data.session.scope,
        sessionId: data.session.id,
        token: data.token,
        pairedViaHttps: parsed.baseUrl.startsWith('https://') || Boolean(data.session.pairedViaHttps),
      });
      return { success: true, environment: saved, savedEnvironments: remoteAuthManager.listSavedEnvironments() };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:remove-environment', async (_e, id: string) => {
    try {
      const removed = remoteAuthManager.removeSavedEnvironment(String(id || ''));
      return { success: true, removed, savedEnvironments: remoteAuthManager.listSavedEnvironments() };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:probe-environment', async (_e, id: string) => {
    try {
      const env = remoteAuthManager.getSavedEnvironmentWithToken(String(id || ''));
      if (!env) return { success: false, online: false, error: 'Saved environment not found' };
      const urlCheck = validateRemoteEndpointUrl(env.url, { requireHttps: env.pairedViaHttps });
      if (!urlCheck.ok) return { success: false, online: false, error: urlCheck.error };

      const started = Date.now();
      const resp = await fetch(`${urlCheck.normalizedUrl}/api/remote/info`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${env.token}` },
        signal: AbortSignal.timeout(6_000),
      });
      const latencyMs = Date.now() - started;
      const data = await resp.json().catch(() => ({})) as {
        success?: boolean;
        error?: string;
        environmentId?: string;
        machineName?: string;
        scope?: RemoteSessionScope;
      };
      if (!resp.ok || !data.success) {
        return { success: false, online: false, latencyMs, error: data.error || `HTTP ${resp.status}` };
      }
      return {
        success: true,
        online: true,
        latencyMs,
        environmentId: data.environmentId,
        machineName: data.machineName,
        scope: data.scope,
      };
    } catch (err: unknown) {
      return { success: false, online: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('remote:invoke-environment', async (_e, id: string, channel: string, args: unknown[] = []) => {
    try {
      const env = remoteAuthManager.getSavedEnvironmentWithToken(String(id || ''));
      if (!env) return { success: false, error: 'Saved environment not found' };
      const urlCheck = validateRemoteEndpointUrl(env.url, { requireHttps: env.pairedViaHttps });
      if (!urlCheck.ok) return { success: false, error: urlCheck.error };

      const resp = await fetch(`${urlCheck.normalizedUrl}/api/rpc`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel, args }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await resp.json().catch(() => ({})) as { success?: boolean; result?: unknown; error?: string };
      if (!resp.ok || !data.success) {
        return { success: false, error: data.error || `Remote RPC failed (HTTP ${resp.status})` };
      }
      return { success: true, result: data.result };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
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

  const recordings = recordingFiles(app.getPath('userData'));
  void recordings.recover();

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

    try {
      const { whisperManager } = await import('../whisper-manager');
      if (!whisperManager.available) {
        return { success: false, error: 'Install whisper.cpp and its local model to use dictation.' };
      }
      const { text, error } = await recordings.withAudio(wav, file => whisperManager.transcribe(file));
      return { success: !error, text, error };
    } catch (_err) {
      return { success: false, error: 'Vibe could not transcribe this recording.' };
    }
  });

  ipcMain.handle('whisper:transcribe', async (event, audioPath: string) => {
    if (!isDesktopMainFrame(event)) {
      return { success: false, error: 'Transcription is available in the desktop window.' };
    }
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
