/**
 * remote-auth.ts — t3code-style environment identity, one-time pairing codes,
 * per-device scoped session tokens, and saved remote environment store.
 *
 * Strictly zero Electron imports so main, CLI, and tests share the same core.
 *
 * Security invariants (mirroring t3code docs/internals/05_remote.md):
 *   - Environment identity (`environmentId`) is stable across restarts & IP changes.
 *   - Pairing codes are cryptographically random, single-use, 5-minute TTL, stored hashed only.
 *   - Session tokens are stored as SHA-256 hashes (plaintext returned once at pairing time).
 *   - Sessions unused for 30 days automatically expire.
 *   - A session paired over HTTPS (`pairedViaHttps: true`) is NEVER accepted over plain HTTP.
 *   - Plain `http://` remote targets are ONLY permitted for loopback, RFC1918 private LAN,
 *     and Tailscale CGNAT (`100.64.0.0/10` / `*.ts.net`); public plain-HTTP URLs are refused.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { encrypt, decrypt, getMachineId } from '../crypto-utils';

const REMOTE_KEY_FALLBACK = 'vibe-remote-environments-key-v1';

export type RemoteSessionScope = 'full' | 'standard' | 'read_only';
export type RemoteClientType = 'desktop' | 'mobile' | 'web' | 'cli';

export const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const SESSION_INACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface PersistedRemoteSession {
  id: string;
  tokenHash: string;
  deviceName: string;
  clientType: RemoteClientType;
  scope: RemoteSessionScope;
  createdAt: number;
  lastSeenAt: number;
  pairedViaHttps: boolean;
  revokedAt?: number;
}

export interface RemoteSessionView {
  id: string;
  deviceName: string;
  clientType: RemoteClientType;
  scope: RemoteSessionScope;
  createdAt: number;
  lastSeenAt: number;
  pairedViaHttps: boolean;
}

export interface PendingPairingView {
  id: string;
  scope: RemoteSessionScope;
  baseUrl: string;
  createdAt: number;
  expiresAt: number;
}

export interface CreatedPairingResult {
  id: string;
  code: string;
  scope: RemoteSessionScope;
  baseUrl: string;
  pairingUrl: string;
  directUrl: string;
  expiresAt: number;
}

export interface SavedRemoteEnvironment {
  id: string;
  environmentId: string;
  name: string;
  url: string;
  scope: RemoteSessionScope;
  sessionId: string;
  /** Encrypted session token (AES-256-GCM via crypto-utils). */
  encryptedToken: string;
  pairedViaHttps: boolean;
  addedAt: number;
  lastConnectedAt?: number;
}

export interface SavedRemoteEnvironmentView {
  id: string;
  environmentId: string;
  name: string;
  url: string;
  scope: RemoteSessionScope;
  sessionId: string;
  pairedViaHttps: boolean;
  addedAt: number;
  lastConnectedAt?: number;
}

interface RemoteHostStoreFile {
  version: 1;
  environmentId: string;
  machineName: string;
  sessions: PersistedRemoteSession[];
}

interface PendingPairingEntry {
  id: string;
  codeHash: string;
  scope: RemoteSessionScope;
  baseUrl: string;
  createdAt: number;
  expiresAt: number;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

/** Check whether an IPv4 string is loopback, RFC1918 private LAN, or Tailscale CGNAT (100.64.0.0/10). */
export function isPrivateOrTailscaleIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918 10/8
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64/10
  return false;
}

/**
 * Validate a remote Vibe host URL per t3code's transport rules:
 * - `https://` is always allowed for valid hostnames/IPs.
 * - `http://` is ONLY permitted for loopback, RFC1918 private LAN, or Tailscale addresses.
 */
