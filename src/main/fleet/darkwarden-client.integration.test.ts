/**
 * darkwarden-client.integration.test.ts
 *
 * Cross-language end-to-end: drives a REAL darkwarden authority with vibe's TS
 * client, proving the wire contract (enroll → capability token, attenuated
 * mint-child with subset enforcement, denylist read). Self-skips unless a live
 * authority is provided via env, so it never runs in the normal unit suite:
 *
 *   DW_E2E_URL          base URL of a running darkwarden (https://localhost:PORT)
 *   DW_E2E_CA           path to darkwarden's server CA (PEM)
 *   DW_E2E_JOIN_TOKEN   single-use enrollment token for identity "vibe-e2e"
 *
 * scripts/fleet-e2e.sh stands all of this up in a throwaway and runs this test.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import { enroll, mintChild, denylist, type SVID } from './darkwarden-client';

const URL = process.env.DW_E2E_URL;
const CA_PATH = process.env.DW_E2E_CA;
const JOIN_TOKEN = process.env.DW_E2E_JOIN_TOKEN;
const live = Boolean(URL && CA_PATH && JOIN_TOKEN);

describe.skipIf(!live)('darkwarden TS client ↔ live authority', () => {
  const ca = CA_PATH ? fs.readFileSync(CA_PATH, 'utf8') : '';
  let svid: SVID;

  it('enrolls a join token into an SVID with a capability token', async () => {
    svid = await enroll(URL!, JOIN_TOKEN!, ca);
    expect(svid.name).toBe('vibe-e2e');
    expect(svid.certPEM).toContain('BEGIN CERTIFICATE');
    expect(svid.keyPEM).toContain('PRIVATE KEY');
    expect(svid.capabilityToken.length).toBeGreaterThan(0);
    // Granted the loop-execution gate + the three tool classes.
    expect(svid.capabilities).toContain('loop:execute');
    expect(svid.capabilities).toContain('tools:read');
    expect(svid.capabilities).toContain('tools:exec');
  });

  it('mints an attenuated child (capabilities ⊆ parent)', async () => {
    const grant = await mintChild(URL!, svid, 'vibe-e2e-loop-1', ['tools:read', 'tools:write']);
    expect(grant.joinToken.length).toBeGreaterThan(0);
    expect(grant.childName).toBe('vibe-e2e-loop-1');
    expect(grant.parent).toBe('vibe-e2e');
    expect(new Set(grant.capabilities)).toEqual(new Set(['tools:read', 'tools:write']));
  });

  it('rejects a child requesting capabilities the parent lacks (403)', async () => {
    await expect(
      mintChild(URL!, svid, 'vibe-e2e-loop-bad', ['admin:everything']),
    ).rejects.toThrow(/403|exceed/i);
  });

  it('reads the revocation denylist (mutual TLS)', async () => {
    const names = await denylist(URL!, svid);
    expect(Array.isArray(names)).toBe(true);
  });
});
