import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { buildSandboxCommand, resolveSandboxBackend } from '../../sandbox/execution-backend';
import { getSandboxConfig } from '../../sandbox/sandbox-config';

const MAX_HEX_BYTES = 4096;
const DEFAULT_HEX_BYTES = 256;
const MAX_HEAP_BYTES = 65536;
const DEFAULT_HEAP_BYTES = 4096;
const MAX_ROP_GADGETS = 200;
const DEFAULT_ROP_GADGETS = 50;
const DEFAULT_GDB_TIMEOUT_MS = 15000;
const MAX_GDB_TIMEOUT_MS = 60000;

/** Format raw bytes into a canonical `00000000: 7f45 4c46 ... |.ELF...|` hex + ASCII dump. */
export function formatHexDump(buf: Buffer, baseOffset = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < buf.length; i += 16) {
    const addr = (baseOffset + i).toString(16).padStart(8, '0');
    const slice = buf.subarray(i, Math.min(i + 16, buf.length));
    const hexParts: string[] = [];
    for (let j = 0; j < 16; j += 2) {
      if (j + 1 < slice.length) {
        hexParts.push(
          slice[j].toString(16).padStart(2, '0') + slice[j + 1].toString(16).padStart(2, '0'),
        );
      } else if (j < slice.length) {
        hexParts.push(slice[j].toString(16).padStart(2, '0') + '  ');
      } else {
        hexParts.push('    ');
      }
    }
    let ascii = '';
    for (let j = 0; j < slice.length; j++) {
      const b = slice[j];
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
    }
    lines.push(`${addr}: ${hexParts.join(' ')}  |${ascii}|`);
  }
  return lines.join('\n');
}

/** Parse a hex byte string like `"7f 45 4c 46"` or `"0x9090"` into a Buffer, or null if invalid. */
export function parseHexPattern(pattern: string): Buffer | null {
  const cleaned = pattern.replace(/0x/gi, '').replace(/[\s,:-]+/g, '');
  if (!cleaned || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
    return null;
  }
  return Buffer.from(cleaned, 'hex');
}

export interface CallGraphNode {
  name: string;
  address: string;
  calls: string[];
  size: number;
}

/** Parse `objdump -d` disassembly text into a function call graph (matches IDE CallGraphViewer). */
export function parseCallGraphFromObjdump(raw: string, maxNodes = 150): CallGraphNode[] {
  const functions = new Map<string, { calls: string[]; address: string; size: number }>();
  let currentFunc = '';
  let lineCount = 0;

  for (const line of raw.split('\n')) {
    const funcMatch = /^([0-9a-f]+) <([^>]+)>:/.exec(line);
    if (funcMatch) {
      currentFunc = funcMatch[2].replace('@plt', '').replace(/^_+/, '');
      if (!functions.has(currentFunc)) {
        functions.set(currentFunc, { calls: [], address: funcMatch[1], size: 0 });
      }
      lineCount = 0;
    }
    if (currentFunc) {
      lineCount++;
      const callMatch = /(?:call|callq|bl|blx|jal|jalr)\s+[0-9a-f]+\s+<([^>@+]+)(?:@plt|[+][0-9a-fx]+)?>/i.exec(line);
      if (callMatch) {
        const callee = callMatch[1].replace('@plt', '').replace(/^_+/, '');
        if (callee !== currentFunc) {
          const fn = functions.get(currentFunc)!;
          if (!fn.calls.includes(callee)) fn.calls.push(callee);
        }
      }
      const fn = functions.get(currentFunc);
      if (fn) fn.size = lineCount;
    }
  }

  return Array.from(functions.entries())
    .filter(([name]) => !name.endsWith('@plt'))
    .map(([name, d]) => ({
      name,
      address: d.address,
      calls: d.calls.filter((c) => functions.has(c)),
      size: d.size,
    }))
    .slice(0, maxNodes);
}

