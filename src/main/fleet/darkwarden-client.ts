/**
 * darkwarden-client.ts — agent-side client for the darkwarden identity authority.
 *
 * TypeScript port of darkwarden/client/client.go (the fleet's Go helper), extended
 * to capture the capability token returned by /enroll and to drive /mint-child for
 * attenuated per-loop delegation. Vibe uses this to:
 *   - enroll once with an operator-issued join token   → first SVID + cap token
 *   - auto-renew the SVID before expiry (mutual TLS)    → fresh SVID + cap token
 *   - mint an attenuated child identity per loop run    → child join token (caps ⊆ parent)
 *   - poll the revocation denylist                      → drives the kill-switch
 *
 * Identity is channel-bound: the SVID's private key never leaves this host and the
 * authority verifies the peer certificate on every mutual-TLS hop. Nothing here is
 * self-asserted.
 */

import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import { X509Certificate } from 'crypto';
import log from 'electron-log';

/** An identity document held by the agent: cert + private key + the signing CA. */
export interface SVID {
  name: string;
  uri: string;
  certPEM: string;
  keyPEM: string;
  caPEM: string;
  /** Offline-verifiable capability token minted for this identity (via /caps-key). */
  capabilityToken: string;
  /** The capabilities granted to this identity. */
  capabilities: string[];
}

/** Result of /mint-child: a single-use join token for an attenuated child. */
export interface ChildGrant {
  joinToken: string;
  childName: string;
  parent: string;
  capabilities: string[];
  expires: number;
}

interface svidResponseBody {
  name: string;
  uri: string;
  cert: string;
  key: string;
  ca: string;
  capability_token: string;
  capabilities: string[];
}

const TLS_MIN = 'TLSv1.3' as const;
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Perform a JSON POST/GET over TLS. When `svid` is provided the call is mutual TLS
 * (the authority derives our identity from the presented client certificate);
 * otherwise it is a server-authenticated call using `trustCA` only (used by enroll,
 * where the agent has no certificate yet).
 */
