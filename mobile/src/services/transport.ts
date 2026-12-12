/**
 * transport — the single client the whole app uses to reach the desktop backend, via the
 * Phase-0 generic bridge (src/main/ipc-bridge.ts + api-server.ts):
 *   - rpc(channel, args)  → POST /api/rpc   → invoke ANY of the desktop's ~371 IPC channels
 *   - listChannels()      → GET  /api/channels
 *   - health()            → HEAD /api/health
 *   - eventsUrl()         → GET  /api/events (SSE of all push events as {channel,args})
 *   - wsUrl(path)         → ws(s)://host:wsPort  (PTY relay etc.)
 *
 * One place for base URL/scheme/host/port + auth. RN `fetch` covers request/response; the
 * SSE event consumer (react-native-sse) is wired on top of eventsUrl() in the next increment
 * (RN has no native EventSource).
 */
import EventSource from 'react-native-sse';
import { useConnectionStore, type ServerConnection } from '../stores/connectionStore';
import { getToken, hasMtlsIdentity } from './identity';

export interface RpcResult<T = unknown> {
  success: boolean;
  result?: T;
  error?: string;
}

function conn(): ServerConnection {
  return useConnectionStore.getState().connection;
}

export function apiBase(c: ServerConnection = conn()): string {
  return `${c.useSSL ? 'https' : 'http'}://${c.host}:${c.apiPort}`;
}

export function wsBase(c: ServerConnection = conn()): string {
  // Desktop api-server attaches wss:// onto the HTTPS server (apiPort) when TLS is enabled,
  // and runs standalone ws:// on wsPort when plain HTTP is used.
  const port = c.useSSL ? c.apiPort : c.wsPort;
  return `${c.useSSL ? 'wss' : 'ws'}://${c.host}:${port}`;
}

export function resolveAuthToken(c: ServerConnection = conn()): string | undefined {
  return getToken() ?? (c.token && c.token.length > 0 ? c.token : undefined);
}

/** Redacted WebSocket URL (without ?token=) safe for UI labels and terminal banners. */
export function wsDisplayUrl(path = '', c: ServerConnection = conn()): string {
  const normalizedPath = path ? (path.startsWith('/') ? path : `/${path}`) : '';
  return `${wsBase(c)}${normalizedPath}`;
}

/**
 * Full WebSocket URL including `?token=` when a bearer token is configured
 * (browser/WebView WebSocket constructors cannot set custom Authorization headers).
 */
export function wsUrl(path = '', c: ServerConnection = conn()): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = `${wsBase(c)}${normalizedPath}`;
  const token = resolveAuthToken(c);
  if (!token) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(token)}`;
}

export function eventsUrl(c: ServerConnection = conn()): string {
  return `${apiBase(c)}/api/events`;
}

/**
 * Auth header for a backend request. Prefers the darkwarden-minted token from the secure
 * keystore (identity), falling back to a dev token typed into Settings. When a full mTLS
 * client identity is present the channel-bound identity comes from the presented client
 * certificate (carried by the native mTLS layer) — the token is then belt-and-suspenders.
 */
function authHeaders(c: ServerConnection = conn()): Record<string, string> {
  const token = resolveAuthToken(c);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** True when the device holds an mTLS client identity (cert in the secure keystore). */
export function usingMtls(): boolean {
  return hasMtlsIdentity();
}

/**
 * Fetch a backend path with the configured base URL + auth applied. Used by panels that
 * still target the api-server's hand-written REST routes (/api/git, /api/processes,
 * /api/orchestrator/*); Phase B migrates these onto rpc() for full channel parity.
 */
export async function apiFetch(path: string, init?: RequestInit, signal?: AbortSignal): Promise<Response> {
  const c = conn();
  const headers = { ...(init?.headers as Record<string, string> | undefined), ...authHeaders(c) };
  return fetch(`${apiBase(c)}${path.startsWith('/') ? path : `/${path}`}`, {
    ...init,
    headers,
    signal: signal ?? init?.signal,
  });
}

/** Invoke any desktop IPC channel by name through the generic bridge. */
export async function rpc<T = unknown>(
  channel: string,
  args: unknown[] = [],
  signal?: AbortSignal,
): Promise<RpcResult<T>> {
  const c = conn();
  try {
    const res = await fetch(`${apiBase(c)}/api/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(c) },
      body: JSON.stringify({ channel, args }),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as RpcResult<T>;
    if (!res.ok) {
      return { success: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return body;
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface SendResult {
  success: boolean;
  delivered?: boolean;
  error?: string;
}

/**
 * Dispatch a fire-and-forget ipcMain.on channel (such as orchestrator:approval_response)
 * through POST /api/send.
 */
export async function send(
  channel: string,
  args: unknown[] = [],
  signal?: AbortSignal,
): Promise<SendResult> {
  const c = conn();
  try {
    const res = await fetch(`${apiBase(c)}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(c) },
      body: JSON.stringify({ channel, args }),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as SendResult;
    if (!res.ok) {
      return { success: false, error: body.error ?? `HTTP ${res.status}` };
    }
    return body;
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The list of channels the connected backend exposes (for capability discovery). */
export async function listChannels(signal?: AbortSignal): Promise<string[]> {
  const c = conn();
  try {
    const res = await fetch(`${apiBase(c)}/api/channels`, { headers: authHeaders(c), signal });
    const body = (await res.json().catch(() => ({}))) as { channels?: string[] };
    return Array.isArray(body.channels) ? body.channels : [];
  } catch {
    return [];
  }
}

export interface BridgeEvent {
  channel: string;
  args: unknown[];
}

/**
 * Subscribe to the backend's /api/events SSE stream — every desktop push event, delivered as
 * { channel, args } (e.g. orchestrator:stream, orchestrator:chat-once:event, *:progress).
 * Returns an unsubscribe. RN has no native EventSource; react-native-sse provides it.
 */
export function subscribeEvents(onEvent: (e: BridgeEvent) => void): () => void {
  const c = conn();
  const es = new EventSource(`${apiBase(c)}/api/events`, {
    headers: authHeaders(c),
    pollingInterval: 5000, // D2: auto-reconnect a dropped stream (e.g. after backgrounding) every 5s
  });
  const handler = (event: { type: string; data?: string | null }) => {
    if (event.type !== 'message' || !event.data) return;
    try {
      const parsed = JSON.parse(event.data) as { channel?: string; args?: unknown[] };
      if (parsed.channel) onEvent({ channel: parsed.channel, args: Array.isArray(parsed.args) ? parsed.args : [] });
    } catch {
      // ignore connect/keepalive frames that aren't channel envelopes
    }
  };
  es.addEventListener('message', handler);
  return () => {
    es.removeAllEventListeners();
    es.close();
  };
}

/** Reachability check (HEAD /api/health). */
export async function health(signal?: AbortSignal): Promise<boolean> {
  const c = conn();
  try {
    const res = await fetch(`${apiBase(c)}/api/health`, { method: 'HEAD', headers: authHeaders(c), signal });
    return res.ok;
  } catch {
    return false;
  }
}
