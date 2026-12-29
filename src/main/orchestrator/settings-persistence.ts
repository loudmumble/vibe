/**
 * Shared provider-settings persistence with secrets-at-rest.
 *
 * This is the single accessor for ~/.vibe/provider_settings.json. It mirrors the
 * exact load/merge/save behaviour the app has always used (default-merge on load,
 * mode 0o600 on write) and adds transparent encryption for sensitive fields
 * (currently provider `apiKey`s) so they are no longer stored in plaintext.
 *
 * Encryption scheme (envelope-tagged so readers pick the right decryptor):
 *   - `vibeenc:ss:<base64>`  → Electron safeStorage (OS keychain-backed), preferred
 *   - `vibeenc:aes:<base64>` → crypto-utils AES-256-CBC (machine-id derived), fallback
 *
 * Backward compatibility: any value WITHOUT a `vibeenc:` prefix is treated as
 * legacy plaintext and returned unchanged by `openSecret`. Existing settings keep
 * working; the first save after upgrade re-writes keys in sealed form.
 */

import log from 'electron-log';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { encrypt, decrypt, getMachineId, clearMachineIdCache } from '../crypto-utils';
import { DEFAULT_OLLAMA_URL } from './providers/types';
import { createDefaultProviderSettings } from './providers/registry';
import type { ProviderId, ProviderSettings, ProviderConfig } from './types';
import type { AutoAuditorConfig } from './auditor-types';
import { normalizeAutoAuditorConfig } from './auto-auditor';
import { normalizeGoalWorkflowConfig, type GoalWorkflowConfig } from './goal-contract';

export type ProviderSettingsFile = ProviderSettings & {
  autoAuditorConfig?: AutoAuditorConfig;
  goalWorkflowConfig?: GoalWorkflowConfig;
};

export const PROVIDER_SETTINGS_PATH = join(homedir(), '.vibe', 'provider_settings.json');

const ENVELOPE_SS = 'vibeenc:ss:';
const ENVELOPE_AES = 'vibeenc:aes:';
const SECRET_FALLBACK = 'vibe-provider-settings-fallback-key';

interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Resolve Electron's safeStorage lazily. Returns null when it is unavailable —
 * e.g. in unit tests, outside the main process, or before the app is ready — so
 * callers transparently fall back to the AES scheme.
 */
function getSafeStorage(): SafeStorageLike | null {
  try {
    const electron = require('electron') as { safeStorage?: SafeStorageLike };
    const ss = electron?.safeStorage;
    if (ss && typeof ss.isEncryptionAvailable === 'function' && ss.isEncryptionAvailable()) {
      return ss;
    }
  } catch {
    // electron unavailable in this context — fall through to AES
  }
  return null;
}

/** True when a value is already in a known sealed envelope. */
export function isSealed(value: string): boolean {
  return typeof value === 'string' && (value.startsWith(ENVELOPE_SS) || value.startsWith(ENVELOPE_AES));
}

/**
 * Encrypt a secret for storage. Idempotent: already-sealed values are returned
 * unchanged. On total failure the plaintext is returned (matching prior
 * behaviour), which `openSecret` still reads back correctly.
 */
export function sealSecret(plain: string): string {
  if (!plain || typeof plain !== 'string') return plain;
  if (isSealed(plain)) return plain;

  const ss = getSafeStorage();
  if (ss) {
    try {
      return ENVELOPE_SS + ss.encryptString(plain).toString('base64');
    } catch (err: unknown) {
      log.warn('[settings-persistence] safeStorage encrypt failed, using AES fallback:', err);
    }
  }

  try {
    return ENVELOPE_AES + encrypt(plain, getMachineId(SECRET_FALLBACK));
  } catch (err: unknown) {
    log.error('[settings-persistence] Failed to seal secret; storing unencrypted:', err);
    return plain;
  }
}

/**
 * Decrypt a stored secret. Legacy plaintext (no envelope) passes through
 * unchanged. A value that cannot be decrypted on this machine returns '' (so a
 * ciphertext is never mistaken for a usable key) with a warning.
 */