function request(
  method: 'GET' | 'POST',
  url: string,
  opts: { svid?: SVID; trustCA?: string; body?: unknown },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch (e: unknown) {
      reject(new Error(`darkwarden: invalid URL ${url}: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }

    const ca = opts.svid?.caPEM ?? opts.trustCA;
    const tlsOpts: https.RequestOptions = {
      method,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      minVersion: TLS_MIN,
      ca: ca ? [ca] : undefined,
      headers: { 'Content-Type': 'application/json' },
      timeout: REQUEST_TIMEOUT_MS,
    };
    if (opts.svid) {
      tlsOpts.cert = opts.svid.certPEM;
      tlsOpts.key = opts.svid.keyPEM;
    }

    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);

    const req = https.request(tlsOpts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`darkwarden: request to ${url} timed out`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSVID(body: string): SVID {
  const r = JSON.parse(body) as svidResponseBody;
  return {
    name: r.name,
    uri: r.uri,
    certPEM: r.cert,
    keyPEM: r.key,
    caPEM: r.ca,
    capabilityToken: r.capability_token ?? '',
    capabilities: r.capabilities ?? [],
  };
}

/**
 * Enroll exchanges a single-use join token for the first SVID. `trustCA` (the
 * darkwarden server CA, distributed out-of-band with the token) verifies the
 * authority; the agent has no client certificate yet, so this is a
 * server-authenticated TLS call.
 */
export async function enroll(serverURL: string, joinToken: string, trustCA: string): Promise<SVID> {
  const { status, body } = await request('POST', serverURL + '/enroll', {
    trustCA,
    body: { join_token: joinToken },
  });
  if (status !== 200) {
    throw new Error(`darkwarden /enroll: HTTP ${status}: ${body}`);
  }
  return parseSVID(body);
}

/** Renew presents the current SVID (mutual TLS) and returns a fresh one. */
export async function renew(serverURL: string, cur: SVID): Promise<SVID> {
  const { status, body } = await request('POST', serverURL + '/renew', { svid: cur });
  if (status !== 200) {
    throw new Error(`darkwarden /renew: HTTP ${status}: ${body}`);
  }
  return parseSVID(body);
}

/**
 * mintChild requests an attenuated child identity (capabilities ⊆ parent's). The
 * authority verifies the parent's capability token against the presented client
 * certificate, enforces the subset rule, records parent→child lineage, and returns
 * a single-use join token. The child name is the handle an operator revokes to kill
 * just that delegated identity.
 */
export async function mintChild(
  serverURL: string,
  parent: SVID,
  childName: string,
  capabilities: string[],
): Promise<ChildGrant> {
  const { status, body } = await request('POST', serverURL + '/mint-child', {
    svid: parent,
    body: { capability_token: parent.capabilityToken, child_name: childName, capabilities },
  });
  if (status !== 201) {
    throw new Error(`darkwarden /mint-child: HTTP ${status}: ${body}`);
  }
  const r = JSON.parse(body) as {
    join_token: string;
    child_name: string;
    parent: string;
    capabilities: string[];
    expires: number;
  };
  return {
    joinToken: r.join_token,
    childName: r.child_name,
    parent: r.parent,
    capabilities: r.capabilities ?? [],
    expires: r.expires,
  };
}

/**
 * denylist fetches the current revocation set (identity names) from darkwarden,
 * authenticating with the caller's SVID (mutual TLS). Drives the kill-switch.
 */
export async function denylist(serverURL: string, svid: SVID): Promise<string[]> {
  const { status, body } = await request('GET', serverURL + '/denylist', { svid });
  if (status !== 200) {
    throw new Error(`darkwarden /denylist: HTTP ${status}: ${body}`);
  }
  const r = JSON.parse(body) as { denylist?: Array<{ name: string }> };
  return (r.denylist ?? []).map((e) => e.name);
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/** Write the SVID to dir as cert.pem (0644), key.pem (0600), ca.pem (0644), and
 *  meta.json (0600, holds the capability token + capabilities). */
export function saveSVID(dir: string, svid: SVID): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'cert.pem'), svid.certPEM, { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'key.pem'), svid.keyPEM, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'ca.pem'), svid.caPEM, { mode: 0o644 });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ capability_token: svid.capabilityToken, capabilities: svid.capabilities }),
    { mode: 0o600 },
  );
}

/** Load an SVID previously saved to dir, deriving name/uri from the certificate. */
export function loadSVID(dir: string): SVID | null {
  try {
    const certPEM = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    const keyPEM = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8');
    const caPEM = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
    let capabilityToken = '';
    let capabilities: string[] = [];
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as {
        capability_token?: string;
        capabilities?: string[];
      };
      capabilityToken = meta.capability_token ?? '';
      capabilities = meta.capabilities ?? [];
    } catch {
      // meta is best-effort; an SVID without it can still renew (which refreshes it).
    }
    const cert = new X509Certificate(certPEM);
    const name = certCommonName(cert.subject);
    const uri = firstURISan(cert.subjectAltName);
    return { name, uri, certPEM, keyPEM, caPEM, capabilityToken, capabilities };
  } catch {
    return null;
  }
}

/** notAfter returns the SVID certificate's expiry as epoch milliseconds. */
export function notAfter(svid: SVID): number {
  return new Date(new X509Certificate(svid.certPEM).validTo).getTime();
}

function certCommonName(subject: string): string {
  // subject is a multi-line "CN=name\n..." string from X509Certificate.
  const m = /CN=([^\n,]+)/.exec(subject);
  return m ? m[1].trim() : subject.trim();
}

function firstURISan(san: string | undefined): string {
  if (!san) return '';
  const m = /URI:([^\s,]+)/.exec(san);
  return m ? m[1] : '';
}

/**
 * autoRenew renews the SVID at ~50% of its remaining lifetime, persisting each
 * fresh SVID and invoking onRenew, until stop() is called. Renewal failures retry
 * after retryAfterMs rather than aborting. Returns a stop function.
 */
export function autoRenew(
  serverURL: string,
  dir: string,
  initial: SVID,
  onRenew: (s: SVID) => void,
  retryAfterMs = 30_000,
): () => void {
  let current = initial;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const schedule = () => {
    if (stopped) return;
    const waitMs = Math.max(0, (notAfter(current) - Date.now()) / 2);
    timer = setTimeout(tick, waitMs);
  };

  const tick = async () => {
    if (stopped) return;
    try {
      const fresh = await renew(serverURL, current);
      saveSVID(dir, fresh);
      current = fresh;
      onRenew(fresh);
      log.info('[darkwarden] SVID renewed; next renewal scheduled');
      schedule();
    } catch (e: unknown) {
      log.warn('[darkwarden] SVID renewal failed, retrying:', e instanceof Error ? e.message : String(e));
      if (!stopped) timer = setTimeout(tick, retryAfterMs);
    }
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
