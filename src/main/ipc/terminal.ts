import { app, ipcMain, BrowserWindow } from 'electron';
import { spawn, exec, execFile, execFileSync, spawnSync } from 'child_process';
import * as pty from 'node-pty';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import log from 'electron-log';
import { muxManager } from '../mux-manager';
import { startGdbSession, sendGdbCommand, stopGdbSession } from '../gdb-session';
import { TMUX_SOCKET } from '../tmux-manager';
import { isPathAllowed, pathDeniedMessage } from '../orchestrator/tools/path-jail';
import { loadProviderSettings } from '../orchestrator/settings-persistence';
import { buildSandboxCommand, resolveSandboxBackend } from '../sandbox/execution-backend';
import { getSandboxConfig } from '../sandbox/sandbox-config';
import { checkAgentSensitivePath } from './files';
import {
  ptyMap,
  errMsg,
  buildSafePtyEnv,
  ensureVibeDir,
  setActiveWindow,
  getActiveWindow,
  sendToActiveWindow,
  TMUX_CONFIG_PATH,
  TERMINAL_PREFS_PATH,
  TMUX_CONF_PATH,
} from './shared';

/** Dispose active PTY processes and debugger session cleanly on app quit. */
export function teardownTerminalHandlers(): void {
  ptyMap.forEach((p) => { try { p.kill(); } catch { /* best-effort cleanup */ } });
  ptyMap.clear();
  try { stopGdbSession(); } catch { /* ignore */ }
}

/** Patterns for sensitive files/directories that agent:run-command must never access. */
const SENSITIVE_COMMAND_RE = /(?:~\/|\$HOME\/|\$\{HOME\}\/|\/home\/[^/\s]+\/)\.(?:ssh|gnupg|aws|vibe_config\.json|vibe(?:\/|$|\s))|\/etc\/(?:shadow|gshadow|sudoers|ssh(?:\/|$|\s))/i;

