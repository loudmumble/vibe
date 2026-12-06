import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';

/**
 * Safely execute a command using execFileSync (no shell interpolation).
 */
function safeExecFile(command: string, args: string[], options?: { maxBuffer?: number; timeout?: number }): string {
  try {
    return execFileSync(command, args, {
      encoding: 'utf-8',
      maxBuffer: options?.maxBuffer ?? 5 * 1024 * 1024,
      timeout: options?.timeout ?? 15000,
    }).trim();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('ENOENT') || msg.includes('not found')) {
      return '';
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
 * Try to find the Ghidra headless analyzer.
 */
function findGhidraHeadless(ghidraHome?: string): string | null {
  const ctxHome = ghidraHome?.trim();
  const envHome = process.env.GHIDRA_HOME?.trim();
  const candidates = [
    ctxHome ? path.join(ctxHome, 'support/analyzeHeadless') : '',
    envHome && envHome !== ctxHome ? path.join(envHome, 'support/analyzeHeadless') : '',
    '/opt/ghidra/support/analyzeHeadless',
    '/usr/share/ghidra/support/analyzeHeadless',
    path.join(os.homedir(), 'ghidra/support/analyzeHeadless'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * objdump + readelf fallback analysis (no shell interpolation).
 */
function fallbackAnalysis(binaryPath: string): { output: string; method: string } {
  const sections: string[] = [];

  // Disassembly (limited to first 5000 lines)
  const disasm = safeExecFile('objdump', ['-d', binaryPath], { maxBuffer: 20 * 1024 * 1024, timeout: 30000 });
  if (disasm && !disasm.startsWith('(error')) {
    sections.push(`=== DISASSEMBLY (objdump -d) ===\n${headLines(disasm, 5000)}`);
  } else if (disasm.startsWith('(error')) {
    sections.push(`=== DISASSEMBLY ===\n${disasm}`);
  }

  // ELF headers
  const headers = safeExecFile('readelf', ['-h', binaryPath]);
  if (headers && !headers.startsWith('(error')) {
    sections.push(`=== ELF HEADER ===\n${headers}`);
  }

  // Section headers
  const sectionHeaders = safeExecFile('readelf', ['-S', binaryPath]);
  if (sectionHeaders && !sectionHeaders.startsWith('(error')) {
    sections.push(`=== SECTIONS ===\n${sectionHeaders}`);
  }

  // Strings (first 100 lines)
  const strings = safeExecFile('strings', [binaryPath]);
  if (strings && !strings.startsWith('(error')) {
    sections.push(`=== STRINGS ===\n${headLines(strings, 100)}`);
  }

  return {
    output: sections.join('\n\n'),
    method: 'objdump/readelf',
  };
}

export const decompileTool: ToolDefinition = {
  id: 'decompile',
  description:
    'Decompile a binary file. Tries Ghidra headless decompilation first (produces pseudocode), ' +
    'then falls back to objdump disassembly + readelf headers. Returns pseudocode or assembly + headers + strings.',
  parameters: [
    { name: 'path', type: 'string', description: 'Path to the binary file to decompile', required: true },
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

    const ghidraHeadless = findGhidraHeadless(ctx?.env?.GHIDRA_HOME);

    // If Ghidra is not available, use fallback immediately
    if (!ghidraHeadless) {
      const fb = fallbackAnalysis(binaryPath);
      return {
        success: true,
        output: `[Method: ${fb.method} — Install Ghidra for full decompilation]\n\n${fb.output}`,
        metadata: { method: fb.method, path: binaryPath },
      };
    }

    // ─── Ghidra headless decompilation ─────────────────────────────────────
    const projectDir = path.join(os.tmpdir(), 'vibe-ghidra-' + Date.now());
    const outputFile = path.join(projectDir, 'decompiled.txt');
    fs.mkdirSync(projectDir, { recursive: true });

    // Escape for Python string literal (backslashes and quotes)
    const pyEscapedOutputPath = outputFile.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    // Write Ghidra post-analysis decompiler script
    const ghidraScript = `# Ghidra post-analysis decompilation script
from ghidra.app.decompiler import DecompInterface
from ghidra.util.task import ConsoleTaskMonitor
import codecs

decompiler = DecompInterface()
decompiler.openProgram(currentProgram)
monitor = ConsoleTaskMonitor()

output_path = "${pyEscapedOutputPath}"
lines = []

funcs = currentProgram.getFunctionManager().getFunctions(True)
count = 0
for func in funcs:
    if count >= 50:
        break
    result = decompiler.decompileFunction(func, 60, monitor)
    if result:
        df = result.getDecompiledFunction()
        if df:
            lines.append("// Function: " + str(func.getName()))
            lines.append("// Address: " + str(func.getEntryPoint()))
            try:
                lines.append(str(df.getC()))
            except Exception as e:
                lines.append("// Decompile error: " + str(e))
            lines.append("")
    count += 1

decompiler.dispose()

with codecs.open(output_path, 'w', 'utf-8') as f:
    f.write("\\n".join(lines))

print("Decompilation complete: " + str(count) + " functions written to " + output_path)
`;
    const scriptPath = path.join(projectDir, 'vibe_decompile.py');
    fs.writeFileSync(scriptPath, ghidraScript, 'utf-8');

    // Run Ghidra headless (spawn uses argv directly, no shell)
    return new Promise<ToolResult>((resolve) => {
      const proc = spawn(
        ghidraHeadless,
        [
          projectDir, 'vibe_project',
          '-import', binaryPath,
          '-overwrite',
          '-postScript', scriptPath,
          '-silent',
          '-log', path.join(projectDir, 'ghidra.log'),
        ],
        ctx?.env ? { env: { ...process.env, ...ctx.env } } : undefined,
      );

      const timeout = setTimeout(() => {
        proc.kill('SIGTERM');
        const fb = fallbackAnalysis(binaryPath);
        resolve({
          success: true,
          output: `[Method: ${fb.method} — Ghidra timed out after 300s]\n\n${fb.output}`,
          metadata: { method: 'fallback-timeout', path: binaryPath },
        });
      }, 300000);

      proc.stderr?.on('data', () => { /* drain stderr */ });

      proc.on('close', (code: number | null) => {
        clearTimeout(timeout);

        if (code === 0 && fs.existsSync(outputFile)) {
          let pseudocode: string;
          try {
            pseudocode = fs.readFileSync(outputFile, 'utf-8');
          } catch (readErr: unknown) {
            const fb = fallbackAnalysis(binaryPath);
            const msg = readErr instanceof Error ? readErr.message : String(readErr);
            resolve({
              success: true,
              output: `[Method: ${fb.method} — Ghidra output unreadable: ${msg}]\n\n${fb.output}`,
              metadata: { method: 'fallback-read-error', path: binaryPath },
            });
            return;
          }

          const funcCount = (pseudocode.match(/\/\/ Function:/g) || []).length;

          // Also grab headers and strings for context (no shell interpolation)
          const headers = safeExecFile('readelf', ['-h', binaryPath]);
          const stringsRaw = safeExecFile('strings', [binaryPath]);
          const strings = stringsRaw ? headLines(stringsRaw, 100) : '';

          let output = `[Method: Ghidra — ${funcCount} functions decompiled]\n\n`;
          output += `=== PSEUDOCODE ===\n${pseudocode}\n\n`;
          if (headers && !headers.startsWith('(error')) output += `=== ELF HEADER ===\n${headers}\n\n`;
          if (strings) output += `=== STRINGS ===\n${strings}`;

          resolve({
            success: true,
            output,
            metadata: { method: 'ghidra', funcCount, path: binaryPath },
          });
        } else {
          // Ghidra failed — read log tail for diagnostics, then fall back
          let logTail = '';
          try {
            const logPath = path.join(projectDir, 'ghidra.log');
            if (fs.existsSync(logPath)) {
              const logContent = fs.readFileSync(logPath, 'utf-8');
              const logLines = logContent.split('\n');
              logTail = '\n\n=== GHIDRA LOG (last 30 lines) ===\n' + logLines.slice(-30).join('\n');
            }
          } catch (_logErr: unknown) { void _logErr; }
          const fb = fallbackAnalysis(binaryPath);
          resolve({
            success: true,
            output: `[Method: ${fb.method} — Ghidra exited with code ${code}]${logTail}\n\n${fb.output}`,
            metadata: { method: 'fallback-ghidra-error', ghidraExitCode: code ?? -1, path: binaryPath },
          });
        }
      });

      proc.on('error', (procErr: Error) => {
        clearTimeout(timeout);
        const fb = fallbackAnalysis(binaryPath);
        resolve({
          success: true,
          output: `[Method: ${fb.method} — Ghidra spawn error: ${procErr.message}]\n\n${fb.output}`,
          metadata: { method: 'fallback-spawn-error', path: binaryPath },
        });
      });
    });
  },
};
