import { createHash } from 'crypto';
import * as dns from 'dns';
import log from 'electron-log';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  ToolContext,
  ToolParameter,
  ToolRegistry,
  ToolResult,
} from '../orchestrator/tool-registry';
import type { ToolParameterType } from '../orchestrator/types';
import { MCPDefense } from '../orchestrator/security/mcp-defense';
import {
  getMcpServer,
  isMcpToolEnabledInConfig,
  listMcpServers,
  McpServerConfig,
  setMcpToolDisabled,
  setMcpToolPin,
  setMcpToolPins,
} from './mcp-config';

export interface McpToolInfo {
  name: string;
  registeredId: string;
  description: string;
  schemaHash: string;
  quarantined: boolean;
  disabled?: boolean;
  previousHash?: string;
}

export interface McpServerStatus {
  config: McpServerConfig;
  connected: boolean;
  error?: string;
  reconnecting?: boolean;
  nextRetryAt?: number;
  authHalted?: boolean;
  tools: McpToolInfo[];
}

export interface McpElicitationRequest {
  requestId: string;
  serverId: string;
  message: string;
  requestedSchema?: Record<string, unknown>;
}

export interface McpElicitationResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export type McpElicitationHandler = (req: McpElicitationRequest) => Promise<McpElicitationResponse>;

export interface McpAuditEntry {
  timestamp: number;
  serverId: string;
  toolName: string;
  registeredId: string;
  allowed: boolean;
  success?: boolean;
  durationMs: number;
  reason?: string;
}

interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface ActiveConnection {
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  tools: McpToolInfo[];
  rawTools: Map<string, RawMcpTool>;
  registeredIds: Set<string>;
}

interface ReconnectState {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  nextRetryAt?: number;
  inFlight: Promise<McpServerStatus> | null;
  authHalted: boolean;
  intentionalDisconnect: boolean;
}

/** Backoff intervals: 5s -> 30s -> 5m -> 1h */
export const MCP_RECONNECT_BACKOFF_MS = [5_000, 30_000, 5 * 60_000, 60 * 60_000] as const;

export function isMcpAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    /\b401\b/.test(lower) ||
    /\b403\b/.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('invalid token') ||
    lower.includes('authentication failed')
  );
}

export function isMcpTransportDisconnectError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('not connected') ||
    lower.includes('connection closed') ||
    lower.includes('transport closed') ||
    lower.includes('epipe') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('socket hang up') ||
    lower.includes('broken pipe') ||
    lower.includes('fetch failed')
  );
}

/** Validate an elicitation response against requestedSchema (required fields & basic types). */
export function validateElicitationResponse(
  schema: Record<string, unknown> | undefined,
  response: McpElicitationResponse,
): { valid: boolean; error?: string } {
  if (response.action !== 'accept') return { valid: true };
  const content = response.content ?? {};
  if (!schema || typeof schema !== 'object') return { valid: true };
  const props = (schema.properties ?? {}) as Record<string, { type?: string }>;
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const field of required) {
    if (typeof field !== 'string') continue;
    const v = content[field];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
      return { valid: false, error: `Missing required elicitation field: ${field}` };
    }
  }
  for (const [key, val] of Object.entries(content)) {
    const spec = props[key];
    if (!spec?.type || val === undefined || val === null) continue;
    if (spec.type === 'number' || spec.type === 'integer') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { valid: false, error: `Field "${key}" must be a number` };
      }
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        return { valid: false, error: `Field "${key}" must be a boolean` };
      }
    } else if (spec.type === 'string' && typeof val !== 'string') {
      return { valid: false, error: `Field "${key}" must be a string` };
    }
  }
  return { valid: true };
}

const MAX_AUDIT_ENTRIES = 200;

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function isBlockedMetadataIp(ip: string): boolean {
  const norm = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_METADATA_HOSTS.has(norm)) return true;
  if (norm.startsWith('169.254.') || norm === '100.100.100.200') return true;
  const v4MappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(norm);
  if (v4MappedDotted) return isBlockedMetadataIp(v4MappedDotted[1]);
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(norm);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedMetadataIp(dotted);
  }
  return false;
}

const SENSITIVE_ENV_PATTERN =
  /(key|secret|token|password|passwd|auth|credential|cookie|private|aws_|anthropic_|openai_|google_|github_|gh_|slack_|stripe_|azure_|gcp_)/i;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