export function validateRemoteEndpointUrl(
  rawUrl: string,
  options?: { requireHttps?: boolean },
): { ok: true; normalizedUrl: string; isHttps: boolean } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: 'Endpoint URL is required' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid URL: "${trimmed}"` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// endpoints are supported' };
  }
  const isHttps = parsed.protocol === 'https:';
  if (options?.requireHttps && !isHttps) {
    return { ok: false, error: 'Cannot downgrade an HTTPS-paired environment to plain HTTP' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!isHttps) {
    const isLocalhost = host === 'localhost' || host === '::1' || host.endsWith('.localhost');
    const isTailnetHost = host.endsWith('.ts.net');
    const isAllowedIp = net.isIP(host) === 4 && isPrivateOrTailscaleIpv4(host);
    if (!isLocalhost && !isTailnetHost && !isAllowedIp) {
      return {
        ok: false,
        error: 'Plain HTTP is only allowed for private LAN (10.x/172.16-31.x/192.168.x), Tailscale (100.64-127.x / *.ts.net), or localhost. Use HTTPS for public hosts.',
      };
    }
  }
  // Normalize without trailing slash or fragment/query
  const normalizedUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
  return { ok: true, normalizedUrl, isHttps };
}

/**
 * Parse either a `vibe://pair?url=...&code=...` deep link, a `<baseUrl>/#pair=<code>` link,
 * or raw pairing parameters.
 */
export function parsePairingInput(input: string):
  | { ok: true; baseUrl: string; code: string; environmentId?: string; name?: string }
  | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: 'Paste a pairing link or enter a URL and code' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'vibe:') {
      const baseUrl = parsed.searchParams.get('url')?.trim() ?? '';
      const code = parsed.searchParams.get('code')?.trim() ?? '';
      const environmentId = parsed.searchParams.get('env')?.trim() || undefined;
      const name = parsed.searchParams.get('name')?.trim() || undefined;
      if (!baseUrl || !code) {
        return { ok: false, error: 'Pairing link is missing url or code parameters' };
      }
      const urlCheck = validateRemoteEndpointUrl(baseUrl);
      if (!urlCheck.ok) return urlCheck;
      return { ok: true, baseUrl: urlCheck.normalizedUrl, code, environmentId, name };
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const frag = parsed.hash.replace(/^#/, '');
      const fragParams = new URLSearchParams(frag);
      const code = fragParams.get('pair')?.trim() || parsed.searchParams.get('code')?.trim() || '';
      if (!code) {
        return { ok: false, error: 'URL does not contain a pairing code (#pair=...)' };
      }
      const baseOnly = `${parsed.protocol}//${parsed.host}`;
      const urlCheck = validateRemoteEndpointUrl(baseOnly);
      if (!urlCheck.ok) return urlCheck;
      return { ok: true, baseUrl: urlCheck.normalizedUrl, code };
    }
  } catch {
    return { ok: false, error: 'Unrecognized pairing link format' };
  }
  return { ok: false, error: 'Expected a vibe://pair?... or https://.../#pair=... link' };
}

const STANDARD_BLOCKED_PREFIXES = [
  'remote:',
  'mobile:',
  'permissions:set-',
  'permissions:clear-',
  'permissions:remove-',
  'hooks:approve-',
  'hooks:revoke-',
  'sandbox:set-',
];

const READ_ONLY_MUTATION_TOKENS = [
  'write', 'edit', 'delete', 'remove', 'clear', 'save', 'set', 'create', 'add',
  'update', 'run', 'prompt', 'send', 'commit', 'push', 'stage', 'approve', 'revoke',
  'abort', 'stop', 'start', 'kill', 'spawn', 'exec', 'generate', 'install', 'restart',
  'terminal:', 'pty:', 'fork', 'undo', 'reset', 'apply', 'revert',
];

/** Enforce per-device session scope on IPC channel dispatch. */
export function isChannelAllowedForScope(channel: string, scope: RemoteSessionScope): boolean {
  const ch = channel.trim().toLowerCase();
  if (!ch) return false;
  if (scope === 'full') return true;
  if (STANDARD_BLOCKED_PREFIXES.some((prefix) => ch.startsWith(prefix))) {
    return false;
  }
  if (scope === 'standard') return true;
  // read_only: refuse any channel containing mutation/execution verbs
  return !READ_ONLY_MUTATION_TOKENS.some((tok) => ch.includes(tok));
}

