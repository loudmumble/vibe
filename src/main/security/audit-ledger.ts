/**
 * audit-ledger.ts — Tamper-evident, hash-chained, HMAC-SHA256-signed unified
 * audit ledger stored under `~/.vibe/audit/` (0700 dir, 0600 files).
 *
 * Security guarantees:
 *   - Every entry is linked to the prior entry's SHA-256 hash (`prevHash` -> `hash`)
 *     and authenticated with an HMAC-SHA256 (`mac`) keyed by a 32-byte key stored
 *     at `<baseDir>/hmac.key` (0600, owned by the human user — kernel-enforced EACCES
 *     for the separate `vibe-agent` UID when Hardened Mode is enabled).
 *   - Symlink attacks are refused via `lstatSync` + `O_NOFOLLOW`.
 *   - Secrets are force-redacted before serialization (`redactSecrets(..., { force: true })`).
 *   - User-definable retention (`retentionDays` + `maxStorageMB`) prunes oldest rotated
 *     segments while writing an HMAC-signed `prune-checkpoint.json` anchor so
 *     `verifyIntegrity()` distinguishes legitimate retention pruning from deletion/tampering.
 *   - When `hardenedMode && failClosed`, audit write failures throw `AuditWriteError`
 *     so security-critical tool execution refuses rather than proceeding unlogged.
 *
 * Zero Electron imports so main process, CLI, and unit tests share one implementation.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { redactSecrets } from '../orchestrator/secret-redactor';

export type AuditCategory =
  | 'tool_call'
  | 'bash_exec'
  | 'file_mutation'
  | 'approval'
  | 'mcp_call'
  | 'hook'
  | 'remote_rpc'
  | 'acl_grant'
  | 'hardened_mode'
  | 'ledger_prune';

export type AuditOutcome = 'ok' | 'denied' | 'error' | 'aborted';

export interface AuditActor {
  agentId?: string;
  sessionId?: string;
  uid: number;
  user: string;
  backend?: string;
  isolated?: boolean;
}

export interface AuditEntryInput {
  category: AuditCategory;
  action: string;
  outcome: AuditOutcome;
  summary: string;
  actor?: Partial<AuditActor>;
  details?: Record<string, unknown>;
}

export interface AuditLedgerEntry {
  v: 1;
  seq: number;
  ts: string;
  category: AuditCategory;
  action: string;
  outcome: AuditOutcome;
  summary: string;
  actor: AuditActor;
  details?: Record<string, unknown>;
  prevHash: string;
  hash: string;
  mac: string;
}

export interface AuditLedgerConfig {
  /** Number of days to retain rotated audit segments (`0` = unlimited, `1..3650`). Default: 30. */
  retentionDays: number;
  /** Maximum total disk budget in MB across all audit segments (`10..4096`). Default: 100. */
  maxStorageMB: number;
  /** Rotate active segment when it reaches this size in MB (`1..50`). Default: 5. */
  segmentMaxMB: number;
  /** Ad-hoc Hardened Separate-UID Mode toggle (`vibe-agent` required + fail-closed audit). */
  hardenedMode: boolean;
  /** Refuse tool execution if writing an audit entry fails (enforced when `hardenedMode` is ON). */
  failClosed: boolean;
  /** Mirror compact audit lines to Linux `systemd-journald` / `syslog` via `logger` when available. */
  journaldMirror: boolean;
  /** Automatically apply recursive `setfacl` grants to newly assigned workspace folders in Hardened Mode. */
  autoGrantWorkspaceAcl: boolean;
  /** Automatically revoke unpinned workspace ACLs when switching to another folder (keeps pinned folders). */
  autoRevokeOnWorkspaceSwitch: boolean;
}

export interface AuditStorageStats {
  auditDir: string;
  segmentsCount: number;
  totalBytes: number;
  entryCount: number;
  oldestTimestamp: string | null;
  newestTimestamp: string | null;
  prunedBeforeSeq: number;
  lastSeq: number;
}

export interface AuditIntegrityViolation {
  segment: string;
  line: number;
  seq?: number;
  reason: string;
}

export interface AuditVerificationResult {
  intact: boolean;
  verifiedEntries: number;
  segmentsChecked: number;
  totalBytes: number;
  prunedBeforeSeq: number;
  violations: AuditIntegrityViolation[];
  checkedAt: string;
}

interface PruneCheckpointFile {
  v: 1;
  prunedUpToSeq: number;
  prunedLastHash: string;
  updatedAt: string;
  mac: string;
}

interface PruneIntentFile {
  v: 1;
  segments: string[];
  anchorSeq: number;
  anchorHash: string;
  createdAt: string;
  mac: string;
}

export class AuditWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditWriteError';
  }
}

export const GENESIS_HASH = '0'.repeat(64);

export const DEFAULT_AUDIT_CONFIG: AuditLedgerConfig = {
  retentionDays: 30,
  maxStorageMB: 100,
  segmentMaxMB: 5,
  hardenedMode: false,
  failClosed: true,
  journaldMirror: false,
  autoGrantWorkspaceAcl: true,
  autoRevokeOnWorkspaceSwitch: false,
};

