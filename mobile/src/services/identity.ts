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

/**
 * React Native's built-in `fetch` and `react-native-sse` do not attach client
 * certificates from JS; mTLS requires a custom native HTTP client module.
 * Exposed so settings/fleet services can gate or surface clear guidance.
 */
export const NATIVE_MTLS_SUPPORTED = false;

/** Decode a base64 string into bytes without relying on Node Buffer. */
function decodeBase64(b64: string): Uint8Array | null {
  const cleaned = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned || cleaned.length % 4 !== 0) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((cleaned.length / 4) * 3 - padding);
  let outIdx = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const a = alphabet.indexOf(cleaned[i]);
    const b = alphabet.indexOf(cleaned[i + 1]);
    const c = cleaned[i + 2] === '=' ? 0 : alphabet.indexOf(cleaned[i + 2]);
    const d = cleaned[i + 3] === '=' ? 0 : alphabet.indexOf(cleaned[i + 3]);
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (outIdx < out.length) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < out.length) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < out.length) out[outIdx++] = triple & 0xff;
  }
  return out;
}

interface DerNode {
  tag: number;
  headerLen: number;
  length: number;
  valueStart: number;
  end: number;
}

function readDerNode(bytes: Uint8Array, offset: number): DerNode | null {
  if (offset + 2 > bytes.length) return null;
  const tag = bytes[offset];
  let lenByte = bytes[offset + 1];
  let headerLen = 2;
  let length = 0;
  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || offset + 2 + numOctets > bytes.length) return null;
    for (let i = 0; i < numOctets; i++) {
      length = (length << 8) | bytes[offset + 2 + i];
    }
    headerLen = 2 + numOctets;
  }
  const valueStart = offset + headerLen;
  const end = valueStart + length;
  if (end > bytes.length) return null;
  return { tag, headerLen, length, valueStart, end };
}

function parseAsn1Time(tag: number, bytes: Uint8Array, start: number, end: number): number | undefined {
  let str = '';
  for (let i = start; i < end; i++) str += String.fromCharCode(bytes[i]);
  if (tag === 0x17) {
    // UTCTime: YYMMDDHHMMSSZ
    const m = str.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) return undefined;
    const yy = Number(m[1]);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  if (tag === 0x18) {
    // GeneralizedTime: YYYYMMDDHHMMSSZ
    const m = str.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (!m) return undefined;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  return undefined;
}

/**
 * Extract the `notAfter` expiry timestamp (epoch ms) from a PEM-encoded X.509 certificate.
 * Returns `undefined` if the PEM cannot be parsed.
 */
export function parseCertNotAfter(certPEM: string): number | undefined {
  const match = certPEM.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/);
  if (!match) return undefined;
  const der = decodeBase64(match[1]);
  if (!der) return undefined;

  // Certificate ::= SEQUENCE { tbsCertificate SEQUENCE, ... }
  const certSeq = readDerNode(der, 0);
  if (!certSeq || certSeq.tag !== 0x30) return undefined;
  const tbs = readDerNode(der, certSeq.valueStart);
  if (!tbs || tbs.tag !== 0x30) return undefined;

  let pos = tbs.valueStart;
  // Optional [0] EXPLICIT version
  const first = readDerNode(der, pos);
  if (!first) return undefined;
  if (first.tag === 0xa0) {
    pos = first.end;
  }
  // Skip serialNumber (INTEGER), signature (SEQUENCE), issuer (SEQUENCE)
  for (let i = 0; i < 3; i++) {
    const node = readDerNode(der, pos);
    if (!node) return undefined;
    pos = node.end;
  }
  // validity ::= SEQUENCE { notBefore Time, notAfter Time }
  const validity = readDerNode(der, pos);
  if (!validity || validity.tag !== 0x30) return undefined;
  const notBefore = readDerNode(der, validity.valueStart);
  if (!notBefore) return undefined;
  const notAfter = readDerNode(der, notBefore.end);
  if (!notAfter) return undefined;
  return parseAsn1Time(notAfter.tag, der, notAfter.valueStart, notAfter.end);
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