/** Extract short `ret`-terminated ROP gadget candidates from `objdump -d` fallback output. */
export function extractGadgetsFromObjdump(raw: string, maxGadgets = DEFAULT_ROP_GADGETS): string[] {
  const gadgets: string[] = [];
  const seen = new Set<string>();
  const window: Array<{ addr: string; insn: string }> = [];

  for (const line of raw.split('\n')) {
    const m = /^\s*([0-9a-f]+):\s+(?:[0-9a-f]{2}\s+)+\s*(.+)$/.exec(line);
    if (!m) {
      window.length = 0;
      continue;
    }
    const addr = `0x${m[1]}`;
    const insn = m[2].replace(/\s+#.*$/, '').replace(/\s+/g, ' ').trim();
    window.push({ addr, insn });
    if (window.length > 4) window.shift();

    if (/^(?:ret|retq|retf|syscall|int\s+0x80)\b/i.test(insn)) {
      for (let len = 1; len <= Math.min(3, window.length); len++) {
        const seq = window.slice(window.length - len);
        const startAddr = seq[0].addr;
        const text = `${startAddr}: ${seq.map((s) => s.insn).join(' ; ')}`;
        if (!seen.has(text)) {
          seen.add(text);
          gadgets.push(text);
          if (gadgets.length >= maxGadgets) return gadgets;
        }
      }
    }
  }

  return gadgets;
}

function resolveAllowedBinary(rawPath: string | undefined, ctx: ToolContext): { ok: true; absPath: string } | { ok: false; result: ToolResult } {
  if (!rawPath || !rawPath.trim()) {
    return { ok: false, result: { success: false, output: 'Missing required parameter: path' } };
  }
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
  if (!isPathAllowed(absPath, ctx)) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(String(rawPath), ctx, 'path') } };
  }
  if (!fs.existsSync(absPath)) {
    return { ok: false, result: { success: false, output: `File not found: ${absPath}` } };
  }
  return { ok: true, absPath };
}

function scrubbedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/(?:_API_KEY|_TOKEN|_SECRET)$/i.test(k)) continue;
    env[k] = v;
  }
  return env;
}

// ─── 1. callgraph_analyze ────────────────────────────────────────────────────

