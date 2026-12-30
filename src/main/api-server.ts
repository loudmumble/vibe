/**
 * api-server.ts — HTTP REST API + WebSocket terminal relay for Vibe Mobile.
 *
 * Exposes the same capabilities as Electron IPC over HTTP/WS so the mobile
 * companion app can connect to a running desktop Vibe instance over the LAN.
 *
 * Configured entirely in-app via Settings → Mobile (enable, expose-on-LAN,
 * token, ports) — see mobile-server-config.ts. VIBE_* env vars are optional overrides.
 */

import * as http from 'http';
import * as https from 'https';
import type * as tls from 'tls';
import * as fs from 'fs';
import * as os from 'os';
import * as net from 'net';
import { isAbsolute as isAbsolutePath, resolve as resolvePath, sep as pathSep } from 'path';
import { timingSafeEqual, randomBytes } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import * as pty from 'node-pty';
import log from 'electron-log';
import type { OrchestratorStreamEvent } from './orchestrator/types';
import { dispatchInvoke, dispatchSend, hasChannel, hasSendChannel, listChannels, onClientEmit } from './ipc-bridge';
import { resolveOllamaUrl } from './ollama-client';
import { realpathOfTarget } from './orchestrator/tools/path-jail';
import { workspaceManager } from './workspace-manager';
import {
  remoteAuthManager,
  RemoteAuthManager,
  isChannelAllowedForScope,
  type RemoteSessionScope,
  type RemoteClientType,
} from './remote/remote-auth';

// ─── Configuration ──────────────────────────────────────────────────────────

// Runtime config — defaults here, overridden by startApiServer(config) from the
// saved in-app Remote Access settings. VIBE_* env vars are optional advanced overrides.
export interface ApiServerRuntimeConfig {
  host: string;
  apiPort: number;
  wsPort: number;
  token: string;
}
const cfg: ApiServerRuntimeConfig = {
  host: process.env.VIBE_API_HOST || '127.0.0.1',
  apiPort: parseInt(process.env.VIBE_API_PORT || '3101', 10),
  wsPort: parseInt(process.env.VIBE_WS_PORT || '3100', 10),
  token: process.env.VIBE_API_TOKEN || '',
};
let serverRunning = false;

/** Active RemoteAuthManager (swappable in tests for isolated temp storage). */
let activeRemoteAuth: RemoteAuthManager = remoteAuthManager;
export function setRemoteAuthManager(mgr: RemoteAuthManager): void {
  activeRemoteAuth = mgr;
}

// ─── Shared State ───────────────────────────────────────────────────────────

/** PTY sessions keyed by connection (one per WebSocket client) */
const wsPtyMap = new Map<WebSocket, pty.IPty>();

/** Authenticated /ws/rpc clients with their session scope & optional sessionId */
interface RpcWsClientMeta {
  scope: RemoteSessionScope;
  sessionId: string | null;
}
const rpcWsClients = new Map<WebSocket, RpcWsClientMeta>();
let rpcWsServer: WebSocketServer | null = null;

/** Bounded ring buffer of recent IPC push events for /ws/rpc reconnect replay. */
const EVENT_RING_CAPACITY = 200;
interface BufferedPushEvent {
  seq: number;
  channel: string;
  args: unknown[];
}
let eventSeq = 0;
const eventRing: BufferedPushEvent[] = [];

/** Per-IP sliding window rate limiter for POST /api/remote/pair (10 attempts / 60s). */
const PAIR_RATE_WINDOW_MS = 60_000;
const PAIR_RATE_MAX_ATTEMPTS = 10;
const pairAttemptsByIp = new Map<string, number[]>();

/** SSE clients subscribed to orchestrator stream events */
const sseClients = new Set<http.ServerResponse>();
/** Generic event subscribers (all push channels) for the /api/events SSE stream. */
const eventClients = new Set<http.ServerResponse>();
let eventBusWired = false;
let eventBusUnsubscribe: (() => void) | null = null;

/** Reference to the orchestrator IPC module's run function, set via wireOrchestrator() */
let orchestratorRunFn: ((agentId: string, prompt: string, sessionId?: string) => Promise<{ sessionId?: string; error?: string }>) | null = null;

/** Reference to orchestrator state getter */
let orchestratorStateFn: (() => Promise<Record<string, unknown> | null>) | null = null;

/** Reference to orchestrator isRunning check */
let orchestratorIsRunningFn: (() => boolean) | null = null;

/** Whether the HTTP server is running with mutual TLS. */
let tlsEnabled = false;

// ── Optional module seams ────────────────────────────────────────────────────
// Let internal/optional modules (e.g. an internal adapter excluded from
// public builds) inject TLS material and extra HTTP routes WITHOUT api-server
// importing them. When no provider/extensions are registered, behavior is the
// plain public one (env-based TLS or plain HTTP, built-in routes only).

export interface ServerTLSMaterial {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface RouteHandlerCtx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  pathname: string;
  method: string;
  /** Channel-bound identity (verified mTLS peer) or null. */
  caller: string | null;
}

/** Returns true if the extension handled the request (response already sent). */
export type RouteExtension = (ctx: RouteHandlerCtx) => boolean | Promise<boolean>;

/** TLS material provider (e.g. a rotating in-memory certificate). Returns null → fall back to env TLS. */
let tlsMaterialProvider: (() => ServerTLSMaterial | null) | null = null;
export function setTlsMaterialProvider(fn: (() => ServerTLSMaterial | null) | null): void {
  tlsMaterialProvider = fn;
}

