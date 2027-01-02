import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLedger } from './audit-ledger';
import { WorkspaceAclManager, validateAclTargetDir } from './workspace-acl';

describe('WorkspaceAclManager — Recursive POSIX ACLs, Pinning & Auto-Revoke (positive & negative)', () => {
  let tmpRoot: string;
  let fakeHome: string;
  let auditDir: string;
  let projA: string;
  let projB: string;
  let pinnedDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-acl-test-'));
    fakeHome = path.join(tmpRoot, 'home');
    auditDir = path.join(fakeHome, '.vibe', 'audit');
    projA = path.join(fakeHome, 'projects', 'app-a');
    projB = path.join(fakeHome, 'projects', 'app-b');
    pinnedDir = path.join(fakeHome, 'shared-lib');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.mkdirSync(pinnedDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.config', 'vibe'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('NEGATIVE: blocks sensitive system and home directories including symlink escapes', () => {
    expect(validateAclTargetDir('/', fakeHome).ok).toBe(false);
    expect(validateAclTargetDir('/etc', fakeHome).ok).toBe(false);
    expect(validateAclTargetDir(fakeHome, fakeHome).ok).toBe(false);
    expect(validateAclTargetDir(path.join(fakeHome, '.ssh'), fakeHome).ok).toBe(false);
    expect(validateAclTargetDir(path.join(fakeHome, '.config', 'vibe'), fakeHome).ok).toBe(false);
    // Parent directory containing a sensitive directory (~/.config contains ~/.config/vibe) MUST be rejected
    expect(validateAclTargetDir(path.join(fakeHome, '.config'), fakeHome).ok).toBe(false);

    fs.mkdirSync(auditDir, { recursive: true });
    expect(validateAclTargetDir(path.join(fakeHome, '.vibe'), fakeHome).ok).toBe(false);
    expect(validateAclTargetDir(auditDir, fakeHome).ok).toBe(false);

    // Symlink inside projects pointing to ~/.vibe MUST be rejected via realpathSync
    const evilLink = path.join(fakeHome, 'projects', 'innocent-link');
    fs.symlinkSync(path.join(fakeHome, '.vibe'), evilLink);
    expect(validateAclTargetDir(evilLink, fakeHome).ok).toBe(false);
  });

  it('POSITIVE: applies recursive physical (-P) setfacl grants, persists pinned/temporary flags, preserves parent rw bits, and logs to AuditLedger', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ledger = new AuditLedger(auditDir);
    const projectsParent = fs.realpathSync(path.join(fakeHome, 'projects'));
    // Remove other-execute on projectsParent so parent traverse check runs
    fs.chmodSync(projectsParent, 0o700);
    const mgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'getfacl' && args.includes(projectsParent)) {
          // Existing group:vibe:r-- without execute -> must preserve 'r' and produce 'r-x'
          return { stdout: `# file: ${projectsParent}\nuser::rwx\ngroup:vibe:r--\nother::---\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const rwRes = await mgr.grantWorkspaceAcl(projA, { pinned: false });
    expect(rwRes.success).toBe(true);
    expect(rwRes.grant?.access).toBe('rw');
    expect(rwRes.grant?.pinned).toBe(false);
    const setfaclCalls = calls.filter((c) => c.cmd === 'setfacl');
    expect(setfaclCalls[0]).toEqual({
      cmd: 'setfacl',
      args: ['-R', '-P', '-m', 'g:vibe:rwX', '-m', 'd:g:vibe:rwX', fs.realpathSync(projA)],
    });
    // Parent ACL preserved 'r' and added 'x' instead of clobbering to '--x'
    expect(setfaclCalls.some((c) => c.args.includes('g:vibe:r-x') && c.args.includes(projectsParent))).toBe(true);

    const roPinRes = await mgr.grantWorkspaceAcl(pinnedDir, { readOnly: true, pinned: true });
    expect(roPinRes.success).toBe(true);
    expect(roPinRes.grant?.access).toBe('r');
    expect(roPinRes.grant?.pinned).toBe(true);
    expect(calls.some((c) => c.args.includes('g:vibe:rX') && c.args.includes('d:g:vibe:rX'))).toBe(true);

    // Pin/unpin updates persisted record
    const pinA = mgr.setWorkspaceAclPinned(projA, true);
    expect(pinA.success).toBe(true);
    expect(mgr.getGrantForPath(projA)?.pinned).toBe(true);

    const unpinA = mgr.setWorkspaceAclPinned(projA, false);
    expect(unpinA.success).toBe(true);
    expect(mgr.getGrantForPath(projA)?.pinned).toBe(false);

    // Audit ledger recorded every ACL operation and remains intact
    const events = ledger.queryRecent({ category: 'acl_grant' });
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(ledger.verifyIntegrity().intact).toBe(true);
  });

  it('POSITIVE: auto-revokes unpinned workspace on switch while preserving Pinned ancestors and descendants', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ledger = new AuditLedger(auditDir);
    const pinnedSub = path.join(pinnedDir, 'nested-pkg');
    fs.mkdirSync(pinnedSub, { recursive: true });
    const mgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd, args) => {
        calls.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
    });

    await mgr.grantWorkspaceAcl(pinnedDir, { readOnly: true, pinned: true });
    await mgr.grantWorkspaceAcl(pinnedSub, { pinned: false });
    await mgr.grantWorkspaceAcl(projA, { pinned: false });

    // Switching from unpinned projA -> projB with autoRevokeUnpinned=true revokes projA, grants projB, keeps pinnedDir
    const sw1 = await mgr.handleWorkspaceSwitch(projA, projB, {
      autoGrant: true,
      autoRevokeUnpinned: true,
    });
    expect(sw1.revokedPrevious).toBe(fs.realpathSync(projA));
    expect(sw1.grantedNext).toBe(fs.realpathSync(projB));
    expect(mgr.getGrantForPath(projA)).toBeNull();
    expect(mgr.getGrantForPath(projB)?.pinned).toBe(false);
    expect(mgr.getGrantForPath(pinnedDir)?.pinned).toBe(true);
    expect(calls.some((c) => c.args.includes('-x') && c.args.includes(fs.realpathSync(projA)))).toBe(true);

    // Switching away from an unpinned child INSIDE a PINNED ancestor MUST NOT recursively revoke the child
    const swNested = await mgr.handleWorkspaceSwitch(pinnedSub, projB, {
      autoGrant: false,
      autoRevokeUnpinned: true,
    });
    expect(swNested.revokedPrevious).toBeUndefined();
    expect(mgr.getGrantForPath(pinnedSub)).not.toBeNull();

    // Switching away from a PINNED directory does NOT revoke it
    const sw2 = await mgr.handleWorkspaceSwitch(pinnedDir, projA, {
      autoGrant: true,
      autoRevokeUnpinned: true,
    });
    expect(sw2.revokedPrevious).toBeUndefined();
    expect(mgr.getGrantForPath(pinnedDir)?.pinned).toBe(true);
  });

  it('NEGATIVE: rejects replaceable ancestors, rolls back/tracks failed grants, and retains failed revokes for retry', async () => {
    const ledger = new AuditLedger(auditDir);

    // 1. World-writable non-sticky ancestor must be rejected before setfacl runs
    const openParent = path.join(fakeHome, 'open-parent');
    const nestedTarget = path.join(openParent, 'child');
    fs.mkdirSync(nestedTarget, { recursive: true });
    fs.chmodSync(openParent, 0o777);
    const safeMgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async () => ({ stdout: '', stderr: '' }),
    });
    const refused = await safeMgr.grantWorkspaceAcl(nestedTarget);
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/world-writable/i);

    // 2. Partial grant failure where rollback also fails MUST track path as revokePending
    const failMgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd) => {
        if (cmd === 'setfacl') throw new Error('EIO partial failure');
        return { stdout: '', stderr: '' };
      },
    });
    const failedGrant = await failMgr.grantWorkspaceAcl(projA);
    expect(failedGrant.success).toBe(false);
    expect(failMgr.getGrantForPath(projA)?.revokePending).toBe(true);

    // 3. Failed revoke MUST retain grant record with revokePending for retry
    const failedRevoke = await failMgr.revokeWorkspaceAcl(projA);
    expect(failedRevoke.success).toBe(false);
    expect(failMgr.getGrantForPath(projA)?.revokePending).toBe(true);

    // 4. Subsequent successful revoke removes the record cleanly
    const okRevoke = await safeMgr.revokeWorkspaceAcl(projA);
    expect(okRevoke.success).toBe(true);
    expect(safeMgr.getGrantForPath(projA)).toBeNull();
  });

  it('NEGATIVE: returns actionable error when setfacl is missing', async () => {
    const ledger = new AuditLedger(auditDir);
    const mgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async () => {
        const err = new Error('spawn setfacl ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      },
    });

    const res = await mgr.grantWorkspaceAcl(projA);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/setfacl not found|acl/i);
  });

  it('POSITIVE: failed parent grant rollback restores pinned child ACLs and failure saves preserve concurrent grants', async () => {
    const ledger = new AuditLedger(auditDir);
    const parentDir = path.join(fakeHome, 'projects');
    const calls: Array<{ cmd: string; args: string[] }> = [];

    const okMgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd, args) => {
        calls.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
    });
    // Pin projA inside parentDir first
    const pinChild = await okMgr.grantWorkspaceAcl(projA, { readOnly: true, pinned: true });
    expect(pinChild.success).toBe(true);
    calls.length = 0;

    // Attempt granting parentDir where the recursive grant fails, triggering rollback
    const parentFailMgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'setfacl' && args.includes('-m') && args.includes(fs.realpathSync(parentDir))) {
          throw new Error('EIO parent grant failure');
        }
        return { stdout: '', stderr: '' };
      },
    });
    const parentFail = await parentFailMgr.grantWorkspaceAcl(parentDir);
    expect(parentFail.success).toBe(false);
    // Rollback removed parentDir ACLs and immediately restored pinned child projA's rX access + default ACLs
    expect(calls.some((c) => c.cmd === 'setfacl' && c.args.includes('-x') && c.args.includes(fs.realpathSync(parentDir)))).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.cmd === 'setfacl' &&
          c.args.includes('g:vibe:rX') &&
          c.args.includes('d:g:vibe:rX') &&
          c.args.includes(fs.realpathSync(projA)),
      ),
    ).toBe(true);

    // Concurrent grant B completes while grant A fails (and A's rollback also fails): B MUST remain persisted
    const concurrentMgr = new WorkspaceAclManager({
      baseDir: auditDir,
      ledger,
      homeDir: fakeHome,
      platform: 'linux',
      execFn: async (cmd, args) => {
        if (cmd === 'setfacl' && args.includes(fs.realpathSync(projB))) {
          // Simulate concurrent grant of pinnedDir completing before projB's failure saves
          await okMgr.grantWorkspaceAcl(pinnedDir, { pinned: true });
          throw new Error('EIO concurrent failure');
        }
        return { stdout: '', stderr: '' };
      },
    });
    const failB = await concurrentMgr.grantWorkspaceAcl(projB);
    expect(failB.success).toBe(false);
    expect(concurrentMgr.getGrantForPath(projB)?.revokePending).toBe(true);
    expect(concurrentMgr.getGrantForPath(pinnedDir)?.pinned).toBe(true);
  });
});
