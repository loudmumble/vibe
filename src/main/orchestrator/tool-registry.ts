import * as path from 'path';
import * as os from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import log from 'electron-log';
import { builtinTools } from './tools';
import { checkToolUse } from './project-canary';
import { isPathAllowed, pathDeniedMessage, realpathOfTarget } from './tools/path-jail';
import { viaToolRunner } from './tool-runner-client';
import { permissionStore } from './permission-store';

import {
  AgentDefinition,
  AgentPermissions,
  ToolContext,
  ToolDefinition,
  ToolParameter,
  ToolResult,
} from './types';

/** Argument names that hold a filesystem path in the built-in tools. */
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'directory', 'dir', 'cwd', 'output_path', 'outputPath', 'target_path', 'workspacePath', 'sourceDir'];

/** "~" or "~/…" → the user's home directory. Other values are returned as they are. */
export function expandHomePath(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2));
  return value;
}

/** Copy of `args` with a leading "~" expanded in every path-valued argument. */
export function expandHomeInPathArgs(args: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const key of PATH_ARG_KEYS) {
    const value = args[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed.startsWith('~')) continue;
    const expanded = expandHomePath(trimmed);
    if (expanded !== trimmed) {
      out = out ?? { ...args };
      out[key] = expanded;
    }
  }
  return out ?? args;
}

export {
  AgentPermissions,
  ToolContext,
  ToolDefinition,
  ToolParameter,
  ToolResult,
};

const AGENT_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'wiki_write', 'autoresearch_program_write', 'library_add_file', 'icm_install_tools']);
const AGENT_EXECUTE_TOOLS = new Set([
  'bash', 'shell_execute', 'delegate', 'resume_subagent',
  'browser_navigate', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_inspect',
  'email_list', 'email_read', 'email_send',
  'calendar_list', 'calendar_create', 'calendar_delete',
  'mona_pattern_create', 'mona_pattern_offset', 'mona_badchars', 'mona_xor_encode',
  'attack_path_generate', 'exploit_guidance_get', 'athena_ingest',
  'atlas_matrix_get', 'probe_payload_select', 'evasion_mutate',
  'gdb_run', 'heap_analyze', 'icm_validate',
  'process_start', 'process_output', 'process_input', 'process_stop', 'process_list',
]);
const AGENT_GIT_TOOLS = new Set([
  'git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push', 'land_side_branch_pr',
]);
const AGENT_READ_TOOLS = new Set(['read_file', 'list_dir', 'search_code', 'glob', 'read_skill_resource', 'run_fresh_review']);
const AGENT_BINARY_TOOLS = new Set([
  'binary_analyze', 'decompile',
  'callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run',
]);
const AGENT_SEARCH_TOOLS = new Set(['search_code', 'glob', 'semantic_search', 'graphify_query', 'graphify_path', 'graphify_explain']);

/**
 * Enforce an agent's tool allowlist, blockedTools, deniedTools, and capability flags
 * (`canWrite`, `canExecute`, `canGit`, `canRead`, `canAnalyzeBinary`, `canSearch`) at execution time.
 */
