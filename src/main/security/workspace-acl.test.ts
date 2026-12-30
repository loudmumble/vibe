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

    fs.mkdirSync(auditDir, { recursive: true });
    expect(validateAclTargetDir(path.join(fakeHome, '.vibe'), fakeHome).ok).toBe(false);
    expect(validateAclTargetDir(auditDir, fakeHome).ok).toBe(false);

    // Symlink inside projects pointing to ~/.vibe MUST be rejected via realpathSync
    const evilLink = path.join(fakeHome, 'projects', 'innocent-link');
    fs.symlinkSync(path.join(fakeHome, '.vibe'), evilLink);
    expect(validateAclTargetDir(evilLink, fakeHome).ok).toBe(false);
  });

  it('POSITIVE: applies recursive setfacl grants, persists pinned/temporary flags, and logs to AuditLedger', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ledger = new AuditLedger(auditDir);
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

    const rwRes = await mgr.grantWorkspaceAcl(projA, { pinned: false });
    expect(rwRes.success).toBe(true);
    expect(rwRes.grant?.access).toBe('rw');
    expect(rwRes.grant?.pinned).toBe(false);
    expect(calls[0]).toEqual({
      cmd: 'setfacl',
      args: ['-R', '-m', 'g:vibe:rwX', '-m', 'd:g:vibe:rwX', fs.realpathSync(projA)],
    });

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

  it('POSITIVE: auto-revokes unpinned workspace on switch while preserving Pinned persistent directories', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const ledger = new AuditLedger(auditDir);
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

    await mgr.grantWorkspaceAcl(pinnedDir, { pinned: true });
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

    // Switching away from a PINNED directory does NOT revoke it
    const sw2 = await mgr.handleWorkspaceSwitch(pinnedDir, projA, {
      autoGrant: true,
      autoRevokeUnpinned: true,
    });
    expect(sw2.revokedPrevious).toBeUndefined();
    expect(mgr.getGrantForPath(pinnedDir)?.pinned).toBe(true);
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
});
