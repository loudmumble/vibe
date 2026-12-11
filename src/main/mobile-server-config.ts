/**
 * mobile-server-config — persisted config for the Vibe Mobile bridge (api-server).
 *
 * The desktop manages this entirely in-app (Settings → Mobile): enable, expose on
 * LAN, token, ports. No separate launch command or env var is required. Stored at
 * ~/.vibe/mobile-server.json. VIBE_* env vars remain as optional advanced/headless
 * overrides (they take precedence when set).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';

export interface MobileServerConfig {
  /** Run the mobile bridge at all. */
  enabled: boolean;
  /** Bind 0.0.0.0 (reachable from the phone over LAN) vs 127.0.0.1 (localhost only). */
  exposeLan: boolean;
  /** Optional explicit bind host override (e.g. a specific LAN IP from VIBE_API_HOST). */
  bindHost?: string;
  apiPort: number;
  wsPort: number;
  /** Bearer token required when exposed on LAN. */
  token: string;
}

const DIR = join(homedir(), '.vibe');
const CONFIG_PATH = join(DIR, 'mobile-server.json');

export const MOBILE_DEFAULTS: MobileServerConfig = {
  enabled: false,
  exposeLan: false,
  apiPort: 3101,
  wsPort: 3100,
  token: '',
};

export function loadMobileServerConfig(): MobileServerConfig {
  let fromFile: Partial<MobileServerConfig> = {};
  try { if (existsSync(CONFIG_PATH)) fromFile = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { /* defaults */ }
  const c: MobileServerConfig = { ...MOBILE_DEFAULTS, ...fromFile };
  // Optional env overrides (advanced/headless) — precedence if present.
  const envHost = process.env.VIBE_API_HOST?.trim();
  if (envHost) {
    c.bindHost = envHost;
    c.exposeLan = envHost !== '127.0.0.1' && envHost !== '::1' && envHost !== 'localhost';
  }
  if (process.env.VIBE_API_PORT) c.apiPort = parseInt(process.env.VIBE_API_PORT, 10) || c.apiPort;
  if (process.env.VIBE_WS_PORT) c.wsPort = parseInt(process.env.VIBE_WS_PORT, 10) || c.wsPort;
  if (process.env.VIBE_API_TOKEN) c.token = process.env.VIBE_API_TOKEN;
  if (c.enabled && !c.token) {
    c.token = generateToken();
    try { saveMobileServerConfig(c); } catch { /* best-effort persist */ }
  }
  return c;
}

export function saveMobileServerConfig(c: MobileServerConfig): void {
  if (c.enabled && !c.token) {
    c.token = generateToken();
  }
  if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const toSave: MobileServerConfig = {
    enabled: c.enabled,
    exposeLan: c.exposeLan,
    ...(c.bindHost ? { bindHost: c.bindHost } : {}),
    apiPort: c.apiPort,
    wsPort: c.wsPort,
    token: c.token,
  };
  writeFileSync(CONFIG_PATH, JSON.stringify(toSave, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

/** The host to bind: explicit bindHost override, else LAN-reachable or localhost-only. */
export function resolveBindHost(c: MobileServerConfig): string {
  if (c.bindHost && c.bindHost.trim()) return c.bindHost.trim();
  return c.exposeLan ? '0.0.0.0' : '127.0.0.1';
}

/** Non-internal IPv4 addresses, for showing the user the URL to enter on the phone. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  const ifaces = networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

/** A fresh random bearer token (64 hex chars / 32 bytes). */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}
