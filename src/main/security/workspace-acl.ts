/**
 * workspace-acl.ts — Zero-sudo recursive POSIX ACL manager for the `vibe-agent`
 * separate-UID service account.
 *
 * Uses `execFile('setfacl', ...)` (never a shell) so the desktop user can grant
 * and revoke `g:vibe` access on directories they own without `sudo`:
 *   - Supports pre-defined Pinned (persistent) directories across workspace switches
 *   - Supports ad-hoc auto-grant on folder open + optional auto-revoke on switch-away
 *     for unpinned directories (while keeping Pinned directories untouched)
 *   - Strictly refuses sensitive system & user directories (including symlinks to them)
 *   - Logs every grant, pin/unpin, revoke, and refusal into the tamper-evident AuditLedger
 *
 * Zero Electron imports so main, CLI, and unit tests share one module.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AuditLedger, auditLedger as defaultAuditLedger } from './audit-ledger';

const execFileAsync = promisify(execFile);

export type AclAccessMode = 'rw' | 'r';

export interface WorkspaceAclGrant {
  path: string;
  access: AclAccessMode;
  pinned: boolean;
  grantedAt: string;
  updatedAt: string;
  revokePending?: boolean;
  lastError?: string;
}

export type ExecAclFn = (
  cmd: string,
  args: string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecAcl: ExecAclFn = async (cmd, args, timeoutMs = 15_000) => {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
};

const SYSTEM_FORBIDDEN_DIRS = new Set([
  '/',
  '/home',
  '/etc',
  '/usr',
  '/root',
  '/var',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
]);

const HOME_SENSITIVE_SUBDIRS = [
  '.vibe',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  path.join('.config', 'vibe'),
];

function isSameOrInside(candidate: string, root: string): boolean {
  const normCand = candidate.replace(/\/+$/, '') || '/';
  const normRoot = root.replace(/\/+$/, '') || '/';
  if (normCand === normRoot) return true;
  if (normRoot === '/') return true;
  return normCand.startsWith(normRoot + path.sep);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ParsedGroupAcl {
  rawPerms: string;
  effectivePerms: string;
}

function parseGroupAclOutput(stdout: string, groupName: string): ParsedGroupAcl | null {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/);
  const namedRe = new RegExp(`^group:${escapeRegExp(groupName)}:([rwx-]{3})(?:\\s+#effective:([rwx-]{3}))?`);
  const owningGroupHeaderRe = new RegExp(`^#\\s*group:\\s*${escapeRegExp(groupName)}\\s*$`);
  const owningPermsRe = /^group::([rwx-]{3})(?:\s+#effective:([rwx-]{3}))?/;

  let isOwningGroup = false;
  let owningMatch: ParsedGroupAcl | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const named = namedRe.exec(trimmed);
    if (named) {
      return {
        rawPerms: named[1],
        effectivePerms: named[2] ?? named[1],
      };
    }
    if (owningGroupHeaderRe.test(trimmed)) {
      isOwningGroup = true;
    }
    const owning = owningPermsRe.exec(trimmed);
    if (owning) {
      owningMatch = {
        rawPerms: owning[1],
        effectivePerms: owning[2] ?? owning[1],
      };
    }
  }
  return isOwningGroup ? owningMatch : null;
}

function listPathPrefixes(target: string): string[] {
  const norm = target.replace(/\/+$/, '') || '/';
  if (norm === '/') return ['/'];
  const parts = norm.split('/').filter(Boolean);
  const prefixes = ['/'];
  let cur = '';
  for (const part of parts) {
    cur += '/' + part;
    prefixes.push(cur);
  }
  return prefixes;
}

/**
 * Validate a candidate directory for `vibe-agent` POSIX ACL granting.
 * Resolves symlinks via `realpathSync` and strictly refuses sensitive system/home
 * directories as well as any ancestor directory that contains a protected directory.
 */