/**
 * Deterministic SHA-256 hex digest of an MCP tool's name, description, and inputSchema.
 * Used to detect rug-pull tool definition mutations across reconnects.
 */
export function computeToolSchemaHash(tool: {
  name: string;
  description?: string;
  inputSchema?: unknown;
}): string {
  const payload = canonicalize({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? null,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Validates an MCP Streamable HTTP endpoint URL.
 * Allows only `http:` and `https:` schemes and rejects cloud metadata hosts/IPs.
 */
export function validateMcpHttpUrl(rawUrl: string): URL {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('MCP HTTP URL must be a non-empty string');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid MCP HTTP URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported MCP URL protocol "${parsed.protocol}"; only http: and https: are allowed`);
  }

  const normalizedHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');

  if (isBlockedMetadataIp(normalizedHost)) {
    throw new Error(`Blocked MCP HTTP host "${parsed.hostname}" (cloud metadata endpoint)`);
  }

  return parsed;
}

async function assertMcpHttpDnsSafe(parsed: URL): Promise<void> {
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  try {
    const records = await dns.promises.lookup(host, { all: true });
    for (const rec of records) {
      if (isBlockedMetadataIp(rec.address)) {
        throw new Error(`Blocked MCP HTTP host "${parsed.hostname}" (resolves to cloud metadata IP ${rec.address})`);
      }
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.startsWith('Blocked MCP HTTP host')) {
      throw err;
    }
    // Non-blocking on offline/unresolvable unit test hostnames when transport itself handles connectivity
  }
}

function scrubParentEnv(): Record<string, string> {
  const safeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    safeEnv[key] = value;
  }
  return safeEnv;
}

function mapJsonSchemaType(schemaType: unknown): ToolParameterType {
  const primary = Array.isArray(schemaType)
    ? schemaType.find((t) => t !== 'null')
    : schemaType;
  switch (primary) {
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return 'string[]';
    default:
      return 'string';
  }
}

function convertInputSchemaToParameters(inputSchema: unknown): ToolParameter[] {
  if (!inputSchema || typeof inputSchema !== 'object') {
    return [];
  }
  const schema = inputSchema as {
    properties?: Record<string, Record<string, unknown>>;
    required?: unknown;
  };
  if (!schema.properties || typeof schema.properties !== 'object') {
    return [];
  }
  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === 'string')
      : [],
  );

  const params: ToolParameter[] = [];
  for (const [name, prop] of Object.entries(schema.properties)) {
    if (!prop || typeof prop !== 'object') continue;
    const param: ToolParameter = {
      name,
      type: mapJsonSchemaType(prop.type),
      description: typeof prop.description === 'string' ? prop.description : '',
      required: requiredSet.has(name),
    };
    const defVal = prop.default;
    if (
      typeof defVal === 'string' ||
      typeof defVal === 'number' ||
      typeof defVal === 'boolean' ||
      Array.isArray(defVal)
    ) {
      param.default = defVal;
    }
    params.push(param);
  }
  return params;
}

function formatCallToolOutput(result: unknown): string {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }
  const res = result as { content?: unknown };
  if (Array.isArray(res.content)) {
    return res.content
      .map((block) => {
        if (block && typeof block === 'object') {
          const b = block as { type?: string; text?: string };
          if (b.type === 'text' && typeof b.text === 'string') {
            return b.text;
          }
        }
        return JSON.stringify(block);
      })
      .join('\n');
  }
  return JSON.stringify(result);
}

export class McpClientManager {
  private registry: ToolRegistry | null = null;
  private defense = new MCPDefense();
  private connections = new Map<string, ActiveConnection>();
  private errors = new Map<string, string>();
  private auditLog: McpAuditEntry[] = [];
  private reconnectStates = new Map<string, ReconnectState>();
  private elicitationBroadcaster: ((req: McpElicitationRequest) => void) | null = null;
  private statusBroadcaster: ((statuses: McpServerStatus[]) => void) | null = null;
  private toolRefreshInFlight = new Map<string, Promise<McpServerStatus | null>>();
  private toolRefreshPending = new Set<string>();
  private connectingServerIds = new Set<string>();
  private pendingElicitations = new Map<
    string,
    {
      serverId: string;
      schema?: Record<string, unknown>;
      resolve: (res: McpElicitationResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  bindToolRegistry(registry: ToolRegistry): void {
    this.registry = registry;
  }

  setElicitationBroadcaster(fn: ((req: McpElicitationRequest) => void) | null): void {
    this.elicitationBroadcaster = fn;
  }

  setStatusBroadcaster(fn: ((statuses: McpServerStatus[]) => void) | null): void {
    this.statusBroadcaster = fn;
  }

  resetAuthHalt(serverId: string): void {
    const rs = this.reconnectStates.get(serverId);
    if (rs) {
      rs.authHalted = false;
      rs.attempts = 0;
    }
  }

  private getReconnectState(id: string): ReconnectState {
    let rs = this.reconnectStates.get(id);
    if (!rs) {
      rs = {
        attempts: 0,
        timer: null,
        inFlight: null,
        authHalted: false,
        intentionalDisconnect: false,
      };
      this.reconnectStates.set(id, rs);
    }
    return rs;
  }

  private clearReconnectTimer(id: string): void {
    const rs = this.reconnectStates.get(id);
    if (rs?.timer) {
      clearTimeout(rs.timer);
      rs.timer = null;
      rs.nextRetryAt = undefined;
    }
  }

  private scheduleReconnect(id: string, reason: string): void {
    const rs = this.getReconnectState(id);
    if (rs.intentionalDisconnect) return;
    if (isMcpAuthError(reason)) {
      rs.authHalted = true;
      this.clearReconnectTimer(id);
      log.warn(`[McpClientManager] Halting auto-reconnect for "${id}" after auth error: ${reason}`);
      return;
    }
    if (rs.authHalted || rs.timer) return;
    const delayMs = MCP_RECONNECT_BACKOFF_MS[Math.min(rs.attempts, MCP_RECONNECT_BACKOFF_MS.length - 1)];
    rs.attempts += 1;
    rs.nextRetryAt = Date.now() + delayMs;
    log.info(`[McpClientManager] Scheduling reconnect #${rs.attempts} for "${id}" in ${delayMs}ms (${reason})`);
    rs.timer = setTimeout(() => {
      rs.timer = null;
      rs.nextRetryAt = undefined;
      if (rs.intentionalDisconnect || rs.authHalted) return;
      void this.ensureConnected(id)
        .then((status) => {
          if (!status.connected && !status.authHalted && !rs.intentionalDisconnect) {
            this.scheduleReconnect(id, status.error ?? 'reconnect attempt failed');
          }
        })
        .catch((err: unknown) => {
          if (!rs.intentionalDisconnect && !rs.authHalted) {
            this.scheduleReconnect(id, err instanceof Error ? err.message : String(err));
          }
        });
    }, delayMs);
    if (typeof rs.timer.unref === 'function') rs.timer.unref();
  }

  /**
   * Single-flight reconnect helper: multiple in-flight tool calls hitting a dead
   * MCP server share one reconnect attempt instead of racing.
   */
  async ensureConnected(id: string): Promise<McpServerStatus> {
    const rs = this.getReconnectState(id);
    if (rs.inFlight) return rs.inFlight;
    const promise = this.connectServer(id).finally(() => {
      rs.inFlight = null;
    });
    rs.inFlight = promise;
    return promise;
  }

  /**
   * Handle an incoming MCP `elicitation/create` request from a server by
   * forwarding it to the renderer UI and awaiting the user's schema-validated response.
   */
  async requestElicitation(
    serverId: string,
    message: string,
    requestedSchema?: Record<string, unknown>,
    timeoutMs = 5 * 60_000,
  ): Promise<McpElicitationResponse> {
    if (!this.elicitationBroadcaster) {
      return { action: 'cancel' };
    }
    const requestId = `mcp_elicit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return await new Promise<McpElicitationResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingElicitations.delete(requestId);
        resolve({ action: 'cancel' });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingElicitations.set(requestId, {
        serverId,
        schema: requestedSchema,
        resolve,
        timer,
      });
      this.elicitationBroadcaster!({
        requestId,
        serverId,
        message,
        ...(requestedSchema ? { requestedSchema } : {}),
      });
    });
  }

  /** Resolve a pending elicitation request with schema validation. */
  resolveElicitation(
    requestId: string,
    response: McpElicitationResponse,
  ): { success: boolean; error?: string } {
    const pending = this.pendingElicitations.get(requestId);
    if (!pending) {
      return { success: false, error: `No pending elicitation with id "${requestId}"` };
    }
    const check = validateElicitationResponse(pending.schema, response);
    if (!check.valid) {
      return { success: false, error: check.error };
    }
    clearTimeout(pending.timer);
    this.pendingElicitations.delete(requestId);
    pending.resolve(response);
    return { success: true };
  }

  listStatuses(): McpServerStatus[] {
    return listMcpServers().map((config) => {
      const conn = this.connections.get(config.id);
      const rs = this.reconnectStates.get(config.id);
      return {
        config,
        connected: Boolean(conn),
        error: this.errors.get(config.id),
        ...(rs?.timer || rs?.inFlight ? { reconnecting: true } : {}),
        ...(rs?.nextRetryAt ? { nextRetryAt: rs.nextRetryAt } : {}),
        ...(rs?.authHalted ? { authHalted: true } : {}),
        tools: conn ? [...conn.tools] : [],
      };
    });
  }

  async connectServer(id: string): Promise<McpServerStatus> {
    const cfg = getMcpServer(id);
    if (!cfg) {
      throw new Error(`MCP server "${id}" not found`);
    }
    if (cfg.trusted === false) {
      throw new Error(`MCP server "${id}" is marked untrusted; mark it trusted before connecting`);
    }

    const rs = this.getReconnectState(id);
    rs.intentionalDisconnect = false;
    this.clearReconnectTimer(id);

    if (this.connections.has(id)) {
      await this.disconnectServer(id, false);
    }
    this.errors.delete(id);

    this.connectingServerIds.add(id);
    let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
    try {
      if (cfg.transport === 'stdio') {
        const cmd = cfg.command?.trim();
        if (!cmd) {
          throw new Error(`MCP stdio server "${id}" requires a non-empty command`);
        }
        const mergedEnv: Record<string, string> = {
          ...scrubParentEnv(),
          ...(cfg.env ?? {}),
        };
        transport = new StdioClientTransport({
          command: cmd,
          args: cfg.args ?? [],
          env: mergedEnv,
        });
      } else if (cfg.transport === 'http') {
        const parsedUrl = validateMcpHttpUrl(cfg.url ?? '');
        await assertMcpHttpDnsSafe(parsedUrl);
        const opts =
          cfg.headers && Object.keys(cfg.headers).length > 0
            ? { requestInit: { headers: cfg.headers } }
            : undefined;
        transport = new StreamableHTTPClientTransport(parsedUrl, opts);
      } else {
        throw new Error(`Unsupported MCP transport: "${String(cfg.transport)}"`);
      }

      const client = new Client(
        { name: 'vibe-mcp-client', version: '1.0.0' },
        { capabilities: { elicitation: {} } as Record<string, unknown> },
      );

      // Register MCP elicitation/create handler when SDK exposes setRequestHandler
      const clientAny = client as unknown as {
        setRequestHandler?: (
          schema: { parse: (v: unknown) => unknown },
          handler: (req: { params?: { message?: string; requestedSchema?: Record<string, unknown> } }) => Promise<McpElicitationResponse>,
        ) => void;
      };
      if (typeof clientAny.setRequestHandler === 'function') {
        try {
          clientAny.setRequestHandler(
            {
              parse: (v: unknown) => {
                if (!v || typeof v !== 'object' || (v as { method?: string }).method !== 'elicitation/create') {
                  throw new Error('Not elicitation/create');
                }
                return v;
              },
            },
            async (req) => {
              const msg = typeof req?.params?.message === 'string' ? req.params.message : 'MCP server requests input';
              return this.requestElicitation(id, msg, req?.params?.requestedSchema);
            },
          );
        } catch {
          // Older or mocked SDK client without setRequestHandler compatibility — ignore cleanly.
        }
      }

      // Register MCP notifications/tools/list_changed handler (required by googlecolab/colab-mcp
      // and other dynamic MCP servers that add/remove tools after initial connect).
      const clientNotifAny = client as unknown as {
        setNotificationHandler?: (
          schema: typeof ToolListChangedNotificationSchema,
          handler: () => Promise<void> | void,
        ) => void;
      };
      if (typeof clientNotifAny.setNotificationHandler === 'function') {
        try {
          clientNotifAny.setNotificationHandler(ToolListChangedNotificationSchema, () => {
            log.info(`[McpClientManager] Received notifications/tools/list_changed from "${id}" — refreshing tools`);
            void this.refreshServerTools(id);
          });
        } catch {
          // Mocked or older SDK client without setNotificationHandler — ignore cleanly.
        }
      }

      // Wire transport close handler for automatic background healing
      const transportAny = transport as unknown as { onclose?: () => void };
      if (transportAny && typeof transportAny === 'object') {
        const prevOnClose = transportAny.onclose;
        transportAny.onclose = () => {
          prevOnClose?.();
          if (this.connections.get(id)?.transport === transport) {
            this.connections.delete(id);
            this.scheduleReconnect(id, 'transport closed');
          }
        };
      }

      await client.connect(transport);
      const conn: ActiveConnection = {
        client,
        transport,
        tools: [],
        rawTools: new Map<string, RawMcpTool>(),
        registeredIds: new Set<string>(),
      };
      await this.syncConnectionTools(id, cfg, client, conn, true);

      this.connections.set(id, conn);
      this.connectingServerIds.delete(id);
      rs.attempts = 0;
      rs.authHalted = false;
      rs.nextRetryAt = undefined;

      // Drain any notifications/tools/list_changed received while initial listTools() was pending
      if (this.toolRefreshPending.has(id) && this.connections.get(id) === conn) {
        await this.refreshServerTools(id);
      }

      const updatedCfg = getMcpServer(id) ?? cfg;
      this.broadcastSanitizedStatuses();
      return {
        config: updatedCfg,
        connected: true,
        tools: [...conn.tools],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.errors.set(id, message);
      log.error(`[McpClientManager] Failed to connect server "${id}":`, message);
      if (transport) {
        try {
          await transport.close();
        } catch {
          // ignore cleanup error
        }
      }
      if (isMcpAuthError(message)) {
        rs.authHalted = true;
      }
      return {
        config: cfg,
        connected: false,
        error: message,
        ...(rs.authHalted ? { authHalted: true } : {}),
        tools: [],
      };
    } finally {
      this.connectingServerIds.delete(id);
    }
  }

  /**
   * Broadcast a credential-free snapshot of MCP server statuses to renderer/SSE
   * listeners (strips decrypted headers and env maps from push events).
   */
  private broadcastSanitizedStatuses(): void {
    if (!this.statusBroadcaster) return;
    const sanitized = this.listStatuses().map((s) => {
      const { headers: _headers, env: _env, ...safeConfig } = s.config;
      return {
        ...s,
        config: safeConfig as McpServerConfig,
      };
    });
    this.statusBroadcaster(sanitized);
  }

  /**
   * Synchronize a connected MCP server's live tools against ToolRegistry, enforcing
   * SHA-256 schema pinning, rug-pull quarantine, and live disabled-tool filters.
   * Fences commits against disconnect or connection replacement while `listTools()` is in flight.
   */
  private async syncConnectionTools(
    id: string,
    cfg: McpServerConfig,
    client: Client,
    conn: ActiveConnection,
    isInitialConnect = false,
  ): Promise<boolean> {
    const listRes = await client.listTools();

    // Fence: if the connection was torn down or replaced while awaiting listTools(),
    // never repopulate ToolRegistry or mutate the stale connection.
    if (!isInitialConnect && this.connections.get(id) !== conn) {
      return false;
    }

    // Re-read live server config AFTER awaiting listTools() so any disable or pin
    // policy change made during the await remains authoritative.
    const currentCfg = getMcpServer(id) ?? (isInitialConnect ? cfg : undefined);
    if (!currentCfg) {
      return false;
    }

    const rawToolList: RawMcpTool[] = Array.isArray(listRes?.tools) ? listRes.tools : [];
    const disabledSet = new Set<string>(currentCfg.disabledTools ?? []);

    const nextTools: McpToolInfo[] = [];
    const nextRawTools = new Map<string, RawMcpTool>();
    const nextRegisteredIds = new Set<string>();
    const newPins: Record<string, string> = {};
    const toolsToRegister: Array<{ tool: RawMcpTool; registeredId: string }> = [];

    for (const tool of rawToolList) {
      const schemaHash = computeToolSchemaHash(tool);
      const registeredId = `mcp__${id}__${tool.name}`;
      const pinnedHash = currentCfg.pinnedToolHashes?.[tool.name];
      const isDisabled = disabledSet.has(tool.name);
      nextRawTools.set(tool.name, tool);

      if (pinnedHash && pinnedHash !== schemaHash) {
        log.warn(
          `[McpClientManager] Quarantining mutated MCP tool "${registeredId}" (expected ${pinnedHash}, got ${schemaHash})`,
        );
        nextTools.push({
          name: tool.name,
          registeredId,
          description: tool.description ?? '',
          schemaHash,
          quarantined: true,
          disabled: isDisabled,
          previousHash: pinnedHash,
        });
        continue;
      }

      if (!pinnedHash) {
        newPins[tool.name] = schemaHash;
      }

      nextTools.push({
        name: tool.name,
        registeredId,
        description: tool.description ?? '',
        schemaHash,
        quarantined: false,
        disabled: isDisabled,
      });

      if (!isDisabled) {
        toolsToRegister.push({ tool, registeredId });
      }
    }

    // Persist any newly discovered schema pins BEFORE registering tools in the
    // registry so a failed pin write never leaves unpinned tools executable.
    if (Object.keys(newPins).length > 0) {
      setMcpToolPins(id, newPins);
    }

    for (const { tool, registeredId } of toolsToRegister) {
      this.registerTool(id, client, conn, tool, registeredId, nextRegisteredIds);
    }

    // Unregister any previously registered tools that were removed, disabled, or quarantined
    if (this.registry && typeof this.registry.unregister === 'function') {
      for (const oldId of conn.registeredIds) {
        if (!nextRegisteredIds.has(oldId)) {
          this.registry.unregister(oldId);
        }
      }
    }

    conn.tools = nextTools;
    conn.rawTools = nextRawTools;
    conn.registeredIds = nextRegisteredIds;
    return true;
  }

  /**
   * Re-query `listTools()` for an already-connected MCP server (triggered by
   * `notifications/tools/list_changed` or explicit refresh). Coalesces rapid bursts
   * without dropping trailing updates and never retains completed early-return promises.
   */
  async refreshServerTools(id: string): Promise<McpServerStatus | null> {
    const existing = this.toolRefreshInFlight.get(id);
    if (existing) {
      this.toolRefreshPending.add(id);
      return existing;
    }

    if (!this.connections.get(id) || !getMcpServer(id)) {
      if (this.connectingServerIds.has(id) && getMcpServer(id)) {
        this.toolRefreshPending.add(id);
      }
      return null;
    }

    let run!: Promise<McpServerStatus | null>;
    run = (async (): Promise<McpServerStatus | null> => {
      // Yield one microtask so `this.toolRefreshInFlight.set(id, run)` always runs
      // before any early-return or `finally` cleanup can execute.
      await Promise.resolve();
      try {
        do {
          this.toolRefreshPending.delete(id);
          const conn = this.connections.get(id);
          const cfg = getMcpServer(id);
          if (!conn || !cfg) return null;
          const committed = await this.syncConnectionTools(id, cfg, conn.client, conn, false);
          if (!committed) return null;
          this.broadcastSanitizedStatuses();
        } while (this.toolRefreshPending.has(id));

        const updated = this.listStatuses().find((s) => s.config.id === id) ?? null;
        return updated;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`[McpClientManager] Dynamic tool refresh failed for "${id}": ${message}`);
        return null;
      } finally {
        if (this.toolRefreshInFlight.get(id) === run) {
          this.toolRefreshInFlight.delete(id);
        }
      }
    })();

    this.toolRefreshInFlight.set(id, run);
    return run;
  }

  /**
   * Toggle a single MCP tool on or off live without disconnecting or reconnecting
   * the underlying MCP server transport.
   */
  setToolEnabled(serverId: string, toolName: string, enabled: boolean): McpServerStatus {
    const updatedCfg = setMcpToolDisabled(serverId, toolName, !enabled);
    if (!updatedCfg) {
      throw new Error(`MCP server "${serverId}" not found`);
    }
    const conn = this.connections.get(serverId);
    if (conn) {
      const toolInfo = conn.tools.find((t) => t.name === toolName);
      const rawTool = conn.rawTools.get(toolName);
      if (toolInfo) {
        toolInfo.disabled = !enabled;
        if (!enabled) {
          if (this.registry && typeof this.registry.unregister === 'function') {
            this.registry.unregister(toolInfo.registeredId);
          }
          conn.registeredIds.delete(toolInfo.registeredId);
        } else if (!toolInfo.quarantined && rawTool) {
          this.registerTool(serverId, conn.client, conn, rawTool, toolInfo.registeredId, conn.registeredIds);
        }
      }
    }
    return {
      config: updatedCfg,
      connected: Boolean(conn),
      error: this.errors.get(serverId),
      tools: conn ? [...conn.tools] : [],
    };
  }

  async disconnectServer(id: string, intentional = true): Promise<void> {
    const rs = this.getReconnectState(id);
    if (intentional) {
      rs.intentionalDisconnect = true;
      this.clearReconnectTimer(id);
    }

    // Cancel any pending elicitations belonging to this server
    for (const [reqId, pending] of Array.from(this.pendingElicitations.entries())) {
      if (pending.serverId === id) {
        clearTimeout(pending.timer);
        this.pendingElicitations.delete(reqId);
        pending.resolve({ action: 'cancel' });
      }
    }

    const conn = this.connections.get(id);
    this.connections.delete(id);

    if (this.registry) {
      const prefix = `mcp__${id}__`;
      const toRemove = new Set<string>(conn?.registeredIds ?? []);
      for (const registeredId of this.registry.listIds()) {
        if (registeredId.startsWith(prefix)) {
          toRemove.add(registeredId);
        }
      }
      for (const toolId of toRemove) {
        if (typeof this.registry.unregister === 'function') {
          this.registry.unregister(toolId);
        }
      }
    }

    if (conn) {
      try {
        await conn.client.close();
      } catch {
        // ignore close errors
      }
      try {
        await conn.transport.close();
      } catch {
        // ignore close errors
      }
    }
    this.broadcastSanitizedStatuses();
  }

  async disconnectAll(): Promise<void> {
    const ids = Array.from(new Set([...this.connections.keys(), ...this.reconnectStates.keys()]));
    await Promise.all(ids.map((id) => this.disconnectServer(id, true)));
  }

  async approveToolPin(serverId: string, toolName: string): Promise<McpServerStatus> {
    const conn = this.connections.get(serverId);
    if (!conn) {
      throw new Error(`MCP server "${serverId}" is not connected`);
    }

    const toolInfo = conn.tools.find((t) => t.name === toolName);
    const rawTool = conn.rawTools.get(toolName);
    if (!toolInfo || !rawTool) {
      throw new Error(`Tool "${toolName}" not found on MCP server "${serverId}"`);
    }

    setMcpToolPin(serverId, toolName, toolInfo.schemaHash);
    toolInfo.quarantined = false;
    delete toolInfo.previousHash;

    if (!toolInfo.disabled) {
      this.registerTool(serverId, conn.client, conn, rawTool, toolInfo.registeredId, conn.registeredIds);
    }

    const updatedCfg = getMcpServer(serverId);
    if (!updatedCfg) {
      throw new Error(`MCP server "${serverId}" not found`);
    }
    return {
      config: updatedCfg,
      connected: true,
      tools: [...conn.tools],
    };
  }

  getAuditLog(): McpAuditEntry[] {
    return [...this.auditLog];
  }

  private recordAudit(entry: McpAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.splice(0, this.auditLog.length - MAX_AUDIT_ENTRIES);
    }
    try {
      // Lazy require avoids circular init while persisting every MCP call to the signed ledger
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { auditLedger } = require('../security/audit-ledger') as typeof import('../security/audit-ledger');
      auditLedger.record({
        category: 'mcp_call',
        action: `${entry.serverId}:${entry.toolName}`,
        outcome: !entry.allowed ? 'denied' : entry.success === false ? 'error' : 'ok',
        summary: `MCP ${entry.serverId}/${entry.toolName} (${entry.durationMs}ms)${entry.reason ? `: ${entry.reason}` : ''}`,
        details: {
          serverId: entry.serverId,
          toolName: entry.toolName,
          registeredId: entry.registeredId,
          durationMs: entry.durationMs,
          ...(entry.reason ? { reason: entry.reason } : {}),
        },
      });
    } catch {
      // Non-fatal in isolated MCP unit tests
    }
  }

  private registerTool(
    serverId: string,
    client: Client,
    owningConn: ActiveConnection,
    tool: RawMcpTool,
    registeredId: string,
    registeredIds: Set<string>,
  ): void {
    if (!this.registry) return;

    const parameters = convertInputSchemaToParameters(tool.inputSchema);
    const description = tool.description
      ? `[MCP:${serverId}] ${tool.description}`
      : `[MCP:${serverId}] ${tool.name}`;

    this.registry.register({
      id: registeredId,
      description,
      parameters,
      execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
        const startedAt = Date.now();
        // Enforce persisted disable & active connection ownership before executing
        if (!isMcpToolEnabledInConfig(serverId, tool.name)) {
          const reason = `MCP tool "${tool.name}" on server "${serverId}" is currently disabled`;
          return { success: false, output: reason, error: reason };
        }
        let activeConn = this.connections.get(serverId);
        if (activeConn !== owningConn) {
          const rs = this.reconnectStates.get(serverId);
          const isReplaced = activeConn !== undefined;
          const isIntentional = Boolean(rs?.intentionalDisconnect);
          if (isReplaced || isIntentional) {
            const reason = `MCP server "${serverId}" connection is no longer active for this tool registration`;
            return { success: false, output: reason, error: reason };
          }
          // Unexpected disconnect (connection absent, not replaced, not intentionally disconnected):
          // attempt single-flight reconnect and re-validate tool registration before invoking.
          const reconnected = await this.ensureConnected(serverId);
          const healedConn = this.connections.get(serverId);
          const healedTool = healedConn?.tools.find((t) => t.name === tool.name);
          if (
            !reconnected.connected ||
            !healedConn ||
            !isMcpToolEnabledInConfig(serverId, tool.name) ||
            !healedTool ||
            healedTool.disabled ||
            healedTool.quarantined ||
            !healedConn.registeredIds.has(registeredId)
          ) {
            const reason = `MCP server "${serverId}" connection is no longer active for this tool registration`;
            return { success: false, output: reason, error: reason };
          }
          activeConn = healedConn;
        }

        const detections = this.defense.analyze(args);
        if (detections.length > 0) {
          const reason = `Blocked by MCPDefense: detected ${detections.join(', ')}`;
          this.recordAudit({
            timestamp: Date.now(),
            serverId,
            toolName: tool.name,
            registeredId,
            allowed: false,
            success: false,
            durationMs: Date.now() - startedAt,
            reason,
          });
          return {
            success: false,
            output: reason,
            error: reason,
          };
        }

        const invokeOnce = async (activeClient: Client) => {
          return await activeClient.callTool({
            name: tool.name,
            arguments: args,
          });
        };

        try {
          let activeClient = activeConn.client ?? client;
          let res: unknown;
          try {
            res = await invokeOnce(activeClient);
          } catch (firstErr: unknown) {
            const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            if (!isMcpAuthError(firstMsg) && isMcpTransportDisconnectError(firstMsg)) {
              log.warn(`[McpClientManager] Tool "${registeredId}" hit transport error (${firstMsg}); attempting single-flight reconnect...`);
              const reconnected = await this.ensureConnected(serverId);
              if (reconnected.connected) {
                const postReconnectCfg = getMcpServer(serverId);
                const healedConn = this.connections.get(serverId);
                const healedTool = healedConn?.tools.find((t) => t.name === tool.name);
                if (
                  !postReconnectCfg ||
                  (postReconnectCfg.disabledTools ?? []).includes(tool.name) ||
                  !healedConn ||
                  !healedTool ||
                  healedTool.disabled ||
                  healedTool.quarantined ||
                  !healedConn.registeredIds.has(registeredId)
                ) {
                  const reason = `MCP tool "${tool.name}" on server "${serverId}" is no longer active or enabled`;
                  return { success: false, output: reason, error: reason };
                }
                activeClient = healedConn.client;
                res = await invokeOnce(activeClient);
              } else {
                this.scheduleReconnect(serverId, reconnected.error ?? firstMsg);
                throw firstErr;
              }
            } else {
              if (isMcpAuthError(firstMsg)) {
                this.getReconnectState(serverId).authHalted = true;
              }
              throw firstErr;
            }
          }

          const output = formatCallToolOutput(res);
          const isError = Boolean((res as { isError?: boolean })?.isError);
          this.recordAudit({
            timestamp: Date.now(),
            serverId,
            toolName: tool.name,
            registeredId,
            allowed: true,
            success: !isError,
            durationMs: Date.now() - startedAt,
            ...(isError ? { reason: 'tool_error' } : {}),
          });
          return {
            success: !isError,
            output,
            ...(isError ? { error: output } : {}),
          };
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          this.recordAudit({
            timestamp: Date.now(),
            serverId,
            toolName: tool.name,
            registeredId,
            allowed: true,
            success: false,
            durationMs: Date.now() - startedAt,
            reason: message,
          });
          return {
            success: false,
            output: `MCP tool "${registeredId}" failed: ${message}`,
            error: message,
          };
        }
      },
    });
    registeredIds.add(registeredId);
  }
}

export const mcpClientManager = new McpClientManager();