export const callgraphAnalyzeTool: ToolDefinition = {
  id: 'callgraph_analyze',
  description:
    'Analyze a binary with objdump to extract its function call graph (addresses, instruction counts, and direct callees). ' +
    'Optionally pass `function` to inspect callers and callees for a specific symbol.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary file to analyze', required: true },
    { name: 'function', type: 'string', description: 'Optional function name filter to show its callers and callees', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const resolved = resolveAllowedBinary(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    try {
      const raw = execFileSync('objdump', ['-d', resolved.absPath], {
        encoding: 'utf-8',
        maxBuffer: 20 * 1024 * 1024,
        timeout: 30000,
      });
      const nodes = parseCallGraphFromObjdump(raw, 150);
      if (nodes.length === 0) {
        return { success: true, output: `No functions discovered in ${resolved.absPath}.` };
      }

      const fnFilter = typeof args.function === 'string' && args.function.trim() ? args.function.trim() : null;
      if (fnFilter) {
        const lower = fnFilter.toLowerCase();
        const matches = nodes.filter((n) => n.name.toLowerCase().includes(lower));
        if (matches.length === 0) {
          return { success: true, output: `No function matching "${fnFilter}" found in ${resolved.absPath} (${nodes.length} functions indexed).` };
        }
        const lines: string[] = [`=== CALL GRAPH FILTER: "${fnFilter}" (${resolved.absPath}) ===`];
        for (const n of matches) {
          const callers = nodes.filter((other) => other.calls.includes(n.name)).map((other) => other.name);
          lines.push(`• ${n.name} @ 0x${n.address} (${n.size} lines)`);
          lines.push(`  Callers (${callers.length}): ${callers.length > 0 ? callers.join(', ') : '(none)'}`);
          lines.push(`  Callees (${n.calls.length}): ${n.calls.length > 0 ? n.calls.join(', ') : '(none)'}`);
        }
        return { success: true, output: lines.join('\n'), metadata: { functionCount: nodes.length, matchedCount: matches.length } };
      }

      const lines = [
        `=== CALL GRAPH: ${resolved.absPath} (${nodes.length} functions) ===`,
        ...nodes.map((n) => `0x${n.address}  ${n.name} (${n.size}L) -> ${n.calls.length > 0 ? n.calls.join(', ') : '(leaf)'}`),
      ];
      return { success: true, output: lines.join('\n'), metadata: { functionCount: nodes.length } };
    } catch (err: unknown) {
      return { success: false, output: `callgraph_analyze failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
};

// ─── 2. hex_inspect ──────────────────────────────────────────────────────────

export const hexInspectTool: ToolDefinition = {
  id: 'hex_inspect',
  description:
    'Inspect raw bytes of a binary or file as a canonical hex + ASCII dump (offset/length), ' +
    'or search for a hex byte sequence (e.g. "7f 45 4c 46" or "9090") to find matching offsets.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary or file to inspect', required: true },
    { name: 'offset', type: 'number', description: 'Byte offset to start reading from (default: 0)', required: false, default: 0 },
    { name: 'length', type: 'number', description: 'Number of bytes to dump (default: 256, max: 4096)', required: false, default: 256 },
    { name: 'pattern', type: 'string', description: 'Optional hex byte pattern to search for across the file (e.g. "7f 45 4c 46")', required: false },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const resolved = resolveAllowedBinary(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    try {
      const stat = fs.statSync(resolved.absPath);
      if (stat.isDirectory()) {
        return { success: false, output: `Path is a directory, not a file: ${resolved.absPath}` };
      }

      const patternStr = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : null;
      if (patternStr) {
        const needle = parseHexPattern(patternStr);
        if (!needle) {
          return { success: false, output: `Invalid hex pattern "${patternStr}". Provide even-length hex bytes like "7f 45 4c 46" or "9090".` };
        }
        const maxScanBytes = Math.min(stat.size, 16 * 1024 * 1024);
        const fd = fs.openSync(resolved.absPath, 'r');
        try {
          const buf = Buffer.alloc(maxScanBytes);
          const bytesRead = fs.readSync(fd, buf, 0, maxScanBytes, 0);
          const hay = buf.subarray(0, bytesRead);
          const offsets: number[] = [];
          let pos = 0;
          while (offsets.length < 50) {
            const idx = hay.indexOf(needle, pos);
            if (idx === -1) break;
            offsets.push(idx);
            pos = idx + 1;
          }
          if (offsets.length === 0) {
            return { success: true, output: `Pattern ${needle.toString('hex')} not found in first ${bytesRead} bytes of ${resolved.absPath}.` };
          }
          const formatted = offsets.map((o) => `0x${o.toString(16).padStart(8, '0')} (${o})`).join('\n');
          return {
            success: true,
            output: `Found ${offsets.length}${offsets.length >= 50 ? '+' : ''} match(es) for ${needle.toString('hex')} in ${resolved.absPath}:\n${formatted}`,
            metadata: { matchCount: offsets.length, fileSize: stat.size },
          };
        } finally {
          fs.closeSync(fd);
        }
      }

      const rawOffset = Number(args.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      const rawLength = Number(args.length);
      const length = Math.min(
        MAX_HEX_BYTES,
        Math.max(1, Number.isFinite(rawLength) && rawLength > 0 ? Math.floor(rawLength) : DEFAULT_HEX_BYTES),
      );

      if (offset >= stat.size) {
        return { success: true, output: `Offset 0x${offset.toString(16)} (${offset}) is at or beyond EOF (${stat.size} bytes).` };
      }

      const toRead = Math.min(length, stat.size - offset);
      const buf = Buffer.alloc(toRead);
      const fd = fs.openSync(resolved.absPath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      } finally {
        fs.closeSync(fd);
      }

      const header = `=== HEX DUMP: ${resolved.absPath} (offset 0x${offset.toString(16)}, ${bytesRead}/${stat.size} bytes) ===`;
      return {
        success: true,
        output: `${header}\n${formatHexDump(buf.subarray(0, bytesRead), offset)}`,
        metadata: { offset, bytesRead, fileSize: stat.size },
      };
    } catch (err: unknown) {
      return { success: false, output: `hex_inspect failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
};

// ─── 3. rop_gadgets ──────────────────────────────────────────────────────────

export const ropGadgetsTool: ToolDefinition = {
  id: 'rop_gadgets',
  description:
    'Search a binary for ROP gadgets (uses ROPgadget if installed, then ropper, then objdump fallback). ' +
    'Supports optional substring/regex `filter` (e.g. "pop rdi", "syscall", "leave ; ret") and `limit`.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary file to search for ROP gadgets', required: true },
    { name: 'filter', type: 'string', description: 'Optional case-insensitive filter (e.g. "pop rdi", "syscall")', required: false },
    { name: 'limit', type: 'number', description: 'Maximum gadgets to return (default: 50, max: 200)', required: false, default: 50 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const resolved = resolveAllowedBinary(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    const rawLimit = Number(args.limit);
    const limit = Math.min(
      MAX_ROP_GADGETS,
      Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_ROP_GADGETS),
    );
    const filterStr = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim().toLowerCase() : null;

    const filterLines = (lines: string[]): string[] => {
      const matched = filterStr ? lines.filter((l) => l.toLowerCase().includes(filterStr)) : lines;
      return matched.slice(0, limit);
    };

    // 1. Try ROPgadget
    const rg = spawnSync('ROPgadget', ['--binary', resolved.absPath], {
      encoding: 'utf-8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 30000,
    });
    if (!rg.error && rg.status === 0 && rg.stdout) {
      const all = rg.stdout.split('\n').filter((l) => /^0x[0-9a-f]+\s*:/i.test(l.trim()));
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (ROPgadget): ${resolved.absPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
          (selected.length > 0 ? selected.join('\n') : '(no matching gadgets)'),
        metadata: { tool: 'ROPgadget', total: all.length, returned: selected.length },
      };
    }

    // 2. Try ropper
    const rp = spawnSync('ropper', ['--file', resolved.absPath, '--nocolor'], {
      encoding: 'utf-8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 30000,
    });
    if (!rp.error && rp.status === 0 && rp.stdout) {
      const all = rp.stdout.split('\n').filter((l) => /^0x[0-9a-f]+\s*:/i.test(l.trim()));
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (ropper): ${resolved.absPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
          (selected.length > 0 ? selected.join('\n') : '(no matching gadgets)'),
        metadata: { tool: 'ropper', total: all.length, returned: selected.length },
      };
    }

    // 3. Fallback: objdump -d scan for ret/syscall sequences
    const od = spawnSync('objdump', ['-d', resolved.absPath], {
      encoding: 'utf-8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 30000,
    });
    if (!od.error && od.status === 0 && od.stdout) {
      const all = extractGadgetsFromObjdump(od.stdout, 2000);
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (objdump fallback — install ROPgadget/ropper for deeper search): ${resolved.absPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
          (selected.length > 0 ? selected.join('\n') : '(no matching gadgets)'),
        metadata: { tool: 'objdump', total: all.length, returned: selected.length },
      };
    }

    return {
      success: false,
      output: 'rop_gadgets failed: neither ROPgadget, ropper, nor objdump succeeded on this binary.',
    };
  },
};

// ─── 4. heap_analyze ─────────────────────────────────────────────────────────

export const heapAnalyzeTool: ToolDefinition = {
  id: 'heap_analyze',
  description:
    'Inspect the live [heap] memory mapping of a running Linux process by PID (/proc/<pid>/maps and /proc/<pid>/mem) ' +
    'and return its address range, size, and hex dump (mirrors the IDE Heap Visualizer).',
  parameters: [
    { name: 'pid', type: 'number', description: 'Target process ID (positive integer)', required: true },
    { name: 'maxBytes', type: 'number', description: 'Maximum heap bytes to dump (default: 4096, max: 65536)', required: false, default: 4096 },
  ],
  execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
    const rawPid = args.pid;
    const safePid = Math.floor(Number(rawPid));
    if (!Number.isInteger(safePid) || safePid <= 0 || String(safePid) !== String(rawPid ?? '').trim()) {
      return { success: false, output: `Invalid PID: ${String(rawPid)}` };
    }

    const rawMax = Number(args.maxBytes);
    const maxBytes = Math.min(
      MAX_HEAP_BYTES,
      Math.max(16, Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : DEFAULT_HEAP_BYTES),
    );

    try {
      const mapsPath = `/proc/${safePid}/maps`;
      if (!fs.existsSync(mapsPath)) {
        return { success: false, output: `Process ${safePid} not found (no ${mapsPath}).` };
      }
      const maps = fs.readFileSync(mapsPath, 'utf-8');
      const heapLine = maps.split('\n').find((l) => l.includes('[heap]'));
      if (!heapLine) {
        return { success: false, output: `No [heap] region found in ${mapsPath}. Is the process running?` };
      }

      const [range] = heapLine.split(' ');
      const [startHex, endHex] = range.split('-');
      const start = parseInt(startHex, 16);
      const end = parseInt(endHex, 16);
      const totalSize = end - start;
      const readSize = Math.min(totalSize, maxBytes);
      if (!Number.isFinite(start) || !Number.isFinite(readSize) || start < 0 || readSize <= 0) {
        return { success: false, output: `Invalid heap address range: ${range}` };
      }

      let heapBuf: Buffer | null = null;
      let readErr = '';
      try {
        const fd = fs.openSync(`/proc/${safePid}/mem`, 'r');
        try {
          const buf = Buffer.alloc(readSize);
          const n = fs.readSync(fd, buf, 0, readSize, start);
          heapBuf = buf.subarray(0, n);
        } finally {
          fs.closeSync(fd);
        }
      } catch (err: unknown) {
        readErr = err instanceof Error ? err.message : String(err);
      }

      if (!heapBuf) {
        return {
          success: false,
          output:
            `Heap located at 0x${startHex}-0x${endHex} (${totalSize} bytes), ` +
            `but reading /proc/${safePid}/mem failed (requires same UID + ptrace_scope=0 or CAP_SYS_PTRACE): ${readErr}`,
          metadata: { pid: safePid, startAddr: startHex, endAddr: endHex, totalSize },
        };
      }

      return {
        success: true,
        output:
          `=== HEAP DUMP: PID ${safePid} (0x${startHex}-0x${endHex}, showing ${heapBuf.length}/${totalSize} bytes) ===\n` +
          formatHexDump(heapBuf, 0),
        metadata: { pid: safePid, startAddr: startHex, endAddr: endHex, totalSize, readSize: heapBuf.length },
      };
    } catch (err: unknown) {
      return { success: false, output: `heap_analyze failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  },
};

// ─── 5. gdb_run ──────────────────────────────────────────────────────────────

export const gdbRunTool: ToolDefinition = {
  id: 'gdb_run',
  description:
    'Run GDB in batch mode (`gdb -q --nx --batch`) against a binary with an ordered list of debugger commands ' +
    '(e.g. ["info functions", "disas main", "break main", "run", "info registers"]). ' +
    'Executes offline inside the bwrap exploit-lab sandbox when bubblewrap is active.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary to debug with GDB', required: true },
    {
      name: 'commands',
      type: 'string[]',
      description: 'Ordered list of GDB commands to run (each passed via -ex)',
      required: true,
    },
    { name: 'args', type: 'string', description: 'Optional command-line arguments passed to the target binary', required: false },
    { name: 'timeout', type: 'number', description: 'Timeout in milliseconds (default: 15000, max: 60000)', required: false, default: 15000 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const resolved = resolveAllowedBinary(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    const rawCommands = args.commands;
    const commands = Array.isArray(rawCommands)
      ? rawCommands.map((c) => String(c).trim()).filter(Boolean)
      : typeof rawCommands === 'string' && rawCommands.trim()
        ? rawCommands.split('\n').map((c) => c.trim()).filter(Boolean)
        : [];
    if (commands.length === 0) {
      return { success: false, output: 'Missing required parameter: commands (provide one or more GDB commands).' };
    }

    const rawTimeout = Number(args.timeout);
    const timeout = Math.min(
      MAX_GDB_TIMEOUT_MS,
      Math.max(1000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : DEFAULT_GDB_TIMEOUT_MS),
    );

    const gdbArgs = ['-q', '--nx', '--batch'];
    for (const cmd of commands) {
      gdbArgs.push('-ex', cmd);
    }
    const targetArgs = typeof args.args === 'string' && args.args.trim()
      ? args.args.trim().split(/\s+/)
      : [];
    if (targetArgs.length > 0) {
      gdbArgs.push('--args', resolved.absPath, ...targetArgs);
    } else {
      gdbArgs.push(resolved.absPath);
    }

    let executable = 'gdb';
    let spawnArgs = gdbArgs;
    let env: NodeJS.ProcessEnv = scrubbedEnv();

    const backend = resolveSandboxBackend(getSandboxConfig().backend);
    if (backend === 'bwrap') {
      const sandboxed = buildSandboxCommand('gdb', gdbArgs, {
        profile: 'exploit-lab',
        cwd: path.dirname(resolved.absPath),
        backend: 'bwrap',
        allowNetwork: false,
      });
      executable = sandboxed.executable;
      spawnArgs = sandboxed.args;
      env = sandboxed.env;
    }

    const res = spawnSync(executable, spawnArgs, {
      cwd: path.dirname(resolved.absPath),
      env,
      encoding: 'utf-8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });

    if (res.error) {
      const msg = res.error.message;
      if (msg.includes('ENOENT')) {
        return {
          success: false,
          output: executable === 'bwrap'
            ? 'gdb_run failed: bwrap not found — install bubblewrap or switch sandbox backend.'
            : 'gdb_run failed: gdb not found in PATH — install gdb to debug binaries.',
        };
      }
      if ((res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
        const partial = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
        return {
          success: false,
          output: `gdb_run timed out after ${timeout}ms.${partial ? `\n\nPartial output:\n${partial}` : ''}`,
          metadata: { timedOut: true },
        };
      }
      return { success: false, output: `gdb_run failed: ${msg}` };
    }

    const combined = [res.stdout?.trim(), res.stderr?.trim() ? `STDERR:\n${res.stderr.trim()}` : '']
      .filter(Boolean)
      .join('\n\n');

    return {
      success: res.status === 0,
      output: combined || '(no output)',
      metadata: { exitCode: res.status, sandboxed: backend === 'bwrap' },
    };
  },
};

export const reverseEngineeringTools: ToolDefinition[] = [
  callgraphAnalyzeTool,
  hexInspectTool,
  ropGadgetsTool,
  heapAnalyzeTool,
  gdbRunTool,
];