export function isToolAllowedForAgent(
  agent: AgentDefinition | undefined,
  toolId: string,
  options?: { compactionMode?: 'deterministic' | 'hybrid' | 'model' },
): { allowed: boolean; reason?: string } {
  if (toolId === 'compact_context' && options?.compactionMode !== 'model') {
    return {
      allowed: false,
      reason: 'Tool "compact_context" is only available when Compaction Mode is set to Model.',
    };
  }

  if (!agent) return { allowed: true };

  if (agent.blockedTools?.includes(toolId)) {
    return { allowed: false, reason: `Tool "${toolId}" is blocked for agent "${agent.id}".` };
  }

  const perms = agent.permissions;
  if (perms) {
    if (perms.deniedTools?.includes(toolId)) {
      return { allowed: false, reason: `Tool "${toolId}" is denied for agent "${agent.id}".` };
    }
    if (perms.allowedTools && perms.allowedTools.length > 0 && !perms.allowedTools.includes(toolId)) {
      return { allowed: false, reason: `Tool "${toolId}" is not in allowedTools for agent "${agent.id}".` };
    }
    if (!perms.canWrite && AGENT_WRITE_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have write permission (canWrite=false) for "${toolId}".` };
    }
    if (!perms.canExecute && AGENT_EXECUTE_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have execute permission (canExecute=false) for "${toolId}".` };
    }
    if (!perms.canGit && AGENT_GIT_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have git permission (canGit=false) for "${toolId}".` };
    }
    if (!perms.canRead && AGENT_READ_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have read permission (canRead=false) for "${toolId}".` };
    }
    if (!perms.canAnalyzeBinary && AGENT_BINARY_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have binary analysis permission for "${toolId}".` };
    }
    if (!perms.canSearch && AGENT_SEARCH_TOOLS.has(toolId)) {
      return { allowed: false, reason: `Agent "${agent.id}" does not have search permission (canSearch=false) for "${toolId}".` };
    }
  }

  if (Array.isArray(agent.tools)) {
    // `update_task_list` is injected dynamically for agents that have tools enabled.
    if (toolId === 'update_task_list' && agent.tools.length > 0) {
      return { allowed: true };
    }
    // `compact_context` is injected dynamically in Model compaction mode for tool-enabled agents
    // that have not opted out via blockedTools / deniedTools / permissions.allowedTools.
    if (toolId === 'compact_context' && agent.tools.length > 0 && options?.compactionMode === 'model') {
      return { allowed: true };
    }
    if (!agent.tools.includes(toolId)) {
      return { allowed: false, reason: `Tool "${toolId}" is not enabled for agent "${agent.id}".` };
    }
  }

  return { allowed: true };
}

// ─── Registry ────────────────────────────────────────────────────────────────

export class ToolRegistry {
  private tools: Map<string, ToolDefinition> = new Map();

  /**
   * Register a tool definition. Overwrites if same ID exists.
   */
  register(tool: ToolDefinition): void {
    if (!tool.id || typeof tool.id !== 'string') {
      throw new Error('ToolDefinition must have a non-empty string id');
    }
    if (typeof tool.execute !== 'function') {
      throw new Error(`Tool "${tool.id}" must have an execute function`);
    }
    this.tools.set(tool.id, tool);
    log.info(`[ToolRegistry] Registered tool: ${tool.id}`);
  }

  /**
   * Remove a tool by ID.
   */
  unregister(toolId: string): void {
    if (!this.tools.has(toolId)) {
      log.warn(`[ToolRegistry] Attempted to unregister unknown tool: ${toolId}`);
      return;
    }
    this.tools.delete(toolId);
    log.info(`[ToolRegistry] Unregistered tool: ${toolId}`);
  }

  /**
   * Get a tool definition by ID.
   */
  get(toolId: string): ToolDefinition | undefined {
    return this.tools.get(toolId);
  }

  /**
   * List all registered tool definitions.
   */
  list(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  /**
   * List all registered tool IDs.
   */
  listIds(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Check if a tool is registered.
   */
  has(toolId: string): boolean {
    return this.tools.has(toolId);
  }

  /**
   * Get tools filtered by agent permissions.
   * Delegates to `isToolAllowedForAgent` so tool filtering cannot diverge from execution checks.
   */
  getForAgent(_agentId: string, permissions: AgentPermissions): ToolDefinition[] {
    const shellTools = new Set(['bash', 'shell_execute', 'gdb_run', 'heap_analyze']);
    const writeTools = new Set(['write_file', 'edit_file', 'wiki_write']);
    const gitTools = new Set(['git_status', 'git_diff', 'git_log', 'git_stage', 'git_commit', 'git_fetch', 'git_pull', 'git_push']);
    const readTools = new Set(['read_file', 'list_dir', 'search_code', 'glob']);
    const binaryTools = new Set([
      'binary_analyze', 'decompile',
      'callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run',
    ]);
    const searchTools = new Set(['search_code', 'glob', 'semantic_search']);
    const browserTools = new Set(['browser_navigate', 'browser_screenshot', 'browser_click', 'browser_type', 'browser_inspect', 'youtube_transcript']);
    const securityTools = new Set(['attack_path_generate', 'exploit_guidance_get', 'athena_ingest', 'atlas_matrix_get', 'probe_payload_select', 'evasion_mutate']);
    const delegateTools = new Set(['delegate']);
    const systemTools = new Set(['task_complete', 'compile_brain']);
    const emailTools = new Set(['email_list', 'email_read', 'email_send']);
    const calendarTools = new Set(['calendar_list', 'calendar_create', 'calendar_delete']);
    const monaTools = new Set(['mona_pattern_create', 'mona_pattern_offset', 'mona_badchars', 'mona_xor_encode']);
    const graphifyTools = new Set(['graphify_query', 'graphify_path', 'graphify_explain']);

    return this.list().filter((tool) => {
      // Explicit deny takes precedence
      if (permissions.deniedTools.length > 0 && permissions.deniedTools.includes(tool.id)) {
        return false;
      }

      // If allowedTools is specified, tool must be in the list
      if (permissions.allowedTools.length > 0 && !permissions.allowedTools.includes(tool.id)) {
        return false;
      }

      // Capability-based filtering
      if (!permissions.canExecute && shellTools.has(tool.id)) {
        return false;
      }
      if (!permissions.canWrite && writeTools.has(tool.id)) {
        return false;
      }
      if (!permissions.canGit && gitTools.has(tool.id)) {
        return false;
      }
      if (!permissions.canRead && readTools.has(tool.id)) {
        return false;
      }
      if (!permissions.canAnalyzeBinary && binaryTools.has(tool.id)) {
        return false;
      }
      if (!permissions.canSearch && searchTools.has(tool.id)) {
        return false;
      }
      // Browser tools require execute permission (they can navigate, screenshot, interact)
      if (!permissions.canExecute && browserTools.has(tool.id)) {
        return false;
      }
      // Security tools require execute permission (they invoke external AI services)
      if (!permissions.canExecute && securityTools.has(tool.id)) {
        return false;
      }
      // Delegate tool requires execute permission (spawns sub-agents)
      if (!permissions.canExecute && delegateTools.has(tool.id)) {
        return false;
      }
      // Email tools require execute permission (external service access)
      if (!permissions.canExecute && emailTools.has(tool.id)) {
        return false;
      }
      // Calendar tools require execute permission (external service access)
      if (!permissions.canExecute && calendarTools.has(tool.id)) {
        return false;
      }
      // Mona tools require execute permission (binary exploitation utilities)
      if (!permissions.canExecute && monaTools.has(tool.id)) {
        return false;
      }
      // Graphify tools require search permission (code graph analysis)
      if (!permissions.canSearch && graphifyTools.has(tool.id)) {
        return false;
      }
      // System tools (task_complete, compile_brain) — harmless control flow, no filter needed
      // Semantic search requires search permission
      if (!permissions.canSearch && tool.id === 'semantic_search') {
        return false;
      }

      return true;
    });
  }

  /**
   * Register all built-in tools from the ./tools/ directory.
   */
  registerBuiltins(): void {
    for (const tool of builtinTools) {
      // File, shell and git tools run as the vibe-agent service account when it
      // is installed (tool-runner-client.ts); every engine calls tool.execute,
      // so wrapping here covers them all.
      this.register(viaToolRunner(tool, () => permissionStore.getRunnerMode()));
    }
    log.info(`[ToolRegistry] Registered ${builtinTools.length} built-in tools`);
  }

  /**
   * Normalize tool names to handle common model hallucinations:
   * - Strip "tool_" prefix when the un-prefixed name is a valid tool
   * - Map common aliases ("task" → "delegate", "subagent" → "delegate")
   */
  normalizeToolName(toolId: string): string {
    const ALIASES: Record<string, string> = {
      task: 'delegate',
      subagent: 'delegate',
      sub_agent: 'delegate',
      spawn_agent: 'delegate',
      ask_agent: 'delegate',
    };
    if (ALIASES[toolId] && this.tools.has(ALIASES[toolId])) {
      log.info(`[ToolRegistry] Aliased "${toolId}" → "${ALIASES[toolId]}"`);
      return ALIASES[toolId];
    }
    if (toolId.startsWith('tool_')) {
      const stripped = toolId.slice(5);
      if (this.tools.has(stripped)) {
        log.info(`[ToolRegistry] Normalized "${toolId}" → "${stripped}"`);
        return stripped;
      }
    }
    return toolId;
  }

  /**
   * Execute a tool by ID with automatic output truncation.
   */
  async execute(
    toolId: string,
    rawArgs: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    // Models write home-relative paths ("~/project"). Node's path functions treat
    // "~" as an ordinary directory name, so it must be expanded before any tool
    // (or any safety check below) sees the path.
    const args = expandHomeInPathArgs(rawArgs);
    const normalizedId = this.normalizeToolName(toolId);
    const tool = this.tools.get(normalizedId);
    if (!tool) {
      return { success: false, output: `Unknown tool: "${toolId}". Available: ${this.listIds().join(', ')}` };
    }

    try {
      // ── Safety: sensitive path blocklist for read operations ──
      if (
        normalizedId === 'read_file' ||
        normalizedId === 'list_dir' ||
        normalizedId === 'binary_analyze' ||
        normalizedId === 'decompile' ||
        normalizedId === 'callgraph_analyze' ||
        normalizedId === 'hex_inspect' ||
        normalizedId === 'rop_gadgets' ||
        normalizedId === 'gdb_run' ||
        normalizedId === 'search_code' ||
        normalizedId === 'glob' ||
        normalizedId === 'get_diagnostics' ||
        normalizedId === 'find_references' ||
        normalizedId === 'go_to_definition' ||
        normalizedId === 'library_add_file' ||
        normalizedId === 'benchmark_generate_tasks'
      ) {
        for (const key of ['path', 'file_path', 'file', 'directory', 'sourceDir'] as const) {
          const val = args[key];
          if (typeof val === 'string' && val.trim()) {
            const blocked = this._isSensitivePath(val, ctx.cwd);
            if (blocked) {
              return { success: false, output: `Blocked read of sensitive path: ${blocked}` };
            }
          }
        }
      }

      // ── Safety: sensitive path blocklist for AutoResearch program.md (including symlinks) ──
      if (normalizedId === 'autoresearch_program_read' || normalizedId === 'autoresearch_program_write') {
        const rawDir = typeof args.workspacePath === 'string' && args.workspacePath.trim()
          ? expandHomePath(args.workspacePath.trim())
          : ctx.cwd;
        const absDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(ctx.cwd, rawDir);
        const programPath = path.join(absDir, 'program.md');
        const blocked = this._isSensitivePath(programPath, ctx.cwd);
        if (blocked) {
          return { success: false, output: `Blocked access to sensitive path: ${blocked}` };
        }
      }

      // ── Safety: path traversal blocklist for write operations ──
      if (normalizedId === 'write_file' || normalizedId === 'edit_file') {
        const filePath = String(args.path ?? args.file_path ?? '');
        if (filePath) {
          // Same rule as the file tools: working directory, temp folder or a
          // folder the user granted, unless the path-jail override is on.
          if (!isPathAllowed(filePath, ctx, 'write')) {
            return { success: false, output: `Path traversal blocked. ${pathDeniedMessage(filePath, ctx)}` };
          }
          // Credential and system-auth locations stay off-limits for writes too,
          // whatever folder grants or overrides are in place.
          const blocked = this._isSensitivePath(filePath, ctx.cwd);
          if (blocked) {
            return { success: false, output: `Path traversal blocked: ${blocked} is a protected location.` };
          }
        }
      }

      // ── Safety: browser_navigate & computer_use file:// URL blocklist ──
      if (normalizedId === 'browser_navigate' || normalizedId === 'computer_use') {
        let targetUrl = String(args.url ?? '').trim();
        if (targetUrl) {
          if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetUrl)) {
            targetUrl = pathToFileURL(path.resolve(ctx.cwd, expandHomePath(targetUrl))).href;
          }
          if (targetUrl.toLowerCase().startsWith('file:')) {
            let filePath: string;
            try {
              filePath = fileURLToPath(new URL(targetUrl));
            } catch {
              return { success: false, output: `Blocked browser navigation to malformed file URL: ${targetUrl}` };
            }
            const blocked = this._isSensitivePath(filePath, ctx.cwd);
            if (blocked) {
              return { success: false, output: `Blocked browser navigation to sensitive path: ${blocked}` };
            }
          }
        }
      }

      // ── Safety: bash blocklist for shell tools ──
      if (normalizedId === 'bash' || normalizedId === 'shell_execute') {
        const cmd = String(args.command ?? args.cmd ?? '');
        const blocked = this._isBlockedCommand(cmd);
        if (blocked) {
          return { success: false, output: `Blocked dangerous command pattern: ${blocked}` };
        }
      }

      // ── Safety: project canary — verify the workspace matches expectations ──
      const canary = checkToolUse(normalizedId, args, ctx.cwd);
      if (!canary.allowed) {
        log.error(`[ToolRegistry] Canary blocked ${normalizedId}:`, canary.reason);
        return { success: false, output: canary.reason || 'Project canary blocked this operation.' };
      }

      const result = await tool.execute(args, ctx);
      return result;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log.error(`[ToolRegistry] Tool "${toolId}" threw:`, message);
      return { success: false, output: `Tool "${toolId}" failed: ${message}` };
    }
  }

  // ── Safety: bash command blocklist ────────────────────────────────────────────────

  private _isBlockedCommand(cmd: string): string | null {
    const normalized = cmd.trim().toLowerCase();
    const homeEsc = os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const homePrefix = `(?:~|\\$HOME|\\$\\{HOME\\}|${homeEsc})`;
    const sensitivePathPatterns = [
      new RegExp(`${homePrefix}[/\\\\]\\.ssh(?:[/\\\\\\s"';&|]|$)`, 'i'),
      new RegExp(`${homePrefix}[/\\\\]\\.gnupg(?:[/\\\\\\s"';&|]|$)`, 'i'),
      new RegExp(`${homePrefix}[/\\\\]\\.aws(?:[/\\\\\\s"';&|]|$)`, 'i'),
      new RegExp(`${homePrefix}[/\\\\]\\.vibe_config\\.json(?:[\\s"';&|]|$)`, 'i'),
      new RegExp(`${homePrefix}[/\\\\]\\.vibe(?:[/\\\\\\s"';&|]|$)`, 'i'),
      /\/etc\/shadow/i,
      /\/etc\/passwd/i,
    ];

    // Block destructive patterns (handle command chaining with &&, ||, ;)
    if (/\brm\s+(-[a-z]*)?\s*-[a-z]*r[a-z]*\s*\/(\s|$|;|&|\|)/i.test(cmd)) return 'rm -rf /';
    if (/\bmkfs\b/i.test(normalized)) return 'mkfs';
    if (/\bdd\s+.*of=\/dev/i.test(cmd)) return 'dd to device';
    if (/:\){0,2}\s*>\s*\/dev\/sd/i.test(cmd)) return 'write to block device';
    if (/\bchmod\s+(.*\b777\b|a\+rwx)\s+\//i.test(cmd)) return 'chmod 777 /';

    // Block access to sensitive paths
    for (const pattern of sensitivePathPatterns) {
      if (pattern.test(cmd)) return `access to ${pattern.source}`;
    }

    // Block curl/wget pipe-to-shell patterns
    if (/\b(curl|wget)\s.*\|.*\b(bash|sh|zsh)\b/i.test(cmd)) return 'curl/wget | bash';

    return null;
  }

  /**
   * Why `filePath` is hard-blocked (e.g. '~/.ssh'), or null. Such paths are
   * never offered on a folder-access card: no approval unlocks them.
   */
  sensitivePathReason(filePath: string, cwd?: string): string | null {
    return this._isSensitivePath(filePath, cwd);
  }

  // ── Safety: sensitive path blocklist for read operations ──────────────────

  private _isSensitivePath(filePath: string, cwd?: string): string | null {
    const expanded = expandHomePath(filePath);
    const resolved = cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
    const real = realpathOfTarget(resolved);
    const candidates = real !== resolved ? [resolved, real] : [resolved];
    const home = os.homedir();
    const homeEsc = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const realHome = realpathOfTarget(home);
    const realHomeEsc = realHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const homeGroup = realHome !== home ? `(?:${homeEsc}|${realHomeEsc})` : homeEsc;

    const sensitivePatterns: Array<{ pattern: RegExp; label: string }> = [
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.ssh(?:[/\\\\]|$)`), label: '~/.ssh' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.gnupg(?:[/\\\\]|$)`), label: '~/.gnupg' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.aws(?:[/\\\\]|$)`), label: '~/.aws' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe_config\\.json$`), label: '~/.vibe_config.json' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe[/\\\\]provider_settings\\.json$`), label: '~/.vibe/provider_settings.json' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe[/\\\\]permissions\\.json$`), label: '~/.vibe/permissions.json' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe[/\\\\]mobile-server\\.json$`), label: '~/.vibe/mobile-server.json' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe[/\\\\]library(?:[/\\\\]|$)`), label: '~/.vibe/library' },
      { pattern: new RegExp(`^${homeGroup}[/\\\\]\\.vibe(?:[/\\\\]|$)`), label: '~/.vibe' },
      { pattern: /^\/etc\/shadow(?:\/|$)/, label: '/etc/shadow' },
      { pattern: /^\/etc\/gshadow(?:\/|$)/, label: '/etc/gshadow' },
      { pattern: /^\/etc\/passwd(?:\/|$)/, label: '/etc/passwd' },
      { pattern: /^\/etc\/sudoers(?:\/|$)/, label: '/etc/sudoers' },
      { pattern: /^\/etc\/ssh(?:\/|$)/, label: '/etc/ssh/' },
    ];

    for (const candidate of candidates) {
      for (const { pattern, label } of sensitivePatterns) {
        if (pattern.test(candidate)) return label;
      }
    }

    return null;
  }

}
