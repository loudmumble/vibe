import { ipcMain, BrowserWindow, dialog } from 'electron';
import { execFile } from 'child_process';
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

const STATIC_SENSITIVE_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /^\/etc\/shadow(?:\/|$)/, label: '/etc/shadow' },
  { pattern: /^\/etc\/gshadow(?:\/|$)/, label: '/etc/gshadow' },
  { pattern: /^\/etc\/passwd(?:\/|$)/, label: '/etc/passwd' },
  { pattern: /^\/etc\/sudoers(?:\/|$)/, label: '/etc/sudoers' },
  { pattern: /^\/etc\/ssh(?:\/|$)/, label: '/etc/ssh' },
];
let cachedSensitiveHomeKey = '';
let cachedSensitivePatterns: Array<{ pattern: RegExp; label: string }> = [];

function getSensitivePatternsForHome(): ReadonlyArray<{ pattern: RegExp; label: string }> {
  const home = os.homedir();
  const realHome = realpathOfTarget(home);
  const key = `${home}\0${realHome}`;
  if (key === cachedSensitiveHomeKey && cachedSensitivePatterns.length > 0) {
    return cachedSensitivePatterns;
  }
  const homeEsc = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const realHomeEsc = realHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homeGroup = realHome !== home ? `(?:${homeEsc}|${realHomeEsc})` : homeEsc;
  cachedSensitiveHomeKey = key;
  cachedSensitivePatterns = [
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.ssh(?:[/\\\\]|$)`), label: '~/.ssh' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.gnupg(?:[/\\\\]|$)`), label: '~/.gnupg' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.aws(?:[/\\\\]|$)`), label: '~/.aws' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe_config\\.json$`), label: '~/.vibe_config.json' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe(?:[/\\\\]|$)`), label: '~/.vibe' },
    ...STATIC_SENSITIVE_PATTERNS,
  ];
  return cachedSensitivePatterns;
}

/** Check if a path targets a hard-blocked sensitive location (follows symlinks). */
export function checkAgentSensitivePath(filePath: string, cwd?: string): string | null {
  const expanded = expandHome(filePath);
  const resolved = cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
  const real = realpathOfTarget(resolved);
  const candidates = real !== resolved ? [resolved, real] : [resolved];
  const sensitivePatterns = getSensitivePatternsForHome();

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
  cwd: string | undefined,
  timeoutMs = 60_000,
  maxBuffer = 5 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        ...(cwd ? { cwd } : {}),
        encoding: 'utf-8',
        timeout: timeoutMs,
        maxBuffer,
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

const MAX_BINARY_HEX_READ_BYTES = 1024 * 1024;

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
function hexDump(buf: Buffer, maxBytes: number = MAX_BINARY_HEX_READ_BYTES, totalBytes?: number): string {
  const HEX_BYTES_PER_LINE = 16;
  const lines: string[] = [];
  const len = Math.min(buf.length, maxBytes);

  for (let offset = 0; offset < len; offset += HEX_BYTES_PER_LINE) {
    const slice = buf.subarray(offset, Math.min(offset + HEX_BYTES_PER_LINE, len));
    const hex = Array.from(slice).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(slice).map(b => (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : '.').join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex.padEnd(HEX_BYTES_PER_LINE * 3 - 1)}  |${ascii}|`);
  }

  const effectiveTotal = totalBytes ?? buf.length;
  if (effectiveTotal > maxBytes) {
    lines.push(`\n... (${effectiveTotal} bytes total, showing first ${maxBytes})`);
  }

  return lines.join('\n');
}