export function openSecret(value: string): string {
  if (!value || typeof value !== 'string') return value;

  if (value.startsWith(ENVELOPE_SS)) {
    const ss = getSafeStorage();
    if (!ss) {
      log.warn('[settings-persistence] safeStorage unavailable; cannot decrypt a safeStorage-sealed secret on this machine.');
      return '';
    }
    try {
      return ss.decryptString(Buffer.from(value.slice(ENVELOPE_SS.length), 'base64'));
    } catch (err: unknown) {
      log.warn('[settings-persistence] safeStorage decrypt failed:', err);
      return '';
    }
  }

  if (value.startsWith(ENVELOPE_AES)) {
    try {
      return decrypt(value.slice(ENVELOPE_AES.length), getMachineId(SECRET_FALLBACK));
    } catch (err: unknown) {
      log.warn('[settings-persistence] AES decrypt failed:', err);
      return '';
    }
  }

  return value; // legacy plaintext — pass through unchanged
}

/** Decrypt every provider secret in place (operates on a freshly-parsed object). */
function openProviderSecrets(settings: ProviderSettingsFile): ProviderSettingsFile {
  if (settings && settings.providers) {
    for (const pid of Object.keys(settings.providers) as ProviderId[]) {
      const conf = settings.providers[pid] as ProviderConfig | undefined;
      if (!conf) continue;
      if (typeof conf.apiKey === 'string' && conf.apiKey) {
        conf.apiKey = openSecret(conf.apiKey);
      }
      if (Array.isArray(conf.apiKeys)) {
        conf.apiKeys = conf.apiKeys.map((k) => (typeof k === 'string' && k ? openSecret(k) : k));
      }
      if (conf.google) {
        if (typeof conf.google.geminiApiKey === 'string' && conf.google.geminiApiKey) {
          conf.google.geminiApiKey = openSecret(conf.google.geminiApiKey);
        }
        if (Array.isArray(conf.google.accounts)) {
          for (const acct of conf.google.accounts) {
            if (acct && typeof acct.refreshToken === 'string' && acct.refreshToken) {
              acct.refreshToken = openSecret(acct.refreshToken);
            }
          }
        }
      }
      if (Array.isArray(conf.localEndpoints)) {
        for (const ep of conf.localEndpoints) {
          if (ep && typeof ep.apiKey === 'string' && ep.apiKey) {
            ep.apiKey = openSecret(ep.apiKey);
          }
        }
      }
    }
  }
  return settings;
}

/** Return a deep clone with every provider secret sealed (never mutates input). */
function sealProviderSecrets(settings: ProviderSettingsFile): ProviderSettingsFile {
  const clone = JSON.parse(JSON.stringify(settings)) as ProviderSettingsFile;
  if (clone && clone.providers) {
    for (const pid of Object.keys(clone.providers) as ProviderId[]) {
      const conf = clone.providers[pid] as ProviderConfig | undefined;
      if (!conf) continue;
      if (typeof conf.apiKey === 'string' && conf.apiKey) {
        conf.apiKey = sealSecret(conf.apiKey);
      }
      if (Array.isArray(conf.apiKeys)) {
        conf.apiKeys = conf.apiKeys.map((k) => (typeof k === 'string' && k ? sealSecret(k) : k));
      }
      if (conf.google) {
        if (typeof conf.google.geminiApiKey === 'string' && conf.google.geminiApiKey) {
          conf.google.geminiApiKey = sealSecret(conf.google.geminiApiKey);
        }
        if (Array.isArray(conf.google.accounts)) {
          for (const acct of conf.google.accounts) {
            if (acct && typeof acct.refreshToken === 'string' && acct.refreshToken) {
              acct.refreshToken = sealSecret(acct.refreshToken);
            }
          }
        }
      }
      if (Array.isArray(conf.localEndpoints)) {
        for (const ep of conf.localEndpoints) {
          if (ep && typeof ep.apiKey === 'string' && ep.apiKey) {
            ep.apiKey = sealSecret(ep.apiKey);
          }
        }
      }
    }
  }
  return clone;
}

// An internal import is a complete replacement, never a redacted renderer patch.
export const IMPORT_PROVIDER_SETTINGS = Symbol('import-provider-settings');

