import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { processRegistry } from '../../process-registry';
import { permissionStore } from '../permission-store';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import {
  buildSandboxCommand,
  buildScrubbedEnv,
  resolveSandboxBackend,
} from '../../sandbox/execution-backend';
import { getSandboxConfig } from '../../sandbox/sandbox-config';

const MAX_HEX_BYTES = 4096;
const DEFAULT_HEX_BYTES = 256;
const MAX_HEX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_HEAP_BYTES = 65536;
const DEFAULT_HEAP_BYTES = 4096;
const MAX_ROP_GADGETS = 200;
const DEFAULT_ROP_GADGETS = 50;
const DEFAULT_CALLGRAPH_DISPLAY_LIMIT = 150;
const DEFAULT_GDB_TIMEOUT_MS = 15000;
const MAX_GDB_TIMEOUT_MS = 60000;

interface SubprocessResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  error?: NodeJS.ErrnoException;
}

/**
 * Execute a subprocess asynchronously without blocking the event loop, with
 * `processRegistry` tracking, output capping, and process-group SIGTERM/SIGKILL
 * cleanup on both `signal` abort and `timeoutMs`.
 */
export function runSubprocessAsync(
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer: number;
    signal?: AbortSignal;
  },
): Promise<SubprocessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, aborted: true });
  }

  return new Promise((resolve) => {
    const ownGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env ?? buildScrubbedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: ownGroup,
      });
    } catch (err: unknown) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: null,
        timedOut: false,
        aborted: false,
        error: err as NodeJS.ErrnoException,
      });
      return;
    }

    processRegistry.register(child);

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (sig: NodeJS.Signals): void => {
      if (ownGroup && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Process group already gone — fall through to child.kill
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already exited
      }
    };

    const terminateChild = (): void => {
      killGroup('SIGTERM');
      killEscalationTimer = setTimeout(() => {
        killGroup('SIGKILL');
      }, 300);
      if (typeof killEscalationTimer.unref === 'function') {
        killEscalationTimer.unref();
      }
    };

    const appendCapped = (buf: Buffer, target: 'out' | 'err'): void => {
      if (target === 'out') {
        if (stdoutBytes >= options.maxBuffer) return;
        const remaining = options.maxBuffer - stdoutBytes;
        if (buf.length > remaining) {
          stdout += buf.toString('utf-8', 0, remaining);
          stdoutBytes = options.maxBuffer;
        } else {
          stdout += buf.toString('utf-8');
          stdoutBytes += buf.length;
        }
      } else {
        if (stderrBytes >= options.maxBuffer) return;
        const remaining = options.maxBuffer - stderrBytes;
        if (buf.length > remaining) {
          stderr += buf.toString('utf-8', 0, remaining);
          stderrBytes = options.maxBuffer;
        } else {
          stderr += buf.toString('utf-8');
          stderrBytes += buf.length;
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => appendCapped(chunk, 'out'));
    child.stderr?.on('data', (chunk: Buffer) => appendCapped(chunk, 'err'));

    const cleanup = (): void => {
      clearTimeout(timer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      options.signal?.removeEventListener('abort', onAbort);
      processRegistry.unregister(child);
    };

    const finish = (exitCode: number | null, error?: NodeJS.ErrnoException): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ stdout, stderr, exitCode, timedOut, aborted, error });
    };

    const onAbort = (): void => {
      aborted = true;
      terminateChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, options.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err: NodeJS.ErrnoException) => finish(null, err));
    child.on('close', (code: number | null) => finish(code));
  });
}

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
export function parseCallGraphFromObjdump(raw: string, maxNodes = Number.POSITIVE_INFINITY): CallGraphNode[] {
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

  const allNodes = Array.from(functions.entries())
    .filter(([name]) => !name.endsWith('@plt'))
    .map(([name, d]) => ({
      name,
      address: d.address,
      calls: d.calls.filter((c) => functions.has(c)),
      size: d.size,
    }));

  return Number.isFinite(maxNodes) ? allNodes.slice(0, maxNodes) : allNodes;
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

/**
 * Resolve, canonicalize (following symlinks), revalidate against the path jail,
 * and verify that the target is a regular file (rejecting directories, FIFOs,
 * sockets, and device nodes).
 */
async function resolveAllowedRegularFile(
  rawPath: string | undefined,
  ctx: ToolContext,
): Promise<{ ok: true; realPath: string; stat: fs.Stats } | { ok: false; result: ToolResult }> {
  if (!rawPath || !rawPath.trim()) {
    return { ok: false, result: { success: false, output: 'Missing required parameter: path' } };
  }
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
  if (!isPathAllowed(absPath, ctx)) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(String(rawPath), ctx, 'path') } };
  }

  let realPath: string;
  try {
    realPath = await fs.promises.realpath(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: false, result: { success: false, output: `File not found: ${absPath}` } };
    }
    return {
      ok: false,
      result: { success: false, output: `Cannot access path ${absPath}: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  // Revalidate canonicalized symlink target against the path jail.
  if (!isPathAllowed(realPath, ctx)) {
    return { ok: false, result: { success: false, output: pathDeniedMessage(realPath, ctx, 'path') } };
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(realPath);
  } catch (err: unknown) {
    return {
      ok: false,
      result: { success: false, output: `Cannot stat ${realPath}: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  if (!stat.isFile()) {
    const kind = stat.isDirectory()
      ? 'directory'
      : stat.isFIFO()
        ? 'FIFO (named pipe)'
        : stat.isSocket()
          ? 'socket'
          : stat.isCharacterDevice() || stat.isBlockDevice()
            ? 'device node'
            : 'special file';
    return {
      ok: false,
      result: { success: false, output: `Refusing to inspect non-regular file (${kind}): ${realPath}` },
    };
  }

  return { ok: true, realPath, stat };
}

function isWithinDir(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Verify that a target Linux PID belongs to the current OS user AND to the
 * active workspace (or approved extra directories) via `/proc/<pid>/status`,
 * `exe`, and `cwd`. Refuses self-inspection and unrelated host processes.
 */
async function verifyPidInWorkspaceScope(
  pid: number,
  ctx: ToolContext,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (pid === process.pid) {
    return { ok: false, reason: `Refusing to inspect PID ${pid}: cannot inspect the host agent/IDE process itself.` };
  }

  const statusPath = `/proc/${pid}/status`;
  let statusText: string;
  try {
    statusText = await fs.promises.readFile(statusPath, 'utf-8');
  } catch {
    return { ok: false, reason: `Process ${pid} not found (no ${statusPath}).` };
  }

  // Verify process UID matches current user when available.
  if (typeof process.getuid === 'function') {
    const myUid = process.getuid();
    const uidLine = statusText.split('\n').find((l) => l.startsWith('Uid:'));
    if (uidLine) {
      const uids = uidLine.replace(/^Uid:\s*/, '').trim().split(/\s+/).map(Number);
      if (uids.length > 0 && Number.isFinite(uids[0]) && uids[0] !== myUid) {
        return { ok: false, reason: `Refusing to inspect PID ${pid}: process belongs to another user (uid ${uids[0]} != ${myUid}).` };
      }
    }
  }

  let canonicalWorkspace: string;
  try {
    canonicalWorkspace = await fs.promises.realpath(ctx.cwd);
  } catch {
    canonicalWorkspace = path.resolve(ctx.cwd);
  }

  const probeLink = async (linkPath: string): Promise<string | null> => {
    try {
      return await fs.promises.realpath(linkPath);
    } catch {
      return null;
    }
  };

  const [exePath, procCwd] = await Promise.all([
    probeLink(`/proc/${pid}/exe`),
    probeLink(`/proc/${pid}/cwd`),
  ]);

  if (!exePath && !procCwd) {
    return {
      ok: false,
      reason: `Refusing to inspect PID ${pid}: could not verify process identity (/proc/${pid}/exe and /proc/${pid}/cwd are unreadable).`,
    };
  }

  const inAllowedRoot = (p: string | null): boolean =>
    p !== null && (isWithinDir(p, canonicalWorkspace) || permissionStore.isPathGranted(p, 'read'));

  if (!inAllowedRoot(exePath) && !inAllowedRoot(procCwd)) {
    return {
      ok: false,
      reason:
        `Refusing to inspect PID ${pid}: target process (exe=${exePath ?? 'unknown'}, cwd=${procCwd ?? 'unknown'}) ` +
        `does not belong to the active workspace (${canonicalWorkspace}).`,
    };
  }

  return { ok: true };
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
    const resolved = await resolveAllowedRegularFile(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    const res = await runSubprocessAsync('objdump', ['-d', resolved.realPath], {
      cwd: path.dirname(resolved.realPath),
      timeoutMs: 30000,
      maxBuffer: 20 * 1024 * 1024,
      signal: ctx.abort,
    });
    if (res.aborted) return { success: false, output: 'callgraph_analyze aborted.' };
    if (res.timedOut) return { success: false, output: 'callgraph_analyze timed out after 30000ms.' };
    if (res.error || res.exitCode !== 0) {
      const detail = res.error?.message || res.stderr.trim() || `objdump exited with code ${String(res.exitCode)}`;
      return { success: false, output: `callgraph_analyze failed: ${detail}` };
    }

    // Parse ALL functions from the bounded objdump output so filtered lookups
    // and caller resolution include functions beyond index 150.
    const allNodes = parseCallGraphFromObjdump(res.stdout, Number.POSITIVE_INFINITY);
    if (allNodes.length === 0) {
      return { success: true, output: `No functions discovered in ${resolved.realPath}.` };
    }

    const fnFilter = typeof args.function === 'string' && args.function.trim() ? args.function.trim() : null;
    if (fnFilter) {
      const lower = fnFilter.toLowerCase();
      const matches = allNodes.filter((n) => n.name.toLowerCase().includes(lower));
      if (matches.length === 0) {
        return { success: true, output: `No function matching "${fnFilter}" found in ${resolved.realPath} (${allNodes.length} functions indexed).` };
      }
      const lines: string[] = [`=== CALL GRAPH FILTER: "${fnFilter}" (${resolved.realPath}) ===`];
      for (const n of matches.slice(0, DEFAULT_CALLGRAPH_DISPLAY_LIMIT)) {
        const callers = allNodes.filter((other) => other.calls.includes(n.name)).map((other) => other.name);
        lines.push(`• ${n.name} @ 0x${n.address} (${n.size} lines)`);
        lines.push(`  Callers (${callers.length}): ${callers.length > 0 ? callers.join(', ') : '(none)'}`);
        lines.push(`  Callees (${n.calls.length}): ${n.calls.length > 0 ? n.calls.join(', ') : '(none)'}`);
      }
      return {
        success: true,
        output: lines.join('\n'),
        metadata: { functionCount: allNodes.length, matchedCount: matches.length },
      };
    }

    const displayed = allNodes.slice(0, DEFAULT_CALLGRAPH_DISPLAY_LIMIT);
    const lines = [
      `=== CALL GRAPH: ${resolved.realPath} (${displayed.length}${allNodes.length > displayed.length ? `/${allNodes.length}` : ''} functions) ===`,
      ...displayed.map((n) => `0x${n.address}  ${n.name} (${n.size}L) -> ${n.calls.length > 0 ? n.calls.join(', ') : '(leaf)'}`),
    ];
    return { success: true, output: lines.join('\n'), metadata: { functionCount: allNodes.length } };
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
    const resolved = await resolveAllowedRegularFile(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    const openFlags = fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    let fh: fs.promises.FileHandle | undefined;
    try {
      fh = await fs.promises.open(resolved.realPath, openFlags);
      // Re-verify via fstat on the opened descriptor to prevent TOCTOU swaps with FIFOs/devices.
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) {
        return { success: false, output: `Refusing to inspect non-regular file: ${resolved.realPath}` };
      }

      const patternStr = typeof args.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : null;
      if (patternStr) {
        const needle = parseHexPattern(patternStr);
        if (!needle) {
          return { success: false, output: `Invalid hex pattern "${patternStr}". Provide even-length hex bytes like "7f 45 4c 46" or "9090".` };
        }
        const maxScanBytes = Math.min(fdStat.size, MAX_HEX_SCAN_BYTES);
        const buf = Buffer.alloc(maxScanBytes);
        const { bytesRead } = await fh.read(buf, 0, maxScanBytes, 0);
        if (ctx.abort?.aborted) {
          return { success: false, output: 'hex_inspect aborted.' };
        }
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
          return { success: true, output: `Pattern ${needle.toString('hex')} not found in first ${bytesRead} bytes of ${resolved.realPath}.` };
        }
        const formatted = offsets.map((o) => `0x${o.toString(16).padStart(8, '0')} (${o})`).join('\n');
        return {
          success: true,
          output: `Found ${offsets.length}${offsets.length >= 50 ? '+' : ''} match(es) for ${needle.toString('hex')} in ${resolved.realPath}:\n${formatted}`,
          metadata: { matchCount: offsets.length, fileSize: fdStat.size },
        };
      }

      const rawOffset = Number(args.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      const rawLength = Number(args.length);
      const length = Math.min(
        MAX_HEX_BYTES,
        Math.max(1, Number.isFinite(rawLength) && rawLength > 0 ? Math.floor(rawLength) : DEFAULT_HEX_BYTES),
      );

      if (offset >= fdStat.size) {
        return { success: true, output: `Offset 0x${offset.toString(16)} (${offset}) is at or beyond EOF (${fdStat.size} bytes).` };
      }

      const toRead = Math.min(length, fdStat.size - offset);
      const buf = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);

      const header = `=== HEX DUMP: ${resolved.realPath} (offset 0x${offset.toString(16)}, ${bytesRead}/${fdStat.size} bytes) ===`;
      return {
        success: true,
        output: `${header}\n${formatHexDump(buf.subarray(0, bytesRead), offset)}`,
        metadata: { offset, bytesRead, fileSize: fdStat.size },
      };
    } catch (err: unknown) {
      return { success: false, output: `hex_inspect failed: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      if (fh) {
        try { await fh.close(); } catch { /* already closed */ }
      }
    }
  },
};

// ─── 3. rop_gadgets ──────────────────────────────────────────────────────────

export const ropGadgetsTool: ToolDefinition = {
  id: 'rop_gadgets',
  description:
    'Search a binary for ROP gadgets (uses ROPgadget if installed, then ropper, then objdump fallback). ' +
    'Supports optional case-insensitive `filter` (e.g. "pop rdi", "syscall", "leave ; ret") and `limit`.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary file to search for ROP gadgets', required: true },
    { name: 'filter', type: 'string', description: 'Optional case-insensitive filter (e.g. "pop rdi", "syscall")', required: false },
    { name: 'limit', type: 'number', description: 'Maximum gadgets to return (default: 50, max: 200)', required: false, default: 50 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const resolved = await resolveAllowedRegularFile(args.path as string | undefined, ctx);
    if (!resolved.ok) return resolved.result;

    const rawLimit = Number(args.limit);
    const limit = Math.min(
      MAX_ROP_GADGETS,
      Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_ROP_GADGETS),
    );
    const filterStr = typeof args.filter === 'string' && args.filter.trim() ? args.filter.trim().toLowerCase() : null;
    const cwd = path.dirname(resolved.realPath);

    const filterLines = (lines: string[]): string[] => {
      const matched = filterStr ? lines.filter((l) => l.toLowerCase().includes(filterStr)) : lines;
      return matched.slice(0, limit);
    };

    // 1. Try ROPgadget
    const rg = await runSubprocessAsync('ROPgadget', ['--binary', resolved.realPath], {
      cwd,
      timeoutMs: 30000,
      maxBuffer: 20 * 1024 * 1024,
      signal: ctx.abort,
    });
    if (rg.aborted) return { success: false, output: 'rop_gadgets aborted.' };
    if (!rg.error && !rg.timedOut && rg.exitCode === 0 && rg.stdout) {
      const all = rg.stdout.split('\n').filter((l) => /^0x[0-9a-f]+\s*:/i.test(l.trim()));
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (ROPgadget): ${resolved.realPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
          (selected.length > 0 ? selected.join('\n') : '(no matching gadgets)'),
        metadata: { tool: 'ROPgadget', total: all.length, returned: selected.length },
      };
    }

    // 2. Try ropper
    const rp = await runSubprocessAsync('ropper', ['--file', resolved.realPath, '--nocolor'], {
      cwd,
      timeoutMs: 30000,
      maxBuffer: 20 * 1024 * 1024,
      signal: ctx.abort,
    });
    if (rp.aborted) return { success: false, output: 'rop_gadgets aborted.' };
    if (!rp.error && !rp.timedOut && rp.exitCode === 0 && rp.stdout) {
      const all = rp.stdout.split('\n').filter((l) => /^0x[0-9a-f]+\s*:/i.test(l.trim()));
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (ropper): ${resolved.realPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
          (selected.length > 0 ? selected.join('\n') : '(no matching gadgets)'),
        metadata: { tool: 'ropper', total: all.length, returned: selected.length },
      };
    }

    // 3. Fallback: objdump -d scan for ret/syscall sequences
    const od = await runSubprocessAsync('objdump', ['-d', resolved.realPath], {
      cwd,
      timeoutMs: 30000,
      maxBuffer: 20 * 1024 * 1024,
      signal: ctx.abort,
    });
    if (od.aborted) return { success: false, output: 'rop_gadgets aborted.' };
    if (od.timedOut) return { success: false, output: 'rop_gadgets timed out after 30000ms.' };
    if (!od.error && od.exitCode === 0 && od.stdout) {
      const all = extractGadgetsFromObjdump(od.stdout, 2000);
      const selected = filterLines(all);
      return {
        success: true,
        output:
          `=== ROP GADGETS (objdump fallback — install ROPgadget/ropper for deeper search): ${resolved.realPath} (${selected.length}/${all.length} shown${filterStr ? `, filter="${filterStr}"` : ''}) ===\n` +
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
    'Inspect the live [heap] memory mapping of a running Linux process owned by the current user within the active workspace ' +
    '(/proc/<pid>/maps and /proc/<pid>/mem) and return its address range, size, and hex dump.',
  parameters: [
    { name: 'pid', type: 'number', description: 'Target process ID (positive integer belonging to the active workspace)', required: true },
    { name: 'maxBytes', type: 'number', description: 'Maximum heap bytes to dump (default: 4096, max: 65536)', required: false, default: 4096 },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPid = args.pid;
    const safePid = Math.floor(Number(rawPid));
    if (!Number.isInteger(safePid) || safePid <= 0 || String(safePid) !== String(rawPid ?? '').trim()) {
      return { success: false, output: `Invalid PID: ${String(rawPid)}` };
    }

    const scopeCheck = await verifyPidInWorkspaceScope(safePid, ctx);
    if (!scopeCheck.ok) {
      return { success: false, output: scopeCheck.reason };
    }

    const rawMax = Number(args.maxBytes);
    const maxBytes = Math.min(
      MAX_HEAP_BYTES,
      Math.max(16, Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : DEFAULT_HEAP_BYTES),
    );

    try {
      const mapsPath = `/proc/${safePid}/maps`;
      const maps = await fs.promises.readFile(mapsPath, 'utf-8');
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
      let fh: fs.promises.FileHandle | undefined;
      try {
        fh = await fs.promises.open(`/proc/${safePid}/mem`, 'r');
        const buf = Buffer.alloc(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, start);
        heapBuf = buf.subarray(0, bytesRead);
      } catch (err: unknown) {
        readErr = err instanceof Error ? err.message : String(err);
      } finally {
        if (fh) {
          try { await fh.close(); } catch { /* already closed */ }
        }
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
    'Requires an isolated sandbox backend (bwrap, podman, or docker) so debugger commands run offline with protected paths excluded.',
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
    const resolved = await resolveAllowedRegularFile(args.path as string | undefined, ctx);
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

    const cfg = getSandboxConfig();
    const configuredBackend = cfg.backend;
    const resolvedBackend = resolveSandboxBackend(configuredBackend);

    // Fail closed if an isolated backend was explicitly selected but unavailable.
    if (
      (configuredBackend === 'bwrap' || configuredBackend === 'podman' || configuredBackend === 'docker') &&
      resolvedBackend !== configuredBackend
    ) {
      return {
        success: false,
        output: `gdb_run refused: configured sandbox backend "${configuredBackend}" is unavailable (will not fall back to host).`,
      };
    }

    // GDB commands can run arbitrary shell/file operations (`shell`, `dump`, `source`, etc.),
    // so refuse execution unless an isolated filesystem/network boundary is active.
    if (resolvedBackend !== 'bwrap' && resolvedBackend !== 'podman' && resolvedBackend !== 'docker') {
      return {
        success: false,
        output:
          `gdb_run refused: requires an isolated sandbox backend (bwrap, podman, or docker) to exclude protected paths and network access ` +
          `(current backend resolved to "${resolvedBackend}"). Install bubblewrap, podman, or docker in Settings ▸ Sandbox.`,
      };
    }

    const rawTimeout = Number(args.timeout);
    const timeoutMs = Math.min(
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
      gdbArgs.push('--args', resolved.realPath, ...targetArgs);
    } else {
      gdbArgs.push(resolved.realPath);
    }

    let built;
    try {
      // Mount ONLY the canonicalized binary read-only (single-file bind in exploit-lab)
      // so GDB cannot read unrelated workspace files or protected host paths.
      built = buildSandboxCommand('gdb', gdbArgs, {
        profile: 'exploit-lab',
        cwd: resolved.realPath,
        backend: resolvedBackend,
        allowNetwork: false,
        containerImage: cfg.containerImage,
      });
    } catch (err: unknown) {
      return {
        success: false,
        output: `gdb_run refused by sandbox: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const res = await runSubprocessAsync(built.executable, built.args, {
      cwd: os.tmpdir(),
      env: built.env,
      timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal: ctx.abort,
    });

    if (res.aborted) {
      return { success: false, output: 'gdb_run aborted.', metadata: { aborted: true, sandboxBackend: resolvedBackend } };
    }
    if (res.timedOut) {
      const partial = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      return {
        success: false,
        output: `gdb_run timed out after ${timeoutMs}ms.${partial ? `\n\nPartial output:\n${partial}` : ''}`,
        metadata: { timedOut: true, sandboxBackend: resolvedBackend },
      };
    }
    if (res.error) {
      const msg = res.error.message;
      if (msg.includes('ENOENT')) {
        return {
          success: false,
          output: `gdb_run failed: "${built.executable}" not found in PATH.`,
        };
      }
      return { success: false, output: `gdb_run failed: ${msg}` };
    }

    const combined = [res.stdout.trim(), res.stderr.trim() ? `STDERR:\n${res.stderr.trim()}` : '']
      .filter(Boolean)
      .join('\n\n');

    return {
      success: res.exitCode === 0,
      output: combined || '(no output)',
      metadata: { exitCode: res.exitCode, sandboxed: true, sandboxBackend: resolvedBackend },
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
