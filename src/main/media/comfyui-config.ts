/**
 * comfyui-config.ts — Persistent configuration, strict SSRF/URL validation, and
 * Colab connect-string parser for Vibe's ComfyUI Media Studio.
 *
 * Security guarantees:
 *  - Blocks cloud metadata hosts (169.254.169.254, 169.254.170.2, 100.100.100.200,
 *    metadata.google.internal, metadata.goog, fd00:ec2::254) and non-HTTP schemes.
 *  - Permits plaintext `http://` ONLY for loopback, Tailscale (100.64.0.0/10 / *.ts.net),
 *    or RFC1918 LAN addresses when `allowLanHttp` is enabled; requires `https://` for
 *    all public hosts.
 *  - Registers stored API keys with `secret-redactor` so they never leak into logs
 *    or tool outputs, and never returns raw secrets over untrusted UI getters.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addRuntimeSecretValues } from '../orchestrator/secret-redactor';

export const COMFYUI_COLAB_NOTEBOOK_URL =
  'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb';

export type ComfyAuthScheme = 'none' | 'bearer' | 'basic';

export interface ComfyUIConfig {
  baseUrl: string;
  apiKey?: string;
  authScheme: ComfyAuthScheme;
  /** Relative path inside the active workspace where generated/edited media is saved. */
  outputDir: string;
  /** Optional local ComfyUI install directory containing `main.py` for Start/Stop launcher. */
  localComfyDir?: string;
  /** Optional Python executable path for local ComfyUI (defaults to venv/bin/python or python3). */
  localPythonPath?: string;
  /** Free ComfyUI VRAM after local generation jobs finish so local LLM inference reclaims GPU memory. */
  autoFreeVram: boolean;
  /** Automatically launch local ComfyUI on demand when generating (keeps VRAM free while idle). */
  autoStartLocal?: boolean;
  /** Allow plaintext http:// on RFC1918 LAN hosts (10.x, 172.16-31.x, 192.168.x). */
  allowLanHttp: boolean;
}

export interface PublicComfyUIConfig extends Omit<ComfyUIConfig, 'apiKey'> {
  hasApiKey: boolean;
}

export const DEFAULT_COMFYUI_CONFIG: ComfyUIConfig = {
  baseUrl: 'http://127.0.0.1:8188',
  authScheme: 'none',
  outputDir: '.vibe/media',
  autoFreeVram: true,
  autoStartLocal: true,
  allowLanHttp: false,
};

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);

const MIN_COLAB_KEY_LEN = 16;

function isValidIpv4Loopback(h: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || isValidIpv4Loopback(h);
}

export function isTailscaleHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.endsWith('.ts.net') && !h.startsWith('.') && /^[a-z0-9.-]+$/.test(h)) return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const b = Number(m[1]);
    const c = Number(m[2]);
    const d = Number(m[3]);
    if (b >= 64 && b <= 127 && c <= 255 && d <= 255) {
      if (h === '100.100.100.200') return false; // Alibaba Cloud metadata IP
      return true;
    }
  }
  return false;
}

export function isRfc1918Host(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const m10 = /^10\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m10 && Number(m10[1]) <= 255 && Number(m10[2]) <= 255 && Number(m10[3]) <= 255) return true;
  const m192 = /^192\.168\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m192 && Number(m192[1]) <= 255 && Number(m192[2]) <= 255) return true;
  const m172 = /^172\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31 && Number(m172[2]) <= 255 && Number(m172[3]) <= 255) return true;
  }
  return false;
}

export function isLoopbackComfyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * ComfyUI API keys may only be sent over encrypted HTTPS/WSS or strict loopback
 * (never over plaintext LAN HTTP or unencrypted non-loopback links).
 */
