import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { runUnifiedCommand } from '../../sandbox/unified-bash-runner';

/**
 * Execute an external binary-analysis command through the unified sandboxed
 * bash runner (argv-safe, bwrap-isolated, systemd-attributed, audited).
 */
async function safeExecFile(
  command: string,
  args: string[],
  ctx: ToolContext,
  readOnlyGrantedPaths?: string[],
): Promise<string> {
  const res = await runUnifiedCommand(command, args, {
    toolId: 'binary_analyze',
    cwd: ctx.cwd,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    readOnlyGrantedPaths,
    timeoutMs: 15000,
    maxBuffer: 5 * 1024 * 1024,
    signal: ctx.abort,
  });
  if (res.aborted) return '(aborted)';
  if (res.timedOut) return '(error: timed out)';
  if (res.error || res.exitCode !== 0) {
    const msg = res.error?.message || res.stderr.trim() || `exit code ${String(res.exitCode)}`;
    if (res.exitCode === 127 || msg.includes('ENOENT') || msg.includes('not found')) {
      return '(tool not installed)';
    }
    return `(error: ${msg.slice(0, 200)})`;
  }
  return res.stdout.trim();
}

/**
 * Take the first N lines from a string.
 */
function headLines(text: string, n: number): string {
  return text.split('\n').slice(0, n).join('\n');
}

/**
 * Filter lines matching a regex pattern.
 */
function grepLines(text: string, pattern: RegExp, limit: number): string {
  const matches: string[] = [];
  for (const line of text.split('\n')) {
    if (pattern.test(line)) {
      matches.push(line);
      if (matches.length >= limit) break;
    }
  }
  return matches.join('\n');
}

/**
 * Parse readelf output for security flags (RELRO, NX/Stack, PIE, Canary).
 */