const SEGMENT_NAME_RE = /^audit-(\d{4}-\d{2}-\d{2})-(\d{3,})\.jsonl$/;
const RING_LIMIT = 500;
const O_NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function compareSegmentNames(a: string, b: string): number {
  const ma = SEGMENT_NAME_RE.exec(a);
  const mb = SEGMENT_NAME_RE.exec(b);
  if (!ma || !mb) return a.localeCompare(b);
  if (ma[1] !== mb[1]) return ma[1] < mb[1] ? -1 : 1;
  return parseInt(ma[2], 10) - parseInt(mb[2], 10);
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmacSha256Hex(key: Buffer, data: string): string {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

function safeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function assertNotSymlinkIfExists(targetPath: string, expectDir: boolean): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(targetPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new AuditWriteError(`Refusing symlink at audit path: ${targetPath}`);
  }
  if (expectDir && !lst.isDirectory()) {
    throw new AuditWriteError(`Expected directory at audit path: ${targetPath}`);
  }
  if (!expectDir && !lst.isFile()) {
    throw new AuditWriteError(`Expected regular file at audit path: ${targetPath}`);
  }
}

function sanitizeString(raw: string, maxLen = 600): string {
  return redactSecrets(String(raw ?? ''), { force: true })
    .replace(/[\r\n]+/g, ' \\n ')
    .slice(0, maxLen);
}

function sanitizeDetailsValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value, 1000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeDetailsValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort().slice(0, 40);
    for (const k of keys) {
      out[k] = sanitizeDetailsValue((value as Record<string, unknown>)[k], depth + 1);
    }
    return out;
  }
  return sanitizeString(String(value), 200);
}

function canonicalEntryPayload(entry: Omit<AuditLedgerEntry, 'hash' | 'mac'>): string {
  return JSON.stringify({
    v: entry.v,
    seq: entry.seq,
    ts: entry.ts,
    category: entry.category,
    action: entry.action,
    outcome: entry.outcome,
    summary: entry.summary,
    actor: entry.actor,
    ...(entry.details !== undefined ? { details: entry.details } : {}),
    prevHash: entry.prevHash,
  });
}

function canonicalCheckpointPayload(cp: Omit<PruneCheckpointFile, 'mac'>): string {
  return JSON.stringify({
    v: cp.v,
    prunedUpToSeq: cp.prunedUpToSeq,
    prunedLastHash: cp.prunedLastHash,
    updatedAt: cp.updatedAt,
  });
}

function canonicalPruneIntentPayload(intent: Omit<PruneIntentFile, 'mac'>): string {
  return JSON.stringify({
    v: intent.v,
    segments: intent.segments,
    anchorSeq: intent.anchorSeq,
    anchorHash: intent.anchorHash,
    createdAt: intent.createdAt,
  });
}

function currentOsUser(): { uid: number; user: string } {
  try {
    const info = os.userInfo();
    return { uid: info.uid, user: info.username };
  } catch {
    return { uid: -1, user: 'unknown' };
  }
}

function utcDateKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeAuditConfig(partial: Partial<AuditLedgerConfig>, base: AuditLedgerConfig = DEFAULT_AUDIT_CONFIG): AuditLedgerConfig {
  const retentionDays =
    typeof partial.retentionDays === 'number' && Number.isFinite(partial.retentionDays)
      ? Math.max(0, Math.min(3650, Math.floor(partial.retentionDays)))
      : base.retentionDays;
  const maxStorageMB =
    typeof partial.maxStorageMB === 'number' && Number.isFinite(partial.maxStorageMB)
      ? Math.max(10, Math.min(4096, Math.floor(partial.maxStorageMB)))
      : base.maxStorageMB;
  const segmentMaxMB =
    typeof partial.segmentMaxMB === 'number' && Number.isFinite(partial.segmentMaxMB)
      ? Math.max(1, Math.min(50, Math.floor(partial.segmentMaxMB)))
      : base.segmentMaxMB;
  return {
    retentionDays,
    maxStorageMB,
    segmentMaxMB,
    hardenedMode: typeof partial.hardenedMode === 'boolean' ? partial.hardenedMode : base.hardenedMode,
    failClosed: typeof partial.failClosed === 'boolean' ? partial.failClosed : base.failClosed,
    journaldMirror: typeof partial.journaldMirror === 'boolean' ? partial.journaldMirror : base.journaldMirror,
    autoGrantWorkspaceAcl:
      typeof partial.autoGrantWorkspaceAcl === 'boolean'
        ? partial.autoGrantWorkspaceAcl
        : base.autoGrantWorkspaceAcl,
    autoRevokeOnWorkspaceSwitch:
      typeof partial.autoRevokeOnWorkspaceSwitch === 'boolean'
        ? partial.autoRevokeOnWorkspaceSwitch
        : base.autoRevokeOnWorkspaceSwitch,
  };
}