/** Extra HTTP routes contributed by optional modules (checked after built-ins). */
const routeExtensions: RouteExtension[] = [];
export function registerRouteExtension(fn: RouteExtension): void {
  routeExtensions.push(fn);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Channel-bound identity: with mutual TLS, the CA-verified client certificate IS
 * the authentication. Returns the agent identity (spiffe URI-SAN agent segment,
 * else CN) or null when there is no verified peer certificate.
 */
function peerIdentity(req: http.IncomingMessage): string | null {
  const sock = req.socket as tls.TLSSocket;
  if (!sock || typeof sock.getPeerCertificate !== 'function' || !sock.authorized) {
    return null;
  }
  const cert = sock.getPeerCertificate();
  if (!cert || Object.keys(cert).length === 0) return null;
  if (cert.subjectaltname) {
    const m = /URI:spiffe:\/\/[^,]*\/agent\/([^,/\s]+)/.exec(cert.subjectaltname);
    if (m) return m[1];
  }
  const cn = cert.subject?.CN;
  return (Array.isArray(cn) ? cn[0] : cn) || null;
}

/**
 * Resolve the server's TLS material: prefer a registered provider (e.g. an
 * in-memory certificate that rotates on renewal), else explicit VIBE_TLS_CERT/KEY/CA
 * files. Returns null → plain HTTP.
 */
function resolveServerTLS(): ServerTLSMaterial | null {
  const fromProvider = tlsMaterialProvider?.() ?? null;
  if (fromProvider) return fromProvider;
  const c = process.env.VIBE_TLS_CERT;
  const k = process.env.VIBE_TLS_KEY;
  const ca = process.env.VIBE_TLS_CA;
  if (c && k && ca) {
    try {
      return { cert: fs.readFileSync(c), key: fs.readFileSync(k), ca: fs.readFileSync(ca) };
    } catch (err: unknown) {
      log.error('[api-server] Failed to read VIBE_TLS_* files:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
  return null;
}

const resReqMap = new WeakMap<http.ServerResponse, http.IncomingMessage>();

function corsHeaders(req?: http.IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin : '';
  if (origin && splitEnvList(process.env.VIBE_API_ALLOWED_ORIGINS).includes(origin.toLowerCase())) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

// ─── Tokenless-request gate ─────────────────────────────────────────────────
//
// With no token configured, "it came from localhost" is not proof the user sent
// it: any web page open in a browser on this machine can reach 127.0.0.1, and a
// WebSocket is not subject to CORS at all. Until a token is set, only accept
// requests that could not have been issued by a foreign web page:
//   - Host must name this machine directly (an IP literal, localhost, or the
//     machine's own hostname) — a DNS-rebinding page arrives with its own domain;
//   - Origin, when a browser sends one, must be this server itself, a loopback
//     page, or an origin listed in VIBE_API_ALLOWED_ORIGINS.
// Native clients (the mobile app, curl) send no foreign Origin and are unaffected.
// Once a token is configured the token is the proof and this gate is skipped.

function splitEnvList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((v) => v.trim().toLowerCase()).filter((v) => v.length > 0);
}

function hostnameFromHostHeader(hostHeader: string): string | null {
  try {
    return new URL('http://' + hostHeader).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch (hostErr: unknown) {
    log.debug('[api-server] Unparseable Host header:', hostErr instanceof Error ? hostErr.message : String(hostErr));
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '::1' || /^127\./.test(hostname);
}

function isOwnHostname(hostname: string): boolean {
  if (net.isIP(hostname) !== 0 || isLoopbackHostname(hostname)) return true;
  const own = os.hostname().toLowerCase();
  if (own && (hostname === own || hostname === own + '.local')) return true;
  return splitEnvList(process.env.VIBE_API_ALLOWED_HOSTS).includes(hostname);
}

/** Returns null when the request is acceptable without a token, else the reason it is not. */
export function tokenlessRejection(headers: http.IncomingHttpHeaders): string | null {
  const hostHeader = typeof headers.host === 'string' ? headers.host : '';
  if (hostHeader) {
    const hostname = hostnameFromHostHeader(hostHeader);
    if (!hostname || !isOwnHostname(hostname)) {
      return 'Host "' + hostHeader + '" is not this machine';
    }
  }

  const origin = typeof headers.origin === 'string' ? headers.origin : '';
  if (!origin) return null;
  if (splitEnvList(process.env.VIBE_API_ALLOWED_ORIGINS).includes(origin.toLowerCase())) return null;

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch (originErr: unknown) {
    // Includes the literal "null" origin sent by sandboxed and file-less pages.
    log.debug('[api-server] Unparseable Origin header:', originErr instanceof Error ? originErr.message : String(originErr));
    return 'Origin "' + origin + '" is not allowed';
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 'Origin "' + origin + '" is not allowed';
  if (isLoopbackHostname(originUrl.hostname.toLowerCase().replace(/^\[|\]$/g, ''))) return null;
  if (hostHeader && originUrl.host.toLowerCase() === hostHeader.toLowerCase()) return null;
  return 'Origin "' + origin + '" is not allowed';
}

function safeTokenCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch (_e: unknown) {
    void _e;
    return false;
  }
}

export function jsonResponse(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...corsHeaders(resReqMap.get(res)), 'Content-Type': 'application/json' });
  res.end(payload);
}

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy(new Error('Request body too large'));
        reject(new Error('Request body exceeds 5 MB limit'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

export async function parseJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

// ─── Git Handler ────────────────────────────────────────────────────────────

/** Split a command string into argv respecting single/double quotes without shell eval. */
function tokenizeCommandArgs(input: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        cur += input[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = '';
        hasToken = false;
      }
    } else if (ch === '\\' && i + 1 < input.length) {
      cur += input[++i];
      hasToken = true;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

async function handleGit(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await parseJsonBody(req);
  const command = String(body.command || '');
  const rawCwd = String(body.cwd || os.homedir());
  // Security: restrict cwd to the user's home directory tree (resolve symlinks)
  const home = fs.existsSync(os.homedir()) ? fs.realpathSync(os.homedir()) : resolvePath(os.homedir());
  const resolved = resolvePath(rawCwd);
  const cwd = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  if (cwd !== home && !cwd.startsWith(home + pathSep)) {
    jsonResponse(res, 403, { success: false, error: 'cwd must be within the home directory' });
    return;
  }

  if (!command) {
    jsonResponse(res, 400, { success: false, error: 'Missing command' });
    return;
  }

  // Security: allowlist subcommand (first token) and deny dangerous flags
  const args = tokenizeCommandArgs(command.trim());
  const subcommand = args[0];
  const ALLOWED_SUBCOMMANDS = new Set([
    'status', 'diff', 'log', 'add', 'commit', 'branch', 'stash',
    'remote', 'fetch', 'pull', 'push', 'rev-parse', 'show', 'reset',
  ]);
  const DENIED_FLAGS = new Set([
    '--force', '-f', '--hard', '--no-verify', '--delete', '-D',
    '--upload-pack', '--receive-pack', '--output', '-c',
  ]);

  if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
    jsonResponse(res, 403, { success: false, error: `Git subcommand not allowed: ${subcommand}` });
    return;
  }

  if (subcommand === 'remote' && args.includes('set-url')) {
    jsonResponse(res, 403, { success: false, error: 'Git remote set-url is not allowed' });
    return;
  }

  const isDeniedFlag = (a: string): boolean => (
    DENIED_FLAGS.has(a) ||
    a.startsWith('--upload-pack=') ||
    a.startsWith('--receive-pack=') ||
    a.startsWith('--output=') ||
    /^-c.+/.test(a)
  );
  const deniedFound = args.filter(isDeniedFlag);
  if (deniedFound.length > 0) {
    jsonResponse(res, 403, { success: false, error: 'Dangerous flag denied: ' + deniedFound.join(', ') });
    return;
  }

  const { execFile } = await import('child_process');

  await new Promise<void>((resolve) => {
    execFile('git', args, { cwd, timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        jsonResponse(res, 200, { success: false, output: '', error: stderr || err.message });
      } else {
        jsonResponse(res, 200, { success: true, output: stdout, error: stderr || undefined });
      }
      resolve();
    });
  });
}

// ─── Process Manager Handler ────────────────────────────────────────────────

async function handleProcesses(action: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const { execFile } = await import('child_process');

  if (action === 'list') {
    await new Promise<void>((resolve) => {
      execFile('ps', ['aux', '--sort=-pcpu'], { timeout: 10000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err) {
          jsonResponse(res, 200, { success: false, error: err.message });
          resolve();
          return;
        }
        const lines = stdout.trim().split('\n').slice(1); // skip header
        const data = lines.slice(0, 100).map(line => {
          const parts = line.trim().split(/\s+/);
          return {
            user: parts[0],
            pid: parseInt(parts[1], 10),
            cpu: parseFloat(parts[2]),
            mem: parseFloat(parts[3]),
            name: parts[10] || parts[parts.length - 1],
            command: parts.slice(10).join(' '),
          };
        });
        jsonResponse(res, 200, { success: true, data });
        resolve();
      });
    });
  } else if (action === 'kill') {
    const body = await parseJsonBody(req);
    const pid = Number(body.pid);
    if (!pid || pid < 100) {
      jsonResponse(res, 400, { success: false, error: 'Invalid PID' });
      return;
    }
    // Safety: verify the process belongs to the current user before killing
    try {
      const { execFile } = await import('child_process');
      const psOut = await new Promise<string>((resolve, reject) => {
        execFile('ps', ['-o', 'user=', '-p', String(pid)], { timeout: 3000 }, (err, stdout) => {
          if (err) reject(err);
          else resolve(String(stdout ?? '').trim());
        });
      });
      if (psOut !== os.userInfo().username) {
        jsonResponse(res, 403, { success: false, error: 'PID does not belong to current user' });
        return;
      }
    } catch (err: unknown) {
      log.warn('[api-server] PID ownership check failed:', err instanceof Error ? err.message : String(err));
      jsonResponse(res, 404, { success: false, error: 'PID not found or inaccessible' });
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
      jsonResponse(res, 200, { success: true });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      jsonResponse(res, 200, { success: false, error: msg });
    }
  } else {
    jsonResponse(res, 404, { success: false, error: `Unknown action: ${action}` });
  }
}

// ─── Orchestrator Handler ───────────────────────────────────────────────────

async function handleOrchestrator(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!orchestratorRunFn) {
    jsonResponse(res, 503, { success: false, error: 'Orchestrator not initialized' });
    return;
  }

  const body = await parseJsonBody(req);
  const agentId = String(body.agentId || 'sisyphus');
  const prompt = String(body.prompt || '');
  const sessionId = body.sessionId ? String(body.sessionId) : undefined;

  if (!prompt) {
    jsonResponse(res, 400, { success: false, error: 'Missing prompt' });
    return;
  }

  // Pre-check: reject immediately if already running (don't fire-and-forget a no-op)
  if (orchestratorIsRunningFn?.()) {
    jsonResponse(res, 409, { success: false, error: 'Agent loop already running' });
    return;
  }

  // Fire-and-forget: return immediately, let client watch SSE stream.
  // Blocking the HTTP connection for the full agent run would cause client timeouts.
  orchestratorRunFn(agentId, prompt, sessionId).catch((err: unknown) => {
    log.error('[api-server] Orchestrator run error:', err instanceof Error ? err.message : String(err));
  });
  jsonResponse(res, 202, { success: true, message: 'Agent run started. Subscribe to /api/orchestrator/stream for updates.' });
}

// ─── Orchestrator State Handler ─────────────────────────────────────────────

async function handleOrchestratorState(res: http.ServerResponse): Promise<void> {
  if (!orchestratorStateFn) {
    jsonResponse(res, 503, { success: false, error: 'Orchestrator not initialized' });
    return;
  }
  const state = await orchestratorStateFn();
  if (!state) {
    jsonResponse(res, 503, { success: false, error: 'Orchestrator state not yet available' });
    return;
  }
  jsonResponse(res, 200, { success: true, ...state });
}

// ─── SSE Stream Handler ────────────────────────────────────────────────────

function handleSSEStream(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, {
    ...corsHeaders(req),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write('data: {"type":"connected"}\n\n');
  sseClients.add(res);
  res.on('close', () => sseClients.delete(res));
}

// ─── Generic IPC bridge (all 371 invoke channels + all push events) ──────────────

const BLOCKED_RPC_EXACT = new Set([
  'ai:get-provider-key',
  'config:export',
  'config:import',
  'media:start-local',
  'media:stop-local',
  'media:embed-show',
  'media:embed-bounds',
  'media:embed-hide',
  'media:embed-reload',
  'media:embed-status',
  'media:embed-approve-origin',
]);

const RPC_FILE_PATH_CHANNELS = new Set([
  'file:read',
  'file:write',
  'file:rename',
  'file:delete',
  'file:list-dir',
  'file:list-all',
  'file:stat',
  'file:exists',
  'agent:read-file',
  'agent:write-file',
  'orchestrator:pinned-context:add',
  'media:read-asset',
  'media:delete-asset',
  'media:probe',
]);

export function isBlockedRpcChannel(channel: string): boolean {
  return (
    channel.startsWith('library:') ||
    channel.startsWith('publish:') ||
    channel.startsWith('git:publish-') ||
    channel.startsWith('remote:') ||
    channel.startsWith('audit:') ||
    BLOCKED_RPC_EXACT.has(channel)
  );
}

function isWithinDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(pathSep) ? root : root + pathSep);
}

/**
 * Internal shared path validator:
 * - Resolves relative paths against `baseDir` (or process cwd) and expands `~`
 * - Enforces hard-blocked sensitive paths (~/.vibe, ~/.vibe_config.json, ~/.ssh, ~/.gnupg, ~/.aws, /etc/*)
 *   on both resolved and canonical realpath
 * - Optionally enforces home-directory containment (always true for HTTP RPC)
 */
function validatePathPolicy(
  rawPath: unknown,
  opts: { requireWithinHome: boolean; baseDir?: string; contextLabel: string },
): string | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return 'Missing or invalid file path';
  }
  const home = resolvePath(os.homedir());
  const realHome = realpathOfTarget(home);
  let expanded = rawPath.trim();
  if (expanded === '~') {
    expanded = home;
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = resolvePath(home, expanded.slice(2));
  }
  const resolved = opts.baseDir && !isAbsolutePath(expanded)
    ? resolvePath(opts.baseDir, expanded)
    : resolvePath(expanded);
  const real = realpathOfTarget(resolved);

  if (opts.requireWithinHome) {
    const inHome =
      (isWithinDir(resolved, home) || isWithinDir(resolved, realHome)) &&
      (isWithinDir(real, home) || isWithinDir(real, realHome));
    if (!inHome) {
      return 'Path must be within the user home directory';
    }
  }

  const homeEsc = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const realHomeEsc = realHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const homeGroup = realHome !== home ? `(?:${homeEsc}|${realHomeEsc})` : homeEsc;
  const sensitivePatterns: Array<{ pattern: RegExp; label: string }> = [
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.ssh(?:[/\\\\]|$)`), label: '~/.ssh' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.gnupg(?:[/\\\\]|$)`), label: '~/.gnupg' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.aws(?:[/\\\\]|$)`), label: '~/.aws' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe_config\\.json$`), label: '~/.vibe_config.json' },
    { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe(?:[/\\\\]|$)`), label: '~/.vibe' },
    { pattern: /^\/etc\/shadow(?:\/|$)/, label: '/etc/shadow' },
    { pattern: /^\/etc\/gshadow(?:\/|$)/, label: '/etc/gshadow' },
    { pattern: /^\/etc\/passwd(?:\/|$)/, label: '/etc/passwd' },
    { pattern: /^\/etc\/sudoers(?:\/|$)/, label: '/etc/sudoers' },
    { pattern: /^\/etc\/ssh(?:\/|$)/, label: '/etc/ssh' },
  ];

  const candidates = real !== resolved ? [resolved, real] : [resolved];
  for (const candidate of candidates) {
    for (const { pattern, label } of sensitivePatterns) {
      if (pattern.test(candidate)) {
        return `Access to sensitive path ${label} is blocked${opts.contextLabel ? ` ${opts.contextLabel}` : ''}`;
      }
    }
  }
  return null;
}

/**
 * Validate file paths invoked over /api/rpc:
 * - Must stay within the user's home directory (both resolved and realpath)
 * - Must never target hard-blocked sensitive paths (~/.vibe, ~/.vibe_config.json, ~/.ssh, ~/.gnupg, ~/.aws, /etc/*)
 */
export function validateRpcFilePath(rawPath: unknown, baseDir?: string): string | null {
  return validatePathPolicy(rawPath, {
    requireWithinHome: true,
    baseDir,
    contextLabel: 'over HTTP RPC',
  });
}

/**
 * Validate desktop export paths: preserves sensitive-directory and symlink checks
 * without restricting local desktop users to $HOME.
 */
export function validateDesktopExportPath(rawPath: unknown): string | null {
  return validatePathPolicy(rawPath, {
    requireWithinHome: false,
    contextLabel: 'for export',
  });
}

/** GET /api/channels → the list of invokable channel names. */
function handleChannels(res: http.ServerResponse): void {
  jsonResponse(res, 200, { success: true, channels: listChannels().filter((c) => !isBlockedRpcChannel(c)) });
}

const MEDIA_ASSET_CHANNELS = new Set(['media:read-asset', 'media:delete-asset', 'media:probe']);
const MEDIA_WORKSPACE_PAYLOAD_CHANNELS = new Set([
  'media:run-builtin',
  'media:run-custom-workflow',
  'media:extract-frame',
  'media:trim-video',
  'media:concat-videos',
  'media:transform-video',
  'media:edit-image-basic',
]);

function isPrivateWorktreePath(canonicalPath: string): boolean {
  const norm = canonicalPath.replace(/\\/g, '/');
  return /(?:^|\/)\.vibe\/(?:worktrees|autoresearch)(?:\/|$)/.test(norm);
}

/**
 * Enforce active-workspace binding, canonical relative-path resolution, and
 * desktop-only local-launch boundaries for media:* channels over HTTP RPC.
 */
function validateMediaRpcArgs(channel: string, args: unknown[]): string | null {
  if (channel === 'media:save-config') {
    const patch = args[0];
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      const p = patch as Record<string, unknown>;
      if ('localComfyDir' in p || 'localPythonPath' in p) {
        return 'Local ComfyUI launch configuration can only be modified from the desktop app';
      }
    }
    return null;
  }

  const activeRoot = resolvePath(workspaceManager.getCwd());
  const realActiveRoot = realpathOfTarget(activeRoot);

  const checkWorkspaceMatch = (supplied: unknown): string | null => {
    if (supplied === undefined || supplied === null || supplied === '') return null;
    if (typeof supplied !== 'string' || !supplied.trim()) {
      return 'Invalid workspaceRoot';
    }
    const suppliedCanonical = realpathOfTarget(resolvePath(supplied.trim()));
    if (isPrivateWorktreePath(suppliedCanonical)) {
      return 'Remote media operations cannot target a private worktree';
    }
    if (suppliedCanonical !== realActiveRoot) {
      return 'Remote media operations are restricted to the active desktop workspace';
    }
    return validateRpcFilePath(suppliedCanonical);
  };

  if (MEDIA_ASSET_CHANNELS.has(channel)) {
    const rootErr = checkWorkspaceMatch(args[1]);
    if (rootErr) return rootErr;
    const base = typeof args[1] === 'string' && args[1].trim() ? resolvePath(args[1].trim()) : activeRoot;
    return validateRpcFilePath(args[0], base);
  }

  if (channel === 'media:list-gallery') {
    return checkWorkspaceMatch(args[0]);
  }

  if (MEDIA_WORKSPACE_PAYLOAD_CHANNELS.has(channel)) {
    const payload = args[0];
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return 'Invalid media payload';
    }
    const p = payload as Record<string, unknown>;
    const rootErr = checkWorkspaceMatch(p.workspaceRoot);
    if (rootErr) return rootErr;
    if (isPrivateWorktreePath(realActiveRoot)) {
      return 'Remote media operations cannot target a private worktree';
    }

    const checkOptionalPath = (val: unknown): string | null => {
      if (val === undefined || val === null || val === '') return null;
      return validateRpcFilePath(val, activeRoot);
    };

    const directPaths = [p.inputPath, p.outputPath];
    for (const candidate of directPaths) {
      const err = checkOptionalPath(candidate);
      if (err) return err;
    }
    if (Array.isArray(p.inputPaths)) {
      for (const candidate of p.inputPaths) {
        const err = validateRpcFilePath(candidate, activeRoot);
        if (err) return err;
      }
    }
    const imgParams = p.imageParams as Record<string, unknown> | undefined;
    if (imgParams && typeof imgParams === 'object') {
      for (const candidate of [imgParams.sourceImagePath, imgParams.controlNetImagePath]) {
        const err = checkOptionalPath(candidate);
        if (err) return err;
      }
    }
    const vidParams = p.videoParams as Record<string, unknown> | undefined;
    if (vidParams && typeof vidParams === 'object') {
      const err = checkOptionalPath(vidParams.sourceImagePath);
      if (err) return err;
    }
  }

  return null;
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const sock = req.socket as tls.TLSSocket | undefined;
  if (tlsEnabled || Boolean(sock?.encrypted)) return true;
  const fwd = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(fwd) ? fwd[0] : fwd;
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') {
    // Only trust X-Forwarded-Proto from a local reverse proxy (e.g. tailscale serve)
    return isLoopbackRemoteAddress(req.socket?.remoteAddress);
  }
  return false;
}

interface AuthResult {
  ok: true;
  scope: RemoteSessionScope;
  sessionId: string | null;
}

function authenticateToken(
  token: string,
  req: http.IncomingMessage,
): AuthResult | { ok: false; error: string } {
  if (!token) {
    return { ok: false, error: 'Unauthorized — pass a valid Bearer token (or present a client certificate for mTLS)' };
  }
  if (cfg.token && safeTokenCompare(token, cfg.token)) {
    return { ok: true, scope: 'full', sessionId: null };
  }
  const verified = activeRemoteAuth.verifySessionToken(token, { isHttps: isHttpsRequest(req) });
  if (verified.ok) {
    return { ok: true, scope: verified.session.scope, sessionId: verified.session.id };
  }
  if (verified.reason === 'https_required') {
    return { ok: false, error: 'Session was paired over HTTPS and cannot be used over plain HTTP' };
  }
  if (verified.reason === 'revoked') {
    return { ok: false, error: 'Session has been revoked' };
  }
  if (verified.reason === 'expired') {
    return { ok: false, error: 'Session expired due to inactivity — pair again' };
  }
  return { ok: false, error: 'Unauthorized — pass a valid Bearer token (or present a client certificate for mTLS)' };
}

function checkPairRateLimit(remoteIp: string): boolean {
  const now = Date.now();
  const key = remoteIp || 'unknown';
  const prev = pairAttemptsByIp.get(key) ?? [];
  const recent = prev.filter((ts) => now - ts < PAIR_RATE_WINDOW_MS);
  if (recent.length >= PAIR_RATE_MAX_ATTEMPTS) {
    pairAttemptsByIp.set(key, recent);
    return false;
  }
  recent.push(now);
  pairAttemptsByIp.set(key, recent);
  return true;
}

/** Close any live /ws/rpc sockets belonging to a revoked session (or all paired sessions). */
export function disconnectRemoteSession(sessionId?: string): void {
  for (const [ws, meta] of rpcWsClients.entries()) {
    if (!meta.sessionId) continue;
    if (!sessionId || meta.sessionId === sessionId) {
      rpcWsClients.delete(ws);
      try { ws.close(4401, 'Session revoked'); } catch { /* ignore */ }
    }
  }
}

/** Shared validation for both POST /api/rpc and multiplexed /ws/rpc frames. */
function validateRpcInvocation(
  channel: string,
  args: unknown[],
  scope: RemoteSessionScope,
): { status: number; error: string } | null {
  if (!channel) {
    return { status: 400, error: 'Missing "channel"' };
  }
  if (isBlockedRpcChannel(channel)) {
    return { status: 403, error: `Channel "${channel}" is restricted to the desktop app` };
  }
  if (!isChannelAllowedForScope(channel, scope)) {
    return { status: 403, error: `Channel "${channel}" is not permitted for "${scope}" scope` };
  }
  if (channel.startsWith('media:')) {
    const mediaErr = validateMediaRpcArgs(channel, args);
    if (mediaErr) return { status: 403, error: mediaErr };
  }
  if (RPC_FILE_PATH_CHANNELS.has(channel) && !MEDIA_ASSET_CHANNELS.has(channel)) {
    const deniedReason = validateRpcFilePath(args[0]);
    if (deniedReason) return { status: 403, error: deniedReason };
    if (channel === 'file:rename') {
      const deniedDest = validateRpcFilePath(args[1]);
      if (deniedDest) return { status: 403, error: deniedDest };
    }
  }
  if (channel === 'orchestrator:export-training') {
    const outPath = args[1];
    if (outPath !== undefined && outPath !== null && outPath !== '') {
      const deniedDest = validateRpcFilePath(outPath);
      if (deniedDest) return { status: 403, error: deniedDest };
    }
  } else if (channel === 'orchestrator:export-dir-jsonl') {
    const opts = args[0];
    if (opts !== undefined && opts !== null) {
      if (typeof opts !== 'object' || Array.isArray(opts)) {
        return { status: 400, error: 'Invalid export options' };
      }
      const o = opts as Record<string, unknown>;
      if (o.outputPath !== undefined && o.outputPath !== null && o.outputPath !== '') {
        const deniedDest = validateRpcFilePath(o.outputPath);
        if (deniedDest) return { status: 403, error: deniedDest };
      }
      if (o.directories !== undefined) {
        if (!Array.isArray(o.directories)) {
          return { status: 400, error: 'directories must be an array of paths' };
        }
        for (const dir of o.directories) {
          const deniedRoot = validateRpcFilePath(dir);
          if (deniedRoot) return { status: 403, error: deniedRoot };
        }
      }
    }
  } else if (channel === 'orchestrator:pinned-context:add' || channel === 'orchestrator:pinned-context:remove') {
    const deniedPin = validateRpcFilePath(args[0]);
    if (deniedPin) return { status: 403, error: deniedPin };
  }
  return null;
}

/** POST /api/remote/pair { code, deviceName?, clientType? } → exchange one-time pairing code for a scoped session token. */
async function handleRemotePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!checkPairRateLimit(req.socket?.remoteAddress || '')) {
    jsonResponse(res, 429, { success: false, error: 'Too many pairing attempts — try again in a minute' });
    return;
  }
  const body = await parseJsonBody(req);
  const code = typeof body.code === 'string' ? body.code : '';
  const deviceName = typeof body.deviceName === 'string' ? body.deviceName : undefined;
  const clientType = typeof body.clientType === 'string' ? (body.clientType as RemoteClientType) : undefined;
  const result = activeRemoteAuth.redeemPairingCode({
    code,
    deviceName,
    clientType,
    viaHttps: isHttpsRequest(req),
  });
  if (!result.ok) {
    jsonResponse(res, 401, { success: false, error: result.error });
    return;
  }
  jsonResponse(res, 200, {
    success: true,
    environmentId: result.environmentId,
    machineName: result.machineName,
    session: result.session,
    token: result.token,
    apiPort: cfg.apiPort,
    wsPort: cfg.wsPort,
  });
}

/** GET /api/remote/info → authenticated host identity, active session scope & capabilities. */
function handleRemoteInfo(res: http.ServerResponse, scope: RemoteSessionScope, sessionId: string | null): void {
  const identity = activeRemoteAuth.getIdentity();
  jsonResponse(res, 200, {
    success: true,
    environmentId: identity.environmentId,
    machineName: identity.machineName,
    scope,
    sessionId,
    capabilities: ['rpc', 'ws-rpc', 'events', 'pairing'],
  });
}

/** POST /api/rpc { channel, args? } → invoke any captured ipcMain.handle (or ipcMain.on) handler. */
async function handleRpc(req: http.IncomingMessage, res: http.ServerResponse, scope: RemoteSessionScope): Promise<void> {
  const body = await parseJsonBody(req);
  const channel = typeof body.channel === 'string' ? body.channel : '';
  const args = Array.isArray(body.args) ? (body.args as unknown[]) : [];
  const validationErr = validateRpcInvocation(channel, args, scope);
  if (validationErr) {
    jsonResponse(res, validationErr.status, { success: false, error: validationErr.error });
    return;
  }
  try {
    if (!hasChannel(channel) && hasSendChannel(channel)) {
      const delivered = dispatchSend(channel, args);
      jsonResponse(res, 200, { success: true, result: { delivered } });
      return;
    }
    const result = await dispatchInvoke(channel, args);
    jsonResponse(res, 200, { success: true, result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Unknown-channel is a client error; everything else is a handler failure.
    const status = msg.startsWith('No IPC handler registered') ? 404 : 500;
    jsonResponse(res, status, { success: false, error: msg });
  }
}

/** POST /api/send { channel, args? } → dispatch a fire-and-forget ipcMain.on channel (e.g. orchestrator:approval_response). */
async function handleSend(req: http.IncomingMessage, res: http.ServerResponse, scope: RemoteSessionScope): Promise<void> {
  const body = await parseJsonBody(req);
  const channel = typeof body.channel === 'string' ? body.channel : '';
  const args = Array.isArray(body.args) ? (body.args as unknown[]) : [];
  if (!channel) {
    jsonResponse(res, 400, { success: false, error: 'Missing "channel"' });
    return;
  }
  if (isBlockedRpcChannel(channel)) {
    jsonResponse(res, 403, { success: false, error: `Channel "${channel}" is restricted to the desktop app` });
    return;
  }
  if (!isChannelAllowedForScope(channel, scope)) {
    jsonResponse(res, 403, { success: false, error: `Channel "${channel}" is not permitted for "${scope}" scope` });
    return;
  }
  const delivered = dispatchSend(channel, args);
  if (!delivered) {
    jsonResponse(res, 404, { success: false, error: `No IPC send listener registered for channel: ${channel}` });
    return;
  }
  jsonResponse(res, 200, { success: true, delivered: true });
}

/** GET /api/events → SSE stream of ALL push events as { channel, args } envelopes. */
function handleEventStream(req: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, {
    ...corsHeaders(req),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  res.write('data: {"type":"connected"}\n\n');
  eventClients.add(res);
  res.on('close', () => eventClients.delete(res));
}

/** Subscribe the generic event stream & /ws/rpc push bus to IPC emits (once). */
function wireEventBus(): void {
  if (eventBusWired) return;
  eventBusWired = true;
  eventBusUnsubscribe = onClientEmit((channel, args) => {
    const seq = ++eventSeq;
    eventRing.push({ seq, channel, args });
    if (eventRing.length > EVENT_RING_CAPACITY) {
      eventRing.splice(0, eventRing.length - EVENT_RING_CAPACITY);
    }

    if (eventClients.size > 0) {
      const payload = `data: ${JSON.stringify({ seq, channel, args })}\n\n`;
      for (const client of eventClients) {
        try {
          client.write(payload);
        } catch (err: unknown) {
          log.debug('[api-server] event client write failed, removing:', err instanceof Error ? err.message : String(err));
          eventClients.delete(client);
        }
      }
    }

    if (rpcWsClients.size > 0) {
      const wsPayload = JSON.stringify({ type: 'event', seq, channel, args });
      for (const ws of rpcWsClients.keys()) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(wsPayload);
          } catch {
            rpcWsClients.delete(ws);
          }
        }
      }
    }
  });
}

// ─── Multiplexed /ws/rpc WebSocket Handler ──────────────────────────────────

function attachRpcWebSocket(ws: WebSocket, req: http.IncomingMessage): void {
  let authedMeta: RpcWsClientMeta | null = null;
  const authTimer = setTimeout(() => {
    if (!authedMeta) {
      try { ws.send(JSON.stringify({ type: 'auth_error', error: 'Authentication timeout' })); } catch { /* ignore */ }
      try { ws.close(4401, 'Auth timeout'); } catch { /* ignore */ }
    }
  }, 5_000);

  const completeAuth = (meta: RpcWsClientMeta, lastSeq?: number): void => {
    clearTimeout(authTimer);
    authedMeta = meta;
    rpcWsClients.set(ws, meta);
    const identity = activeRemoteAuth.getIdentity();
    try {
      ws.send(JSON.stringify({
        type: 'auth_ok',
        sessionId: meta.sessionId,
        scope: meta.scope,
        environmentId: identity.environmentId,
        machineName: identity.machineName,
        latestSeq: eventSeq,
      }));
      if (typeof lastSeq === 'number' && Number.isFinite(lastSeq) && lastSeq >= 0) {
        for (const ev of eventRing) {
          if (ev.seq > lastSeq && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'event', seq: ev.seq, channel: ev.channel, args: ev.args }));
          }
        }
      }
    } catch {
      rpcWsClients.delete(ws);
    }
  };

  // Support mTLS or Authorization: Bearer header immediately on handshake
  const mtlsCaller = peerIdentity(req);
  if (mtlsCaller) {
    completeAuth({ scope: 'full', sessionId: null });
  } else {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const authRes = authenticateToken(authHeader.slice(7), req);
      if (authRes.ok) {
        let lastSeq: number | undefined;
        try {
          const rawSeq = new URL(req.url || '/', 'http://localhost').searchParams.get('lastSeq');
          if (rawSeq !== null && rawSeq !== '') {
            const parsed = Number(rawSeq);
            if (Number.isFinite(parsed) && parsed >= 0) lastSeq = parsed;
          }
        } catch { /* ignore */ }
        completeAuth({ scope: authRes.scope, sessionId: authRes.sessionId }, lastSeq);
      } else {
        clearTimeout(authTimer);
        try { ws.send(JSON.stringify({ type: 'auth_error', error: authRes.error })); } catch { /* ignore */ }
        ws.close(4401, 'Unauthorized');
        return;
      }
    }
  }

  ws.on('message', async (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON frame' }));
      return;
    }

    if (!authedMeta) {
      if (msg.type !== 'auth' || typeof msg.token !== 'string') {
        clearTimeout(authTimer);
        ws.send(JSON.stringify({ type: 'auth_error', error: 'First message must be { type: "auth", token }' }));
        ws.close(4401, 'Unauthorized');
        return;
      }
      const authRes = authenticateToken(msg.token, req);
      if (!authRes.ok) {
        clearTimeout(authTimer);
        ws.send(JSON.stringify({ type: 'auth_error', error: authRes.error }));
        ws.close(4401, 'Unauthorized');
        return;
      }
      const lastSeq = typeof msg.lastSeq === 'number' && Number.isFinite(msg.lastSeq) && msg.lastSeq >= 0
        ? msg.lastSeq
        : undefined;
      completeAuth({ scope: authRes.scope, sessionId: authRes.sessionId }, lastSeq);
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    if (msg.type === 'rpc') {
      const id = msg.id ?? null;
      const channel = typeof msg.channel === 'string' ? msg.channel : '';
      const args = Array.isArray(msg.args) ? (msg.args as unknown[]) : [];
      const validationErr = validateRpcInvocation(channel, args, authedMeta.scope);
      if (validationErr) {
        ws.send(JSON.stringify({ type: 'rpc_result', id, ok: false, status: validationErr.status, error: validationErr.error }));
        return;
      }
      try {
        if (!hasChannel(channel) && hasSendChannel(channel)) {
          const delivered = dispatchSend(channel, args);
          ws.send(JSON.stringify({ type: 'rpc_result', id, ok: true, result: { delivered } }));
          return;
        }
        const result = await dispatchInvoke(channel, args);
        ws.send(JSON.stringify({ type: 'rpc_result', id, ok: true, result }));
      } catch (err: unknown) {
        const errText = err instanceof Error ? err.message : String(err);
        const status = errText.startsWith('No IPC handler registered') ? 404 : 500;
        ws.send(JSON.stringify({ type: 'rpc_result', id, ok: false, status, error: errText }));
      }
      return;
    }

    if (msg.type === 'send') {
      const channel = typeof msg.channel === 'string' ? msg.channel : '';
      const args = Array.isArray(msg.args) ? (msg.args as unknown[]) : [];
      if (!channel || isBlockedRpcChannel(channel) || !isChannelAllowedForScope(channel, authedMeta.scope)) {
        ws.send(JSON.stringify({ type: 'error', error: `Channel "${channel}" is not permitted` }));
        return;
      }
      dispatchSend(channel, args);
      return;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    rpcWsClients.delete(ws);
  });

  ws.on('error', () => {
    clearTimeout(authTimer);
    rpcWsClients.delete(ws);
  });
}

// ─── HTTP Server ────────────────────────────────────────────────────────────

let httpServer: http.Server | null = null;

function startHTTPServer(): void {
  const requestHandler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    resReqMap.set(res, req);
    const method = req.method || 'GET';

    // CORS preflight. Strict origin matching: Access-Control-Allow-Origin is only
    // emitted if the request's Origin is listed in VIBE_API_ALLOWED_ORIGINS.
    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    // Parse pathname once — strip query strings so route matching is reliable
    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch (urlErr: unknown) {
      log.warn('[api-server] Malformed URL:', req.url, urlErr instanceof Error ? urlErr.message : String(urlErr));
      jsonResponse(res, 400, { success: false, error: 'Malformed URL' });
      return;
    }

    // Public pairing redemption endpoint (rate-limited; one-time code is the credential)
    if (pathname === '/api/remote/pair' && method === 'POST') {
      try {
        await handleRemotePair(req, res);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) jsonResponse(res, 400, { success: false, error: msg });
      }
      return;
    }

    // Channel-bound identity: a CA-verified client certificate authenticates the
    // caller (mutual TLS). Otherwise a valid Bearer token (legacy static token OR
    // per-device paired session token) is mandatory on all endpoints except HEAD /api/health.
    const caller = peerIdentity(req);
    const isUnauthenticatedHealthProbe = pathname === '/api/health' && method === 'HEAD';
    let callerScope: RemoteSessionScope = 'full';
    let callerSessionId: string | null = null;
    if (!caller && !isUnauthenticatedHealthProbe) {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const authRes = authenticateToken(token, req);
      if (!authRes.ok) {
        jsonResponse(res, 401, { success: false, error: authRes.error });
        return;
      }
      callerScope = authRes.scope;
      callerSessionId = authRes.sessionId;
    }

    try {
      // Health check
      if (pathname === '/api/health') {
        if (method === 'HEAD') {
          res.writeHead(200, corsHeaders(req));
          res.end();
        } else {
          jsonResponse(res, 200, { status: 'ok', uptime: process.uptime() });
        }
        return;
      }

      // Remote environment info
      if (pathname === '/api/remote/info' && method === 'GET') {
        handleRemoteInfo(res, callerScope, callerSessionId);
        return;
      }

      // Git
      if (pathname === '/api/git' && method === 'POST') {
        if (callerScope === 'read_only') {
          jsonResponse(res, 403, { success: false, error: 'Git mutations are not permitted for read_only sessions' });
          return;
        }
        await handleGit(req, res);
        return;
      }

      // Processes
      if (pathname.startsWith('/api/processes/') && method === 'POST') {
        const action = pathname.replace('/api/processes/', '');
        if (action !== 'list' && callerScope === 'read_only') {
          jsonResponse(res, 403, { success: false, error: 'Process control is not permitted for read_only sessions' });
          return;
        }
        await handleProcesses(action, req, res);
        return;
      }

      // Orchestrator run
      if (pathname === '/api/orchestrator/run' && method === 'POST') {
        if (callerScope === 'read_only') {
          jsonResponse(res, 403, { success: false, error: 'Starting agent runs is not permitted for read_only sessions' });
          return;
        }
        await handleOrchestrator(req, res);
        return;
      }

      // Orchestrator state
      if (pathname === '/api/orchestrator/state' && method === 'GET') {
        await handleOrchestratorState(res);
        return;
      }

      // Orchestrator stream (SSE)
      if (pathname === '/api/orchestrator/stream' && method === 'GET') {
        handleSSEStream(req, res);
        return;
      }

      // Generic IPC bridge — invoke any of the ~371 captured channels, list them,
      // send one-way ipcMain.on messages, and stream all push events.
      if (pathname === '/api/channels' && method === 'GET') {
        handleChannels(res);
        return;
      }
      if (pathname === '/api/rpc' && method === 'POST') {
        await handleRpc(req, res, callerScope);
        return;
      }
      if (pathname === '/api/send' && method === 'POST') {
        await handleSend(req, res, callerScope);
        return;
      }
      if (pathname === '/api/events' && method === 'GET') {
        handleEventStream(req, res);
        return;
      }

      // Optional module routes (contributed by internal modules — absent in public
      // builds). Checked after built-ins; an extension that returns true has
      // already sent the response.
      for (const ext of routeExtensions) {
        if (await ext({ req, res, pathname, method, caller })) return;
      }

      // Models (proxy to Ollama)
      if (pathname === '/api/models' && method === 'GET') {
        try {
          const ollamaResp = await fetch(resolveOllamaUrl() + '/api/tags', { signal: AbortSignal.timeout(10_000) });
          const data = await ollamaResp.json();
          jsonResponse(res, 200, { success: true, data });
        } catch (err: unknown) {
          log.warn('[api-server] Ollama proxy failed:', err instanceof Error ? err.message : String(err));
          jsonResponse(res, 200, { success: false, error: 'Ollama not reachable' });
        }
        return;
      }

      // 404
      jsonResponse(res, 404, { success: false, error: 'Not found' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('[api-server] Request error:', msg);
      if (!res.headersSent) {
        jsonResponse(res, 500, { success: false, error: msg });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const tlsOpts = resolveServerTLS();
  if (tlsOpts) {
    httpServer = https.createServer(
      { ...tlsOpts, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' },
      requestHandler,
    );
    tlsEnabled = true;
  } else {
    httpServer = http.createServer(requestHandler);
    tlsEnabled = false;
  }

  // Attach multiplexed /ws/rpc WebSocket server directly onto the HTTP/HTTPS port
  // so Tailscale Serve (`https://<host>.ts.net` -> `127.0.0.1:<apiPort>`) proxies
  // both HTTP RPC and WSS multiplexed RPC + live event replay over a single port.
  rpcWsServer = new WebSocketServer({ noServer: true });
  rpcWsServer.on('connection', (ws, req) => attachRpcWebSocket(ws, req));

  const srv = httpServer;
  srv.on('upgrade', (req, socket, head) => {
    let upgradePath = '/';
    try {
      upgradePath = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (upgradePath === '/ws/rpc' && rpcWsServer) {
      rpcWsServer.handleUpgrade(req, socket, head, (ws) => {
        rpcWsServer?.emit('connection', ws, req);
      });
      return;
    }
    if (tlsEnabled && wsServer) {
      wsServer.handleUpgrade(req, socket, head, (ws) => {
        wsServer?.emit('connection', ws, req);
      });
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  srv.listen(cfg.apiPort, cfg.host, () => {
    if (httpServer === srv) {
      serverRunning = true;
    }
    log.info(`[api-server] ${tlsEnabled ? 'HTTPS (mTLS, TLS 1.3)' : 'HTTP'} API listening on ${cfg.host}:${cfg.apiPort}`);
  });

  srv.on('error', (err) => {
    if (httpServer === srv) {
      serverRunning = false;
    }
    log.error('[api-server] HTTP server error:', err.message);
  });
}

/**
 * Re-resolve TLS material (via the registered provider) and swap it into the
 * running HTTPS server without a restart. Called by the optional TLS-material
 * module when its credentials rotate. No-op on plain HTTP.
 */
export function refreshTlsContext(): void {
  if (!httpServer || !tlsEnabled) return;
  const mat = resolveServerTLS();
  if (!mat) return;
  try {
    (httpServer as https.Server).setSecureContext({ ...mat, minVersion: 'TLSv1.3' });
    log.info('[api-server] TLS context refreshed after credential renewal');
  } catch (err: unknown) {
    log.error('[api-server] setSecureContext failed:', err instanceof Error ? err.message : String(err));
  }
}

// ─── WebSocket Terminal Server ──────────────────────────────────────────────

let wsServer: WebSocketServer | null = null;

function startWSServer(): void {
  if (tlsEnabled && httpServer) {
    wsServer = new WebSocketServer({ noServer: true });
    log.info(`[api-server] WebSocket terminal relay attached to HTTPS (wss://) on ${cfg.host}:${cfg.apiPort}`);
  } else {
    wsServer = new WebSocketServer({ port: cfg.wsPort, host: cfg.host });
    wsServer.on('listening', () => {
      log.info(`[api-server] WebSocket terminal relay on ${cfg.host}:${cfg.wsPort}`);
    });
  }

  wsServer.on('connection', (ws, req) => {
    // Authentication for WebSocket: verified mTLS peer or mandatory Bearer token
    // (via Authorization: Bearer header or ?token= query param).
    const caller = peerIdentity(req);
    if (!caller) {
      const authHeader = req.headers.authorization || '';
      const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      let queryToken = '';
      try {
        const urlParams = new URL(req.url || '/', 'http://localhost').searchParams;
        queryToken = urlParams.get('token') || '';
      } catch (urlErr: unknown) {
        log.warn('[api-server] Malformed WebSocket URL:', req.url, urlErr instanceof Error ? urlErr.message : String(urlErr));
        ws.send(JSON.stringify({ type: 'error', data: 'Malformed WebSocket URL' }));
        ws.close(4001, 'Unauthorized');
        return;
      }
      const token = headerToken || queryToken;
      const authRes = authenticateToken(token, req);
      if (!authRes.ok) {
        ws.send(JSON.stringify({ type: 'error', data: authRes.error }));
        ws.close(4001, 'Unauthorized');
        return;
      }
      if (authRes.scope === 'read_only') {
        ws.send(JSON.stringify({ type: 'error', data: 'Interactive terminal is not permitted for read_only sessions' }));
        ws.close(4003, 'Forbidden');
        return;
      }
    }

    const shell = process.env.SHELL || 'bash';
    let ptyProc: pty.IPty;

    try {
      ptyProc = pty.spawn(shell, [], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: os.homedir(),
        env: (() => {
          // Build a sanitized env — strip API keys and tokens
          const env = { ...process.env };
          const sensitivePatterns = /^(VIBE_API_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|GOOGLE_API_KEY|OLLAMA_API_KEY|.*_SECRET|.*_TOKEN$)/i;
          for (const key of Object.keys(env)) {
            if (sensitivePatterns.test(key)) delete env[key];
          }
          env.TERM = 'xterm-256color';
          env.COLORTERM = 'truecolor';
          return env;
        })(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      ws.send(JSON.stringify({ type: 'error', data: `Failed to spawn shell: ${msg}` }));
      ws.close();
      return;
    }

    wsPtyMap.set(ws, ptyProc);

    // PTY → WebSocket
    ptyProc.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'data', data }));
      }
    });

    ptyProc.onExit(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'exit' }));
        ws.close();
      }
      wsPtyMap.delete(ws);
    });

    // WebSocket → PTY
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type: string; data?: string; cols?: number; rows?: number };

        switch (msg.type) {
          case 'input':
            if (msg.data) ptyProc.write(msg.data);
            break;
          case 'resize':
            if (msg.cols && msg.rows) ptyProc.resize(msg.cols, msg.rows);
            break;
          case 'disconnect':
            ptyProc.kill();
            wsPtyMap.delete(ws);
            ws.close();
            break;
        }
      } catch (err: unknown) {
        log.debug('[api-server] WS message not JSON, treating as raw input:', err instanceof Error ? err.message : String(err));
        ptyProc.write(raw.toString());
      }
    });

    ws.on('close', () => {
      const p = wsPtyMap.get(ws);
      if (p) {
        p.kill();
        wsPtyMap.delete(ws);
      }
    });

    ws.on('error', (err) => {
      log.warn('[api-server] WebSocket error:', err.message);
    });
  });

  wsServer.on('error', (err) => {
    log.error('[api-server] WebSocket server error:', err.message);
  });
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Broadcast an orchestrator stream event to all connected SSE clients.
 * Called from the orchestrator IPC layer's webContents.send intercept.
 */
