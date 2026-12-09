/**
 * config-trust.ts — ownership, permission, and symlink-escape verification
 * plus atomic 0o600 writes for user-owned Vibe configuration and extension files.
 *
 * Pure Node.js (fs/path) with zero Electron imports so main, CLI, sandbox,
 * and test code can share it.
 */

import * as crypto from 'crypto';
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
 *   and must not be group-writable or world-writable (`(mode & 0o022) === 0`),
 *   or group/world accessible (`(mode & 0o077) === 0`) when `strictMode: true`.
 * - Immediate parent directory (when present) must also be owned by current UID
 *   and not group/world-writable.
 */
export function assertUserOwnedConfig(
  filePath: string,
  options?: { baseDir?: string; allowMissing?: boolean; strictMode?: boolean },
): ConfigTrustResult {
  const allowMissing = options?.allowMissing !== false;
  const strictMode = options?.strictMode === true;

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
    const modeMask = strictMode ? 0o077 : 0o022;
    if ((stat.mode & modeMask) !== 0) {
      const octal = (stat.mode & 0o777).toString(8).padStart(4, '0');
      return {
        trusted: false,
        reason: strictMode
          ? `Secret config file has unsafe permissions (${octal}); group/world access bits must not be set`
          : `File has unsafe permissions (${octal}); group/world write bits must not be set`,
        realPath,
      };
    }

    // Check immediate parent directory ownership and writability (skip sticky shared dirs like /tmp).
    const parentDir = path.dirname(realPath);
    try {
      const parentLstat = fs.lstatSync(parentDir);
      if (parentLstat.isSymbolicLink() && parentLstat.uid !== uid) {
        return {
          trusted: false,
          reason: `Parent directory symlink owned by uid ${parentLstat.uid}, expected ${uid}`,
          realPath,
        };
      }
      const parentStat = parentLstat.isSymbolicLink() ? fs.statSync(parentDir) : parentLstat;
      const isSticky = (parentStat.mode & 0o1000) !== 0;
      if (!isSticky) {
        if (parentStat.uid !== uid && parentStat.uid !== 0) {
          return {
            trusted: false,
            reason: `Parent directory owned by uid ${parentStat.uid}, expected ${uid}`,
            realPath,
          };
        }
        if ((parentStat.mode & 0o022) !== 0) {
          const octal = (parentStat.mode & 0o777).toString(8).padStart(4, '0');
          return {
            trusted: false,
            reason: `Parent directory has unsafe permissions (${octal}); group/world write bits must not be set`,
            realPath,
          };
        }
      }
    } catch {
      // Ignore un-statable parent
    }
  }

  return { trusted: true, realPath };
}

/**
 * Atomically write a user configuration file with restrictive permissions.
 * Creates the parent directory with `dirMode` (default 0o700) and tightens
 * `.vibe` directories to 0o700 on POSIX, then writes to a randomized temp file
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

  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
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
