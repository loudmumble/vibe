import { createHash } from 'crypto';
import * as dns from 'dns';
import log from 'electron-log';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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
  listMcpServers,
  McpServerConfig,
  setMcpToolPin,
} from './mcp-config';

export interface McpToolInfo {
  name: string;
  registeredId: string;
  description: string;
  schemaHash: string;
  quarantined: boolean;
  previousHash?: string;
}

export interface McpServerStatus {
  config: McpServerConfig;
  connected: boolean;
  error?: string;
  tools: McpToolInfo[];
}

export interface McpAuditEntry {
  timestamp: number;
  serverId: string;
  toolName: string;
  registeredId: string;
  allowed: boolean;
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

  bindToolRegistry(registry: ToolRegistry): void {
    this.registry = registry;
  }

  listStatuses(): McpServerStatus[] {
    return listMcpServers().map((config) => {
      const conn = this.connections.get(config.id);
      return {
        config,
        connected: Boolean(conn),
        error: this.errors.get(config.id),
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

    if (this.connections.has(id)) {
      await this.disconnectServer(id);
    }
    this.errors.delete(id);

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
        { capabilities: {} },
      );

      await client.connect(transport);
      const listRes = await client.listTools();
      const rawToolList: RawMcpTool[] = Array.isArray(listRes?.tools) ? listRes.tools : [];

      const tools: McpToolInfo[] = [];
      const rawTools = new Map<string, RawMcpTool>();
      const registeredIds = new Set<string>();

      for (const tool of rawToolList) {
        const schemaHash = computeToolSchemaHash(tool);
        const registeredId = `mcp__${id}__${tool.name}`;
        const pinnedHash = cfg.pinnedToolHashes?.[tool.name];
        rawTools.set(tool.name, tool);

        if (pinnedHash && pinnedHash !== schemaHash) {
          log.warn(
            `[McpClientManager] Quarantining mutated MCP tool "${registeredId}" (expected ${pinnedHash}, got ${schemaHash})`,
          );
          tools.push({
            name: tool.name,
            registeredId,
            description: tool.description ?? '',
            schemaHash,
            quarantined: true,
            previousHash: pinnedHash,
          });
          continue;
        }

        if (!pinnedHash) {
          setMcpToolPin(id, tool.name, schemaHash);
        }

        tools.push({
          name: tool.name,
          registeredId,
          description: tool.description ?? '',
          schemaHash,
          quarantined: false,
        });

        this.registerTool(id, client, tool, registeredId, registeredIds);
      }

      const conn: ActiveConnection = {
        client,
        transport,
        tools,
        rawTools,
        registeredIds,
      };
      this.connections.set(id, conn);

      const updatedCfg = getMcpServer(id) ?? cfg;
      return {
        config: updatedCfg,
        connected: true,
        tools: [...tools],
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
      return {
        config: cfg,
        connected: false,
        error: message,
        tools: [],
      };
    }
  }

  async disconnectServer(id: string): Promise<void> {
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
  }

  async disconnectAll(): Promise<void> {
    const ids = Array.from(this.connections.keys());
    await Promise.all(ids.map((id) => this.disconnectServer(id)));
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

    this.registerTool(serverId, conn.client, rawTool, toolInfo.registeredId, conn.registeredIds);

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
  }

  private registerTool(
    serverId: string,
    client: Client,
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
        const detections = this.defense.analyze(args);
        if (detections.length > 0) {
          const reason = `Blocked by MCPDefense: detected ${detections.join(', ')}`;
          this.recordAudit({
            timestamp: Date.now(),
            serverId,
            toolName: tool.name,
            registeredId,
            allowed: false,
            durationMs: Date.now() - startedAt,
            reason,
          });
          return {
            success: false,
            output: reason,
            error: reason,
          };
        }

        try {
          const res = await client.callTool({
            name: tool.name,
            arguments: args,
          });
          const output = formatCallToolOutput(res);
          const isError = Boolean((res as { isError?: boolean })?.isError);
          this.recordAudit({
            timestamp: Date.now(),
            serverId,
            toolName: tool.name,
            registeredId,
            allowed: true,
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