export class RemoteAuthManager {
  private readonly hostFilePath: string;
  private readonly envsFilePath: string;
  private hostState: RemoteHostStoreFile | null = null;
  private readonly pendingPairings = new Map<string, PendingPairingEntry>();
  private lastPersistAt = 0;

  constructor(baseDir?: string) {
    const dir = baseDir ?? path.join(os.homedir(), '.vibe');
    this.hostFilePath = path.join(dir, 'remote-access.json');
    this.envsFilePath = path.join(dir, 'remote-environments.json');
  }

  private ensureDir(): void {
    const dir = path.dirname(this.hostFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  private loadHostState(): RemoteHostStoreFile {
    if (this.hostState) return this.hostState;
    try {
      if (fs.existsSync(this.hostFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.hostFilePath, 'utf8')) as Partial<RemoteHostStoreFile>;
        if (parsed && typeof parsed.environmentId === 'string' && parsed.environmentId.trim()) {
          this.hostState = {
            version: 1,
            environmentId: parsed.environmentId.trim(),
            machineName: typeof parsed.machineName === 'string' && parsed.machineName.trim()
              ? parsed.machineName.trim()
              : os.hostname(),
            sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          };
          return this.hostState;
        }
      }
    } catch {
      // Fall through and initialize fresh host identity
    }
    this.hostState = {
      version: 1,
      environmentId: crypto.randomUUID(),
      machineName: os.hostname(),
      sessions: [],
    };
    this.persistHostState();
    return this.hostState;
  }

  private persistHostState(): void {
    if (!this.hostState) return;
    this.ensureDir();
    fs.writeFileSync(
      this.hostFilePath,
      JSON.stringify(this.hostState, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
    this.lastPersistAt = Date.now();
  }

  private pruneExpiredPairings(now = Date.now()): void {
    for (const [id, entry] of this.pendingPairings.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingPairings.delete(id);
      }
    }
  }

  getIdentity(): { environmentId: string; machineName: string } {
    const st = this.loadHostState();
    return { environmentId: st.environmentId, machineName: st.machineName };
  }

  createPairingLink(params: {
    scope?: RemoteSessionScope;
    baseUrl: string;
    now?: number;
  }): CreatedPairingResult {
    const now = params.now ?? Date.now();
    this.pruneExpiredPairings(now);
    const scope: RemoteSessionScope =
      params.scope === 'full' || params.scope === 'read_only' ? params.scope : 'standard';
    const urlCheck = validateRemoteEndpointUrl(params.baseUrl);
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error);
    }

    const identity = this.getIdentity();
    const id = `pair_${crypto.randomBytes(6).toString('hex')}`;
    const code = `vibe_pair_${crypto.randomBytes(24).toString('base64url')}`;
    const expiresAt = now + PAIRING_TTL_MS;

    this.pendingPairings.set(id, {
      id,
      codeHash: sha256Hex(code),
      scope,
      baseUrl: urlCheck.normalizedUrl,
      createdAt: now,
      expiresAt,
    });

    const query = new URLSearchParams({
      url: urlCheck.normalizedUrl,
      code,
      env: identity.environmentId,
      name: identity.machineName,
    });
    const pairingUrl = `vibe://pair?${query.toString()}`;
    const directUrl = `${urlCheck.normalizedUrl}/#pair=${encodeURIComponent(code)}`;

    return {
      id,
      code,
      scope,
      baseUrl: urlCheck.normalizedUrl,
      pairingUrl,
      directUrl,
      expiresAt,
    };
  }

  listPendingPairings(now = Date.now()): PendingPairingView[] {
    this.pruneExpiredPairings(now);
    return Array.from(this.pendingPairings.values()).map((p) => ({
      id: p.id,
      scope: p.scope,
      baseUrl: p.baseUrl,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
    }));
  }

  cancelPairingLink(id: string): boolean {
    return this.pendingPairings.delete(id);
  }

