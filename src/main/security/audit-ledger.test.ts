import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AuditLedger, AuditWriteError } from './audit-ledger';

describe('AuditLedger — Tamper-Evident Unified Audit Log (positive & negative)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-audit-ledger-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE: appends hash-chained HMAC-signed entries, redacts secrets, persists across restarts, and verifies cleanly', () => {
    const ledger1 = new AuditLedger(tmpDir);
    const e1 = ledger1.record({
      category: 'bash_exec',
      action: 'bash',
      outcome: 'ok',
      summary: 'Run curl with Bearer sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      actor: { agentId: 'sisyphus', backend: 'vibe-agent', isolated: true },
      details: { cmd: 'curl -H "Authorization: Bearer ghp_123456789012345678901234567890123456"' },
    });
    const e2 = ledger1.record({
      category: 'file_mutation',
      action: 'write_file',
      outcome: 'ok',
      summary: 'Updated src/app.ts',
    });

    expect(e1?.seq).toBe(1);
    expect(e2?.seq).toBe(2);
    expect(e2?.prevHash).toBe(e1?.hash);
    expect(e1?.summary).not.toContain('sk-ant-api03-');
    expect(JSON.stringify(e1?.details)).not.toContain('ghp_1234567890');

    // Reload from disk in a fresh instance
    const ledger2 = new AuditLedger(tmpDir);
    const e3 = ledger2.record({
      category: 'mcp_call',
      action: 'github:list_prs',
      outcome: 'ok',
      summary: 'Listed pull requests',
    });
    expect(e3?.seq).toBe(3);
    expect(e3?.prevHash).toBe(e2?.hash);

    const check = ledger2.verifyIntegrity();
    expect(check.intact).toBe(true);
    expect(check.verifiedEntries).toBe(3);
    expect(check.violations).toHaveLength(0);

    const queried = ledger2.queryRecent({ limit: 10, category: 'mcp_call' });
    expect(queried).toHaveLength(1);
    expect(queried[0].seq).toBe(3);
  });

  it('NEGATIVE: detects 1-byte content tampering, line deletion, and forged entries without HMAC key', () => {
    const ledger = new AuditLedger(tmpDir);
    ledger.record({ category: 'tool_call', action: 'read_file', outcome: 'ok', summary: 'Read a.ts' });
    ledger.record({ category: 'bash_exec', action: 'bash', outcome: 'ok', summary: 'npm test' });
    ledger.record({ category: 'file_mutation', action: 'edit_file', outcome: 'ok', summary: 'Edited b.ts' });

    const segDir = path.join(tmpDir, 'segments');
    const segFile = path.join(segDir, fs.readdirSync(segDir)[0]);
    const original = fs.readFileSync(segFile, 'utf8');

    // 1. Modify 1 character in line 2 summary
    const altered = original.replace('npm test', 'npm tesT');
    fs.writeFileSync(segFile, altered, 'utf8');
    const tamperCheck = ledger.verifyIntegrity();
    expect(tamperCheck.intact).toBe(false);
    expect(tamperCheck.violations.some((v) => /hash mismatch/i.test(v.reason))).toBe(true);

    // 2. Delete line 2 completely (breaks sequence & hash chain on line 3)
    const lines = original.trim().split('\n');
    fs.writeFileSync(segFile, `${lines[0]}\n${lines[2]}\n`, 'utf8');
    const deleteCheck = ledger.verifyIntegrity();
    expect(deleteCheck.intact).toBe(false);
    expect(deleteCheck.violations.some((v) => /Sequence gap|hash chain/i.test(v.reason))).toBe(true);

    // 3. Forge an entry with valid SHA-256 hash but bogus HMAC
    const parsed2 = JSON.parse(lines[1]) as Record<string, unknown>;
    parsed2.mac = 'f'.repeat(64);
    fs.writeFileSync(segFile, `${lines[0]}\n${JSON.stringify(parsed2)}\n${lines[2]}\n`, 'utf8');
    const forgeCheck = ledger.verifyIntegrity();
    expect(forgeCheck.intact).toBe(false);
    expect(forgeCheck.violations.some((v) => /HMAC signature mismatch/i.test(v.reason))).toBe(true);
  });

  it('POSITIVE & NEGATIVE: retention pruning preserves integrity via signed anchor, while unauthorized segment deletion fails verification', () => {
    const ledger = new AuditLedger(tmpDir);
    ledger.setConfig({ retentionDays: 7, maxStorageMB: 100 });

    const oldDate = new Date(Date.now() - 20 * 86_400_000);
    const today = new Date();

    ledger.record({ category: 'bash_exec', action: 'old1', outcome: 'ok', summary: 'Old entry 1' }, oldDate);
    ledger.record({ category: 'bash_exec', action: 'old2', outcome: 'ok', summary: 'Old entry 2' }, oldDate);
    ledger.record({ category: 'bash_exec', action: 'new1', outcome: 'ok', summary: 'New entry 1' }, today);

    // Backdate the old segment's mtime so retentionDays=7 prunes it cleanly
    const segDir = path.join(tmpDir, 'segments');
    const segsBefore = fs.readdirSync(segDir).sort();
    expect(segsBefore.length).toBe(2);
    const oldSegPath = path.join(segDir, segsBefore[0]);
    const pastTime = new Date(Date.now() - 15 * 86_400_000);
    fs.utimesSync(oldSegPath, pastTime, pastTime);

    const pruned = ledger.prune(today);
    expect(pruned.prunedSegments).toBe(1);
    expect(pruned.prunedUpToSeq).toBe(2);

    // Integrity MUST remain intact after legitimate retention pruning
    const afterPrune = ledger.verifyIntegrity();
    expect(afterPrune.intact).toBe(true);
    expect(afterPrune.prunedBeforeSeq).toBe(2);
    expect(afterPrune.verifiedEntries).toBe(2); // new1 + ledger_prune anchor

    // Tampering with prune-checkpoint.json MUST fail verification
    const cpPath = path.join(tmpDir, 'prune-checkpoint.json');
    const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8')) as Record<string, unknown>;
    cp.prunedUpToSeq = 999;
    fs.writeFileSync(cpPath, JSON.stringify(cp), 'utf8');
    const tamperedAnchor = ledger.verifyIntegrity();
    expect(tamperedAnchor.intact).toBe(false);
    expect(tamperedAnchor.violations.some((v) => /checkpoint HMAC mismatch/i.test(v.reason))).toBe(true);
  });

  it('NEGATIVE: refuses symlink attacks and throws AuditWriteError in fail-closed hardened mode', () => {
    const ledger = new AuditLedger(tmpDir);
    ledger.setConfig({ hardenedMode: true, failClosed: true });

    const segDir = path.join(tmpDir, 'segments');
    fs.mkdirSync(segDir, { recursive: true });
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    const targetSeg = path.join(segDir, `audit-${y}-${m}-${d}-001.jsonl`);
    const decoy = path.join(tmpDir, 'decoy.txt');
    fs.writeFileSync(decoy, 'decoy', 'utf8');
    fs.symlinkSync(decoy, targetSeg);

    expect(() =>
      ledger.record({ category: 'bash_exec', action: 'bash', outcome: 'ok', summary: 'Should fail closed' }, now),
    ).toThrow(AuditWriteError);
  });
});