async function parseSecurityFlags(
  binaryPath: string,
  ctx: ToolContext,
  readOnlyGrantedPaths?: string[],
): Promise<string> {
  const lines: string[] = [];

  // RELRO check
  const programHeaders = await safeExecFile('readelf', ['-l', binaryPath], ctx, readOnlyGrantedPaths);
  if (ctx.abort?.aborted) return '';
  if (programHeaders.includes('GNU_RELRO')) {
    const dynamicSection = await safeExecFile('readelf', ['-d', binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return '';
    if (dynamicSection.includes('BIND_NOW')) {
      lines.push('RELRO:    Full RELRO');
    } else {
      lines.push('RELRO:    Partial RELRO');
    }
  } else {
    lines.push('RELRO:    No RELRO');
  }

  // NX (No-Execute / Stack protection)
  if (programHeaders.includes('GNU_STACK')) {
    const stackLine = programHeaders.split('\n').find((l) => l.includes('GNU_STACK'));
    if (stackLine && !stackLine.includes('RWE')) {
      lines.push('NX:       Enabled');
    } else {
      lines.push('NX:       Disabled (executable stack)');
    }
  } else {
    lines.push('NX:       Unknown (no GNU_STACK segment)');
  }

  // PIE check
  const elfHeader = await safeExecFile('readelf', ['-h', binaryPath], ctx, readOnlyGrantedPaths);
  if (ctx.abort?.aborted) return '';
  if (elfHeader.includes('DYN (Shared object file)') || elfHeader.includes('DYN (Position-Independent Executable)')) {
    lines.push('PIE:      Enabled');
  } else {
    lines.push('PIE:      Disabled');
  }

  // Stack canary check
  const symbols = await safeExecFile('nm', ['-D', binaryPath], ctx, readOnlyGrantedPaths);
  if (ctx.abort?.aborted) return '';
  if (symbols.includes('__stack_chk_fail')) {
    lines.push('CANARY:   Enabled');
  } else {
    lines.push('CANARY:   Disabled');
  }

  // FORTIFY check
  if (symbols.includes('__fortify') || symbols.includes('_chk@')) {
    lines.push('FORTIFY:  Enabled');
  } else {
    lines.push('FORTIFY:  Not detected');
  }

  return lines.join('\n');
}

export const binaryAnalyzeTool: ToolDefinition = {
  id: 'binary_analyze',
  description:
    'Analyze a binary file for security properties. Checks RELRO, NX, PIE, Stack Canary, FORTIFY. ' +
    'Also extracts PLT imports, dynamic symbols, and interesting strings. ' +
    'Requires readelf, objdump, nm, strings, and file commands (standard on Kali Linux).',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary file to analyze', required: true },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const rawPath = args.path as string | undefined;
    if (!rawPath) {
      return { success: false, output: 'Missing required parameter: path' };
    }

    const binaryPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
    // Working directory, or the temp folder; anything else needs the path-jail override.
    if (!isPathAllowed(binaryPath, ctx)) {
      return { success: false, output: pathDeniedMessage(String(rawPath ?? '.'), ctx, 'path') };
    }

    if (!fs.existsSync(binaryPath)) {
      return { success: false, output: `File not found: ${binaryPath}` };
    }

    const binaryDir = path.dirname(binaryPath);
    const rel = path.relative(ctx.cwd, binaryDir);
    const readOnlyGrantedPaths = rel.startsWith('..') || path.isAbsolute(rel) ? [binaryDir] : undefined;

    const abortedResult = (): ToolResult => ({
      success: false,
      output: 'binary_analyze aborted.',
      metadata: { aborted: true, path: binaryPath },
    });

    if (ctx.abort?.aborted) return abortedResult();

    const sections: string[] = [];

    // 1. File type
    const fileType = await safeExecFile('file', [binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    sections.push(`=== FILE TYPE ===\n${fileType}`);

    // 2. Security flags
    const secFlags = await parseSecurityFlags(binaryPath, ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    sections.push(`=== SECURITY FLAGS ===\n${secFlags}`);

    // 3. ELF header summary
    const elfHeader = await safeExecFile('readelf', ['-h', binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    if (!elfHeader.startsWith('(')) {
      sections.push(`=== ELF HEADER ===\n${elfHeader}`);
    }

    // 4. PLT imports — run objdump and filter in JS (no shell pipe)
    const objdumpRaw = await safeExecFile('objdump', ['-d', binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    if (objdumpRaw && !objdumpRaw.startsWith('(')) {
      const pltImports = grepLines(objdumpRaw, /@plt>:/, 40);
      if (pltImports) {
        sections.push(`=== IMPORTS (PLT) ===\n${pltImports}`);
      }
    }

    // 5. Dynamic symbols — run nm and limit in JS
    const dynSymbolsRaw = await safeExecFile('nm', ['-D', binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    if (dynSymbolsRaw && !dynSymbolsRaw.startsWith('(')) {
      sections.push(`=== DYNAMIC SYMBOLS ===\n${headLines(dynSymbolsRaw, 50)}`);
    }

    // 6. Interesting strings — run strings and filter in JS
    const stringsRaw = await safeExecFile('strings', [binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    if (stringsRaw && !stringsRaw.startsWith('(')) {
      const interestingPattern = /flag|win|sh|\/bin|cat|system|execve|printf|scanf|gets|strcpy|strcat|sprintf|%s|%p|%x|%n|password|secret|key|admin|root|shell|vulnerable|overflow|buffer/i;
      const interestingStrings = grepLines(stringsRaw, interestingPattern, 40);
      if (interestingStrings) {
        sections.push(`=== INTERESTING STRINGS ===\n${interestingStrings}`);
      }
    }

    // 7. Sections overview
    const sectionHeaders = await safeExecFile('readelf', ['-S', binaryPath], ctx, readOnlyGrantedPaths);
    if (ctx.abort?.aborted) return abortedResult();
    if (sectionHeaders && !sectionHeaders.startsWith('(')) {
      sections.push(`=== SECTIONS ===\n${headLines(sectionHeaders, 40)}`);
    }

    const output = sections.join('\n\n');
    return {
      success: true,
      output: output || 'No analysis output produced. Ensure the file is a valid ELF binary.',
      metadata: { path: binaryPath },
    };
  },
};
