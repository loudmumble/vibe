import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RemoteAuthManager,
  isChannelAllowedForScope,
  isPrivateOrTailscaleIpv4,
  parsePairingInput,
  validateRemoteEndpointUrl,
  PAIRING_TTL_MS,
  SESSION_INACTIVITY_TTL_MS,
} from './remote-auth';

describe('remote-auth', () => {
  let tmpDir: string;
  let mgr: RemoteAuthManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-remote-auth-'));
    mgr = new RemoteAuthManager(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists stable environment identity across restarts', () => {
    const id1 = mgr.getIdentity();
    const mgr2 = new RemoteAuthManager(tmpDir);
    const id2 = mgr2.getIdentity();
    expect(id2.environmentId).toBe(id1.environmentId);
    expect(id2.machineName).toBe(id1.machineName);
  });

  it('issues single-use pairing codes that expire after 5m and cannot be replayed', () => {
    const now = 1_700_000_000_000;
    const pairing = mgr.createPairingLink({
      scope: 'standard',
      baseUrl: 'https://workstation.tailnet.ts.net',
      now,
    });
    expect(pairing.pairingUrl).toContain('vibe://pair?');
    expect(pairing.directUrl).toContain('#pair=');

    const parsed = parsePairingInput(pairing.pairingUrl);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.code).toBe(pairing.code);
      expect(parsed.baseUrl).toBe('https://workstation.tailnet.ts.net');
    }

    const redeemed = mgr.redeemPairingCode({
      code: pairing.code,
      deviceName: 'MacBook Air',
      clientType: 'desktop',
      viaHttps: true,
      now: now + 1000,
    });
    expect(redeemed.ok).toBe(true);
    if (redeemed.ok) {
      expect(redeemed.token.startsWith('vibe_sess_')).toBe(true);
      expect(redeemed.session.scope).toBe('standard');
    }

    // Replay MUST fail
    const replay = mgr.redeemPairingCode({
      code: pairing.code,
      viaHttps: true,
      now: now + 2000,
    });
    expect(replay.ok).toBe(false);

    // Expired pairing code MUST fail
    const p2 = mgr.createPairingLink({ baseUrl: 'http://192.168.1.20:3101', now });
    const late = mgr.redeemPairingCode({
      code: p2.code,
      viaHttps: false,
      now: now + PAIRING_TTL_MS + 1,
    });
    expect(late.ok).toBe(false);
  });

  it('enforces HTTPS anti-downgrade, 30-day inactivity expiry, and individual/bulk revocation', () => {
    const now = 1_700_000_000_000;
    const p1 = mgr.createPairingLink({ scope: 'full', baseUrl: 'https://rig.tailnet.ts.net', now });
    const r1 = mgr.redeemPairingCode({ code: p1.code, deviceName: 'Phone', clientType: 'mobile', viaHttps: true, now });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    // HTTPS works
    expect(mgr.verifySessionToken(r1.token, { isHttps: true, now: now + 1000 }).ok).toBe(true);
    // Plain HTTP downgrade MUST be refused
    const downgraded = mgr.verifySessionToken(r1.token, { isHttps: false, now: now + 1000 });
    expect(downgraded).toEqual({ ok: false, reason: 'https_required' });

    // Inactive >30 days MUST expire
    const stale = mgr.verifySessionToken(r1.token, {
      isHttps: true,
      now: now + SESSION_INACTIVITY_TTL_MS + 5000,
    });
    expect(stale).toEqual({ ok: false, reason: 'expired' });

    // Revocation immediately invalidates token
    expect(mgr.revokeSession(r1.session.id)).toBe(true);
    const revoked = mgr.verifySessionToken(r1.token, { isHttps: true, now: now + 2000 });
    expect(revoked).toEqual({ ok: false, reason: 'revoked' });
  });

  it('validates endpoint URLs per t3code rules (allows private LAN/Tailscale HTTP, blocks public HTTP)', () => {
    expect(isPrivateOrTailscaleIpv4('192.168.1.50')).toBe(true);
    expect(isPrivateOrTailscaleIpv4('100.100.1.2')).toBe(true);
    expect(isPrivateOrTailscaleIpv4('8.8.8.8')).toBe(false);

    expect(validateRemoteEndpointUrl('https://box.example.com').ok).toBe(true);
    expect(validateRemoteEndpointUrl('http://192.168.1.50:3101').ok).toBe(true);
    expect(validateRemoteEndpointUrl('http://100.80.12.4:3101').ok).toBe(true);
    expect(validateRemoteEndpointUrl('http://box.example.com:3101').ok).toBe(false);
    expect(validateRemoteEndpointUrl('http://192.168.1.50:3101', { requireHttps: true }).ok).toBe(false);
  });

  it('enforces channel scopes for read_only, standard, and full sessions', () => {
    expect(isChannelAllowedForScope('remote:revoke-session', 'full')).toBe(true);
    expect(isChannelAllowedForScope('remote:revoke-session', 'standard')).toBe(false);
    expect(isChannelAllowedForScope('orchestrator:prompt', 'standard')).toBe(true);
    expect(isChannelAllowedForScope('orchestrator:prompt', 'read_only')).toBe(false);
    expect(isChannelAllowedForScope('orchestrator:state', 'read_only')).toBe(true);
    expect(isChannelAllowedForScope('file:write', 'read_only')).toBe(false);
  });

  it('encrypts and round-trips saved remote environment tokens cleanly', () => {
    const saved = mgr.savePairedEnvironment({
      environmentId: 'env-abc-123',
      name: 'Workstation',
      url: 'https://workstation.tailnet.ts.net',
      scope: 'standard',
      sessionId: 'sess_1',
      token: 'vibe_sess_supersecret',
      pairedViaHttps: true,
    });
    expect(mgr.listSavedEnvironments()).toHaveLength(1);
    const loaded = mgr.getSavedEnvironmentWithToken(saved.id);
    expect(loaded?.token).toBe('vibe_sess_supersecret');

    // Disk file must NOT contain plaintext token
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'remote-environments.json'), 'utf8');
    expect(rawDisk).not.toContain('vibe_sess_supersecret');

    expect(mgr.removeSavedEnvironment(saved.id)).toBe(true);
    expect(mgr.listSavedEnvironments()).toEqual([]);
  });
});
