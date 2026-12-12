import { ipcMain, BrowserWindow, dialog } from 'electron';
import { execSync, execFileSync, execFile, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import * as publishEngine from '../publish/publish-engine';
import type { PublishConfig } from '../publish/publish-types';
import { isPathAllowed, pathDeniedMessage, realpathOfTarget } from '../orchestrator/tools/path-jail';
import { loadProviderSettings } from '../orchestrator/settings-persistence';
import { errMsg, setActiveWindow, getActiveWindow, sendToActiveWindow } from './shared';

function expandHome(filePath: string): string {
  const home = os.homedir();
  if (filePath === '~') return home;
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(home, filePath.slice(2));
  }
  return filePath;
}

/** Check if a path targets a hard-blocked sensitive location (follows symlinks). */
export function checkAgentSensitivePath(filePath: string, cwd?: string): string | null {
  const expanded = expandHome(filePath);
  const resolved = cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
  const real = realpathOfTarget(resolved);
  const candidates = real !== resolved ? [resolved, real] : [resolved];

  const home = os.homedir();
  const homeEsc = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const realHome = realpathOfTarget(home);
  const realHomeEsc = realHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homeGroup = realHome !== home ? `(?:${homeEsc}|${realHomeEsc})` : homeEsc;

  const sensitivePatterns: Array<{ pattern: RegExp; label: string }> = [
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.ssh(?:[/\\\\]|$)`), label: '~/.ssh' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.gnupg(?:[/\\\\]|$)`), label: '~/.gnupg' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.aws(?:[/\\\\]|$)`), label: '~/.aws' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe_config\\.json$`), label: '~/.vibe_config.json' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe(?:[/\\\\]|$)`), label: '~/.vibe' },
    { pattern: /^\/etc\/shadow(?:\/|$)/, label: '/etc/shadow' },
    { pattern: /^\/etc\/gshadow(?:\/|$)/, label: '/etc/gshadow' },
    { pattern: /^\/etc\/passwd(?:\/|$)/, label: '/etc/passwd' },
    { pattern: /^\/etc\/sudoers(?:\/|$)/, label: '/etc/sudoers' },
    { pattern: /^\/etc\/ssh(?:\/|$)/, label: '/etc/ssh' },
  ];

  for (const candidate of candidates) {
    for (const { pattern, label } of sensitivePatterns) {
      if (pattern.test(candidate)) return label;
    }
  }
  return null;
}

function getAgentJailContext(cwd?: string): { cwd: string; pathJailOverride: boolean } {
  let pathJailOverride = false;
  try {
    pathJailOverride = loadProviderSettings().pathJailOverride === true;
  } catch {
    pathJailOverride = false;
  }
  return { cwd: cwd || process.cwd(), pathJailOverride };
}

function execGitAsync(
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        encoding: 'utf-8',
        timeout: timeoutMs,
        maxBuffer: 5 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as Error & { stdout?: string; stderr?: string };
          e.stdout = stdout;
          e.stderr = stderr;
          reject(e);
        } else {
          resolve({ stdout: stdout || '', stderr: stderr || '' });
        }
      },
    );
  });
}

/**
 * Check if buffer contains binary data by looking for null bytes in first 8KB
 */
function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Generate hex dump from buffer
 */
function hexDump(buf: Buffer, maxBytes: number = 1024 * 1024): string {
  const HEX_BYTES_PER_LINE = 16;
  const lines: string[] = [];
  const len = Math.min(buf.length, maxBytes);

  for (let offset = 0; offset < len; offset += HEX_BYTES_PER_LINE) {
    const slice = buf.subarray(offset, Math.min(offset + HEX_BYTES_PER_LINE, len));
    const hex = Array.from(slice).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(slice).map(b => (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : '.').join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(HEX_BYTES_PER_LINE * 3 - 1)}  |${ascii}|`);
  }

  if (buf.length > maxBytes) {
    lines.push(`\n... (${buf.length} bytes total, showing first ${maxBytes})`);
  }

  return lines.join('\n');
}

