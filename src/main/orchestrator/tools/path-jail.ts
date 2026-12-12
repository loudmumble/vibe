/**
 * path-jail.ts — the one check every file tool uses to decide whether a path
 * may be touched.
 *
 * Allowed without the path-jail override:
 *   - the working directory and everything under it;
 *   - the system temp folder (os.tmpdir(), and /tmp on Unix). Agents need a
 *     scratch area for downloads and intermediate files, and the shell tool
 *     could already write there; refusing read_file on a file curl just saved
 *     to /tmp only made the agent loop.
 *
 * Paths are normalised before comparison, so "/tmp/../home/x" is treated as
 * "/home/x" rather than as a path inside /tmp. For the temp folder the real
 * path is checked too, so a symlink placed in /tmp cannot be used to reach a
 * file outside it.
 *
 * Folders the user granted through an approval card or Settings ▸ Permissions
 * (permission-store.ts) are allowed too, for the access they were granted:
 * a read grant does not let a tool write there. The real path must also be
 * inside the granted folder, for the same symlink reason.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { permissionStore, type PathAccess } from '../permission-store';

export interface PathJailContext {
  cwd: string;
  pathJailOverride?: boolean;
}

function isWithin(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch (_e: unknown) {
    return p;
  }
}

/** Real path of `p`, or — when it does not exist yet — of its nearest existing ancestor plus the rest. */
export function realpathOfTarget(p: string, depth = 16): string {
  let existing = p;
  const rest: string[] = [];
  while (!fs.existsSync(existing)) {
    if (depth > 0) {
      try {
        if (fs.lstatSync(existing).isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(existing);
          const resolvedLink = path.resolve(path.dirname(existing), linkTarget);
          const nextPath = rest.length > 0 ? path.join(resolvedLink, ...rest) : resolvedLink;
          return realpathOfTarget(nextPath, depth - 1);
        }
      } catch {
        // Not a symlink (ENOENT / EACCES) — continue walking up to nearest existing parent
      }
    }
    const parent = path.dirname(existing);
    if (parent === existing) return p;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathOrSelf(existing), ...rest);
}

/** The scratch folders agents may always use. */
export function scratchRoots(): string[] {
  const roots = new Set<string>();
  const tmp = path.resolve(os.tmpdir());
  roots.add(tmp);
  roots.add(realpathOrSelf(tmp));
  if (process.platform !== 'win32') {
    roots.add('/tmp');
    roots.add(realpathOrSelf('/tmp'));
  }
  return [...roots];
}

const activePrivateWorktrees = new Set<string>();

/** Register a private isolated worktree (e.g. AutoResearch) so unrelated sessions cannot access it. */
export function registerPrivateWorktree(dir: string): void {
  const resolved = path.resolve(dir);
  activePrivateWorktrees.add(resolved);
  activePrivateWorktrees.add(realpathOrSelf(resolved));
}

/** Unregister a private worktree when its run finishes. */
export function unregisterPrivateWorktree(dir: string): void {
  const resolved = path.resolve(dir);
  activePrivateWorktrees.delete(resolved);
  activePrivateWorktrees.delete(realpathOrSelf(resolved));
}

/**
 * True when `targetPath` falls inside an active private worktree owned by another run
 * (i.e. `cwd` is not itself inside that private worktree).
 */
export function isBlockedPrivateWorktree(targetPath: string, cwd: string): boolean {
  if (activePrivateWorktrees.size === 0) return false;
  const resolved = path.resolve(cwd, targetPath);
  const real = realpathOfTarget(resolved);
  const cwdResolved = path.resolve(cwd);
  const realCwd = realpathOfTarget(cwdResolved);
  for (const wt of activePrivateWorktrees) {
    const targetInWt = isWithin(resolved, wt) || isWithin(real, wt);
    if (!targetInWt) continue;
    const cwdInWt = isWithin(cwdResolved, wt) || isWithin(realCwd, wt);
    if (!cwdInWt) return true;
  }
  return false;
}

/**
 * True when a tool may use `targetPath` (absolute, or relative to ctx.cwd).
 * @param access  'write' for tools that create or change the file
 */
export function isPathAllowed(targetPath: string, ctx: PathJailContext, access: PathAccess = 'read'): boolean {
  if (isBlockedPrivateWorktree(targetPath, ctx.cwd)) return false;
  if (ctx.pathJailOverride) return true;
  const resolved = path.resolve(ctx.cwd, targetPath);
  const cwdResolved = path.resolve(ctx.cwd);
  const real = realpathOfTarget(resolved);
  const realCwd = realpathOfTarget(cwdResolved);
  if (isWithin(resolved, cwdResolved) && (isWithin(real, cwdResolved) || isWithin(real, realCwd))) {
    return true;
  }

  const scratch = scratchRoots();
  if (scratch.some((root) => isWithin(resolved, root))) {
    // Inside the temp folder by name — make sure it is there for real too.
    if (scratch.some((root) => isWithin(real, root))) return true;
  }

  // A folder the user granted. Both the path as written and its real path must fall inside.
  return permissionStore.isPathGranted(resolved, access) &&
    permissionStore.isPathGranted(real, access);
}

/** The refusal, worded so the model knows what it can do instead. */
export function pathDeniedMessage(rawPath: string, ctx: PathJailContext, kind: 'path' | 'directory' = 'path'): string {
  const tmp = process.platform !== 'win32' ? '/tmp' : os.tmpdir();
  return `Access denied: ${kind} "${rawPath}" is outside the working directory (${path.resolve(ctx.cwd)}) ` +
    `and the temp folder (${tmp}), and the user has not allowed it. Use a path under one of those, ` +
    `or ask the user to allow the folder (Settings ▸ Permissions) or turn on "Path Jail Override".`;
}
