import { existsSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import log from 'electron-log';
import { decrypt, encrypt, getMachineId } from '../crypto-utils';
import { assertUserOwnedConfig, writeUserConfigAtomic } from '../security/config-trust';

export type McpTransportKind = 'stdio' | 'http';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransportKind;
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  trusted?: boolean;
  pinnedToolHashes?: Record<string, string>;
  /** Tool names on this server disabled via live toggles without reconnecting. */
  disabledTools?: string[];
}

const ENC_PREFIX = 'enc:';
const MACHINE_ID_FALLBACK = 'vibe-mcp-servers-fallback';
const SENSITIVE_HEADER_TOKENS = ['authorization', 'x-api-key', 'api-key', 'api_key', 'token', 'secret', 'password', 'passwd', 'credential', 'key'];

interface RawMetaCache {
  configPath: string;
  mtimeMs: number;
  size: number;
  disabledByServer: Map<string, Set<string>>;
}
let rawMetaCache: RawMetaCache | null = null;

function invalidateRawMetaCache(): void {
  rawMetaCache = null;
}

function getConfigPath(): string {
  return join(homedir(), '.vibe', 'mcp-servers.json');
}

function isSensitiveKey(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_HEADER_TOKENS.some((tok) => lower === tok || lower.includes(tok));
}

function encryptSecretRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  const machineId = getMachineId(MACHINE_ID_FALLBACK);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveKey(key) && value && !value.startsWith(ENC_PREFIX)) {
      out[key] = `${ENC_PREFIX}${encrypt(value, machineId)}`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function decryptSecretRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  const machineId = getMachineId(MACHINE_ID_FALLBACK);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' && value.startsWith(ENC_PREFIX)) {
      try {
        out[key] = decrypt(value.slice(ENC_PREFIX.length), machineId);
      } catch (err: unknown) {
        log.warn(
          `[McpConfig] Failed to decrypt secret "${key}":`,
          err instanceof Error ? err.message : String(err),
        );
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

function readRawServers(): McpServerConfig[] {
  const configPath = getConfigPath();
  const trust = assertUserOwnedConfig(configPath, {
    baseDir: dirname(configPath),
    allowMissing: true,
    strictMode: true,
  });
  if (!trust.trusted) {
    log.warn(`[McpConfig] Refusing to load untrusted config ${configPath}: ${trust.reason}`);
    return [];
  }
  if (!existsSync(configPath)) return [];
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as McpServerConfig[];
    }
    if (parsed && Array.isArray(parsed.servers)) {
      return parsed.servers as McpServerConfig[];
    }
    return [];
  } catch (err: unknown) {
    log.warn(
      `[McpConfig] Failed to read ${configPath}:`,
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

function writeRawServers(servers: McpServerConfig[]): void {
  const configPath = getConfigPath();
  const serialized = servers.map((srv) => ({
    ...srv,
    headers: encryptSecretRecord(srv.headers),
    env: encryptSecretRecord(srv.env),
  }));
  writeUserConfigAtomic(configPath, JSON.stringify({ servers: serialized }, null, 2) + '\n');
  invalidateRawMetaCache();
}

function writePreEncryptedServers(servers: McpServerConfig[]): void {
  const configPath = getConfigPath();
  writeUserConfigAtomic(configPath, JSON.stringify({ servers }, null, 2) + '\n');
  invalidateRawMetaCache();
}

/**
 * Fast, decryption-free check for whether a configured server exists and the
 * given tool is enabled. Uses an mtime+size cache over the raw config file so
 * hot-path MCP tool invocations avoid decrypting every server's secrets.
 */
export function isMcpToolEnabledInConfig(serverId: string, toolName: string): boolean {
  const configPath = getConfigPath();
  try {
    if (!existsSync(configPath)) {
      rawMetaCache = null;
      return false;
    }
    const st = statSync(configPath);
    if (
      !rawMetaCache ||
      rawMetaCache.configPath !== configPath ||
      rawMetaCache.mtimeMs !== st.mtimeMs ||
      rawMetaCache.size !== st.size
    ) {
      const rawServers = readRawServers();
      const map = new Map<string, Set<string>>();
      for (const srv of rawServers) {
        map.set(srv.id, new Set(srv.disabledTools ?? []));
      }
      rawMetaCache = { configPath, mtimeMs: st.mtimeMs, size: st.size, disabledByServer: map };
    }
    const disabled = rawMetaCache.disabledByServer.get(serverId);
    if (!disabled) return false;
    return !disabled.has(toolName);
  } catch {
    return false;
  }
}

export function listMcpServers(): McpServerConfig[] {
  return readRawServers().map((srv) => ({
    ...srv,
    headers: decryptSecretRecord(srv.headers),
    env: decryptSecretRecord(srv.env),
  }));
}

export function getMcpServer(id: string): McpServerConfig | undefined {
  return listMcpServers().find((srv) => srv.id === id);
}

export function upsertMcpServer(cfg: McpServerConfig): McpServerConfig {
  const servers = listMcpServers();
  const idx = servers.findIndex((srv) => srv.id === cfg.id);
  const existing = idx >= 0 ? servers[idx] : undefined;
  const merged: McpServerConfig = {
    ...cfg,
    pinnedToolHashes: cfg.pinnedToolHashes ?? existing?.pinnedToolHashes,
    disabledTools: cfg.disabledTools ?? existing?.disabledTools,
  };
  if (idx >= 0) {
    servers[idx] = merged;
  } else {
    servers.push(merged);
  }
  writeRawServers(servers);
  return {
    ...merged,
    headers: merged.headers ? { ...merged.headers } : undefined,
    env: merged.env ? { ...merged.env } : undefined,
    pinnedToolHashes: merged.pinnedToolHashes ? { ...merged.pinnedToolHashes } : undefined,
    disabledTools: merged.disabledTools ? [...merged.disabledTools] : undefined,
  };
}

export function removeMcpServer(id: string): boolean {
  const servers = listMcpServers();
  const next = servers.filter((srv) => srv.id !== id);
  if (next.length === servers.length) return false;
  writeRawServers(next);
  return true;
}

/**
 * Batch-pin multiple MCP tool schema hashes for a server in a single atomic
 * config write without decrypting or re-encrypting unchanged secret fields.
 */
export function setMcpToolPins(serverId: string, pins: Record<string, string>): void {
  const entries = Object.entries(pins);
  if (entries.length === 0) return;
  const servers = readRawServers();
  const idx = servers.findIndex((srv) => srv.id === serverId);
  if (idx < 0) return;
  const current = servers[idx];
  const nextPins = { ...(current.pinnedToolHashes ?? {}) };
  let changed = false;
  for (const [toolName, hash] of entries) {
    if (nextPins[toolName] !== hash) {
      nextPins[toolName] = hash;
      changed = true;
    }
  }
  if (!changed) return;
  servers[idx] = { ...current, pinnedToolHashes: nextPins };
  writePreEncryptedServers(servers);
}

export function setMcpToolPin(serverId: string, toolName: string, hash: string): void {
  setMcpToolPins(serverId, { [toolName]: hash });
}

export function setMcpToolDisabled(serverId: string, toolName: string, disabled: boolean): McpServerConfig | null {
  const servers = listMcpServers();
  const idx = servers.findIndex((srv) => srv.id === serverId);
  if (idx < 0) return null;
  const current = servers[idx];
  const nextSet = new Set<string>(current.disabledTools ?? []);
  if (disabled) {
    nextSet.add(toolName);
  } else {
    nextSet.delete(toolName);
  }
  const updated: McpServerConfig = {
    ...current,
    disabledTools: Array.from(nextSet),
  };
  servers[idx] = updated;
  writeRawServers(servers);
  return updated;
}