export function canSendComfyKeyOverUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return true;
    if (parsed.protocol === 'http:' || parsed.protocol === 'ws:') {
      return isLoopbackHost(parsed.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

export function validateComfyEndpointUrl(
  rawUrl: string,
  opts: { allowLanHttp?: boolean; hasApiKey?: boolean } = {},
): { ok: true; url: string } | { ok: false; error: string } {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: 'ComfyUI server URL is required' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Invalid ComfyUI server URL' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Do not embed credentials directly in the ComfyUI URL; use the API Key field instead' };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'ComfyUI server URL must not contain query or fragment components' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
    return { ok: false, error: 'Blocked metadata or invalid host in ComfyUI URL' };
  }

  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  }

  if (parsed.protocol === 'http:') {
    if (opts.hasApiKey && !isLoopbackHost(host)) {
      return {
        ok: false,
        error: 'ComfyUI API keys cannot be sent over unencrypted non-loopback http:// — use https:// or remove the API key',
      };
    }
    if (isLoopbackHost(host) || isTailscaleHost(host)) {
      return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
    }
    if (opts.allowLanHttp && isRfc1918Host(host)) {
      return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
    }
    return {
      ok: false,
      error: 'Remote ComfyUI server URL must use https:// (http:// is restricted to loopback, Tailscale, or enabled LAN hosts)',
    };
  }

  return { ok: false, error: 'ComfyUI URL must use http:// or https://' };
}

export interface ParsedComfyColabConnect {
  url: string;
  apiKey: string;
  preset?: string;
}

export function parseComfyColabConnectString(
  raw: string,
): { ok: true; config: ParsedComfyColabConnect } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Paste the vibe-colab://connect?... string from the ComfyUI Colab notebook' };
  }

  const trimmed = raw.trim();
  let serverUrl = '';
  let apiKey = '';
  let preset: string | undefined;

  if (trimmed.startsWith('vibe-colab://')) {
    let parsedUri: URL;
    try {
      parsedUri = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Malformed vibe-colab:// URI' };
    }
    serverUrl = parsedUri.searchParams.get('url') ?? '';
    apiKey = parsedUri.searchParams.get('key') ?? parsedUri.searchParams.get('apiKey') ?? '';
    preset = parsedUri.searchParams.get('preset') ?? parsedUri.searchParams.get('model') ?? undefined;
  } else if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      serverUrl = typeof obj.url === 'string' ? obj.url : '';
      apiKey = typeof obj.apiKey === 'string' ? obj.apiKey : (typeof obj.key === 'string' ? obj.key : '');
      preset = typeof obj.preset === 'string' ? obj.preset : (typeof obj.model === 'string' ? obj.model : undefined);
    } catch {
      return { ok: false, error: 'Malformed JSON connect payload' };
    }
  } else {
    return { ok: false, error: 'Expected a vibe-colab://connect?... string from the ComfyUI Colab notebook' };
  }

  const urlCheck = validateComfyEndpointUrl(serverUrl, { allowLanHttp: false, hasApiKey: true });
  if (!urlCheck.ok) return urlCheck;

  const cleanKey = apiKey.trim();
  if (cleanKey.length < MIN_COLAB_KEY_LEN || /\s/.test(cleanKey)) {
    return {
      ok: false,
      error: `Colab ComfyUI requires an API key of at least ${MIN_COLAB_KEY_LEN} non-whitespace characters`,
    };
  }

  return {
    ok: true,
    config: {
      url: urlCheck.url,
      apiKey: cleanKey,
      ...(preset && preset.trim() ? { preset: preset.trim().slice(0, 120) } : {}),
    },
  };
}

export function sanitizeRelativeOutputDir(rawDir: string | undefined): string {
  const fallback = DEFAULT_COMFYUI_CONFIG.outputDir;
  if (!rawDir || typeof rawDir !== 'string') return fallback;
  const cleaned = rawDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return fallback;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.' || p.includes('\0'))) {
    return fallback;
  }
  return parts.join('/');
}

function getConfigPath(): string {
  return path.join(os.homedir(), '.vibe', 'media-config.json');
}

/**
 * Probe standard local installation paths (`~/.local/share/vibe/ComfyUI`,
 * `~/ComfyUI`, `/opt/ComfyUI`) for an existing ComfyUI installation (`main.py`).
 */