  redeemPairingCode(params: {
    code: string;
    deviceName?: string;
    clientType?: RemoteClientType;
    viaHttps: boolean;
    now?: number;
  }):
    | {
        ok: true;
        session: RemoteSessionView;
        token: string;
        environmentId: string;
        machineName: string;
      }
    | { ok: false; error: string } {
    const now = params.now ?? Date.now();
    this.pruneExpiredPairings(now);
    const trimmed = (params.code ?? '').trim();
    if (!trimmed) return { ok: false, error: 'Pairing code is required' };
    const candidateHash = sha256Hex(trimmed);

    let matched: PendingPairingEntry | null = null;
    for (const entry of this.pendingPairings.values()) {
      if (safeHexEqual(entry.codeHash, candidateHash)) {
        matched = entry;
        break;
      }
    }
    if (!matched) {
      return { ok: false, error: 'Invalid or expired pairing code' };
    }

    // Single-use burn immediately so replay is impossible
    this.pendingPairings.delete(matched.id);

    const st = this.loadHostState();
    const token = `vibe_sess_${crypto.randomBytes(32).toString('hex')}`;
    const sessionId = `sess_${crypto.randomBytes(8).toString('hex')}`;
    const cleanDeviceName =
      (params.deviceName ?? '').trim().slice(0, 64) || 'Paired Device';
    const clientType: RemoteClientType =
      params.clientType === 'desktop' ||
      params.clientType === 'mobile' ||
      params.clientType === 'web' ||
      params.clientType === 'cli'
        ? params.clientType
        : 'desktop';

    const persisted: PersistedRemoteSession = {
      id: sessionId,
      tokenHash: sha256Hex(token),
      deviceName: cleanDeviceName,
      clientType,
      scope: matched.scope,
      createdAt: now,
      lastSeenAt: now,
      pairedViaHttps: Boolean(params.viaHttps),
    };
    st.sessions.push(persisted);
    this.persistHostState();

    return {
      ok: true,
      token,
      environmentId: st.environmentId,
      machineName: st.machineName,
      session: {
        id: persisted.id,
        deviceName: persisted.deviceName,
        clientType: persisted.clientType,
        scope: persisted.scope,
        createdAt: persisted.createdAt,
        lastSeenAt: persisted.lastSeenAt,
        pairedViaHttps: persisted.pairedViaHttps,
      },
    };
  }

  verifySessionToken(
    token: string,
    opts: { isHttps: boolean; now?: number },
  ):
    | { ok: true; session: RemoteSessionView }
    | { ok: false; reason: 'invalid' | 'revoked' | 'expired' | 'https_required' } {
    const trimmed = (token ?? '').trim();
    if (!trimmed.startsWith('vibe_sess_')) {
      return { ok: false, reason: 'invalid' };
    }
    const now = opts.now ?? Date.now();
    const st = this.loadHostState();
    const hash = sha256Hex(trimmed);
    const match = st.sessions.find((s) => safeHexEqual(s.tokenHash, hash));
    if (!match) return { ok: false, reason: 'invalid' };
    if (match.revokedAt) return { ok: false, reason: 'revoked' };
    if (now - match.lastSeenAt > SESSION_INACTIVITY_TTL_MS) {
      return { ok: false, reason: 'expired' };
    }
    // t3code anti-downgrade invariant: an HTTPS-paired token is never accepted over plain HTTP
    if (match.pairedViaHttps && !opts.isHttps) {
      return { ok: false, reason: 'https_required' };
    }
    match.lastSeenAt = now;
    if (now - this.lastPersistAt > 60_000) {
      try { this.persistHostState(); } catch { /* best-effort */ }
    }
    return {
      ok: true,
      session: {
        id: match.id,
        deviceName: match.deviceName,
        clientType: match.clientType,
        scope: match.scope,
        createdAt: match.createdAt,
        lastSeenAt: match.lastSeenAt,
        pairedViaHttps: match.pairedViaHttps,
      },
    };
  }