export function registerFileHandlers(mainWindow: BrowserWindow): void {
  if (mainWindow) setActiveWindow(mainWindow);

  // ─── File operations ─────────────────────────────────────────────────────

  ipcMain.handle('file:read', async (_e, filePath: string) => {
    try {
      const PROBE_BYTES = 8192;
      const fh = await fs.promises.open(filePath, 'r');
      let stat: fs.Stats;
      let probeBuf: Buffer;
      let probeRead: number;
      try {
        stat = await fh.stat();
        probeBuf = Buffer.alloc(PROBE_BYTES);
        const res = await fh.read(probeBuf, 0, PROBE_BYTES, 0);
        probeRead = res.bytesRead;

        if (probeRead > 0 && isBinaryBuffer(probeBuf.subarray(0, probeRead))) {
          // Read at most 1 MB for binary hex dumps instead of loading huge binaries into RAM.
          const readLen = stat.size > 0
            ? Math.min(stat.size, MAX_BINARY_HEX_READ_BYTES)
            : MAX_BINARY_HEX_READ_BYTES;
          let binBuf: Buffer;
          if (probeRead < PROBE_BYTES && (stat.size === 0 || stat.size <= probeRead)) {
            binBuf = probeBuf.subarray(0, probeRead);
          } else if (readLen <= probeRead) {
            binBuf = probeBuf.subarray(0, readLen);
          } else {
            binBuf = Buffer.alloc(readLen);
            probeBuf.copy(binBuf, 0, 0, probeRead);
            let offset = probeRead;
            while (offset < readLen) {
              const r = await fh.read(binBuf, offset, readLen - offset, offset);
              if (r.bytesRead <= 0) break;
              offset += r.bytesRead;
            }
            binBuf = binBuf.subarray(0, offset);
          }
          const reportedSize = stat.size > 0 ? stat.size : binBuf.length;
          const hexContent = hexDump(binBuf, MAX_BINARY_HEX_READ_BYTES, reportedSize);
          return {
            success: true,
            content: hexContent,
            isBinary: true,
            fileSize: reportedSize,
            message: `Binary file (${reportedSize.toLocaleString()} bytes). Showing hex dump.`,
          };
        }
      } finally {
        await fh.close();
      }

      // Cap unbounded text file reads (10 MB) so huge log/data files don't OOM main or IPC.
      const MAX_TEXT_READ_BYTES = 10 * 1024 * 1024;
      if (stat.size > MAX_TEXT_READ_BYTES) {
        return {
          success: false,
          error: `File too large to open in editor (${stat.size.toLocaleString()} bytes; max ${MAX_TEXT_READ_BYTES.toLocaleString()} bytes).`,
        };
      }

      // For text files, reuse the probe buffer only when EOF was reached during the probe;
      // files reporting stat.size === 0 (e.g. procfs/sysfs) that filled the probe buffer
      // still fall through to full readFile.
      const content =
        probeRead < PROBE_BYTES && (stat.size === 0 || stat.size <= probeRead)
          ? probeBuf.subarray(0, probeRead).toString('utf-8')
          : await fs.promises.readFile(filePath, 'utf-8');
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
      const args = [
        '-rn',
        '--exclude-dir=.git',
        '--exclude-dir=node_modules',
        '--exclude-dir=dist',
        '--exclude-dir=build',
      ];
      if (filePattern) args.push('--include=' + filePattern);
      args.push('--', query, dir);
      const stdout = await new Promise<string>((resolve) => {
        execFile(
          'grep',
          args,
          { encoding: 'utf-8', maxBuffer: 2 * 1024 * 1024, cwd: dir, timeout: 15_000 },
          (_err, out) => resolve(out || ''),
        );
      });
      const result = stdout.split('\n').slice(0, 100).join('\n');
      return { success: true, result: result || '(no matches)' };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err), result: '' };
    }
  });

  // ─── Git operations ──────────────────────────────────────────────────────

  const resolveCurrentBranch = async (cwd: string): Promise<string> => {
    try {
      const { stdout } = await execGitAsync(['branch', '--show-current'], cwd, 10_000);
      if (stdout.trim()) return stdout.trim();
    } catch { /* fall through */ }
    try {
      const { stdout } = await execGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 10_000);
      return stdout.trim();
    } catch {
      return '';
    }
  };

  ipcMain.handle('git:status', async (_e, cwd: string) => {
    try {
      const [statusRes, branch] = await Promise.all([
        execGitAsync(['status', '--porcelain'], cwd, 15_000),
        resolveCurrentBranch(cwd),
      ]);
      return { success: true, short: statusRes.stdout, branch };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:diff', async (_e, cwd: string, staged: boolean) => {
    try {
      const args = staged ? ['diff', '--staged'] : ['diff'];
      const { stdout } = await execGitAsync(args, cwd, 30_000, 5 * 1024 * 1024);
      return { success: true, diff: stdout };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:log', async (_e, cwd: string) => {
    try {
      const { stdout } = await execGitAsync(['log', '--oneline', '-30', '--decorate'], cwd, 15_000);
      return { success: true, log: stdout };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // Per-repository async mutation queue so concurrent stage/unstage/commit/checkout/patch
  // requests targeting the same repository never race on .git/index.lock, while distinct
  // repositories remain fully concurrent.
  const gitMutationQueues = new Map<string, Promise<unknown>>();
  const resolveGitQueueKey = async (dirPath: string): Promise<string> => {
    const resolved = path.resolve(dirPath);
    try {
      const top = (await execGitAsync(['-C', resolved, 'rev-parse', '--show-toplevel'], undefined, 10_000)).stdout.trim();
      if (top) return path.resolve(top);
    } catch {
      // Fallback to normalized directory path if not yet a valid git repo
    }
    return resolved;
  };
  const enqueueGitMutation = async <T>(dirPath: string, fn: () => Promise<T>): Promise<T> => {
    const key = await resolveGitQueueKey(dirPath);
    const prev = gitMutationQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    gitMutationQueues.set(key, tail);
    tail.finally(() => {
      if (gitMutationQueues.get(key) === tail) {
        gitMutationQueues.delete(key);
      }
    });
    return next;
  };

  ipcMain.handle('git:stage', async (_e, cwd: string, files: string[]) => {
    return enqueueGitMutation(cwd, async () => {
      try {
        await execGitAsync(['add', '--', ...files], cwd, 30_000);
        return { success: true };
      } catch (err: unknown) {
        return { success: false, error: errMsg(err) };
      }
    });
  });

  ipcMain.handle('git:unstage', async (_e, cwd: string, files: string[]) => {
    return enqueueGitMutation(cwd, async () => {
      try {
        let hasHead = true;
        try {
          await execGitAsync(['rev-parse', '--verify', 'HEAD'], cwd, 10_000);
        } catch {
          hasHead = false;
        }
        if (hasHead) {
          await execGitAsync(['reset', '-q', 'HEAD', '--', ...files], cwd, 30_000);
        } else {
          // 0-commit repo: HEAD does not exist yet — remove from index via git rm --cached
          await execGitAsync(['rm', '--cached', '-q', '-r', '--', ...files], cwd, 30_000);
        }
        return { success: true };
      } catch (err: unknown) {
        return { success: false, error: errMsg(err) };
      }
    });
  });

  ipcMain.handle('git:commit', async (_e, cwd: string, message: string) => {
    return enqueueGitMutation(cwd, async () => {
      try {
        const { stdout } = await execGitAsync(['commit', '-m', message], cwd, 60_000);
        return { success: true, output: stdout };
      } catch (err: unknown) {
        return { success: false, error: errMsg(err) };
      }
    });
  });

  ipcMain.handle('git:branches', async (_e, cwd: string) => {
    try {
      const [branchesRes, current] = await Promise.all([
        execGitAsync(['branch', '-a'], cwd, 15_000),
        resolveCurrentBranch(cwd),
      ]);
      return { success: true, output: branchesRes.stdout, current };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  ipcMain.handle('git:checkout', async (_e, cwd: string, branch: string) => {
    if (typeof branch !== 'string' || !branch.trim() || branch.trim().startsWith('-')) {
      return { success: false, error: `Invalid branch name: ${String(branch)}` };
    }
    return enqueueGitMutation(cwd, async () => {
      try {
        const { stdout } = await execGitAsync(['checkout', branch.trim()], cwd, 30_000);
        return { success: true, output: stdout };
      } catch (err: unknown) {
        return { success: false, error: errMsg(err) };
      }
    });
  });

  // Remote operations. git writes progress/errors to stderr, so surface that.
  const gitErr = (err: unknown): string => {
    const e = err as { stderr?: Buffer | string; stdout?: Buffer | string; message?: string };
    const s = (e.stderr ?? '').toString().trim() || (e.stdout ?? '').toString().trim();
    return s || errMsg(err);
  };
  // Deterministic precondition: the current branch must have a configured upstream.
  const hasUpstream = async (cwd: string): Promise<boolean> => {
    try {
      await execGitAsync(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd, 10_000);
      return true;
    } catch { return false; }
  };

  // Return a file's content at HEAD (for in-editor diff + gutter). Resolves the repo
  // root from the file's directory, so callers only need the absolute path.
  ipcMain.handle('git:file-at-head', async (_e, absPath: string) => {
    try {
      const dir = path.dirname(absPath);
      const root = (await execGitAsync(['-C', dir, 'rev-parse', '--show-toplevel'], undefined, 10_000)).stdout.trim();
      const rel = path.relative(root, absPath);
      const { stdout: content } = await execGitAsync(['-C', root, 'show', `HEAD:${rel}`], undefined, 30_000, 10 * 1024 * 1024);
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
      const root = (await execGitAsync(['-C', dir, 'rev-parse', '--show-toplevel'], undefined, 10_000)).stdout.trim();
      const rel = path.relative(root, absPath);
      const { stdout: blame } = await execGitAsync(['-C', root, 'blame', '--porcelain', '--', rel], undefined, 30_000, 20 * 1024 * 1024);
      return { success: true, blame };
    } catch {
      return { success: false };
    }
  });

  // Unified diff of one file (working vs index) — source of truth for hunk staging.
  ipcMain.handle('git:diff-file', async (_e, absPath: string) => {
    try {
      const dir = path.dirname(absPath);
      const root = (await execGitAsync(['-C', dir, 'rev-parse', '--show-toplevel'], undefined, 10_000)).stdout.trim();
      const rel = path.relative(root, absPath);
      const { stdout: diff } = await execGitAsync(['-C', root, 'diff', '--', rel], undefined, 30_000, 20 * 1024 * 1024);
      return { success: true, diff };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // Apply a (single-hunk) patch to the index (stage) or reverse it on the working tree (revert).
  ipcMain.handle('git:apply-patch', async (_e, absPath: string, patch: string, mode: 'stage' | 'revert' | 'unstage') => {
    const dir = path.dirname(absPath);
    return enqueueGitMutation(dir, async () => {
      let tmp = '';
      try {
        const root = (await execGitAsync(['-C', dir, 'rev-parse', '--show-toplevel'], undefined, 10_000)).stdout.trim();
        tmp = path.join(os.tmpdir(), `vibe-hunk-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`);
        await fs.promises.writeFile(tmp, patch.endsWith('\n') ? patch : patch + '\n');
        const args = ['-C', root, 'apply'];
        if (mode === 'stage') args.push('--cached');
        else if (mode === 'unstage') args.push('--cached', '-R');
        else if (mode === 'revert') args.push('-R');
        args.push(tmp);
        await execGitAsync(args, undefined, 30_000);
        return { success: true };
      } catch (err: unknown) {
        const e = err as { stderr?: Buffer | string; message?: string };
        return { success: false, error: (e.stderr ?? '').toString().trim() || e.message || String(err) };
      } finally {
        if (tmp) { try { await fs.promises.unlink(tmp); } catch { /* ignore */ } }
      }
    });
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
    if (!(await hasUpstream(cwd))) {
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
    if (!(await hasUpstream(cwd))) {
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