export function detectLocalComfyInstall(
  extraCandidates: string[] = [],
): { localComfyDir: string; localPythonPath?: string } | null {
  const home = os.homedir();
  const candidates = [
    ...extraCandidates,
    path.join(home, '.local', 'share', 'vibe', 'ComfyUI'),
    path.join(home, 'ComfyUI'),
    '/opt/ComfyUI',
  ];
  for (const dir of candidates) {
    try {
      const mainPy = path.join(dir, 'main.py');
      if (fs.existsSync(mainPy) && fs.statSync(mainPy).isFile()) {
        const pyCandidates = [
          path.join(dir, 'venv', 'bin', 'python'),
          path.join(dir, '.venv', 'bin', 'python'),
          path.join(dir, 'venv', 'Scripts', 'python.exe'),
        ];
        const pyBin = pyCandidates.find((c) => {
          try {
            return fs.existsSync(c) && fs.statSync(c).isFile();
          } catch {
            return false;
          }
        });
        return { localComfyDir: dir, ...(pyBin ? { localPythonPath: pyBin } : {}) };
      }
    } catch {
      // ignore stat errors
    }
  }
  return null;
}

let cachedConfig: ComfyUIConfig | null = null;
let localComfyDirExplicitlyCleared = false;

export function loadComfyUIConfig(): ComfyUIConfig {
  if (cachedConfig) return { ...cachedConfig };
  const filePath = getConfigPath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ComfyUIConfig>;
      const allowLanHttp = typeof raw.allowLanHttp === 'boolean' ? raw.allowLanHttp : DEFAULT_COMFYUI_CONFIG.allowLanHttp;
      const urlCheck = validateComfyEndpointUrl(raw.baseUrl ?? DEFAULT_COMFYUI_CONFIG.baseUrl, { allowLanHttp });
      const explicitlyClearedDir = typeof raw.localComfyDir === 'string' && raw.localComfyDir.trim() === '';
      let localComfyDir = typeof raw.localComfyDir === 'string' && raw.localComfyDir.trim() ? raw.localComfyDir.trim() : undefined;
      let localPythonPath = typeof raw.localPythonPath === 'string' && raw.localPythonPath.trim() ? raw.localPythonPath.trim() : undefined;
      if (!localComfyDir && !explicitlyClearedDir) {
        const detected = detectLocalComfyInstall();
        if (detected) {
          localComfyDir = detected.localComfyDir;
          if (!localPythonPath && detected.localPythonPath) {
            localPythonPath = detected.localPythonPath;
          }
        }
      }
      const loaded: ComfyUIConfig = {
        baseUrl: urlCheck.ok ? urlCheck.url : DEFAULT_COMFYUI_CONFIG.baseUrl,
        apiKey: typeof raw.apiKey === 'string' && raw.apiKey.trim() ? raw.apiKey.trim() : undefined,
        authScheme: raw.authScheme === 'bearer' || raw.authScheme === 'basic' ? raw.authScheme : (raw.apiKey ? 'bearer' : 'none'),
        outputDir: sanitizeRelativeOutputDir(raw.outputDir),
        ...(localComfyDir ? { localComfyDir } : {}),
        ...(localPythonPath ? { localPythonPath } : {}),
        autoFreeVram: typeof raw.autoFreeVram === 'boolean' ? raw.autoFreeVram : DEFAULT_COMFYUI_CONFIG.autoFreeVram,
        autoStartLocal: typeof raw.autoStartLocal === 'boolean' ? raw.autoStartLocal : DEFAULT_COMFYUI_CONFIG.autoStartLocal,
        allowLanHttp,
      };
      if (loaded.apiKey) {
        addRuntimeSecretValues([loaded.apiKey]);
      }
      localComfyDirExplicitlyCleared = explicitlyClearedDir && !localComfyDir;
      cachedConfig = loaded;
      return { ...loaded };
    }
  } catch {
    // Fall back to defaults on corrupt config file
  }
  const detected = detectLocalComfyInstall();
  localComfyDirExplicitlyCleared = false;
  cachedConfig = {
    ...DEFAULT_COMFYUI_CONFIG,
    ...(detected?.localComfyDir ? { localComfyDir: detected.localComfyDir } : {}),
    ...(detected?.localPythonPath ? { localPythonPath: detected.localPythonPath } : {}),
  };
  return { ...cachedConfig };
}

