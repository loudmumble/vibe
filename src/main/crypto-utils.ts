/**
 * Shared crypto utilities for encrypting sensitive configuration data
 * (email accounts, calendar accounts, etc.) at rest.
 *
 * Uses AES-256-CBC with a key derived from a machine-specific identifier
 * via scrypt. Data is only decryptable on the same machine.
 */

import log from 'electron-log';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const VIBE_DIR = join(homedir(), '.vibe');
const MACHINE_KEY_PATH = join(VIBE_DIR, '.machine-key');

export function deriveKey(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32);
}

export function encrypt(data: string, machineId: string): string {
  const iv = randomBytes(12);
  const key = deriveKey(machineId, iv);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `gcm:${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decrypt(encrypted: string, machineId: string): string {
  if (encrypted.startsWith('gcm:')) {
    const parts = encrypted.split(':');
    if (parts.length !== 4) {
      throw new Error('Invalid AES-256-GCM ciphertext format');
    }
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const ciphertext = Buffer.from(parts[3], 'hex');
    const key = deriveKey(machineId, iv);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return decipher.update(ciphertext, undefined, 'utf8') + decipher.final('utf8');
  }

  // Legacy CBC format: `<iv_hex>:<ciphertext_hex>`
  if (encrypted.includes(':')) {
    const [ivHex, ctHex] = encrypted.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const key = deriveKey(machineId, iv);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    return decipher.update(Buffer.from(ctHex, 'hex'), undefined, 'utf8') + decipher.final('utf8');
  }

  // Legacy CBC format: base64(salt[16] || iv[16] || ciphertext)
  const buf = Buffer.from(encrypted, 'base64');
  const salt = buf.subarray(0, 16);
  const iv = buf.subarray(16, 32);
  const key = deriveKey(machineId, salt);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  return decipher.update(buf.subarray(32), undefined, 'utf8') + decipher.final('utf8');
}

function getOrCreateMachineKey(): string | null {
  try {
    if (existsSync(MACHINE_KEY_PATH)) {
      const existing = readFileSync(MACHINE_KEY_PATH, 'utf8').trim();
      if (existing) return existing;
    }
    if (!existsSync(VIBE_DIR)) mkdirSync(VIBE_DIR, { recursive: true });
    const key = randomBytes(32).toString('hex');
    writeFileSync(MACHINE_KEY_PATH, key + '\n', { encoding: 'utf8', mode: 0o600 });
    return key;
  } catch (err: unknown) {
    log.warn(`[CryptoUtils] Failed to read/create ${MACHINE_KEY_PATH}:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}

const machineIdCache = new Map<string, { value: string; configSig: string }>();

function readProviderSettingsSig(configPath: string): string {
  try {
    const st = statSync(configPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** Clear the cached machine ID (primarily for tests and settings saves). */
export function clearMachineIdCache(): void {
  machineIdCache.clear();
}

/**
 * Get a machine-specific identifier for encryption key derivation.
 * Reads from provider_settings.json machineId field first, then falls back
 * to OS-specific machine identifiers (/etc/machine-id on Linux, ioreg on macOS),
 * then to a persistent random key at ~/.vibe/.machine-key (mode 0o600).
 * Last resort: hardcoded fallback (weak but functional).
 */
export function getMachineId(fallback: string): string {
  const configPath = join(VIBE_DIR, 'provider_settings.json');
  const configSig = readProviderSettingsSig(configPath);
  const cached = machineIdCache.get(fallback);
  if (cached !== undefined && cached.configSig === configSig) return cached.value;

  let resolved: string | undefined;
  try {
    if (existsSync(configPath)) {
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const id = config.machineId || config.machine_id;
      if (id && typeof id === 'string') resolved = id;
    }
  } catch {
    // Fall through to OS machine-id
  }

  // Try OS-specific machine identifier
  if (!resolved) {
    try {
      if (process.platform === 'linux') {
        if (existsSync('/etc/machine-id')) {
          const machineId = readFileSync('/etc/machine-id', 'utf8').trim();
          if (machineId) resolved = `linux-${machineId}`;
        }
        if (!resolved && existsSync('/var/lib/dbus/machine-id')) {
          const machineId = readFileSync('/var/lib/dbus/machine-id', 'utf8').trim();
          if (machineId) resolved = `linux-${machineId}`;
        }
      } else if (process.platform === 'darwin') {
        const { execSync } = require('child_process');
        const machineId = execSync('ioreg -rd1 -c IOPlatformExpertDevice | awk -F\'"\' \'/IOPlatformUUID/ {print $4}\'', { encoding: 'utf8' }).trim();
        if (machineId) resolved = `macos-${machineId}`;
      } else if (process.platform === 'win32') {
        const { execSync } = require('child_process');
        const machineId = execSync('wmic csproduct get UUID 2>nul | findstr /v UUID', { encoding: 'utf8' }).trim();
        if (machineId) resolved = `windows-${machineId}`;
      }
    } catch {
      // OS machine-id unavailable — fall through to persisted machine key
    }
  }

  if (resolved) {
    machineIdCache.set(fallback, { value: resolved, configSig });
    return resolved;
  }

  // Do NOT cache the persisted-key or hardcoded fallback so later calls can
  // retry OS machine-id lookup and pick up an OS-derived ID after recovery.
  const persistedKey = getOrCreateMachineKey();
  if (persistedKey) {
    return `key-${persistedKey}`;
  }

  log.warn(`[CryptoUtils] Using fallback encryption key — credentials are NOT securely encrypted. Configure machineId in provider_settings.json.`);
  return fallback;
}