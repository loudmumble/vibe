import { ipcMain, BrowserWindow, dialog } from 'electron';
import { execSync, execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import * as publishEngine from '../publish/publish-engine';
import type { PublishConfig } from '../publish/publish-types';
import { errMsg } from './shared';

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

  ipcMain.handle('file:list-dir', async (_e, dirPath: string) => {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const files = await Promise.all(entries.map(async e => {
        const fullPath = path.join(dirPath, e.name);
        return {
          name: e.name,
          isDirectory: e.isDirectory(),
          path: fullPath,
          size: e.isFile() ? (await fs.promises.stat(fullPath)).size : 0,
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

  ipcMain.handle('dialog:open-file',  async (_e, opts: Electron.OpenDialogOptions) => dialog.showOpenDialog(mainWindow!, opts));
  ipcMain.handle('dialog:save-file',  async (_e, opts: Electron.SaveDialogOptions) => dialog.showSaveDialog(mainWindow!, opts));

  // Show a directory picker and broadcast it as a project open (file-tree root + orchestrator cwd).
  ipcMain.handle('dialog:open-project', async () => {
    const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
    if (!r.canceled && r.filePaths.length > 0) mainWindow?.webContents.send('folder:open', r.filePaths[0]);
    return r;
  });
  // Show a file picker and broadcast it through the same file-open path the menu uses.
  ipcMain.handle('dialog:open-file-emit', async () => {
    const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile'] });
    if (!r.canceled && r.filePaths.length > 0) mainWindow?.webContents.send('file:open', r.filePaths[0]);
    return r;
  });

  // ─── Agent file & search tools ────────────────────────────────────────────

  ipcMain.handle('agent:read-file', async (_e, filePath: string) => {
    try {
      const content = await fs.promises.readFile(filePath, 'utf-8');
      return { success: true, content };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('agent:write-file', async (_e, filePath: string, content: string) => {
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, content, 'utf-8');
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('agent:search-code', async (_e, query: string, directory?: string, filePattern?: string) => {
    try {
      const dir = directory ?? process.cwd();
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
      execFileSync('git', ['reset', '-q', 'HEAD', '--', ...files], { cwd });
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
      const output = execFileSync('git', ['checkout', branch], { cwd, encoding: 'utf-8' });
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
      const output = execFileSync('git', ['fetch', '--all', '--prune'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { success: true, output: (output || '').trim() || 'Fetched.' };
    } catch (err: unknown) {
      return { success: false, error: gitErr(err) };
    }
  });

  ipcMain.handle('git:pull', async (_e, cwd: string) => {
    if (!hasUpstream(cwd)) {
      return { success: false, error: 'No upstream configured for the current branch. Set one with: git branch --set-upstream-to=<remote>/<branch>' };
    }
    try {
      const output = execFileSync('git', ['pull', '--ff-only'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { success: true, output: (output || '').trim() || 'Already up to date.' };
    } catch (err: unknown) {
      return { success: false, error: gitErr(err) };
    }
  });

  ipcMain.handle('git:push', async (_e, cwd: string) => {
    if (!hasUpstream(cwd)) {
      return { success: false, error: 'No upstream configured for the current branch. Push explicitly first with: git push -u <remote> <branch>' };
    }
    try {
      const output = execFileSync('git', ['push'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { success: true, output: (output || '').trim() || 'Pushed.' };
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