export function broadcastStreamEvent(event: OrchestratorStreamEvent): void {
  if (sseClients.size === 0) return;
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (err: unknown) {
      log.debug('[api-server] SSE client write failed, removing:', err instanceof Error ? err.message : String(err));
      sseClients.delete(client);
    }
  }
}

/**
 * Wire the orchestrator's run and state functions so the API can invoke them.
 * Call this after orchestrator initialization completes.
 */
export function wireOrchestrator(fns: {
  run: (agentId: string, prompt: string, sessionId?: string) => Promise<{ sessionId?: string; error?: string }>;
  state: () => Promise<Record<string, unknown> | null>;
  isRunning: () => boolean;
}): void {
  orchestratorRunFn = fns.run;
  orchestratorStateFn = fns.state;
  orchestratorIsRunningFn = fns.isRunning;
  log.info('[api-server] Orchestrator wired');
}

/**
 * Start both the HTTP API server and WebSocket terminal relay.
 * Call from app.whenReady() in index.ts.
 */
export function startApiServer(config?: Partial<ApiServerRuntimeConfig>): void {
  if (config) Object.assign(cfg, config);
  if (!cfg.token) {
    cfg.token = randomBytes(32).toString('hex');
    log.info('[api-server] No bearer token configured; generated ephemeral 32-byte token for this session');
  }
  wireEventBus();
  startHTTPServer();
  startWSServer();
  log.info(`[api-server] Mobile API layer starting on ${cfg.host}:${cfg.apiPort}`);
}