export function prepareProviderSettings(parsed: ProviderSettingsFile): ProviderSettingsFile {
  const defaults = createDefaultProviderSettings();
  for (const pid of Object.keys(defaults.providers) as ProviderId[]) {
    if (!parsed.providers[pid]) {
      parsed.providers[pid] = defaults.providers[pid];
    } else {
      parsed.providers[pid].id = pid;
    }
  }
  if (!Array.isArray(parsed.providers.local_endpoint.localEndpoints)) {
    parsed.providers.local_endpoint.localEndpoints = [];
  }
  // Pin a key without a URL to the same default used during validation.
  // Startup must not pair it with an unrelated legacy Ollama URL.
  const ollama = parsed.providers.ollama;
  if ((ollama.apiKey || ollama.apiKeys?.length) && !ollama.baseUrl?.trim()) ollama.baseUrl = DEFAULT_OLLAMA_URL;
  if (!parsed.agentModelOverrides) {
    parsed.agentModelOverrides = {};
  }
  if (!parsed.agentThinkingOverrides) {
    parsed.agentThinkingOverrides = {};
  }
  if ((parsed.maxIterOverrideVersion ?? 1) < 2) {
    if (parsed.maxIterOverride === 0) {
      parsed.maxIterOverride = undefined;
    }
    parsed.maxIterOverrideVersion = 2;
  }
  parsed.autoAuditorConfig = normalizeAutoAuditorConfig(parsed.autoAuditorConfig);
  parsed.goalWorkflowConfig = normalizeGoalWorkflowConfig(parsed.goalWorkflowConfig);
  return openProviderSecrets(parsed);
}

interface SettingsCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  settings: ProviderSettingsFile;
}

let cachedSettings: SettingsCacheEntry | null = null;

/** Invalidate the in-memory provider settings cache (e.g. after external edits or in tests). */
export function invalidateProviderSettingsCache(): void {
  cachedSettings = null;
}

function cloneSettings(settings: ProviderSettingsFile): ProviderSettingsFile {
  return structuredClone(settings);
}

/**
 * Load provider settings from disk, merging any missing providers from defaults
 * and decrypting sealed secrets. Returns defaults when the file is absent or
 * unreadable. Cached in memory by file stat (mtimeMs, ctimeMs, size) so hot
 * paths like `fetchSavedOllama` avoid repeated disk reads and secret decryption.
 */
export function loadProviderSettings(): ProviderSettingsFile {
  try {
    if (existsSync(PROVIDER_SETTINGS_PATH)) {
      let st: { mtimeMs: number; ctimeMs: number; size: number } | null = null;
      try {
        st = statSync(PROVIDER_SETTINGS_PATH);
      } catch {
        // File may be mocked via existsSync/readFileSync or removed concurrently; fall through to readFileSync.
      }
      if (
        st &&
        cachedSettings &&
        cachedSettings.mtimeMs === st.mtimeMs &&
        cachedSettings.ctimeMs === st.ctimeMs &&
        cachedSettings.size === st.size
      ) {
        return cloneSettings(cachedSettings.settings);
      }
      const raw = readFileSync(PROVIDER_SETTINGS_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as ProviderSettingsFile;
      const prepared = prepareProviderSettings(parsed);
      cachedSettings = st
        ? {
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            size: st.size,
            settings: prepared,
          }
        : null;
      return cloneSettings(prepared);
    }
    cachedSettings = null;
  } catch (err: unknown) {
    cachedSettings = null;
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('[settings-persistence] Failed to load provider settings:', msg);
  }
  return {
    ...createDefaultProviderSettings(),
    autoAuditorConfig: normalizeAutoAuditorConfig(),
    goalWorkflowConfig: normalizeGoalWorkflowConfig(),
  };
}

/** Persist provider settings to disk (0o600), sealing secrets at rest. Returns true on success. */
export function saveProviderSettings(settings: ProviderSettingsFile): boolean {
  try {
    const dir = dirname(PROVIDER_SETTINGS_PATH);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const sealed = sealProviderSecrets(settings);
    sealed.maxIterOverrideVersion = 2;
    if (sealed.autoAuditorConfig !== undefined) {
      sealed.autoAuditorConfig = normalizeAutoAuditorConfig(sealed.autoAuditorConfig);
    }
    if (sealed.goalWorkflowConfig !== undefined) {
      sealed.goalWorkflowConfig = normalizeGoalWorkflowConfig(sealed.goalWorkflowConfig);
    }
    writeFileSync(PROVIDER_SETTINGS_PATH, JSON.stringify(sealed, null, 2), { encoding: 'utf-8', mode: 0o600 });
    // Invalidate in-memory caches so the next loadProviderSettings() and getMachineId()
    // read the exact persisted file (including any updated machineId).
    cachedSettings = null;
    clearMachineIdCache();
    return true;
  } catch (err: unknown) {
    cachedSettings = null;
    clearMachineIdCache();
    const msg = err instanceof Error ? err.message : String(err);
    log.error('[settings-persistence] Failed to save provider settings:', msg);
    return false;
  }
}