export class AuditLedger {
  private readonly baseDir: string;
  private readonly segmentsDir: string;
  private readonly keyPath: string;
  private readonly configPath: string;
  private readonly checkpointPath: string;
  private readonly pruneIntentPath: string;

  private config: AuditLedgerConfig | null = null;
  private hmacKey: Buffer | null = null;
  private initializedHead = false;
  private lastSeq = 0;
  private lastHash = GENESIS_HASH;
  private lastPruneAt = 0;
  private pendingTruncateRecovery: { path: string; size: number } | null = null;
  private readonly recentRing: AuditLedgerEntry[] = [];

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? path.join(os.homedir(), '.vibe', 'audit');
    this.segmentsDir = path.join(this.baseDir, 'segments');
    this.keyPath = path.join(this.baseDir, 'hmac.key');
    this.configPath = path.join(this.baseDir, 'audit-config.json');
    this.checkpointPath = path.join(this.baseDir, 'prune-checkpoint.json');
    this.pruneIntentPath = path.join(this.baseDir, 'prune-intent.json');
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  private ensureDirs(): void {
    assertNotSymlinkIfExists(this.baseDir, true);
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(this.baseDir, 0o700);
    } catch {
      // Non-POSIX filesystems may not support chmod
    }
    assertNotSymlinkIfExists(this.segmentsDir, true);
    if (!fs.existsSync(this.segmentsDir)) {
      fs.mkdirSync(this.segmentsDir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(this.segmentsDir, 0o700);
    } catch {
      // ignore
    }
  }

  private ensureHmacKey(): Buffer {
    if (this.hmacKey) return this.hmacKey;
    this.ensureDirs();
    assertNotSymlinkIfExists(this.keyPath, false);
    if (fs.existsSync(this.keyPath)) {
      const raw = fs.readFileSync(this.keyPath, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(raw)) {
        this.hmacKey = Buffer.from(raw, 'hex');
        return this.hmacKey;
      }
      throw new AuditWriteError('Audit HMAC key file is corrupted');
    }
    const key = crypto.randomBytes(32);
    const fd = fs.openSync(
      this.keyPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_FLAG,
      0o600,
    );
    try {
      fs.writeSync(fd, key.toString('hex') + '\n', undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    this.hmacKey = key;
    return key;
  }

  getConfig(): AuditLedgerConfig {
    if (this.config) return { ...this.config };
    try {
      assertNotSymlinkIfExists(this.configPath, false);
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<AuditLedgerConfig>;
        this.config = normalizeAuditConfig(parsed, DEFAULT_AUDIT_CONFIG);
        return { ...this.config };
      }
    } catch {
      // Fall back to defaults
    }
    this.config = { ...DEFAULT_AUDIT_CONFIG };
    return { ...this.config };
  }

  setConfig(partial: Partial<AuditLedgerConfig>): AuditLedgerConfig {
    const prev = this.getConfig();
    const next = normalizeAuditConfig(partial, prev);
    this.ensureDirs();
    assertNotSymlinkIfExists(this.configPath, false);
    const tmpPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.configPath);
    this.config = next;
    return { ...next };
  }

  private listSegmentFiles(): string[] {
    if (!fs.existsSync(this.segmentsDir)) return [];
    assertNotSymlinkIfExists(this.segmentsDir, true);
    return fs
      .readdirSync(this.segmentsDir)
      .filter((name) => SEGMENT_NAME_RE.test(name))
      .sort(compareSegmentNames);
  }