function splitCommandArgs(command: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        cur += command[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
    } else if (ch === '\\' && i + 1 < command.length) {
      cur += command[++i];
      hasToken = true;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

function unwrapMuxField<T>(result: unknown, field: string): T {
  if (result && typeof result === 'object' && field in (result as Record<string, unknown>)) {
    return (result as Record<string, unknown>)[field] as T;
  }
  return result as T;
}

function findTerminalExecutable(term: string): boolean {
  if (!term || !term.trim()) return false;
  if (term.includes(path.sep)) return fs.existsSync(term);
  try {
    return spawnSync('which', [term], { stdio: 'ignore', timeout: 2000 }).status === 0;
  } catch {
    return false;
  }
}

function spawnDetachedTerminal(term: string, args: string[]): boolean {
  if (!findTerminalExecutable(term)) return false;
  try {
    const child = spawn(term, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', (err) => {
      log.warn(`[IPC] Terminal spawn error (${term}):`, err.message);
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function registerTerminalHandlers(mainWindow: BrowserWindow): void {
  if (mainWindow) setActiveWindow(mainWindow);

  // ─── GDB persistent session ───────────────────────────────────────────────
  ipcMain.handle('gdb:start', async (_e, binaryPath: string, args: string, cwd?: string) => {
    const win = getActiveWindow();
    if (!win) return { success: false, error: 'No active window' };
    return startGdbSession(win, binaryPath, args, cwd);
  });
  ipcMain.handle('gdb:send', async (_e, cmd: string) => sendGdbCommand(cmd));
  ipcMain.handle('gdb:stop', async () => { stopGdbSession(); return { success: true }; });
  app.on('before-quit', () => stopGdbSession());

  // ─── Shell operations ─────────────────────────────────────────────────────

  ipcMain.handle('shell:execute', (_e, command: string, cwd?: string) =>
    new Promise<object>((resolve) => {
      exec(command, { cwd: cwd ?? process.cwd(), maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) resolve({ success: false, error: errMsg(err), stderr, stdout });
        else     resolve({ success: true,  stdout, stderr });
      });
    })
  );

  ipcMain.handle('shell:spawn', (_e, command: string, args: string[], opts: Record<string, unknown>) =>
    new Promise<object>((resolve) => {
      const proc = spawn(command, args, { ...opts, shell: true });
      let stdout = '', stderr = '';
      proc.stdout?.on('data', (d) => { stdout += d; sendToActiveWindow('terminal:output', d.toString()); });
      proc.stderr?.on('data', (d) => { stderr += d; sendToActiveWindow('terminal:output', d.toString()); });
      proc.on('close', (code) => resolve({ success: code === 0, code, stdout, stderr }));
      proc.on('error', (e) => resolve({ success: false, error: errMsg(e) }));
    })
  );

  ipcMain.handle('agent:run-command', async (_e, command: string, cwd?: string) => {
    if (typeof command !== 'string' || !command.trim()) {
      return { success: false, error: 'Missing command', stdout: '', stderr: '' };
    }
    const baseCwd = process.cwd();
    const targetCwd = cwd ? path.resolve(baseCwd, cwd) : baseCwd;
    let pathJailOverride = false;
    try {
      pathJailOverride = loadProviderSettings().pathJailOverride === true;
    } catch {
      pathJailOverride = false;
    }
    const blockedCwd = checkAgentSensitivePath(targetCwd, baseCwd);
    if (blockedCwd) {
      return { success: false, error: `Access denied: running commands in sensitive path ${blockedCwd} is blocked.`, stdout: '', stderr: '' };
    }
    if (!isPathAllowed(targetCwd, { cwd: baseCwd, pathJailOverride }, 'write')) {
      return { success: false, error: pathDeniedMessage(targetCwd, { cwd: baseCwd, pathJailOverride }, 'directory'), stdout: '', stderr: '' };
    }
    if (SENSITIVE_COMMAND_RE.test(command)) {
      return { success: false, error: 'Access denied: command references a hard-blocked sensitive path.', stdout: '', stderr: '' };
    }

    const sandboxCfg = getSandboxConfig();
    const backend = resolveSandboxBackend(sandboxCfg.backend);
    const useSandbox = backend === 'bwrap' || backend === 'podman' || backend === 'docker';

    let execBin = 'bash';
    let execArgs = ['-c', command];
    let execEnv: NodeJS.ProcessEnv = buildSafePtyEnv();
    if (useSandbox) {
      const built = buildSandboxCommand('bash', ['-c', command], {
        profile: 'agent-workspace',
        cwd: targetCwd,
        backend,
        allowNetwork: sandboxCfg.allowNetworkInAgent,
      });
      execBin = built.executable;
      execArgs = built.args;
      execEnv = built.env;
    }

    return new Promise<object>((resolve) => {
      execFile(
        execBin,
        execArgs,
        { cwd: targetCwd, env: execEnv, timeout: 30000, maxBuffer: 5 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) resolve({ success: false, error: errMsg(err), stdout, stderr });
          else     resolve({ success: true, stdout, stderr });
        },
      );
    });
  });

  // ─── PTY (real interactive terminal) ─────────────────────────────────────

  ipcMain.handle('pty:create', async (_e, cwd?: string, command?: string, customSessionName?: string) => {
    try {
      const id = crypto.randomUUID();
      const windows = process.platform === 'win32';
      const shell = windows ? 'powershell.exe' : (process.env.SHELL || 'bash');
      const finalCommand = command;

      // Resolve cwd: prefer the provided path, fall back to app working directory, then home
      const resolvedCwd = cwd || process.cwd() || os.homedir();

      // Use TMUX for built-in terminal persistence
      const sessionName = customSessionName || `vibe-term-${id.slice(0, 8)}`;
      let useTmux = false;
      if (!windows) {
        try {
          execFileSync('tmux', ['-V'], { stdio: 'ignore' });
          useTmux = true;
        } catch {
          log.warn('[pty:create] tmux not found, falling back to raw shell');
        }
      }

      let ptyArgs: string[];
      let executable: string;

      if (useTmux) {
        ptyArgs = ['new-session', '-A', '-s', sessionName, '-c', resolvedCwd];
        if (finalCommand) {
          // Pass the command to run within the new session using a login shell to ensure PATH is correct
          ptyArgs.push('bash', '-l', '-c', finalCommand);
        } else {
          ptyArgs.push(shell);
        }
        executable = 'tmux';
      } else {
        if (finalCommand) {
          // When no tmux, just run the command in the shell (as login shell for PATH)
          executable = shell;
          ptyArgs = windows ? ['-NoProfile', '-Command', finalCommand] : ['-l', '-c', finalCommand];
        } else {
          executable = shell;
          ptyArgs = [];
        }
      }

      const ptyProc = pty.spawn(executable, ptyArgs, {
        name: 'xterm-256color',
        cols: 100,
        rows: 30,
        cwd: resolvedCwd,
        env: buildSafePtyEnv(),
      });
      ptyProc.onData((data) => {
        sendToActiveWindow('pty:data', id, data);
      });
      ptyProc.onExit(({ exitCode }) => {
        sendToActiveWindow('pty:exit', id, exitCode);
        ptyMap.delete(id);
      });
      ptyMap.set(id, ptyProc);
      return { success: true, id };
    } catch (err: unknown) {
      log.error('pty:create', err);
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('pty:write', (_e, id: string, data: string) => {
    ptyMap.get(id)?.write(data);
  });

  ipcMain.handle('pty:resize', (_e, id: string, cols: number, rows: number) => {
    ptyMap.get(id)?.resize(cols, rows);
  });

  ipcMain.handle('pty:kill', (_e, id: string) => {
    const p = ptyMap.get(id);
    if (p) { p.kill(); ptyMap.delete(id); }
  });

  // Clean up PTYs on window close
  mainWindow.on('closed', () => {
    ptyMap.forEach((p) => { try { p.kill(); } catch (_killErr: unknown) { /* best-effort cleanup on window close */ void _killErr; } });
    ptyMap.clear();
  });

  // --- VibeMux TUI Management ---
  let attachedTuiPty: pty.IPty | null = null;
  let autoCreatedForPty: pty.IPty | null = null;

  const waitForMuxSocket = async (maxWaitMs = 4000): Promise<boolean> => {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (muxManager.socketClient.isConnected()) return true;
      try {
        await muxManager.socketClient.connect();
        if (muxManager.socketClient.isConnected()) return true;
      } catch {
        // Socket may not be ready yet while vibe-mux boots
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return muxManager.socketClient.isConnected();
  };

  ipcMain.handle('orchestrator:tui:start', async (_e, cols: number, rows: number, cwd?: string) => {
    try {
      const tuiPty = muxManager.spawnMasterTUI(cols, rows, cwd);
      if (attachedTuiPty !== tuiPty) {
        attachedTuiPty = tuiPty;
        tuiPty.onData((data: string) => {
          sendToActiveWindow('orchestrator:tui:data', data);
        });
        tuiPty.onExit(() => {
          if (attachedTuiPty === tuiPty) attachedTuiPty = null;
          if (autoCreatedForPty === tuiPty) autoCreatedForPty = null;
        });
      }

      // Wait for socket readiness before issuing RPCs
      const ready = await waitForMuxSocket(4000);
      if (ready && autoCreatedForPty !== tuiPty) {
        autoCreatedForPty = tuiPty;
        // Auto-create an orchestrator pane in the first workspace once per TUI process
        void (async () => {
          try {
            // Brief yield to let VibeMux finish initializing its first workspace
            await new Promise((r) => setTimeout(r, 500));
            const existingOrchRaw = await muxManager.orchestratorList().catch(() => null);
            const existingOrchs = unwrapMuxField<unknown[]>(existingOrchRaw, 'orchestrators');
            if (Array.isArray(existingOrchs) && existingOrchs.length > 0) return;

            const wsRaw = await muxManager.socketClient.request<unknown>('workspace.list', {});
            const workspaces = unwrapMuxField<Array<{ workspace_id: string }>>(wsRaw, 'workspaces');
            if (Array.isArray(workspaces) && workspaces[0]?.workspace_id) {
              await muxManager.createOrchestrator({
                workspaceId: workspaces[0].workspace_id,
                focus: true,
                agentId: 'sisyphus',
                cwd,
              });
              log.info('[IPC] Auto-created orchestrator pane in VibeMux');
            }
          } catch (err: unknown) {
            log.warn('[IPC] Failed to auto-create orchestrator pane:', err);
          }
        })();
      }
      return true;
    } catch (err: unknown) {
      log.error('[IPC] Failed to start VibeMux TUI:', err);
      return false;
    }
  });

  ipcMain.on('orchestrator:tui:input', (_e, data: string) => {
    muxManager.getPty()?.write(data);
  });

  ipcMain.on('orchestrator:tui:resize', (_e, cols: number, rows: number) => {
    try { muxManager.getPty()?.resize(cols, rows); } catch (e) { log.warn(e); }
  });

  // ── VibeMux Socket API ─────────────────────────────────────────────────────

  ipcMain.handle('mux:workspace-list', async () => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.socketClient.request('workspace.list', {});
      const workspaces = unwrapMuxField<unknown[]>(result, 'workspaces');
      return { success: true, workspaces: Array.isArray(workspaces) ? workspaces : [] };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:workspace-create', async (_e, opts: { cwd?: string; label?: string } = {}) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.socketClient.request('workspace.create', opts);
      return { success: true, workspace: unwrapMuxField(result, 'workspace') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:workspace-close', async (_e, workspaceId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      await muxManager.socketClient.request('workspace.close', { workspace_id: workspaceId });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:tab-create', async (_e, opts: { workspace_id?: string; label?: string } = {}) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.socketClient.request('tab.create', opts);
      return { success: true, tab: unwrapMuxField(result, 'tab') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:tab-close', async (_e, tabId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      await muxManager.socketClient.request('tab.close', { tab_id: tabId });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:pane-split', async (_e, opts: { pane_id?: string; target_pane_id?: string; direction?: string; workspace_id?: string; cwd?: string; focus?: boolean }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const targetPaneId = opts.target_pane_id ?? opts.pane_id;
      const result = await muxManager.socketClient.request('pane.split', {
        target_pane_id: targetPaneId,
        direction: opts.direction ?? 'right',
        ...(opts.workspace_id ? { workspace_id: opts.workspace_id } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.focus !== undefined ? { focus: opts.focus } : {}),
      });
      return { success: true, pane: unwrapMuxField(result, 'pane') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:pane-run', async (_e, opts: { pane_id: string; command: string }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      await muxManager.socketClient.request('pane.send_text', { pane_id: opts.pane_id, text: opts.command + '\n' });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:pane-read', async (_e, opts: { pane_id: string; source?: string; lines?: number }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.socketClient.request('pane.read', {
        pane_id: opts.pane_id,
        source: opts.source ?? 'recent',
        lines: opts.lines ?? 50,
      });
      return { success: true, read: unwrapMuxField(result, 'read') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:pane-close', async (_e, paneId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      await muxManager.socketClient.request('pane.close', { pane_id: paneId });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:agent-start', async (_e, opts: { name: string; command?: string; argv?: string[]; workspace_id?: string; cwd?: string; tab_id?: string; focus?: boolean }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const argv = Array.isArray(opts.argv) && opts.argv.length > 0
        ? opts.argv
        : splitCommandArgs(String(opts.command ?? ''));
      const result = await muxManager.socketClient.request('agent.start', {
        name: opts.name,
        argv,
        ...(opts.workspace_id ? { workspace_id: opts.workspace_id } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.tab_id ? { tab_id: opts.tab_id } : {}),
        ...(opts.focus !== undefined ? { focus: opts.focus } : {}),
      });
      return { success: true, agent: unwrapMuxField(result, 'agent') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:agent-list', async () => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.socketClient.request('agent.list', {});
      const agents = unwrapMuxField<unknown[]>(result, 'agents');
      return { success: true, agents: Array.isArray(agents) ? agents : [] };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:agent-send', async (_e, opts: { agent_name?: string; target?: string; text: string }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const target = opts.target ?? opts.agent_name;
      await muxManager.socketClient.request('agent.send', { target, text: opts.text });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:pane-send-text', async (_e, opts: { pane_id: string; text: string }) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      await muxManager.socketClient.request('pane.send_text', { pane_id: opts.pane_id, text: opts.text });
      return { success: true };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  // ── VibeMux Orchestrator Socket API ────────────────────────────────────────────

  ipcMain.handle('mux:orchestrator-create', async (_e, opts: {
    workspace_id?: string;
    workspaceId?: string;
    tab_id?: string;
    tabId?: string;
    split_pane_id?: string;
    splitPaneId?: string;
    split_direction?: 'right' | 'down' | string;
    splitDirection?: 'right' | 'down';
    focus?: boolean;
    agent_id?: string;
    agentId?: string;
    cwd?: string;
  } = {}) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const rawDir = opts.splitDirection ?? opts.split_direction;
      const splitDirection: 'right' | 'down' | undefined =
        rawDir === 'right' || rawDir === 'down' ? rawDir : undefined;
      const result = await muxManager.createOrchestrator({
        workspaceId: opts.workspaceId ?? opts.workspace_id,
        tabId: opts.tabId ?? opts.tab_id,
        splitPaneId: opts.splitPaneId ?? opts.split_pane_id,
        splitDirection,
        focus: opts.focus,
        agentId: opts.agentId ?? opts.agent_id,
        cwd: opts.cwd,
      });
      return { success: true, orchestrator: unwrapMuxField(result, 'orchestrator') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-prompt', async (_e, orchestratorId: string, text: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorPrompt(orchestratorId, text);
      return { success: true, result };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-send', async (_e, orchestratorId: string, text: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorSend(orchestratorId, text);
      return { success: true, result };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-approve', async (_e, orchestratorId: string, toolCallId: string, approved: boolean) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorApprove(orchestratorId, toolCallId, approved);
      return { success: true, result };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-compact', async (_e, orchestratorId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorCompact(orchestratorId);
      return { success: true, result };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-abort', async (_e, orchestratorId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorAbort(orchestratorId);
      return { success: true, result };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-list', async () => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorList();
      const orchestrators = unwrapMuxField<unknown[]>(result, 'orchestrators');
      return { success: true, orchestrators: Array.isArray(orchestrators) ? orchestrators : [] };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('mux:orchestrator-get', async (_e, orchestratorId: string) => {
    try {
      if (!muxManager.socketClient.isConnected()) await muxManager.socketClient.connect();
      const result = await muxManager.orchestratorGet(orchestratorId);
      return { success: true, orchestrator: unwrapMuxField(result, 'orchestrator') };
    } catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  // ── VibeMux Orchestrator event forwarding ────────────────────────────────────

  // Forward orchestrator status change events from the socket to the renderer
  muxManager.socketClient.on('orchestrator.status_changed', (data: unknown) => {
    sendToActiveWindow('mux:orchestrator-status-changed', data);
  });

  // Forward orchestrator message events from the socket to the renderer
  muxManager.socketClient.on('orchestrator.message', (data: unknown) => {
    sendToActiveWindow('mux:orchestrator-message', data);
  });

  // ─── TMUX Sessions ─────────────────────────────────────────────────────────
  ipcMain.handle('tmux:sessions', async () => {
    try {
      const { getTMuxManager } = await import('../tmux-manager');
      const tmux = getTMuxManager();
      if (!tmux.isAvailable) return [];
      return tmux.listSessions();
    } catch (_err: unknown) {
      return [];
    }
  });

  // ─── CLI Agent Launch ──────────────────────────────────────────────────────
  ipcMain.handle('cli:launch', async (_event, options: { sessionName: string; command: string; cwd: string }) => {
    try {
      const { getTMuxManager } = await import('../tmux-manager');
      const tmux = getTMuxManager();

      if (!tmux.isAvailable) {
        const distDir = path.resolve(__dirname, '..', '..');
        const cliPath = path.join(distDir, 'cli', 'vibe-cli.js');
        const rawArgs = splitCommandArgs(String(options.command ?? ''));
        // Strip leading binary/script token(s) if options.command was a full shell invocation
        let cliArgs = rawArgs;
        if (cliArgs.length > 0 && /^(?:node|vibe|vibe-cli)$/i.test(path.basename(cliArgs[0]))) {
          cliArgs = cliArgs.slice(1);
        }
        if (cliArgs.length > 0 && /vibe(?:-cli)?\.js$/i.test(cliArgs[0])) {
          cliArgs = cliArgs.slice(1);
        }
        const proc = spawn(process.execPath, [cliPath, ...cliArgs], {
          cwd: options.cwd,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: 'inherit',
          detached: true,
        });
        proc.unref();
        return { success: true, sessionName: options.sessionName, method: 'spawn' };
      }

      // Create TMUX session for CLI agent and use the sanitized session name returned
      const sanitizedSessionName = tmux.createSession({
        name: options.sessionName,
        cwd: options.cwd,
        timeoutMs: 3600000, // 1 hour
      });

      // Send the command to start the CLI
      tmux.sendKeys(sanitizedSessionName, options.command + ' || read -p "Press Enter to exit..."');

      log.info('[IPC] CLI agent launched in TMUX session: ' + sanitizedSessionName);
      return { success: true, sessionName: sanitizedSessionName, method: 'tmux' };
    } catch (err: unknown) {
      log.error('[IPC] CLI launch failed:', err);
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('tmux:attach', async (_event, sessionName: string) => {
    try {
      const terminalEmulator = process.env.TERM_PROGRAM || process.env.TERM || 'xterm';
      const terminals = [terminalEmulator, 'konsole', 'gnome-terminal', 'xfce4-terminal', 'xterm', 'st'];
      const args = ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', sessionName];
      let launched = false;

      for (const term of terminals) {
        if (spawnDetachedTerminal(term, args)) {
          launched = true;
          break;
        }
      }

      if (!launched) {
        return { success: false, error: 'No supported terminal emulator found on PATH' };
      }

      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('tmux:kill', async (_event, sessionName: string) => {
    try {
      const { getTMuxManager } = await import('../tmux-manager');
      const tmux = getTMuxManager();
      tmux.killSession(sessionName);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('terminal:launch-tmux', async (_event, sessionName?: string, terminalType?: string) => {
    try {
      const { getTMuxManager } = await import('../tmux-manager');
      const tmux = getTMuxManager();

      if (!tmux.isAvailable) {
        return { success: false, error: 'tmux is not installed' };
      }

      const requestedName = sessionName || `vibe-terminal-${Date.now()}`;
      const existingSessions = tmux.listSessions().map(s => s.name);
      const name = existingSessions.includes(requestedName)
        ? requestedName
        : tmux.createSession({ name: requestedName, cwd: process.cwd(), timeoutMs: 86400000 });

      const ALLOWED_TERMINALS: Record<string, (targetSession: string) => string[]> = {
        ghostty: (targetSession) => ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        kitty: (targetSession) => ['tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        alacritty: (targetSession) => ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        wezterm: (targetSession) => ['start', '--', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        konsole: (targetSession) => ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        'gnome-terminal': (targetSession) => ['--', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
        xterm: (targetSession) => ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession],
      };
      const buildAttachArgs = (term: string, targetSession: string): string[] => {
        if (Object.prototype.hasOwnProperty.call(ALLOWED_TERMINALS, term)) {
          return ALLOWED_TERMINALS[term](targetSession);
        }
        return ['-e', 'tmux', '-L', TMUX_SOCKET, 'attach-session', '-t', targetSession];
      };

      const terminalEmulator = process.env.TERM_PROGRAM || process.env.TERM || 'xterm';
      const requestedTerminal = typeof terminalType === 'string' ? terminalType.trim().toLowerCase() : '';
      const resolvedRequested =
        requestedTerminal &&
        requestedTerminal !== 'auto' &&
        Object.prototype.hasOwnProperty.call(ALLOWED_TERMINALS, requestedTerminal)
          ? requestedTerminal
          : '';
      const terminals = Array.from(
        new Set([
          ...(resolvedRequested ? [resolvedRequested] : []),
          terminalEmulator,
          'konsole',
          'gnome-terminal',
          'xfce4-terminal',
          'xterm',
          'st',
        ]),
      );
      let launched = false;

      for (const term of terminals) {
        if (spawnDetachedTerminal(term, buildAttachArgs(term, name))) {
          launched = true;
          break;
        }
      }

      if (!launched) {
        return { success: false, error: 'No supported terminal emulator found on PATH' };
      }

      log.info('[IPC] Launched tmux terminal session: ' + name);
      return { success: true, sessionName: name };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Tmux Config Persistence ────────────────────────────────────────────────

  ipcMain.handle('tmux:save-config', async (_event, config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => {
    try {
      ensureVibeDir();
      fs.writeFileSync(TMUX_CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
      log.info('[IPC] tmux config saved to', TMUX_CONFIG_PATH);
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('tmux:load-config', async () => {
    try {
      if (!fs.existsSync(TMUX_CONFIG_PATH)) return { success: true, config: null };
      const raw = fs.readFileSync(TMUX_CONFIG_PATH, 'utf-8');
      return { success: true, config: JSON.parse(raw) };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('tmux:apply-config', async (_event, config: { prefix?: string; keyBindings?: Array<{ key: string; action: string }> }) => {
    try {
      const prefix = config.prefix || 'C-b';
      if (!/^(C-[a-z]|M-[a-z]|F[1-9]|F1[0-2])$/.test(prefix)) {
        return { success: false, error: `Invalid tmux prefix: ${prefix}` };
      }

      const bindings = config.keyBindings ?? [];
      const FORBIDDEN_BINDING_RE = /[\r\n;]|#\(|\b(?:run-shell|if-shell)\b/i;
      for (const b of bindings) {
        if (typeof b?.key !== 'string' || !b.key.trim() || /[\s\r\n;]/.test(b.key) || FORBIDDEN_BINDING_RE.test(b.key)) {
          return { success: false, error: `Invalid tmux key binding key: ${String(b?.key)}` };
        }
        if (typeof b?.action !== 'string' || !b.action.trim() || FORBIDDEN_BINDING_RE.test(b.action)) {
          return { success: false, error: `Invalid tmux key binding action: ${String(b?.action)}` };
        }
      }

      // Build ~/.tmux.conf content
      const lines: string[] = [
        '# Generated by Vibe — Terminal Settings',
        `set-option -g prefix ${prefix}`,
        'unbind C-b',
        `bind-key ${prefix} send-prefix`,
        'set -g base-index 1',
        'setw -g pane-base-index 1',
        'set -g renumber-windows on',
        'set -g mouse on',
        'set -sg escape-time 0',
        'set -g default-terminal "tmux-256color"',
        'set-option -ga terminal-overrides ",xterm-256color:Tc"',
        '',
        '# Custom key bindings',
        ...bindings.map(b => `bind-key ${b.key} ${b.action}`),
      ];

      const confContent = lines.join('\n') + '\n';
      fs.writeFileSync(TMUX_CONF_PATH, confContent, 'utf-8');
      log.info('[IPC] ~/.tmux.conf written');

      // Persist the config to disk as well
      ensureVibeDir();
      fs.writeFileSync(TMUX_CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');

      // Source the new config in any running tmux server (best-effort)
      try {
        spawnSync('tmux', ['source-file', TMUX_CONF_PATH], { timeout: 3000 });
        log.info('[IPC] ~/.tmux.conf sourced in running tmux server');
      } catch (_sourceErr: unknown) {
        // tmux not running — config will take effect when next session starts
        void _sourceErr;
      }

      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('terminal:save-prefs', async (_event, prefs: { emulator: string; ghosttyConfig?: Record<string, string> }) => {
    try {
      ensureVibeDir();
      fs.writeFileSync(TERMINAL_PREFS_PATH, JSON.stringify(prefs, null, 2), 'utf-8');
      log.info('[IPC] terminal prefs saved to', TERMINAL_PREFS_PATH);

      // If Ghostty config is present, write ~/.config/ghostty/config (best-effort)
      if (prefs.ghosttyConfig && Object.keys(prefs.ghosttyConfig).length > 0) {
        const ghosttyDir  = path.join(os.homedir(), '.config', 'ghostty');
        const ghosttyConf = path.join(ghosttyDir, 'config');
        try {
          if (!fs.existsSync(ghosttyDir)) fs.mkdirSync(ghosttyDir, { recursive: true });
          const existing = fs.existsSync(ghosttyConf) ? fs.readFileSync(ghosttyConf, 'utf-8') : '';
          // Replace only the Vibe-managed section between markers, preserving content before AND after
          const MARKER_START = '# -- Vibe managed start --';
          const MARKER_END   = '# -- Vibe managed end --';
          const markerStart  = existing.indexOf(MARKER_START);
          const markerEnd    = markerStart >= 0 ? existing.indexOf(MARKER_END, markerStart) : -1;
          const preamble = markerStart >= 0 ? existing.slice(0, markerStart).trimEnd() : existing.trimEnd();
          const suffix = markerEnd >= 0 ? existing.slice(markerEnd + MARKER_END.length).replace(/^\r?\n/, '') : '';
          const vibeBlock = [
            MARKER_START,
            ...Object.entries(prefs.ghosttyConfig).map(([k, v]) => `${k} = ${v}`),
            MARKER_END,
          ].join('\n');
          const parts: string[] = [];
          if (preamble) parts.push(preamble);
          parts.push(vibeBlock);
          if (suffix.trim().length > 0) parts.push(suffix.trimEnd());
          fs.writeFileSync(ghosttyConf, parts.join('\n') + '\n', 'utf-8');
          log.info('[IPC] Ghostty config written to', ghosttyConf);
        } catch (_ghosttyErr: unknown) {
          // Non-fatal — Ghostty not installed or config dir not writable
          void _ghosttyErr;
        }
      }

      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('terminal:load-prefs', async () => {
    try {
      if (!fs.existsSync(TERMINAL_PREFS_PATH)) return { success: true, prefs: null };
      const raw = fs.readFileSync(TERMINAL_PREFS_PATH, 'utf-8');
      return { success: true, prefs: JSON.parse(raw) };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });
}
