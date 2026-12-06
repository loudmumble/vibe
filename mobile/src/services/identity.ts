/**
 * identity — the device's fleet identity, held in the hardware-backed secure keystore
 * (expo-secure-store → iOS Keychain / Android Keystore). Stores the darkwarden-minted SVID
 * (client cert + key + trust CA) used for mTLS, and the API token used for the LAN-dev
 * bearer fallback. A small in-memory cache lets the (synchronous) transport read the
 * current identity without awaiting the keystore on every request.
 */
import * as SecureStore from 'expo-secure-store';

export interface ClientIdentity {
  /** darkwarden-minted client certificate (PEM). */
  certPEM: string;
  /** Private key for the client certificate (PEM). */
  keyPEM: string;
  /** darkwarden trust CA (PEM) used to verify the server. */
  caPEM: string;
  /** SVID identity name (the handle an operator revokes to kill this device). */
  name?: string;
  /** Offline-verifiable capability token (drives mint-child / kill-switch in Phase C). */
  capabilityToken?: string;
  /** Expiry epoch (ms), for renewal/notice. */
  notAfter?: number;
}

const K_CERT = 'vibe.id.certPEM';
const K_KEY = 'vibe.id.keyPEM';
const K_CA = 'vibe.id.caPEM';
const K_NAME = 'vibe.id.name';
const K_CAPTOKEN = 'vibe.id.capToken';
const K_NOTAFTER = 'vibe.id.notAfter';
const K_TOKEN = 'vibe.api.token';

let memIdentity: ClientIdentity | null = null;
let memToken: string | null = null;

/** Synchronous read of the cached client identity (null until hydrated/enrolled). */
export function getIdentity(): ClientIdentity | null {
  return memIdentity;
}

/** Synchronous read of the cached API token (null when none). */
export function getToken(): string | null {
  return memToken;
}

/** True when an mTLS client identity is present (cert+key+ca). */
export function hasMtlsIdentity(): boolean {
  return !!(memIdentity && memIdentity.certPEM && memIdentity.keyPEM && memIdentity.caPEM);
}

/**
 * Lifecycle: true when a client identity exists but its certificate has expired (or expires
 * within `withinMs`, default 0 — i.e. already past notAfter). Identities without a notAfter are
 * treated as non-expiring. Drives the re-enroll notice on foreground (D2).
 */
export function isIdentityExpired(withinMs = 0): boolean {
  if (!memIdentity || !memIdentity.notAfter) return false;
  return Date.now() + withinMs >= memIdentity.notAfter;
}

/** Load identity + token from the secure keystore into the in-memory cache. Call on app start. */
export async function hydrateIdentity(): Promise<void> {
  const [certPEM, keyPEM, caPEM, name, capToken, notAfter, token] = await Promise.all([
    SecureStore.getItemAsync(K_CERT),
    SecureStore.getItemAsync(K_KEY),
    SecureStore.getItemAsync(K_CA),
    SecureStore.getItemAsync(K_NAME),
    SecureStore.getItemAsync(K_CAPTOKEN),
    SecureStore.getItemAsync(K_NOTAFTER),
    SecureStore.getItemAsync(K_TOKEN),
  ]);
  memIdentity = certPEM && keyPEM && caPEM
    ? { certPEM, keyPEM, caPEM, name: name ?? undefined, capabilityToken: capToken ?? undefined, notAfter: notAfter ? Number(notAfter) : undefined }
    : null;
  memToken = token;
}

/** Persist a (newly enrolled/renewed) client identity to the keystore + cache. */
export async function saveIdentity(id: ClientIdentity): Promise<void> {
  memIdentity = id;
  await Promise.all([
    SecureStore.setItemAsync(K_CERT, id.certPEM),
    SecureStore.setItemAsync(K_KEY, id.keyPEM),
    SecureStore.setItemAsync(K_CA, id.caPEM),
    id.name ? SecureStore.setItemAsync(K_NAME, id.name) : SecureStore.deleteItemAsync(K_NAME),
    id.capabilityToken ? SecureStore.setItemAsync(K_CAPTOKEN, id.capabilityToken) : SecureStore.deleteItemAsync(K_CAPTOKEN),
    id.notAfter ? SecureStore.setItemAsync(K_NOTAFTER, String(id.notAfter)) : SecureStore.deleteItemAsync(K_NOTAFTER),
  ]);
}

/** Persist the API bearer token (LAN-dev fallback) to the keystore + cache. */
export async function saveToken(token: string | null): Promise<void> {
  memToken = token && token.length ? token : null;
  if (memToken) await SecureStore.setItemAsync(K_TOKEN, memToken);
  else await SecureStore.deleteItemAsync(K_TOKEN);
}

/** Remove the client identity (cert/key/ca) — e.g. on logout or revocation. */
export async function clearIdentity(): Promise<void> {
  memIdentity = null;
  await Promise.all([
    SecureStore.deleteItemAsync(K_CERT),
    SecureStore.deleteItemAsync(K_KEY),
    SecureStore.deleteItemAsync(K_CA),
    SecureStore.deleteItemAsync(K_NAME),
    SecureStore.deleteItemAsync(K_CAPTOKEN),
    SecureStore.deleteItemAsync(K_NOTAFTER),
  ]);
}
