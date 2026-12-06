/**
 * CLI Tool Discovery — discovers CLI tools installed via `uv tool install`
 * and surfaces them to agents via system prompt injection.
 *
 * Runs `uv tool list` once at startup, caches the result, and exposes
 * a prompt block that the agent loop appends to system prompts so agents
 * know which external CLI tools are available to call via the `bash` tool.
 *
 * Cache is lazily initialised on first access and can be refreshed manually.
 */

import { execSync } from 'child_process';
import log from 'electron-log';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DiscoveredCliTool {
  /** Package name as reported by `uv tool list` (e.g. "pwntools") */
  packageName: string;
  /** Package version (e.g. "4.15.0") */
  version: string;
  /** Executable names provided by this package (e.g. ["pwn", "checksec", "cyclic"]) */
  binaries: string[];
}

// ─── State ──────────────────────────────────────────────────────────────────

let cachedTools: DiscoveredCliTool[] | null = null;
let lastScanTimestamp: number = 0;

/** Re-scan if cache is older than 1 hour */
const CACHE_TTL_MS = 60 * 60 * 1000;

// ─── Parsing ────────────────────────────────────────────────────────────────

/**
 * Parse the output of `uv tool list` into structured data.
 *
 * Expected format (one block per package):
 * ```
 * pwntools v4.15.0
 * - asm
 * - checksec
 * - cyclic
 * bloodhound v1.9.0
 * - bloodhound-python
 * ```
 */
export function parseUvToolList(raw: string): DiscoveredCliTool[] {
  const tools: DiscoveredCliTool[] = [];
  const lines = raw.split('\n');

  let current: DiscoveredCliTool | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Binary entry line: starts with "- "
    if (trimmed.startsWith('- ') && current) {
      const binary = trimmed.slice(2).trim();
      if (binary) {
        current.binaries.push(binary);
      }
      continue;
    }

    // Package header line: "package_name vX.Y.Z" or "package_name vX.Y.Z (extras)"
    const headerMatch = trimmed.match(/^(\S+)\s+v([\d][^\s]*)/);
    if (headerMatch) {
      // Finalize previous package
      if (current) {
        tools.push(current);
      }
      current = {
        packageName: headerMatch[1],
        version: headerMatch[2],
        binaries: [],
      };
    }
  }

  // Don't forget the last package
  if (current) {
    tools.push(current);
  }

  return tools;
}

// ─── Discovery ──────────────────────────────────────────────────────────────

/**
 * Run `uv tool list` and parse the output. Returns empty array on failure
 * (uv not installed, no tools, command error, etc.).
 */
function scanUvTools(): DiscoveredCliTool[] {
  try {
    const output = execSync('uv tool list', {
      encoding: 'utf-8',
      timeout: 10_000,
      shell: '/bin/bash',
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const tools = parseUvToolList(output);
    log.info(`[cli-tool-discovery] Discovered ${tools.length} uv packages with CLI entry points`);
    return tools;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    // Not an error worth alarming about — uv may simply not be installed
    log.debug(`[cli-tool-discovery] uv tool list unavailable: ${message}`);
    return [];
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Get discovered CLI tools. Lazily scans on first call, then caches.
 * Returns cached data if within TTL, otherwise re-scans.
 */
export function getDiscoveredTools(): DiscoveredCliTool[] {
  const now = Date.now();
  if (cachedTools !== null && (now - lastScanTimestamp) < CACHE_TTL_MS) {
    return cachedTools;
  }
  cachedTools = scanUvTools();
  lastScanTimestamp = now;
  return cachedTools;
}

/**
 * Force a fresh scan, ignoring cache. Useful if user installs new tools
 * mid-session and wants the agent to pick them up.
 */
export function refreshDiscoveredTools(): DiscoveredCliTool[] {
  cachedTools = scanUvTools();
  lastScanTimestamp = Date.now();
  return cachedTools;
}

/**
 * Build a prompt block describing all discovered CLI tools.
 * Returns an empty string if no tools are discovered, so callers can
 * safely append without conditional checks.
 *
 * The block is formatted as XML-tagged context for clean prompt injection.
 */
export function getDiscoveredToolsPromptBlock(): string {
  const tools = getDiscoveredTools();
  if (tools.length === 0) return '';

  const totalBinaries = tools.reduce((sum, t) => sum + t.binaries.length, 0);

  const lines: string[] = [
    '<cli-tools-available>',
    `The following ${tools.length} packages (${totalBinaries} CLI commands) are installed on this system via uv and available in PATH.`,
    'You can run any of these commands using the bash tool.',
    '',
  ];

  for (const tool of tools) {
    if (tool.binaries.length === 0) continue;
    const binList = tool.binaries.join(', ');
    lines.push(`- **${tool.packageName}** v${tool.version}: \`${binList}\``);
  }

  lines.push('</cli-tools-available>');
  return lines.join('\n');
}
