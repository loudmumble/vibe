/**
 * colabConnect.ts — Strict parser and security validator for `vibe-colab://connect?...`
 * strings emitted by `colab/vibe-llm-server.ipynb`.
 *
 * Security guarantees:
 *  - Only accepts `https:` endpoints, OR `http:` strictly for loopback / private Tailscale
 *    (`100.64.0.0/10` or `*.ts.net`) hosts.
 *  - Rejects cloud metadata hosts (`169.254.169.254`, `metadata.google.internal`, etc.)
 *    and non-HTTP schemes (`javascript:`, `file:`, `data:`).
 *  - Requires a non-empty bearer API key (>= 16 chars) so unauthenticated public tunnels
 *    cannot be wired accidentally.
 */

export const COLAB_NOTEBOOK_URL =
  'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-llm-server.ipynb';

export interface ParsedColabConnect {
  url: string;
  apiKey: string;
  contextSize: number;
  model?: string;
}

const MIN_API_KEY_LEN = 16;
const MIN_CTX_SIZE = 4096;
const MAX_CTX_SIZE = 1_048_576;
const DEFAULT_CTX_SIZE = 65536;

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
]);

function isValidIpv4Loopback(h: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

function isPrivateTailscaleOrLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || isValidIpv4Loopback(h)) return true;
  if (h.endsWith('.ts.net') && !h.startsWith('.') && /^[a-z0-9.-]+$/.test(h)) return true;
  // Carrier-grade NAT range 100.64.0.0/10 used by Tailscale
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const second = Number(m[1]);
    const third = Number(m[2]);
    const fourth = Number(m[3]);
    if (second >= 64 && second <= 127 && third <= 255 && fourth <= 255) {
      // Exclude Alibaba metadata 100.100.100.200
      if (h === '100.100.100.200') return false;
      return true;
    }
  }
  return false;
}

function validateServerUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Invalid server URL in Colab connect string' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Server URL must not contain embedded username or password credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'Server URL must not include query or fragment components' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
    return { ok: false, error: 'Blocked metadata or invalid host in Colab connect string' };
  }

  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  }
  if (parsed.protocol === 'http:' && isPrivateTailscaleOrLoopback(host)) {
    return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
  }

  return {
    ok: false,
    error: 'Colab server URL must use https:// (or http:// only for Tailscale/loopback hosts)',
  };
}

export function parseColabConnectString(
  raw: string,
): { ok: true; config: ParsedColabConnect } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Paste the vibe-colab://connect?... string from Colab Cell 3' };
  }

  const trimmed = raw.trim();
  let serverUrl = '';
  let apiKey = '';
  let ctxRaw: number | string | undefined;
  let model: string | undefined;

  if (trimmed.startsWith('vibe-colab://')) {
    let parsedUri: URL;
    try {
      parsedUri = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Malformed vibe-colab:// URI' };
    }
    serverUrl = parsedUri.searchParams.get('url') ?? '';
    apiKey = parsedUri.searchParams.get('key') ?? parsedUri.searchParams.get('apiKey') ?? '';
    ctxRaw = parsedUri.searchParams.get('ctx') ?? undefined;
    model = parsedUri.searchParams.get('model') ?? undefined;
  } else if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      serverUrl = typeof obj.url === 'string' ? obj.url : '';
      apiKey = typeof obj.apiKey === 'string' ? obj.apiKey : (typeof obj.key === 'string' ? obj.key : '');
      ctxRaw = typeof obj.contextSize === 'number' || typeof obj.contextSize === 'string'
        ? obj.contextSize
        : (typeof obj.ctx === 'number' || typeof obj.ctx === 'string' ? obj.ctx : undefined);
      model = typeof obj.model === 'string' ? obj.model : undefined;
    } catch {
      return { ok: false, error: 'Malformed JSON connect payload' };
    }
  } else {
    return { ok: false, error: 'Expected a vibe-colab://connect?... string from the Colab notebook' };
  }

  const urlCheck = validateServerUrl(serverUrl);
  if (!urlCheck.ok) return urlCheck;

  const cleanKey = apiKey.trim();
  if (cleanKey.length < MIN_API_KEY_LEN || /\s/.test(cleanKey)) {
    return {
      ok: false,
      error: `Colab server requires an API key of at least ${MIN_API_KEY_LEN} non-whitespace characters`,
    };
  }

  const parsedCtx = ctxRaw !== undefined ? Number.parseInt(String(ctxRaw), 10) : DEFAULT_CTX_SIZE;
  const contextSize = Number.isFinite(parsedCtx)
    ? Math.max(MIN_CTX_SIZE, Math.min(MAX_CTX_SIZE, parsedCtx))
    : DEFAULT_CTX_SIZE;

  return {
    ok: true,
    config: {
      url: urlCheck.url,
      apiKey: cleanKey,
      contextSize,
      ...(model && model.trim() ? { model: model.trim().slice(0, 200) } : {}),
    },
  };
}