export function validateAclTargetDir(
  rawPath: string,
  homeDir: string = os.homedir(),
): { ok: true; realPath: string } | { ok: false; error: string } {
  const trimmed = (rawPath ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Directory path is required.' };
  const resolved = path.resolve(trimmed);

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    return { ok: false, error: `Directory does not exist: ${resolved}` };
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(realPath);
  } catch {
    return { ok: false, error: `Cannot inspect directory: ${realPath}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `Not a directory: ${realPath}` };
  }

  const normReal = realPath.replace(/\/+$/, '') || '/';
  if (SYSTEM_FORBIDDEN_DIRS.has(normReal)) {
    return { ok: false, error: `Refusing to grant sensitive system directory: ${normReal}` };
  }

  const realHome = (() => {
    try {
      return fs.realpathSync(path.resolve(homeDir));
    } catch {
      return path.resolve(homeDir);
    }
  })().replace(/\/+$/, '') || '/';

  if (isSameOrInside(realHome, normReal)) {
    return { ok: false, error: `Refusing to grant home directory or its ancestor (${realHome}). Select a specific project folder.` };
  }

  for (const sub of HOME_SENSITIVE_SUBDIRS) {
    const blocked = path.join(realHome, sub);
    if (isSameOrInside(normReal, blocked) || isSameOrInside(blocked, normReal)) {
      return { ok: false, error: `Refusing to grant directory overlapping sensitive path: ${blocked}` };
    }
    try {
      const realBlocked = fs.realpathSync(blocked).replace(/\/+$/, '') || '/';
      if (realBlocked !== blocked && (isSameOrInside(normReal, realBlocked) || isSameOrInside(realBlocked, normReal))) {
        return { ok: false, error: `Refusing to grant directory overlapping sensitive path: ${realBlocked}` };
      }
    } catch {
      // Protected subdir may not exist yet; literal path check above still blocks it
    }
  }

  return { ok: true, realPath: normReal };
}

export class WorkspaceAclManager {
  private readonly grantsFilePath: string;
  private readonly groupName: string;
  private readonly ledger: AuditLedger;
  private readonly execFn: ExecAclFn;
  private readonly homeDir: string;
  private readonly platform: NodeJS.Platform;

  constructor(opts?: {
    baseDir?: string;
    groupName?: string;
    ledger?: AuditLedger;
    execFn?: ExecAclFn;
    homeDir?: string;
    platform?: NodeJS.Platform;
  }) {
    const dir = opts?.baseDir ?? path.join(os.homedir(), '.vibe', 'audit');
    this.grantsFilePath = path.join(dir, 'acl-grants.json');
    this.groupName = opts?.groupName ?? 'vibe';
    this.ledger = opts?.ledger ?? defaultAuditLedger;
    this.execFn = opts?.execFn ?? defaultExecAcl;
    this.homeDir = opts?.homeDir ?? os.homedir();
    this.platform = opts?.platform ?? process.platform;
  }

  private ensureDir(): void {
    const dir = path.dirname(this.grantsFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  listGrants(): WorkspaceAclGrant[] {
    try {
      if (!fs.existsSync(this.grantsFilePath)) return [];
      const lst = fs.lstatSync(this.grantsFilePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return [];
      const parsed = JSON.parse(fs.readFileSync(this.grantsFilePath, 'utf8'));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((g): g is WorkspaceAclGrant => Boolean(g && typeof g.path === 'string' && g.path.trim()))
        .map((g) => ({
          path: g.path,
          access: g.access === 'r' ? 'r' : 'rw',
          pinned: Boolean(g.pinned),
          grantedAt: typeof g.grantedAt === 'string' ? g.grantedAt : new Date().toISOString(),
          updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : new Date().toISOString(),
          ...(g.revokePending ? { revokePending: true } : {}),
          ...(typeof g.lastError === 'string' && g.lastError ? { lastError: g.lastError } : {}),
        }));
    } catch {
      return [];
    }
  }

  private saveGrants(grants: WorkspaceAclGrant[]): void {
    this.ensureDir();
    const tmp = `${this.grantsFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(grants, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.grantsFilePath);
  }

  getGrantForPath(rawPath: string): WorkspaceAclGrant | null {
    const trimmed = (rawPath ?? '').trim();
    if (!trimmed) return null;
    let real = path.resolve(trimmed);
    try {
      real = fs.realpathSync(real);
    } catch {
      // keep resolved
    }
    const norm = real.replace(/\/+$/, '') || '/';
    return this.listGrants().find((g) => g.path === norm) ?? null;
  }

  async isSetfaclAvailable(): Promise<boolean> {
    if (this.platform !== 'linux') return false;
    try {
      await this.execFn('setfacl', ['--version'], 3_000);
      return true;
    } catch {
      return false;
    }
  }

  private async readGroupAclPerms(
    dirPath: string,
  ): Promise<{ ok: true; acl: ParsedGroupAcl | null } | { ok: false; code?: string; error: string }> {
    try {
      const { stdout } = await this.execFn('getfacl', ['-p', dirPath], 5_000);
      return { ok: true, acl: parseGroupAclOutput(stdout, this.groupName) };
    } catch (err: unknown) {
      return {
        ok: false,
        code: (err as NodeJS.ErrnoException)?.code,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Verify every path component leading to `target` is a real directory that
   * cannot be swapped/redirected by the separate `vibe-agent` UID between
   * validation and `setfacl`.
   */
  private async verifyPathComponentsSafe(
    target: string,
    existingGrants: WorkspaceAclGrant[],
  ): Promise<{ ok: true; dev: number; ino: number } | { ok: false; error: string }> {
    const prefixes = listPathPrefixes(target);
    const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

    for (let i = 0; i < prefixes.length - 1; i++) {
      const anc = prefixes[i];
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(anc);
      } catch {
        return { ok: false, error: `Cannot inspect ancestor directory: ${anc}` };
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: `Refusing ACL grant: ancestor "${anc}" is a symlink or not a directory.` };
      }
      const sticky = (lst.mode & 0o1000) !== 0;
      if (myUid > 0 && lst.uid !== 0 && lst.uid !== myUid) {
        return {
          ok: false,
          error: `Refusing ACL grant: ancestor "${anc}" is owned by uid ${lst.uid} and could redirect the target.`,
        };
      }
      if ((lst.mode & 0o002) !== 0 && !sticky) {
        return {
          ok: false,
          error: `Refusing ACL grant: ancestor "${anc}" is world-writable without sticky bit and could redirect the target.`,
        };
      }
      if (!sticky) {
        const coveredByRwGrant = existingGrants.some(
          (g) => g.access === 'rw' && isSameOrInside(anc, g.path),
        );
        if (coveredByRwGrant) {
          return {
            ok: false,
            error: `Refusing ACL grant: ancestor "${anc}" is already writable by group "${this.groupName}" and could redirect "${target}".`,
          };
        }
        if (this.platform === 'linux' && anc !== '/') {
          const aclCheck = await this.readGroupAclPerms(anc);
          if (aclCheck.ok && aclCheck.acl && (aclCheck.acl.effectivePerms.includes('w') || aclCheck.acl.rawPerms.includes('w'))) {
            return {
              ok: false,
              error: `Refusing ACL grant: ancestor "${anc}" grants write access to group "${this.groupName}" and could redirect "${target}".`,
            };
          }
          if (!aclCheck.ok && aclCheck.code !== 'ENOENT') {
            return {
              ok: false,
              error: `Refusing ACL grant: could not verify ACL safety on ancestor "${anc}": ${aclCheck.error}`,
            };
          }
        }
      }
    }

    let targetStat: fs.Stats;
    try {
      targetStat = fs.lstatSync(target);
    } catch {
      return { ok: false, error: `Target directory no longer exists: ${target}` };
    }
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      return { ok: false, error: `Refusing ACL grant: target "${target}" is a symlink or not a directory.` };
    }
    if (myUid > 0 && targetStat.uid !== myUid) {
      return {
        ok: false,
        error: `Refusing ACL grant: target "${target}" is not owned by the current user.`,
      };
    }

    return { ok: true, dev: targetStat.dev, ino: targetStat.ino };
  }

  /**
   * Apply recursive POSIX ACL grants (`g:vibe:rwX` or `rX` + default inherited ACLs)
   * and traverse-only `--x` on parent folders so `vibe-agent` can reach the workspace
   * without reading `$HOME` or sibling directories.
   */
  async grantWorkspaceAcl(
    rawPath: string,
    opts?: { readOnly?: boolean; pinned?: boolean },
  ): Promise<{ success: boolean; grant?: WorkspaceAclGrant; error?: string; warning?: string }> {
    const check = validateAclTargetDir(rawPath, this.homeDir);
    if (!check.ok) {
      this.ledger.record({
        category: 'acl_grant',
        action: 'grant_refused',
        outcome: 'denied',
        summary: `Refused ACL grant for ${rawPath}: ${check.error}`,
        details: { rawPath, reason: check.error },
      });
      return { success: false, error: check.error };
    }

    if (this.platform !== 'linux') {
      return { success: false, error: 'Separate-UID POSIX ACL grants are Linux-only.' };
    }

    const access: AclAccessMode = opts?.readOnly ? 'r' : 'rw';
    const perm = access === 'r' ? 'rX' : 'rwX';
    const target = check.realPath;
    const existing = this.listGrants();
    const prev = existing.find((g) => g.path === target);

    const pathSafety = await this.verifyPathComponentsSafe(target, existing);
    if (!pathSafety.ok) {
      this.ledger.record({
        category: 'acl_grant',
        action: 'grant_refused',
        outcome: 'denied',
        summary: `Refused ACL grant for ${target}: ${pathSafety.error}`,
        details: { path: target, reason: pathSafety.error },
      });
      return { success: false, error: pathSafety.error };
    }

    try {
      await this.execFn(
        'setfacl',
        ['-R', '-P', '-m', `g:${this.groupName}:${perm}`, '-m', `d:g:${this.groupName}:${perm}`, target],
        20_000,
      );
      const postStat = fs.lstatSync(target);
      if (postStat.isSymbolicLink() || postStat.dev !== pathSafety.dev || postStat.ino !== pathSafety.ino) {
        throw new Error(`Target "${target}" changed identity during ACL application`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as NodeJS.ErrnoException)?.code;
      const friendly =
        code === 'ENOENT'
          ? 'setfacl not found — install the `acl` package (e.g. `sudo apt install acl`).'
          : `Failed to apply recursive ACL to ${target}: ${msg}`;

      let trackedForCleanup = false;
      let rolledBack = false;
      if (code !== 'ENOENT') {
        if (!prev) {
          // Attempt best-effort rollback of any partially applied ACL entries,
          // restoring pre-existing overlapping grants (such as pinned children) afterward.
          try {
            const overlappingChildren = this.listGrants()
              .filter((g) => g.path !== target && isSameOrInside(g.path, target) && !g.revokePending)
              .sort((a, b) => a.path.length - b.path.length);

            await this.execFn(
              'setfacl',
              ['-R', '-P', '-x', `g:${this.groupName}`, '-x', `d:g:${this.groupName}`, target],
              20_000,
            );

            for (const child of overlappingChildren) {
              const childPerm = child.access === 'r' ? 'rX' : 'rwX';
              await this.execFn(
                'setfacl',
                ['-R', '-P', '-m', `g:${this.groupName}:${childPerm}`, '-m', `d:g:${this.groupName}:${childPerm}`, child.path],
                20_000,
              );
              let anc = path.dirname(child.path);
              while (anc && isSameOrInside(anc, target)) {
                try {
                  const st = fs.lstatSync(anc);
                  if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o001) === 0) {
                    const ancAcl = await this.readGroupAclPerms(anc);
                    if (ancAcl.ok && !ancAcl.acl?.effectivePerms.includes('x')) {
                      const raw = ancAcl.acl?.rawPerms ?? '---';
                      const nextPerm = `${raw.includes('r') ? 'r' : '-'}${raw.includes('w') ? 'w' : '-'}x`;
                      await this.execFn('setfacl', ['-P', '-m', `g:${this.groupName}:${nextPerm}`, anc], 5_000);
                    }
                  }
                } catch {
                  // Best-effort intermediate traverse restore
                }
                if (anc === target || anc === path.dirname(anc)) break;
                anc = path.dirname(anc);
              }
            }
            rolledBack = true;
          } catch {
            // Rollback failed: track target as pending cleanup so Settings and auto-revoke can reach it
            const now = new Date().toISOString();
            const partialGrant: WorkspaceAclGrant = {
              path: target,
              access,
              pinned: false,
              grantedAt: now,
              updatedAt: now,
              revokePending: true,
              lastError: friendly,
            };
            const latestAfterFailure = this.listGrants();
            this.saveGrants([partialGrant, ...latestAfterFailure.filter((g) => g.path !== target)]);
            trackedForCleanup = true;
          }
        } else {
          // Keep existing grant tracked with the failure recorded, preserving concurrently saved grants
          const latestAfterFailure = this.listGrants();
          const latestPrev = latestAfterFailure.find((g) => g.path === target) ?? prev;
          const updatedPrev: WorkspaceAclGrant = {
            ...latestPrev,
            updatedAt: new Date().toISOString(),
            lastError: friendly,
          };
          this.saveGrants([updatedPrev, ...latestAfterFailure.filter((g) => g.path !== target)]);
          trackedForCleanup = true;
        }
      }

      this.ledger.record({
        category: 'acl_grant',
        action: 'grant_failed',
        outcome: 'error',
        summary: friendly,
        details: { path: target, access, rolledBack, trackedForCleanup },
      });
      return {
        success: false,
        error: trackedForCleanup && !prev ? `${friendly} (partial ACL entries tracked for cleanup)` : friendly,
      };
    }

    // Add traverse (--x) on parent folders only when effective permissions lack execute,
    // preserving any existing read/write bits already granted to the group.
    let parentWarning: string | undefined;
    let p = path.dirname(target);
    while (p && p !== '/' && p !== path.dirname(p)) {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          parentWarning = `Note: skipped parent "${p}" (symlink or non-directory).`;
          break;
        }
        const otherExec = (st.mode & 0o001) !== 0;
        if (!otherExec) {
          const existingAcl = await this.readGroupAclPerms(p);
          if (!existingAcl.ok) {
            parentWarning = `Note: could not inspect existing ACL on parent "${p}" (${existingAcl.error}).`;
          } else if (!existingAcl.acl?.effectivePerms.includes('x')) {
            const raw = existingAcl.acl?.rawPerms ?? '---';
            const nextPerm = `${raw.includes('r') ? 'r' : '-'}${raw.includes('w') ? 'w' : '-'}x`;
            await this.execFn('setfacl', ['-P', '-m', `g:${this.groupName}:${nextPerm}`, p], 5_000);
          }
        }
      } catch {
        parentWarning = `Note: could not set traverse (--x) ACL on parent "${p}" (not owned by you).`;
      }
      p = path.dirname(p);
    }

    const now = new Date().toISOString();
    const latestExisting = this.listGrants();
    const latestPrev = latestExisting.find((g) => g.path === target);
    const nextGrant: WorkspaceAclGrant = {
      path: target,
      access,
      pinned: typeof opts?.pinned === 'boolean' ? opts.pinned : (latestPrev?.pinned ?? false),
      grantedAt: latestPrev?.grantedAt ?? now,
      updatedAt: now,
    };
    const nextList = [nextGrant, ...latestExisting.filter((g) => g.path !== target)];
    this.saveGrants(nextList);

    this.ledger.record({
      category: 'acl_grant',
      action: 'grant',
      outcome: 'ok',
      summary: `Granted ${access === 'r' ? 'read-only' : 'read+write'} recursive ACL to ${target}${nextGrant.pinned ? ' (pinned)' : ''}`,
      details: { path: target, access, pinned: nextGrant.pinned },
    });

    return { success: true, grant: nextGrant, ...(parentWarning ? { warning: parentWarning } : {}) };
  }

  /** Promote or demote an already-granted directory between Pinned (persistent) and Temporary. */
  setWorkspaceAclPinned(
    rawPath: string,
    pinned: boolean,
  ): { success: boolean; grant?: WorkspaceAclGrant; error?: string } {
    const trimmed = (rawPath ?? '').trim();
    if (!trimmed) return { success: false, error: 'Directory path is required.' };
    let norm = path.resolve(trimmed);
    try {
      norm = fs.realpathSync(norm);
    } catch {
      // keep resolved
    }
    norm = norm.replace(/\/+$/, '') || '/';

    const list = this.listGrants();
    const idx = list.findIndex((g) => g.path === norm);
    if (idx < 0) {
      return { success: false, error: `Directory is not currently granted: ${norm}` };
    }
    const updated: WorkspaceAclGrant = {
      ...list[idx],
      pinned: Boolean(pinned),
      updatedAt: new Date().toISOString(),
    };
    list[idx] = updated;
    this.saveGrants(list);

    this.ledger.record({
      category: 'acl_grant',
      action: pinned ? 'pin' : 'unpin',
      outcome: 'ok',
      summary: `${pinned ? 'Pinned' : 'Unpinned'} workspace ACL for ${norm}`,
      details: { path: norm, pinned },
    });

    return { success: true, grant: updated };
  }

  /**
   * Recursively revoke `g:vibe` ACL entries on a folder and remove it from the grant registry
   * only once revocation succeeds (retaining the entry with `revokePending` on failure for retry).
   */
  async revokeWorkspaceAcl(rawPath: string): Promise<{ success: boolean; error?: string }> {
    const trimmed = (rawPath ?? '').trim();
    if (!trimmed) return { success: false, error: 'Directory path is required.' };
    let norm = path.resolve(trimmed);
    try {
      norm = fs.realpathSync(norm);
    } catch {
      // Directory may have been deleted; still remove from grant list below
    }
    norm = norm.replace(/\/+$/, '') || '/';

    let revokeErr: string | undefined;
    if (this.platform === 'linux' && fs.existsSync(norm)) {
      try {
        await this.execFn(
          'setfacl',
          ['-R', '-P', '-x', `g:${this.groupName}`, '-x', `d:g:${this.groupName}`, norm],
          20_000,
        );
      } catch (err: unknown) {
        revokeErr = err instanceof Error ? err.message : String(err);
      }
    }

    const existing = this.listGrants();
    if (!revokeErr) {
      const filtered = existing.filter((g) => g.path !== norm);
      if (filtered.length !== existing.length) {
        this.saveGrants(filtered);
      }
    } else {
      const now = new Date().toISOString();
      const idx = existing.findIndex((g) => g.path === norm);
      if (idx >= 0) {
        existing[idx] = {
          ...existing[idx],
          revokePending: true,
          lastError: revokeErr,
          updatedAt: now,
        };
      } else {
        existing.unshift({
          path: norm,
          access: 'rw',
          pinned: false,
          grantedAt: now,
          updatedAt: now,
          revokePending: true,
          lastError: revokeErr,
        });
      }
      this.saveGrants(existing);
    }

    this.ledger.record({
      category: 'acl_grant',
      action: 'revoke',
      outcome: revokeErr ? 'error' : 'ok',
      summary: revokeErr ? `Revoke ACL failed for ${norm}: ${revokeErr}` : `Revoked recursive ACL on ${norm}`,
      details: { path: norm, ...(revokeErr ? { error: revokeErr, revokePending: true } : {}) },
    });

    return revokeErr ? { success: false, error: revokeErr } : { success: true };
  }

  /** Re-apply ACLs on all Pinned persistent directories (e.g. when Hardened Mode is toggled ON). */
  async ensureAllPinnedAcls(): Promise<{ ensured: string[]; errors: Array<{ path: string; error: string }> }> {
    const pinned = this.listGrants().filter((g) => g.pinned && !g.revokePending);
    const ensured: string[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const g of pinned) {
      const res = await this.grantWorkspaceAcl(g.path, { readOnly: g.access === 'r', pinned: true });
      if (res.success) ensured.push(g.path);
      else errors.push({ path: g.path, error: res.error || 'Failed to ensure pinned ACL' });
    }
    return { ensured, errors };
  }

  /**
   * Handle a workspace switch while Hardened Mode is active:
   * - Auto-revokes `previousCwd` if `autoRevokeUnpinned` is true AND it is NOT pinned
   *   (and does not overlap any pinned directory in either containment direction or cover `nextCwd`).
   * - Auto-grants `nextCwd` if `autoGrant` is true.
   */
  async handleWorkspaceSwitch(
    previousCwd: string | null,
    nextCwd: string,
    opts: { autoGrant: boolean; autoRevokeUnpinned: boolean },
  ): Promise<{ revokedPrevious?: string; grantedNext?: string; error?: string }> {
    let revokedPrevious: string | undefined;
    let grantedNext: string | undefined;
    let error: string | undefined;

    const normNext = (() => {
      try {
        return fs.realpathSync(path.resolve(nextCwd)).replace(/\/+$/, '') || '/';
      } catch {
        return path.resolve(nextCwd).replace(/\/+$/, '') || '/';
      }
    })();

    if (opts.autoRevokeUnpinned && previousCwd) {
      const prevGrant = this.getGrantForPath(previousCwd);
      if (prevGrant && !prevGrant.pinned && prevGrant.path !== normNext) {
        const pinnedGrants = this.listGrants().filter((g) => g.pinned && !g.revokePending);
        const protectsPinned = pinnedGrants.some(
          (pg) => isSameOrInside(pg.path, prevGrant.path) || isSameOrInside(prevGrant.path, pg.path),
        );
        const coversNext = isSameOrInside(normNext, prevGrant.path);
        if (!protectsPinned && !coversNext) {
          const rev = await this.revokeWorkspaceAcl(prevGrant.path);
          if (rev.success) revokedPrevious = prevGrant.path;
        }
      }
    }

    if (opts.autoGrant && nextCwd) {
      const existing = this.getGrantForPath(nextCwd);
      const res = await this.grantWorkspaceAcl(nextCwd, {
        readOnly: existing?.access === 'r',
        pinned: existing?.pinned ?? false,
      });
      if (res.success && res.grant) {
        grantedNext = res.grant.path;
      } else if (res.error) {
        error = res.error;
      }
    }

    return {
      ...(revokedPrevious ? { revokedPrevious } : {}),
      ...(grantedNext ? { grantedNext } : {}),
      ...(error ? { error } : {}),
    };
  }
}

export const workspaceAclManager = new WorkspaceAclManager();
