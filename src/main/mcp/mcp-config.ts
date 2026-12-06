import { existsSync, readFileSync } from 'fs';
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
}

const ENC_PREFIX = 'enc:';
const MACHINE_ID_FALLBACK = 'vibe-mcp-servers-fallback';
const SENSITIVE_HEADER_TOKENS = ['authorization', 'x-api-key', 'api-key', 'token', 'secret'];

function getConfigPath(): string {
  return join(homedir(), '.vibe', 'mcp-servers.json');
}

function isSensitiveHeader(headerName: string): boolean {
  const lower = headerName.toLowerCase();
  return SENSITIVE_HEADER_TOKENS.some((tok) => lower === tok || lower.includes(tok));
}

function encryptHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const machineId = getMachineId(MACHINE_ID_FALLBACK);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isSensitiveHeader(key) && value && !value.startsWith(ENC_PREFIX)) {
      out[key] = `${ENC_PREFIX}${encrypt(value, machineId)}`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function decryptHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const machineId = getMachineId(MACHINE_ID_FALLBACK);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string' && value.startsWith(ENC_PREFIX)) {
      try {
        out[key] = decrypt(value.slice(ENC_PREFIX.length), machineId);
      } catch (err: unknown) {
        log.warn(
          `[McpConfig] Failed to decrypt header "${key}":`,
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
    headers: encryptHeaders(srv.headers),
  }));
  writeUserConfigAtomic(configPath, JSON.stringify({ servers: serialized }, null, 2) + '\n');
}

export function listMcpServers(): McpServerConfig[] {
  return readRawServers().map((srv) => ({
    ...srv,
    headers: decryptHeaders(srv.headers),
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
    pinnedToolHashes: merged.pinnedToolHashes ? { ...merged.pinnedToolHashes } : undefined,
  };
}

export function removeMcpServer(id: string): boolean {
  const servers = listMcpServers();
  const next = servers.filter((srv) => srv.id !== id);
  if (next.length === servers.length) return false;
  writeRawServers(next);
  return true;
}

export function setMcpToolPin(serverId: string, toolName: string, hash: string): void {
  const servers = listMcpServers();
  const idx = servers.findIndex((srv) => srv.id === serverId);
  if (idx < 0) return;
  const current = servers[idx];
  servers[idx] = {
    ...current,
    pinnedToolHashes: {
      ...(current.pinnedToolHashes ?? {}),
      [toolName]: hash,
    },
  };
  writeRawServers(servers);
}