export function getPublicComfyUIConfig(): PublicComfyUIConfig {
  const cfg = loadComfyUIConfig();
  const { apiKey, ...rest } = cfg;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

export function saveComfyUIConfig(
  patch: Partial<ComfyUIConfig> & { clearApiKey?: boolean },
): { ok: true; config: PublicComfyUIConfig } | { ok: false; error: string } {
  const current = loadComfyUIConfig();
  const allowLanHttp = typeof patch.allowLanHttp === 'boolean' ? patch.allowLanHttp : current.allowLanHttp;
  const candidateUrl = patch.baseUrl !== undefined ? patch.baseUrl : current.baseUrl;
  const preliminaryUrlCheck = validateComfyEndpointUrl(candidateUrl, { allowLanHttp });
  if (!preliminaryUrlCheck.ok) {
    return { ok: false, error: preliminaryUrlCheck.error };
  }

  let originChanged = false;
  try {
    originChanged = new URL(preliminaryUrlCheck.url).origin !== new URL(current.baseUrl).origin;
  } catch {
    originChanged = true;
  }

  // Bind stored credentials strictly to their origin: changing baseUrl to a different
  // origin without supplying a new key clears the previous origin's key instead of
  // forwarding it to the replacement server.
  let nextApiKey = originChanged ? undefined : current.apiKey;
  if (patch.clearApiKey) {
    nextApiKey = undefined;
  } else if (typeof patch.apiKey === 'string') {
    const trimmed = patch.apiKey.trim();
    nextApiKey = trimmed || undefined;
  }

  const urlCheck = validateComfyEndpointUrl(candidateUrl, {
    allowLanHttp,
    hasApiKey: Boolean(nextApiKey),
  });
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }

  let nextScheme: ComfyAuthScheme = patch.authScheme ?? current.authScheme;
  if (!nextApiKey) {
    nextScheme = 'none';
  } else if (nextScheme === 'none') {
    nextScheme = 'bearer';
  }

  const nextLocalDir =
    patch.localComfyDir !== undefined
      ? patch.localComfyDir.trim()
      : (current.localComfyDir ?? '');
  const nextExplicitlyCleared =
    patch.localComfyDir !== undefined
      ? nextLocalDir === ''
      : (localComfyDirExplicitlyCleared && !nextLocalDir);
  const nextPythonPath =
    patch.localPythonPath !== undefined
      ? patch.localPythonPath.trim()
      : (current.localPythonPath ?? '');

  const next: ComfyUIConfig = {
    baseUrl: urlCheck.url,
    ...(nextApiKey ? { apiKey: nextApiKey } : {}),
    authScheme: nextScheme,
    outputDir: patch.outputDir !== undefined ? sanitizeRelativeOutputDir(patch.outputDir) : current.outputDir,
    ...(nextLocalDir ? { localComfyDir: nextLocalDir } : {}),
    ...(nextPythonPath ? { localPythonPath: nextPythonPath } : {}),
    autoFreeVram: typeof patch.autoFreeVram === 'boolean' ? patch.autoFreeVram : current.autoFreeVram,
    autoStartLocal: typeof patch.autoStartLocal === 'boolean' ? patch.autoStartLocal : current.autoStartLocal,
    allowLanHttp,
  };

  // Persist explicit empty string whenever localComfyDir has been deliberately cleared,
  // including across subsequent partial patches that omit `localComfyDir`, until a
  // nonblank directory is explicitly supplied.
  const diskRecord: Record<string, unknown> = {
    ...next,
    ...(nextExplicitlyCleared ? { localComfyDir: '' } : {}),
  };

  const filePath = getConfigPath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(diskRecord, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    return { ok: false, error: `Failed to save media config: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (next.apiKey) {
    addRuntimeSecretValues([next.apiKey]);
  }
  localComfyDirExplicitlyCleared = nextExplicitlyCleared;
  cachedConfig = next;
  return { ok: true, config: getPublicComfyUIConfig() };
}

export function resetComfyUIConfigCacheForTests(): void {
  cachedConfig = null;
  localComfyDirExplicitlyCleared = false;
}

export function buildComfyAuthHeaders(cfg: ComfyUIConfig): Record<string, string> {
  if (!cfg.apiKey) return {};
  if (!canSendComfyKeyOverUrl(cfg.baseUrl)) {
    throw new Error('Refused to transmit ComfyUI API key over unencrypted non-loopback transport');
  }
  if (cfg.authScheme === 'basic') {
    const encoded = Buffer.from(cfg.apiKey, 'utf8').toString('base64');
    return { Authorization: `Basic ${encoded}` };
  }
  return { Authorization: `Bearer ${cfg.apiKey}` };
}
