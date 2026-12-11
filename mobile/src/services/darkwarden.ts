/**
 * darkwarden — the fleet identity authority client (mirrors src/main/fleet/darkwarden-client.ts).
 *
 * enroll() is server-authenticated (the device has no certificate yet), so it works over plain
 * fetch: POST /enroll {join_token} → SVID {name,uri,cert,key,ca,capability_token,capabilities},
 * which is stored in the secure keystore (identity.ts). Subsequent calls (renew / mint-child /
 * denylist) are MUTUAL TLS — they present the stored client cert and are wired in Phase C once
 * the native mTLS HTTP layer carries the client identity.
 */
import {
  saveIdentity,
  getToken,
  parseCertNotAfter,
  NATIVE_MTLS_SUPPORTED,
  type ClientIdentity,
} from './identity';
import { useFleetStore } from '../stores/fleetStore';
import { useConnectionStore } from '../stores/connectionStore';

function dwBase(): string {
  return useFleetStore.getState().darkwardenUrl.replace(/\/+$/, '');
}
function resolveDwToken(): string | null {
  const stored = getToken();
  if (stored) return stored;
  const connToken = useConnectionStore.getState().connection.token;
  return connToken && connToken.length > 0 ? connToken : null;
}
function dwAuth(): Record<string, string> {
  const t = resolveDwToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

interface SvidResponseBody {
  name: string;
  uri: string;
  cert: string;
  key: string;
  ca: string;
  capability_token: string;
  capabilities: string[];
  not_after?: string | number;
  expires_at?: string | number;
  ttl_seconds?: number;
}

function resolveNotAfterMs(r: SvidResponseBody): number | undefined {
  const raw = r.not_after ?? r.expires_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Handle both epoch seconds and epoch ms
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (typeof r.ttl_seconds === 'number' && r.ttl_seconds > 0) {
    return Date.now() + r.ttl_seconds * 1000;
  }
  return parseCertNotAfter(r.cert);
}

export interface EnrollResult {
  success: boolean;
  name?: string;
  capabilities?: string[];
  notAfter?: number;
  error?: string;
}

/**
 * Enroll with darkwarden using a single-use join token. Mints the device SVID and stores it
 * (cert/key/ca/capability token/notAfter) in the hardware-backed secure keystore.
 */
export async function enroll(serverURL: string, joinToken: string): Promise<EnrollResult> {
  const base = serverURL.replace(/\/+$/, '');
  if (!base || !joinToken.trim()) {
    return { success: false, error: 'darkwarden URL and join token are required' };
  }
  try {
    const res = await fetch(`${base}/enroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ join_token: joinToken.trim() }),
    });
    const text = await res.text();
    if (res.status !== 200) {
      return { success: false, error: `darkwarden /enroll HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const r = JSON.parse(text) as SvidResponseBody;
    if (!r.cert || !r.key || !r.ca) {
      return { success: false, error: 'darkwarden /enroll returned an incomplete SVID' };
    }
    const notAfter = resolveNotAfterMs(r);
    const identity: ClientIdentity = {
      certPEM: r.cert,
      keyPEM: r.key,
      caPEM: r.ca,
      name: r.name,
      capabilityToken: r.capability_token,
      notAfter,
    };
    await saveIdentity(identity);
    return { success: true, name: r.name, capabilities: r.capabilities ?? [], notAfter };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Phase C3 — kill-switch (direct to darkwarden) ──────────────────────────
// darkwarden is the sole revocation authority. denylist reads the current revocation set;
// revoke adds an identity to it (the kill). React Native fetch does not attach mTLS client
// certificates natively, so a bearer API token is required unless NATIVE_MTLS_SUPPORTED is true.

/** Read the current revocation denylist (identity names) from darkwarden. */
export async function denylist(): Promise<{ success: boolean; names?: string[]; error?: string }> {
  if (!dwBase()) return { success: false, error: 'darkwarden URL not configured (Settings → Fleet)' };
  if (!NATIVE_MTLS_SUPPORTED && !resolveDwToken()) {
    return { success: false, error: 'API token required (React Native fetch does not support native mTLS client certs)' };
  }
  try {
    const res = await fetch(`${dwBase()}/denylist`, { headers: dwAuth() });
    if (!res.ok) return { success: false, error: `denylist HTTP ${res.status}` };
    const data = (await res.json()) as { denylist?: { name: string }[] };
    return { success: true, names: (data.denylist ?? []).map((e) => e.name) };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** KILL: revoke an identity (adds it to darkwarden's denylist → reaped fleet-wide). */
export async function revoke(name: string): Promise<{ success: boolean; error?: string }> {
  if (!dwBase()) return { success: false, error: 'darkwarden URL not configured (Settings → Fleet)' };
  if (!name.trim()) return { success: false, error: 'identity name is required' };
  if (!NATIVE_MTLS_SUPPORTED && !resolveDwToken()) {
    return { success: false, error: 'API token required (React Native fetch does not support native mTLS client certs)' };
  }
  try {
    const res = await fetch(`${dwBase()}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...dwAuth() },
      body: JSON.stringify({ name: name.trim() }),
    });
    if (res.status !== 200 && res.status !== 201) {
      const text = await res.text();
      return { success: false, error: `revoke HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