/** Current active bearer token (for internal callers/tests). */
export function getApiToken(): string {
  return cfg.token;
}

/** Apply new config and rebind after awaiting clean socket shutdown (used when Settings → Mobile changes). */
export async function restartApiServer(config?: Partial<ApiServerRuntimeConfig>): Promise<void> {
  await stopApiServer();
  startApiServer(config);
  // Wait briefly for the new listener to bind (or error) so callers see accurate status.
  const srv = httpServer;
  if (srv && !srv.listening) {
    await new Promise<void>((resolve) => {
      const done = () => {
        srv.off('listening', done);
        srv.off('error', done);
        resolve();
      };
      srv.once('listening', done);
      srv.once('error', done);
    });
  }
}

/** Current runtime status for the Settings → Mobile UI. */
export function apiServerStatus(): { running: boolean; host: string; apiPort: number; wsPort: number; hasToken: boolean } {
  return { running: serverRunning, host: cfg.host, apiPort: cfg.apiPort, wsPort: cfg.wsPort, hasToken: !!cfg.token };
}

/**
 * Gracefully shut down both servers and await socket release.
 */
export async function stopApiServer(): Promise<void> {
  if (eventBusUnsubscribe) {
    try { eventBusUnsubscribe(); } catch { /* ignore */ }
    eventBusUnsubscribe = null;
  }
  eventBusWired = false;

  // Close SSE connections
  for (const client of [...sseClients, ...eventClients]) {
    try { client.end(); } catch (err: unknown) {
      log.debug('[api-server] SSE client close error:', err instanceof Error ? err.message : String(err));
    }
  }
  sseClients.clear();
  eventClients.clear();

  // Kill all WebSocket PTY sessions
  for (const [ws, p] of wsPtyMap) {
    try { p.kill(); } catch (err: unknown) {
      log.debug('[api-server] PTY kill error:', err instanceof Error ? err.message : String(err));
    }
    try { ws.close(); } catch (err: unknown) {
      log.debug('[api-server] WS close error:', err instanceof Error ? err.message : String(err));
    }
  }
  wsPtyMap.clear();

  // Close all multiplexed /ws/rpc WebSocket clients
  for (const ws of rpcWsClients.keys()) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
  rpcWsClients.clear();
  pairAttemptsByIp.clear();

  const closeTasks: Promise<void>[] = [];

  if (rpcWsServer) {
    const rpcSrv = rpcWsServer;
    rpcWsServer = null;
    for (const client of rpcSrv.clients) {
      try { client.terminate(); } catch { /* ignore */ }
    }
    closeTasks.push(new Promise<void>((resolve) => {
      try {
        rpcSrv.close(() => resolve());
      } catch {
        resolve();
      }
    }));
  }

  if (wsServer) {
    const wsSrv = wsServer;
    wsServer = null;
    for (const client of wsSrv.clients) {
      try { client.terminate(); } catch { /* ignore */ }
    }
    closeTasks.push(new Promise<void>((resolve) => {
      try {
        wsSrv.close(() => resolve());
      } catch {
        resolve();
      }
    }));
  }

  if (httpServer) {
    const srv = httpServer;
    httpServer = null;
    closeTasks.push(new Promise<void>((resolve) => {
      try {
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    }));
  }

  await Promise.all(closeTasks);
  serverRunning = false;
  log.info('[api-server] Servers stopped');
}