export function registerFileHandlers(mainWindow: BrowserWindow): void {
  if (mainWindow) setActiveWindow(mainWindow);

  // ─── File operations ─────────────────────────────────────────────────────

  ipcMain.handle('file:read', async (_e, filePath: string) => {
    try {
      const buf = await fs.promises.readFile(filePath);
      const isBinary = isBinaryBuffer(buf);

      if (isBinary) {
        // For binary files, return hex dump with flag
        const hexContent = hexDump(buf);
        return {
          success: true,
          content: hexContent,
          isBinary: true,
          fileSize: buf.length,
          message: `Binary file (${buf.length.toLocaleString()} bytes). Showing hex dump.`,
        };
      }

      // For text files, decode as UTF-8
      const content = buf.toString('utf-8');
      return { success: true, content, isBinary: false };
    } catch (err: unknown) {
      log.error('file:read', err);
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('file:write', async (_e, filePath: string, content: string) => {
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, content, 'utf-8');
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('file:exists', async (_e, filePath: string) => {
    try {
      await fs.promises.access(filePath);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('file:rename', async (_e, oldPath: string, newPath: string) => {
    try {
      if (!oldPath || !newPath || typeof oldPath !== 'string' || typeof newPath !== 'string') {
        return { success: false, error: 'Invalid path' };
      }
      const resolvedOld = path.resolve(oldPath);
      const resolvedNew = path.resolve(newPath);
      if (resolvedOld === '/' || resolvedNew === '/' || resolvedOld === resolvedNew) {
        return { success: false, error: 'Refused unsafe rename target' };
      }
      await fs.promises.rename(resolvedOld, resolvedNew);
      return { success: true, path: resolvedNew };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('file:delete', async (_e, targetPath: string) => {
    try {
      if (!targetPath || typeof targetPath !== 'string') {
        return { success: false, error: 'Invalid path' };
      }
      const resolved = path.resolve(targetPath);
      const home = path.resolve(process.env.HOME || '/');
      if (resolved === '/' || resolved === home || resolved.length <= 3) {
        return { success: false, error: 'Refused to delete root or home directory' };
      }
      await fs.promises.rm(resolved, { recursive: true, force: false });
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('file:list-dir', async (_e, dirPath: string) => {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const files = await Promise.all(entries.map(async e => {
        const fullPath = path.join(dirPath, e.name);
        let size = 0;
        if (e.isFile()) {
          try {
            size = (await fs.promises.stat(fullPath)).size;
          } catch {
            // Skip stat failures on broken symlinks or inaccessible entries
            size = 0;
          }
        }
        return {
          name: e.name,
          isDirectory: e.isDirectory(),
          path: fullPath,
          size,
        };
      }));
      return { success: true, files };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // Recursive project file list for quick-open (Ctrl+P). Capped + ignores heavy dirs.
  ipcMain.handle('file:list-all', async (_e, root: string) => {
    const IGNORE = new Set(['node_modules', '.git', 'dist', 'release', 'target', '.venv', '__pycache__', '.next', 'build', 'coverage', '.cache']);
    const MAX = 5000;
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      if (out.length >= MAX) return;
      let entries: fs.Dirent[];
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (out.length >= MAX) return;
        if (e.name.startsWith('.') && e.name !== '.env') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (IGNORE.has(e.name)) continue;
          await walk(full);
        } else if (e.isFile()) {
          out.push(path.relative(root, full));
        }
      }
    };
    try {
      await walk(root);
      return { success: true, files: out, truncated: out.length >= MAX };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('file:stat', async (_e, filePath: string) => {
    try {
      const s = await fs.promises.stat(filePath);
      return { success: true, stats: {
        size: s.size,
        isFile: s.isFile(),
        isDirectory: s.isDirectory(),
        modified: s.mtime.toISOString(),
        created: s.birthtime.toISOString(),
      }};
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Dialogs ──────────────────────────────────────────────────────────────

  ipcMain.handle('dialog:open-file', async (_e, opts: Electron.OpenDialogOptions) => {
    const win = getActiveWindow();
    return win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts);
  });
  ipcMain.handle('dialog:save-file', async (_e, opts: Electron.SaveDialogOptions) => {
    const win = getActiveWindow();
    return win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts);
  });

  // Show a directory picker and broadcast it as a project open (file-tree root + orchestrator cwd).
  ipcMain.handle('dialog:open-project', async () => {
    const win = getActiveWindow();
    const r = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (!r.canceled && r.filePaths.length > 0) sendToActiveWindow('folder:open', r.filePaths[0]);
    return r;
  });
  // Show a file picker and broadcast it through the same file-open path the menu uses.
  ipcMain.handle('dialog:open-file-emit', async () => {
    const win = getActiveWindow();
    const r = win
      ? await dialog.showOpenDialog(win, { properties: ['openFile'] })
      : await dialog.showOpenDialog({ properties: ['openFile'] });
    if (!r.canceled && r.filePaths.length > 0) sendToActiveWindow('file:open', r.filePaths[0]);
    return r;
  });

  // ─── Agent file & search tools ────────────────────────────────────────────

  ipcMain.handle('agent:read-file', async (_e, filePath: string) => {
    try {
      const ctx = getAgentJailContext();
      const expanded = expandHome(filePath);
      const blocked = checkAgentSensitivePath(expanded, ctx.cwd);
      if (blocked) {
        return { success: false, error: `Access denied: reading sensitive path ${blocked} is blocked.` };
      }
      if (!isPathAllowed(expanded, ctx, 'read')) {
        return { success: false, error: pathDeniedMessage(filePath, ctx, 'path') };
      }
      const content = await fs.promises.readFile(path.resolve(ctx.cwd, expanded), 'utf-8');
      return { success: true, content };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('agent:write-file', async (_e, filePath: string, content: string) => {
    try {
      const ctx = getAgentJailContext();
      const expanded = expandHome(filePath);
      const blocked = checkAgentSensitivePath(expanded, ctx.cwd);
      if (blocked) {
        return { success: false, error: `Access denied: writing sensitive path ${blocked} is blocked.` };
      }
      if (!isPathAllowed(expanded, ctx, 'write')) {
        return { success: false, error: pathDeniedMessage(filePath, ctx, 'path') };
      }
      const target = path.resolve(ctx.cwd, expanded);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, content, 'utf-8');
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('agent:search-code', async (_e, query: string, directory?: string, filePattern?: string) => {
    try {
      const ctx = getAgentJailContext();
      const rawDir = directory ?? ctx.cwd;
      const expandedDir = expandHome(rawDir);
      const blocked = checkAgentSensitivePath(expandedDir, ctx.cwd);
      if (blocked) {
        return { success: false, error: `Access denied: searching sensitive path ${blocked} is blocked.`, result: '' };
      }
      if (!isPathAllowed(expandedDir, ctx, 'read')) {
        return { success: false, error: pathDeniedMessage(rawDir, ctx, 'directory'), result: '' };
      }
      const dir = path.resolve(ctx.cwd, expandedDir);
      const args = ['-rn'];
      if (filePattern) args.push('--include=' + filePattern);
      args.push('--', query, dir);
      const proc = spawnSync('grep', args, {
        encoding: 'utf-8',
        maxBuffer: 2 * 1024 * 1024,
        cwd: dir,
        timeout: 15000,
      });
      const result = (proc.stdout || '').split('\n').slice(0, 100).join('\n');
      return { success: true, result: result || '(no matches)' };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err), result: '' };
    }
  });

  // ─── Git operations ──────────────────────────────────────────────────────

  ipcMain.handle('git:status', async (_e, cwd: string) => {
    try {
      const short  = execSync('git status --porcelain', { cwd, encoding: 'utf-8' });
      const branch = execSync('git branch --show-current 2>/dev/null || git rev-parse --abbrev-ref HEAD 2>/dev/null || echo ""', { cwd, encoding: 'utf-8' }).trim();
      return { success: true, short, branch };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:diff', async (_e, cwd: string, staged: boolean) => {
    try {
      const cmd  = staged ? 'git diff --staged' : 'git diff';
      const diff = execSync(cmd, { cwd, encoding: 'utf-8', maxBuffer: 5 * 1024 * 1024 });
      return { success: true, diff };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:log', async (_e, cwd: string) => {
    try {
      const gitLog = execSync('git log --oneline -30 --decorate', { cwd, encoding: 'utf-8' });
      return { success: true, log: gitLog };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:stage', async (_e, cwd: string, files: string[]) => {
    try {
      execFileSync('git', ['add', '--', ...files], { cwd });
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:unstage', async (_e, cwd: string, files: string[]) => {
    try {
      let hasHead = true;
      try {
        execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, stdio: 'ignore' });
      } catch {
        hasHead = false;
      }
      if (hasHead) {
        execFileSync('git', ['reset', '-q', 'HEAD', '--', ...files], { cwd });
      } else {
        // 0-commit repo: HEAD does not exist yet — remove from index via git rm --cached
        execFileSync('git', ['rm', '--cached', '-q', '-r', '--', ...files], { cwd });
      }
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:commit', async (_e, cwd: string, message: string) => {
    try {
      const output = execFileSync('git', ['commit', '-m', message], { cwd, encoding: 'utf-8' });
      return { success: true, output };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:branches', async (_e, cwd: string) => {
    try {
      const output  = execSync('git branch -a', { cwd, encoding: 'utf-8' });
      const current = execSync('git branch --show-current 2>/dev/null || echo ""', { cwd, encoding: 'utf-8' }).trim();
      return { success: true, output, current };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:checkout', async (_e, cwd: string, branch: string) => {
    try {
      if (typeof branch !== 'string' || !branch.trim() || branch.trim().startsWith('-')) {
        return { success: false, error: `Invalid branch name: ${String(branch)}` };
      }
      const output = execFileSync('git', ['checkout', branch.trim()], { cwd, encoding: 'utf-8' });
      return { success: true, output };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // Remote operations. git writes progress/errors to stderr, so surface that.
  const gitErr = (err: unknown): string => {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const s = (e.stderr ?? '').toString().trim() || (e.stdout ?? '').toString().trim();
    return s || errMsg(err);
  };
  // Deterministic precondition: the current branch must have a configured upstream.
  const hasUpstream = (cwd: string): boolean => {
    try {
      execFileSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd, stdio: 'ignore' });
      return true;
    } catch { return false; }
  };

  // Return a file's content at HEAD (for in-editor diff + gutter). Resolves the repo
  // root from the file's directory, so callers only need the absolute path.
  ipcMain.handle('git:file-at-head', async (_e, absPath: string) => {
    try {
      const dir = path.dirname(absPath);
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim();
      const rel = path.relative(root, absPath);
      const content = execFileSync('git', ['-C', root, 'show', `HEAD:${rel}`], { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
      return { success: true, content };
    } catch {
      // Untracked/new file, not a repo, or no HEAD — treat as "no original".
      return { success: false };
    }
  });

  // git blame (porcelain) for inline blame annotations.
  ipcMain.handle('git:blame', async (_e, absPath: string) => {
    try {
      const dir = path.dirname(absPath);
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim();
      const rel = path.relative(root, absPath);
      const blame = execFileSync('git', ['-C', root, 'blame', '--porcelain', '--', rel], { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024 });
      return { success: true, blame };
    } catch {
      return { success: false };
    }
  });

  // Unified diff of one file (working vs index) — source of truth for hunk staging.
  ipcMain.handle('git:diff-file', async (_e, absPath: string) => {
    try {
      const dir = path.dirname(absPath);
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim();
      const rel = path.relative(root, absPath);
      const diff = execFileSync('git', ['-C', root, 'diff', '--', rel], { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024 });
      return { success: true, diff };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // Apply a (single-hunk) patch to the index (stage) or reverse it on the working tree (revert).
  ipcMain.handle('git:apply-patch', async (_e, absPath: string, patch: string, mode: 'stage' | 'revert' | 'unstage') => {
    let tmp = '';
    try {
      const dir = path.dirname(absPath);
      const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf-8' }).trim();
      tmp = path.join(os.tmpdir(), `vibe-hunk-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`);
      await fs.promises.writeFile(tmp, patch.endsWith('\n') ? patch : patch + '\n');
      const args = ['-C', root, 'apply'];
      if (mode === 'stage') args.push('--cached');
      else if (mode === 'unstage') args.push('--cached', '-R');
      else if (mode === 'revert') args.push('-R');
      args.push(tmp);
      execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { success: true };
    } catch (err: unknown) {
      const e = err as { stderr?: Buffer | string; message?: string };
      return { success: false, error: (e.stderr ?? '').toString().trim() || e.message || String(err) };
    } finally {
      if (tmp) { try { await fs.promises.unlink(tmp); } catch { /* ignore */ } }
    }
  });

  ipcMain.handle('git:fetch', async (_e, cwd: string) => {
    try {
      const { stdout, stderr } = await execGitAsync(['fetch', '--all', '--prune'], cwd);
      const output = (stdout || stderr).trim();
      return { success: true, output: output || 'Fetched.' };
    } catch (err: unknown) {
      return { success: false, error: gitErr(err) };
    }
  });

  ipcMain.handle('git:pull', async (_e, cwd: string) => {
    if (!hasUpstream(cwd)) {
      return { success: false, error: 'No upstream configured for the current branch. Set one with: git branch --set-upstream-to=<remote>/<branch>' };
    }
    try {
      const { stdout, stderr } = await execGitAsync(['pull', '--ff-only'], cwd);
      const output = (stdout || stderr).trim();
      return { success: true, output: output || 'Already up to date.' };
    } catch (err: unknown) {
      return { success: false, error: gitErr(err) };
    }
  });

  ipcMain.handle('git:push', async (_e, cwd: string) => {
    if (!hasUpstream(cwd)) {
      return { success: false, error: 'No upstream configured for the current branch. Push explicitly first with: git push -u <remote> <branch>' };
    }
    try {
      const { stdout, stderr } = await execGitAsync(['push'], cwd);
      const output = (stdout || stderr).trim();
      return { success: true, output: output || 'Pushed.' };
    } catch (err: unknown) {
      return { success: false, error: gitErr(err) };
    }
  });

  // ─── Sanitized GitHub publish (deterministic allowlist + marker gate) ──────
  // Token is NEVER persisted — passed per-call so a human is in the loop for every
  // public push. detect = propose-only; preview = dry-run; run = gate-guarded publish.

  ipcMain.handle('git:publish-load-config', async (_e, cwd: string) => {
    try { return { success: true, config: publishEngine.loadConfig(cwd) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-save-config', async (_e, cwd: string, config: PublishConfig) => {
    try { publishEngine.saveConfig(cwd, config); return { success: true }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-detect', async (_e, cwd: string) => {
    try { return { success: true, result: await publishEngine.detect(cwd) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-preview', async (_e, cwd: string, config: PublishConfig) => {
    try { return { success: true, preview: await publishEngine.preview(cwd, config) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-run', async (_e, cwd: string, config: PublishConfig, token: string) => {
    try { return { success: true, result: await publishEngine.publish(cwd, config, token) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-registry-list', async () => {
    try { return { success: true, registry: publishEngine.listRegistry() }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-import', async (_e, cwd: string, githubRepo: string) => {
    try { return { success: true, registry: publishEngine.importRepo(cwd, githubRepo), imported: publishEngine.isImported(cwd) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });

  ipcMain.handle('git:publish-eject', async (_e, cwd: string) => {
    try { return { success: true, registry: publishEngine.ejectRepo(cwd), imported: publishEngine.isImported(cwd) }; }
    catch (err: unknown) { return { success: false, error: err instanceof Error ? err.message : String(err) }; }
  });
}
