import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/**
 * Safely execute a command using execFileSync (no shell interpolation).
 * Returns stdout or a descriptive error/fallback string.
 */
function safeExecFile(command: string, args: string[], cwd?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: 'utf-8',
      maxBuffer: 5 * 1024 * 1024,
      timeout: 15000,
      cwd,
    }).trim();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ENOENT') || msg.includes('not found')) {
      return '(tool not installed)';
    }
    return `(error: ${msg.slice(0, 200)})`;
  }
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
function parseSecurityFlags(binaryPath: string): string {
  const lines: string[] = [];

  // RELRO check
  const programHeaders = safeExecFile('readelf', ['-l', binaryPath]);
  if (programHeaders.includes('GNU_RELRO')) {
    const dynamicSection = safeExecFile('readelf', ['-d', binaryPath]);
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
    const stackLine = programHeaders.split('\n').find(l => l.includes('GNU_STACK'));
    if (stackLine && !stackLine.includes('RWE')) {
      lines.push('NX:       Enabled');
    } else {
      lines.push('NX:       Disabled (executable stack)');
    }
  } else {
    lines.push('NX:       Unknown (no GNU_STACK segment)');
  }

  // PIE check
  const elfHeader = safeExecFile('readelf', ['-h', binaryPath]);
  if (elfHeader.includes('DYN (Shared object file)') || elfHeader.includes('DYN (Position-Independent Executable)')) {
    lines.push('PIE:      Enabled');
  } else {
    lines.push('PIE:      Disabled');
  }

  // Stack canary check
  const symbols = safeExecFile('nm', ['-D', binaryPath]);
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

    const sections: string[] = [];

    // 1. File type
    const fileType = safeExecFile('file', [binaryPath]);
    sections.push(`=== FILE TYPE ===\n${fileType}`);

    // 2. Security flags
    const secFlags = parseSecurityFlags(binaryPath);
    sections.push(`=== SECURITY FLAGS ===\n${secFlags}`);

    // 3. ELF header summary
    const elfHeader = safeExecFile('readelf', ['-h', binaryPath]);
    if (!elfHeader.startsWith('(')) {
      sections.push(`=== ELF HEADER ===\n${elfHeader}`);
    }

    // 4. PLT imports — run objdump and filter in JS (no shell pipe)
    const objdumpRaw = safeExecFile('objdump', ['-d', binaryPath]);
    if (objdumpRaw && !objdumpRaw.startsWith('(')) {
      const pltImports = grepLines(objdumpRaw, /@plt>:/, 40);
      if (pltImports) {
        sections.push(`=== IMPORTS (PLT) ===\n${pltImports}`);
      }
    }

    // 5. Dynamic symbols — run nm and limit in JS
    const dynSymbolsRaw = safeExecFile('nm', ['-D', binaryPath]);
    if (dynSymbolsRaw && !dynSymbolsRaw.startsWith('(')) {
      sections.push(`=== DYNAMIC SYMBOLS ===\n${headLines(dynSymbolsRaw, 50)}`);
    }

    // 6. Interesting strings — run strings and filter in JS
    const stringsRaw = safeExecFile('strings', [binaryPath]);
    if (stringsRaw && !stringsRaw.startsWith('(')) {
      const interestingPattern = /flag|win|sh|\/bin|cat|system|execve|printf|scanf|gets|strcpy|strcat|sprintf|%s|%p|%x|%n|password|secret|key|admin|root|shell|vulnerable|overflow|buffer/i;
      const interestingStrings = grepLines(stringsRaw, interestingPattern, 40);
      if (interestingStrings) {
        sections.push(`=== INTERESTING STRINGS ===\n${interestingStrings}`);
      }
    }

    // 7. Sections overview
    const sectionHeaders = safeExecFile('readelf', ['-S', binaryPath]);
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