  listActiveSessions(now = Date.now()): RemoteSessionView[] {
    const st = this.loadHostState();
    return st.sessions
      .filter((s) => !s.revokedAt && now - s.lastSeenAt <= SESSION_INACTIVITY_TTL_MS)
      .map((s) => ({
        id: s.id,
        deviceName: s.deviceName,
        clientType: s.clientType,
        scope: s.scope,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        pairedViaHttps: s.pairedViaHttps,
      }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  revokeSession(sessionId: string): boolean {
    const st = this.loadHostState();
    const target = st.sessions.find((s) => s.id === sessionId && !s.revokedAt);
    if (!target) return false;
    target.revokedAt = Date.now();
    this.persistHostState();
    return true;
  }

  revokeAllOtherSessions(exceptSessionId?: string): number {
    const st = this.loadHostState();
    const now = Date.now();
    let count = 0;
    for (const s of st.sessions) {
      if (!s.revokedAt && s.id !== exceptSessionId) {
        s.revokedAt = now;
        count++;
      }
    }
    this.pendingPairings.clear();
    if (count > 0) this.persistHostState();
    return count;
  }

  // ── Client-Side Saved Remote Environments ────────────────────────────────

  private loadSavedEnvironmentsRaw(): SavedRemoteEnvironment[] {
    try {
      if (fs.existsSync(this.envsFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.envsFilePath, 'utf8'));
        if (Array.isArray(parsed)) return parsed as SavedRemoteEnvironment[];
      }
    } catch {
      // Ignore corrupt file
    }
    return [];
  }

  private saveEnvironmentsRaw(envs: SavedRemoteEnvironment[]): void {
    this.ensureDir();
    fs.writeFileSync(
      this.envsFilePath,
      JSON.stringify(envs, null, 2) + '\n',
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  listSavedEnvironments(): SavedRemoteEnvironmentView[] {
    return this.loadSavedEnvironmentsRaw().map(({ encryptedToken: _tok, ...view }) => view);
  }

  savePairedEnvironment(params: {
    environmentId: string;
    name: string;
    url: string;
    scope: RemoteSessionScope;
    sessionId: string;
    token: string;
    pairedViaHttps: boolean;
  }): SavedRemoteEnvironmentView {
    const urlCheck = validateRemoteEndpointUrl(params.url, {
      requireHttps: params.pairedViaHttps,
    });
    if (!urlCheck.ok) throw new Error(urlCheck.error);

    const existing = this.loadSavedEnvironmentsRaw();
    const now = Date.now();
    const entry: SavedRemoteEnvironment = {
      id: `env_${crypto.randomBytes(6).toString('hex')}`,
      environmentId: params.environmentId,
      name: params.name.trim() || urlCheck.normalizedUrl,
      url: urlCheck.normalizedUrl,
      scope: params.scope,
      sessionId: params.sessionId,
      encryptedToken: encrypt(params.token, getMachineId(REMOTE_KEY_FALLBACK)),
      pairedViaHttps: params.pairedViaHttps,
      addedAt: now,
      lastConnectedAt: now,
    };
    // Replace any previous saved entry for the same environmentId
    const filtered = existing.filter((e) => e.environmentId !== params.environmentId);
    filtered.unshift(entry);
    this.saveEnvironmentsRaw(filtered);
    const { encryptedToken: _tok, ...view } = entry;
    return view;
  }

  getSavedEnvironmentWithToken(
    id: string,
  ): (SavedRemoteEnvironmentView & { token: string }) | null {
    const found = this.loadSavedEnvironmentsRaw().find((e) => e.id === id);
    if (!found) return null;
    try {
      const token = decrypt(found.encryptedToken, getMachineId(REMOTE_KEY_FALLBACK));
      if (!token) return null;
      const { encryptedToken: _enc, ...view } = found;
      return { ...view, token };
    } catch {
      return null;
    }
  }

  removeSavedEnvironment(id: string): boolean {
    const existing = this.loadSavedEnvironmentsRaw();
    const next = existing.filter((e) => e.id !== id);
    if (next.length === existing.length) return false;
    this.saveEnvironmentsRaw(next);
    return true;
  }
}

export const remoteAuthManager = new RemoteAuthManager();
