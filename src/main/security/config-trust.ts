/**
 * config-trust.ts — ownership, permission, and symlink-escape verification
 * plus atomic 0o600 writes for user-owned Vibe configuration and extension files.
 *
 * Pure Node.js (fs/path) with zero Electron imports so main, CLI, sandbox,
 * and test code can share it.
 */

import * as fs from 'fs';
import * as path from 'path';

export interface ConfigTrustResult {
  trusted: boolean;
  reason?: string;
  realPath?: string;
}

function isWithinDir(targetPath: string, baseDir: string): boolean {
  const normalizedTarget = path.resolve(targetPath);
  const normalizedBase = path.resolve(baseDir);
  if (normalizedTarget === normalizedBase) return true;
  const prefix = normalizedBase.endsWith(path.sep) ? normalizedBase : normalizedBase + path.sep;
  return normalizedTarget.startsWith(prefix);
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Verify that `filePath` is safe to trust as a user-owned configuration or
 * extension file:
 * - Missing files are allowed by default (`allowMissing !== false`).
 * - Symlinks must resolve inside `options.baseDir` (defaulting to `path.dirname(filePath)`).
 * - On POSIX, the file (and symlink, if any) must be owned by the current UID
 *   and must not be group-writable or world-writable (`(mode & 0o022) === 0`).
 */
export function assertUserOwnedConfig(
  filePath: string,
  options?: { baseDir?: string; allowMissing?: boolean },
): ConfigTrustResult {
  const allowMissing = options?.allowMissing !== false;

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return allowMissing
        ? { trusted: true }
        : { trusted: false, reason: 'File does not exist' };
    }
    return {
      trusted: false,
      reason: `Cannot stat config file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err: unknown) {
    return {
      trusted: false,
      reason: `Cannot resolve real path: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (lstat.isSymbolicLink()) {
    const baseDir = path.resolve(options?.baseDir ?? path.dirname(filePath));
    const realBaseDir = safeRealpath(baseDir);
    if (!isWithinDir(realPath, realBaseDir) && !isWithinDir(realPath, baseDir)) {
      return {
        trusted: false,
        reason: `Symlink escapes allowed directory (${baseDir}): resolves to ${realPath}`,
        realPath,
      };
    }
  }

  let stat: fs.Stats;
  try {
    stat = lstat.isSymbolicLink() ? fs.statSync(realPath) : lstat;
  } catch (err: unknown) {
    return {
      trusted: false,
      reason: `Cannot stat resolved target: ${err instanceof Error ? err.message : String(err)}`,
      realPath,
    };
  }

  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (lstat.isSymbolicLink() && lstat.uid !== uid) {
      return {
        trusted: false,
        reason: `Symlink owned by uid ${lstat.uid}, expected ${uid}`,
        realPath,
      };
    }
    if (stat.uid !== uid) {
      return {
        trusted: false,
        reason: `File owned by uid ${stat.uid}, expected ${uid}`,
        realPath,
      };
    }
    if ((stat.mode & 0o022) !== 0) {
      const octal = (stat.mode & 0o777).toString(8).padStart(4, '0');
      return {
        trusted: false,
        reason: `File has unsafe permissions (${octal}); group/world write bits must not be set`,
        realPath,
      };
    }
  }

  return { trusted: true, realPath };
}

/**
 * Atomically write a user configuration file with restrictive permissions.
 * Creates the parent directory with `dirMode` (default 0o700) and tightens
 * `.vibe` directories to 0o700 on POSIX, then writes to a PID-scoped temp file
 * with `fileMode` (default 0o600) and renames it into place.
 */
export function writeUserConfigAtomic(
  filePath: string,
  content: string,
  options?: { dirMode?: number; fileMode?: number },
): void {
  const dir = path.dirname(filePath);
  const dirMode = options?.dirMode ?? 0o700;
  const fileMode = options?.fileMode ?? 0o600;

  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  if (process.platform !== 'win32' && path.basename(dir) === '.vibe') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort directory hardening.
    }
  }

  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: fileMode });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, fileMode);
      } catch {
        // Best-effort permission hardening.
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}