  private readCheckpoint(): PruneCheckpointFile | null {
    if (!fs.existsSync(this.checkpointPath)) return null;
    assertNotSymlinkIfExists(this.checkpointPath, false);
    try {
      const parsed = JSON.parse(fs.readFileSync(this.checkpointPath, 'utf8')) as PruneCheckpointFile;
      if (
        parsed &&
        parsed.v === 1 &&
        typeof parsed.prunedUpToSeq === 'number' &&
        typeof parsed.prunedLastHash === 'string' &&
        typeof parsed.updatedAt === 'string' &&
        typeof parsed.mac === 'string'
      ) {
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }

  private writeCheckpoint(prunedUpToSeq: number, prunedLastHash: string, key: Buffer): void {
    assertNotSymlinkIfExists(this.checkpointPath, false);
    const base: Omit<PruneCheckpointFile, 'mac'> = {
      v: 1,
      prunedUpToSeq,
      prunedLastHash,
      updatedAt: new Date().toISOString(),
    };
    const mac = hmacSha256Hex(key, canonicalCheckpointPayload(base));
    const full: PruneCheckpointFile = { ...base, mac };
    const tmpPath = `${this.checkpointPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(full, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.checkpointPath);
  }

  private readPruneIntent(): PruneIntentFile | null {
    if (!fs.existsSync(this.pruneIntentPath)) return null;
    assertNotSymlinkIfExists(this.pruneIntentPath, false);
    try {
      const parsed = JSON.parse(fs.readFileSync(this.pruneIntentPath, 'utf8')) as PruneIntentFile;
      if (
        parsed &&
        parsed.v === 1 &&
        Array.isArray(parsed.segments) &&
        parsed.segments.every((s) => typeof s === 'string' && SEGMENT_NAME_RE.test(s)) &&
        typeof parsed.anchorSeq === 'number' &&
        typeof parsed.anchorHash === 'string' &&
        typeof parsed.createdAt === 'string' &&
        typeof parsed.mac === 'string'
      ) {
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }

  private writePruneIntent(segments: string[], anchorSeq: number, anchorHash: string, key: Buffer): void {
    assertNotSymlinkIfExists(this.pruneIntentPath, false);
    const base: Omit<PruneIntentFile, 'mac'> = {
      v: 1,
      segments,
      anchorSeq,
      anchorHash,
      createdAt: new Date().toISOString(),
    };
    const mac = hmacSha256Hex(key, canonicalPruneIntentPayload(base));
    const full: PruneIntentFile = { ...base, mac };
    const tmpPath = `${this.pruneIntentPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(full, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.pruneIntentPath);
  }

  private removePruneIntent(): void {
    try {
      if (fs.existsSync(this.pruneIntentPath)) {
        assertNotSymlinkIfExists(this.pruneIntentPath, false);
        fs.unlinkSync(this.pruneIntentPath);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  /**
   * Complete any interrupted prune recorded in `prune-intent.json` before
   * reading, appending, pruning, or verifying segments.
   */
  private reconcilePendingPrune(existingKey?: Buffer): boolean {
    if (!fs.existsSync(this.pruneIntentPath)) return false;
    const intent = this.readPruneIntent();
    if (!intent) {
      throw new AuditWriteError('Corrupted prune intent file');
    }
    const key = existingKey ?? this.ensureHmacKey();
    const expectedMac = hmacSha256Hex(
      key,
      canonicalPruneIntentPayload({
        v: intent.v,
        segments: intent.segments,
        anchorSeq: intent.anchorSeq,
        anchorHash: intent.anchorHash,
        createdAt: intent.createdAt,
      }),
    );
    if (!safeHexEqual(expectedMac, intent.mac)) {
      throw new AuditWriteError('Prune intent HMAC mismatch (tampered intent)');
    }

    for (const segName of intent.segments) {
      const fullPath = path.join(this.segmentsDir, segName);
      try {
        if (fs.existsSync(fullPath)) {
          assertNotSymlinkIfExists(fullPath, false);
          fs.unlinkSync(fullPath);
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    const existingCp = this.readCheckpoint();
    const existingCpValid =
      existingCp &&
      safeHexEqual(
        hmacSha256Hex(
          key,
          canonicalCheckpointPayload({
            v: existingCp.v,
            prunedUpToSeq: existingCp.prunedUpToSeq,
            prunedLastHash: existingCp.prunedLastHash,
            updatedAt: existingCp.updatedAt,
          }),
        ),
        existingCp.mac,
      );
    if (!existingCpValid || existingCp.prunedUpToSeq < intent.anchorSeq) {
      this.writeCheckpoint(intent.anchorSeq, intent.anchorHash, key);
    }
    this.removePruneIntent();
    return true;
  }

  /**
   * Recover an unterminated, unparseable trailing partial line left at EOF of
   * a segment after an interrupted write, without touching newline-terminated lines.
   */
  private recoverUnterminatedTrailingLine(segPath: string): void {
    if (!fs.existsSync(segPath)) return;
    assertNotSymlinkIfExists(segPath, false);
    const st = fs.statSync(segPath);
    if (st.size === 0) return;

    const rfd = fs.openSync(segPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
    let lastByte = 0x0a;
    try {
      const tail = Buffer.alloc(1);
      if (fs.readSync(rfd, tail, 0, 1, st.size - 1) === 1) {
        lastByte = tail[0];
      }
    } finally {
      fs.closeSync(rfd);
    }
    if (lastByte === 0x0a) return;

    const buf = fs.readFileSync(segPath);
    const lastNl = buf.lastIndexOf(0x0a);
    const trailing = buf.subarray(lastNl + 1).toString('utf8').trim();
    if (!trailing) return;
    let isValidJson = false;
    try {
      JSON.parse(trailing);
      isValidJson = true;
    } catch {
      isValidJson = false;
    }

    if (isValidJson) {
      // Complete JSON object missing only trailing newline: append newline cleanly.
      // Never truncate a valid entry if appending the newline fails — propagate so caller can retry.
      const wfd = fs.openSync(segPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | O_NOFOLLOW_FLAG);
      try {
        const n = fs.writeSync(wfd, Buffer.from('\n', 'utf8'), 0, 1);
        if (n !== 1) {
          throw new AuditWriteError('Incomplete newline append during audit segment recovery');
        }
      } finally {
        fs.closeSync(wfd);
      }
    } else {
      // Partial trailing JSON fragment: truncate back to the last complete line
      fs.truncateSync(segPath, lastNl + 1);
    }
  }

  private loadHeadFromDisk(): void {
    if (this.initializedHead) return;
    this.ensureDirs();
    if (fs.existsSync(this.pruneIntentPath) && fs.existsSync(this.keyPath)) {
      this.reconcilePendingPrune();
    }
    const files = this.listSegmentFiles();
    for (let i = files.length - 1; i >= 0; i--) {
      const fullPath = path.join(this.segmentsDir, files[i]);
      assertNotSymlinkIfExists(fullPath, false);
      if (i === files.length - 1) {
        this.recoverUnterminatedTrailingLine(fullPath);
      }
      const raw = fs.readFileSync(fullPath, 'utf8').trim();
      if (!raw) continue;
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);
      if (lines.length === 0) continue;
      const last = JSON.parse(lines[lines.length - 1]) as AuditLedgerEntry;
      if (typeof last.seq === 'number' && typeof last.hash === 'string') {
        this.lastSeq = last.seq;
        this.lastHash = last.hash;
        this.initializedHead = true;
        return;
      }
    }
    const cp = this.readCheckpoint();
    if (cp) {
      this.lastSeq = cp.prunedUpToSeq;
      this.lastHash = cp.prunedLastHash;
    } else {
      this.lastSeq = 0;
      this.lastHash = GENESIS_HASH;
    }
    this.initializedHead = true;
  }

  private selectTargetSegmentPath(now: Date, maxSegmentBytes: number): string {
    const dateKey = utcDateKey(now);
    const files = this.listSegmentFiles();
    const todayFiles = files.filter((f) => f.startsWith(`audit-${dateKey}-`));

    if (todayFiles.length === 0) {
      return path.join(this.segmentsDir, `audit-${dateKey}-001.jsonl`);
    }

    const latestName = todayFiles[todayFiles.length - 1];
    const latestPath = path.join(this.segmentsDir, latestName);
    assertNotSymlinkIfExists(latestPath, false);
    const st = fs.statSync(latestPath);
    if (st.size < maxSegmentBytes) {
      return latestPath;
    }

    const m = SEGMENT_NAME_RE.exec(latestName);
    const nextIdx = (m ? parseInt(m[2], 10) : todayFiles.length) + 1;
    const nextName = `audit-${dateKey}-${String(nextIdx).padStart(3, '0')}.jsonl`;
    return path.join(this.segmentsDir, nextName);
  }

  private appendEntryRaw(input: AuditEntryInput, now = new Date()): AuditLedgerEntry {
    if (this.pendingTruncateRecovery) {
      const rec = this.pendingTruncateRecovery;
      assertNotSymlinkIfExists(rec.path, false);
      fs.truncateSync(rec.path, rec.size);
      this.pendingTruncateRecovery = null;
    }

    const key = this.ensureHmacKey();
    this.loadHeadFromDisk();
    const cfg = this.getConfig();
    const osUser = currentOsUser();

    const seq = this.lastSeq + 1;
    const prevHash = this.lastHash;
    const actor: AuditActor = {
      uid: typeof input.actor?.uid === 'number' ? input.actor.uid : osUser.uid,
      user: input.actor?.user?.trim() || osUser.user,
      ...(input.actor?.agentId ? { agentId: sanitizeString(input.actor.agentId, 64) } : {}),
      ...(input.actor?.sessionId ? { sessionId: sanitizeString(input.actor.sessionId, 128) } : {}),
      ...(input.actor?.backend ? { backend: sanitizeString(input.actor.backend, 64) } : {}),
      ...(typeof input.actor?.isolated === 'boolean' ? { isolated: input.actor.isolated } : {}),
    };

    const sanitizedDetails =
      input.details && Object.keys(input.details).length > 0
        ? (sanitizeDetailsValue(input.details, 0) as Record<string, unknown>)
        : undefined;

    const unsigned: Omit<AuditLedgerEntry, 'hash' | 'mac'> = {
      v: 1,
      seq,
      ts: now.toISOString(),
      category: input.category,
      action: sanitizeString(input.action, 120),
      outcome: input.outcome,
      summary: sanitizeString(input.summary, 600),
      actor,
      ...(sanitizedDetails ? { details: sanitizedDetails } : {}),
      prevHash,
    };

    const hash = sha256Hex(canonicalEntryPayload(unsigned));
    const mac = hmacSha256Hex(key, hash);
    const entry: AuditLedgerEntry = { ...unsigned, hash, mac };

    const segPath = this.selectTargetSegmentPath(now, cfg.segmentMaxMB * 1024 * 1024);
    assertNotSymlinkIfExists(segPath, false);
    this.recoverUnterminatedTrailingLine(segPath);

    const payloadBuf = Buffer.from(JSON.stringify(entry) + '\n', 'utf8');
    const fd = fs.openSync(
      segPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | O_NOFOLLOW_FLAG,
      0o600,
    );
    try {
      const prevSize = fs.fstatSync(fd).size;
      let written = 0;
      try {
        while (written < payloadBuf.length) {
          const n = fs.writeSync(fd, payloadBuf, written, payloadBuf.length - written);
          if (n <= 0) {
            throw new AuditWriteError('Incomplete audit ledger write (0 bytes written)');
          }
          written += n;
        }
      } catch (writeErr: unknown) {
        try {
          const currentSize = fs.fstatSync(fd).size;
          if (written > 0 || currentSize > prevSize) {
            fs.ftruncateSync(fd, prevSize);
          }
        } catch {
          this.pendingTruncateRecovery = { path: segPath, size: prevSize };
        }
        throw writeErr instanceof AuditWriteError
          ? writeErr
          : new AuditWriteError(
              `Audit ledger write failed: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
            );
      }
    } finally {
      fs.closeSync(fd);
    }

    this.lastSeq = seq;
    this.lastHash = hash;
    this.recentRing.push(entry);
    if (this.recentRing.length > RING_LIMIT) {
      this.recentRing.splice(0, this.recentRing.length - RING_LIMIT);
    }

    if (cfg.journaldMirror && process.platform === 'linux') {
      this.mirrorToJournald(entry);
    }

    return entry;
  }

  private mirrorToJournald(entry: AuditLedgerEntry): void {
    const compact = JSON.stringify({
      seq: entry.seq,
      category: entry.category,
      action: entry.action,
      outcome: entry.outcome,
      uid: entry.actor.uid,
      backend: entry.actor.backend,
      summary: entry.summary.slice(0, 200),
      hash: entry.hash.slice(0, 16),
    });
    try {
      execFile('logger', ['-t', 'vibe-audit', '-p', 'user.notice', compact], { timeout: 2000 }, () => {
        // Best-effort secondary OS sink
      });
    } catch {
      // Non-fatal if logger is unavailable
    }
  }

  /**
   * Record an audit event.
   * When `hardenedMode && failClosed` is active, any write failure throws `AuditWriteError`
   * so callers refuse tool execution instead of proceeding unlogged.
   */
  record(input: AuditEntryInput, now = new Date()): AuditLedgerEntry | null {
    const cfg = this.getConfig();
    try {
      const entry = this.appendEntryRaw(input, now);
      if (now.getTime() - this.lastPruneAt > 10 * 60_000 || fs.existsSync(this.pruneIntentPath)) {
        try {
          this.prune(now);
          this.lastPruneAt = now.getTime();
        } catch (pruneErr: unknown) {
          if (cfg.hardenedMode && cfg.failClosed) {
            throw pruneErr;
          }
          // Leave lastPruneAt unadvanced so subsequent operations retry reconciliation
        }
      }
      return entry;
    } catch (err: unknown) {
      if (cfg.hardenedMode && cfg.failClosed) {
        if (err instanceof AuditWriteError) throw err;
        throw new AuditWriteError(
          `Fail-closed audit ledger write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    }
  }

  /**
   * Prune expired or over-budget oldest segments while recording an HMAC-signed
   * `prune-checkpoint.json` anchor and a `ledger_prune` audit entry so verification
   * stays intact.
   */
  prune(now = new Date()): { prunedSegments: number; freedBytes: number; prunedUpToSeq: number } {
    this.ensureDirs();
    if (fs.existsSync(this.pruneIntentPath)) {
      this.reconcilePendingPrune();
    }

    const cfg = this.getConfig();
    const files = this.listSegmentFiles();
    if (files.length <= 1) {
      return { prunedSegments: 0, freedBytes: 0, prunedUpToSeq: this.readCheckpoint()?.prunedUpToSeq ?? 0 };
    }

    const metas = files.map((name) => {
      const fullPath = path.join(this.segmentsDir, name);
      assertNotSymlinkIfExists(fullPath, false);
      const st = fs.statSync(fullPath);
      return { name, fullPath, size: st.size, mtimeMs: st.mtimeMs };
    });

    const maxBytes = cfg.maxStorageMB * 1024 * 1024;
    const cutoffMs = cfg.retentionDays > 0 ? now.getTime() - cfg.retentionDays * 86_400_000 : -Infinity;

    let totalBytes = metas.reduce((acc, m) => acc + m.size, 0);
    const toPrune: typeof metas = [];

    // Prune strictly a contiguous oldest prefix; keep at least the newest segment intact
    for (let i = 0; i < metas.length - 1; i++) {
      const seg = metas[i];
      const expired = cfg.retentionDays > 0 && seg.mtimeMs < cutoffMs;
      const overBudget = totalBytes > maxBytes;
      if (expired || overBudget) {
        toPrune.push(seg);
        totalBytes -= seg.size;
      } else {
        break;
      }
    }

    if (toPrune.length === 0) {
      return { prunedSegments: 0, freedBytes: 0, prunedUpToSeq: this.readCheckpoint()?.prunedUpToSeq ?? 0 };
    }

    // Extract the exact tail { seq, hash } of the last pruned segment so the
    // retained segments remain cryptographically anchored.
    let anchorSeq = this.readCheckpoint()?.prunedUpToSeq ?? 0;
    let anchorHash = this.readCheckpoint()?.prunedLastHash ?? GENESIS_HASH;
    for (let i = toPrune.length - 1; i >= 0; i--) {
      const raw = fs.readFileSync(toPrune[i].fullPath, 'utf8').trim();
      const lines = raw ? raw.split('\n').filter((l) => l.trim()) : [];
      if (lines.length > 0) {
        try {
          const parsed = JSON.parse(lines[lines.length - 1]) as AuditLedgerEntry;
          if (typeof parsed.seq === 'number' && typeof parsed.hash === 'string') {
            anchorSeq = parsed.seq;
            anchorHash = parsed.hash;
            break;
          }
        } catch {
          // Continue checking earlier segment
        }
      }
    }

    const key = this.ensureHmacKey();
    // Persist signed prune intent BEFORE deleting any segment so interruption or
    // checkpoint replacement failure can be cleanly reconciled on next startup.
    this.writePruneIntent(
      toPrune.map((s) => s.name),
      anchorSeq,
      anchorHash,
      key,
    );

    let freedBytes = 0;
    for (const seg of toPrune) {
      try {
        fs.unlinkSync(seg.fullPath);
        freedBytes += seg.size;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
    }

    this.writeCheckpoint(anchorSeq, anchorHash, key);
    this.removePruneIntent();

    this.appendEntryRaw(
      {
        category: 'ledger_prune',
        action: 'retention_prune',
        outcome: 'ok',
        summary: `Pruned ${toPrune.length} expired/over-budget audit segment(s) up to seq #${anchorSeq}`,
        details: {
          prunedSegments: toPrune.map((s) => s.name),
          freedBytes,
          prunedUpToSeq: anchorSeq,
          prunedLastHash: anchorHash,
          retentionDays: cfg.retentionDays,
          maxStorageMB: cfg.maxStorageMB,
        },
      },
      now,
    );

    return { prunedSegments: toPrune.length, freedBytes, prunedUpToSeq: anchorSeq };
  }

  /**
   * Cryptographically verify every retained segment: sequence continuity,
   * SHA-256 hash chain, HMAC-SHA256 signature, and prune-checkpoint anchor.
   */
  verifyIntegrity(): AuditVerificationResult {
    const violations: AuditIntegrityViolation[] = [];
    const checkedAt = new Date().toISOString();
    let verifiedEntries = 0;
    let totalBytes = 0;
    let prunedBeforeSeq = 0;

    let key: Buffer;
    try {
      if (!fs.existsSync(this.keyPath)) {
        const files = this.listSegmentFiles();
        if (files.length === 0) {
          return { intact: true, verifiedEntries: 0, segmentsChecked: 0, totalBytes: 0, prunedBeforeSeq: 0, violations: [], checkedAt };
        }
        return {
          intact: false,
          verifiedEntries: 0,
          segmentsChecked: files.length,
          totalBytes: 0,
          prunedBeforeSeq: 0,
          violations: [{ segment: 'hmac.key', line: 0, reason: 'Missing HMAC signing key while audit segments exist' }],
          checkedAt,
        };
      }
      key = this.ensureHmacKey();
    } catch (err: unknown) {
      return {
        intact: false,
        verifiedEntries: 0,
        segmentsChecked: 0,
        totalBytes: 0,
        prunedBeforeSeq: 0,
        violations: [{ segment: 'hmac.key', line: 0, reason: err instanceof Error ? err.message : String(err) }],
        checkedAt,
      };
    }

    if (fs.existsSync(this.pruneIntentPath)) {
      try {
        this.reconcilePendingPrune(key);
      } catch (err: unknown) {
        violations.push({
          segment: 'prune-intent.json',
          line: 0,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    let expectedSeq = 1;
    let expectedPrevHash = GENESIS_HASH;

    if (fs.existsSync(this.checkpointPath)) {
      const cp = this.readCheckpoint();
      if (!cp) {
        violations.push({ segment: 'prune-checkpoint.json', line: 0, reason: 'Corrupted prune checkpoint file' });
      } else {
        const expectedCpMac = hmacSha256Hex(
          key,
          canonicalCheckpointPayload({
            v: cp.v,
            prunedUpToSeq: cp.prunedUpToSeq,
            prunedLastHash: cp.prunedLastHash,
            updatedAt: cp.updatedAt,
          }),
        );
        if (!safeHexEqual(expectedCpMac, cp.mac)) {
          violations.push({ segment: 'prune-checkpoint.json', line: 0, reason: 'Prune checkpoint HMAC mismatch (tampered anchor)' });
        } else {
          prunedBeforeSeq = cp.prunedUpToSeq;
          expectedSeq = cp.prunedUpToSeq + 1;
          expectedPrevHash = cp.prunedLastHash;
        }
      }
    }

    const files = this.listSegmentFiles();
    for (const fileName of files) {
      const fullPath = path.join(this.segmentsDir, fileName);
      try {
        assertNotSymlinkIfExists(fullPath, false);
        const st = fs.statSync(fullPath);
        totalBytes += st.size;
        const content = fs.readFileSync(fullPath, 'utf8');
        const lines = content.split('\n');
        for (let idx = 0; idx < lines.length; idx++) {
          const rawLine = lines[idx].trim();
          if (!rawLine) continue;
          const lineNum = idx + 1;
          let entry: AuditLedgerEntry;
          try {
            entry = JSON.parse(rawLine) as AuditLedgerEntry;
          } catch {
            violations.push({ segment: fileName, line: lineNum, reason: 'Malformed JSON line' });
            continue;
          }

          if (entry.seq !== expectedSeq) {
            violations.push({
              segment: fileName,
              line: lineNum,
              seq: entry.seq,
              reason: `Sequence gap or reorder: expected seq #${expectedSeq}, found #${String(entry.seq)}`,
            });
          }

          if (entry.prevHash !== expectedPrevHash) {
            violations.push({
              segment: fileName,
              line: lineNum,
              seq: entry.seq,
              reason: 'Broken SHA-256 hash chain (prevHash mismatch)',
            });
          }

          const recomputedHash = sha256Hex(
            canonicalEntryPayload({
              v: entry.v,
              seq: entry.seq,
              ts: entry.ts,
              category: entry.category,
              action: entry.action,
              outcome: entry.outcome,
              summary: entry.summary,
              actor: entry.actor,
              ...(entry.details !== undefined ? { details: entry.details } : {}),
              prevHash: entry.prevHash,
            }),
          );
          if (!safeHexEqual(recomputedHash, entry.hash)) {
            violations.push({
              segment: fileName,
              line: lineNum,
              seq: entry.seq,
              reason: 'Entry hash mismatch (content altered)',
            });
          }

          const recomputedMac = hmacSha256Hex(key, entry.hash);
          if (!safeHexEqual(recomputedMac, entry.mac)) {
            violations.push({
              segment: fileName,
              line: lineNum,
              seq: entry.seq,
              reason: 'HMAC signature mismatch (forged or tampered entry)',
            });
          }

          if (typeof entry.seq === 'number') {
            expectedSeq = entry.seq + 1;
          }
          if (typeof entry.hash === 'string') {
            expectedPrevHash = entry.hash;
          }
          verifiedEntries++;
        }
      } catch (err: unknown) {
        violations.push({
          segment: fileName,
          line: 0,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      intact: violations.length === 0,
      verifiedEntries,
      segmentsChecked: files.length,
      totalBytes,
      prunedBeforeSeq,
      violations,
      checkedAt,
    };
  }

  queryRecent(opts?: { limit?: number; category?: AuditCategory | 'all' }): AuditLedgerEntry[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 100)));
    const category = opts?.category && opts.category !== 'all' ? opts.category : null;

    // Read newest segments backward from disk so queries work even after app restart
    const files = this.listSegmentFiles();
    const collected: AuditLedgerEntry[] = [];
    for (let i = files.length - 1; i >= 0 && collected.length < limit; i--) {
      const fullPath = path.join(this.segmentsDir, files[i]);
      try {
        assertNotSymlinkIfExists(fullPath, false);
        const lines = fs.readFileSync(fullPath, 'utf8').split('\n');
        for (let j = lines.length - 1; j >= 0 && collected.length < limit; j--) {
          const raw = lines[j].trim();
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as AuditLedgerEntry;
            if (!category || parsed.category === category) {
              collected.push(parsed);
            }
          } catch {
            // Skip corrupt line in query (caught by verifyIntegrity)
          }
        }
      } catch {
        // Ignore unreadable segment during query
      }
    }
    return collected;
  }

  getStorageStats(): AuditStorageStats {
    const files = this.listSegmentFiles();
    let totalBytes = 0;
    let entryCount = 0;
    let oldestTimestamp: string | null = null;
    let newestTimestamp: string | null = null;
    let lastSeq = this.readCheckpoint()?.prunedUpToSeq ?? 0;

    for (let i = 0; i < files.length; i++) {
      const fullPath = path.join(this.segmentsDir, files[i]);
      try {
        assertNotSymlinkIfExists(fullPath, false);
        totalBytes += fs.statSync(fullPath).size;
        const lines = fs.readFileSync(fullPath, 'utf8').split('\n').filter((l) => l.trim().length > 0);
        entryCount += lines.length;
        if (i === 0 && lines.length > 0) {
          try {
            oldestTimestamp = (JSON.parse(lines[0]) as AuditLedgerEntry).ts ?? null;
          } catch { /* ignore */ }
        }
        if (i === files.length - 1 && lines.length > 0) {
          try {
            const last = JSON.parse(lines[lines.length - 1]) as AuditLedgerEntry;
            newestTimestamp = last.ts ?? null;
            if (typeof last.seq === 'number') lastSeq = last.seq;
          } catch { /* ignore */ }
        }
      } catch {
        // ignore
      }
    }

    return {
      auditDir: this.baseDir,
      segmentsCount: files.length,
      totalBytes,
      entryCount,
      oldestTimestamp,
      newestTimestamp,
      prunedBeforeSeq: this.readCheckpoint()?.prunedUpToSeq ?? 0,
      lastSeq,
    };
  }
}

const defaultAuditBaseDir = process.env.VITEST
  ? path.join(os.tmpdir(), `vibe-vitest-audit-${process.pid}`)
  : undefined;

export const auditLedger = new AuditLedger(defaultAuditBaseDir);
