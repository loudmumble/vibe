import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { isPathAllowed, pathDeniedMessage } from './path-jail';
import { runUnifiedCommand } from '../../sandbox/unified-bash-runner';

/**
 * Execute an external decompilation/disassembly command through the unified
 * sandboxed bash runner (argv-safe, bwrap-isolated, systemd-attributed, audited).
 */
async function safeExecFile(
  command: string,
  args: string[],
  ctx: ToolContext,
  options?: { maxBuffer?: number; timeout?: number; readOnlyGrantedPaths?: string[] },
): Promise<string> {
  const res = await runUnifiedCommand(command, args, {
    toolId: 'decompile',
    cwd: ctx.cwd,
    sessionId: ctx.sessionId,
    agentId: ctx.agentId,
    readOnlyGrantedPaths: options?.readOnlyGrantedPaths,
    timeoutMs: options?.timeout ?? 15000,
    maxBuffer: options?.maxBuffer ?? 5 * 1024 * 1024,
    signal: ctx.abort,
  });
  if (res.aborted) return '';
  if (res.timedOut) return '(error: timed out)';
  if (res.error || res.exitCode !== 0) {
    const msg = res.error?.message || res.stderr.trim() || `exit code ${String(res.exitCode)}`;
    if (res.exitCode === 127 || msg.includes('ENOENT') || msg.includes('not found')) {
      return '';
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
async function fallbackAnalysis(
  binaryPath: string,
  ctx: ToolContext,
  readOnlyGrantedPaths?: string[],
): Promise<{ output: string; method: string }> {
  const sections: string[] = [];

  // Disassembly (limited to first 5000 lines)
  const disasm = await safeExecFile('objdump', ['-d', binaryPath], ctx, {
    maxBuffer: 20 * 1024 * 1024,
    timeout: 30000,
    readOnlyGrantedPaths,
  });
  if (ctx.abort?.aborted) return { output: '', method: 'objdump/readelf' };
  if (disasm && !disasm.startsWith('(error')) {
    sections.push(`=== DISASSEMBLY (objdump -d) ===\n${headLines(disasm, 5000)}`);
  } else if (disasm.startsWith('(error')) {
    sections.push(`=== DISASSEMBLY ===\n${disasm}`);
  }

  // ELF headers
  const headers = await safeExecFile('readelf', ['-h', binaryPath], ctx, { readOnlyGrantedPaths });
  if (ctx.abort?.aborted) return { output: '', method: 'objdump/readelf' };
  if (headers && !headers.startsWith('(error')) {
    sections.push(`=== ELF HEADER ===\n${headers}`);
  }

  // Section headers
  const sectionHeaders = await safeExecFile('readelf', ['-S', binaryPath], ctx, { readOnlyGrantedPaths });
  if (ctx.abort?.aborted) return { output: '', method: 'objdump/readelf' };
  if (sectionHeaders && !sectionHeaders.startsWith('(error')) {
    sections.push(`=== SECTIONS ===\n${sectionHeaders}`);
  }

  // Strings (first 100 lines)
  const strings = await safeExecFile('strings', [binaryPath], ctx, { readOnlyGrantedPaths });
  if (ctx.abort?.aborted) return { output: '', method: 'objdump/readelf' };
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

    const abortedResult = (): ToolResult => ({
      success: false,
      output: 'decompile aborted.',
      metadata: { aborted: true, path: binaryPath },
    });

    if (ctx.abort?.aborted) return abortedResult();

    const binaryDir = path.dirname(binaryPath);
    const rel = path.relative(ctx.cwd, binaryDir);
    const baseRoGranted = rel.startsWith('..') || path.isAbsolute(rel) ? [binaryDir] : [];
    const roGrantedOpt = baseRoGranted.length > 0 ? baseRoGranted : undefined;

    const ghidraHeadless = findGhidraHeadless(ctx?.env?.GHIDRA_HOME);

    // If Ghidra is not available, use fallback immediately
    if (!ghidraHeadless) {
      const fb = await fallbackAnalysis(binaryPath, ctx, roGrantedOpt);
      if (ctx.abort?.aborted) return abortedResult();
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

    const ghidraRoot = path.dirname(path.dirname(ghidraHeadless));
    const ghidraRoGranted = [...baseRoGranted, ghidraRoot];

    // Run Ghidra headless through the unified sandboxed bash runner (argv-safe)
    const res = await runUnifiedCommand(
      ghidraHeadless,
      [
        projectDir, 'vibe_project',
        '-import', binaryPath,
        '-overwrite',
        '-postScript', scriptPath,
        '-silent',
        '-log', path.join(projectDir, 'ghidra.log'),
      ],
      {
        toolId: 'decompile',
        cwd: ctx.cwd,
        sessionId: ctx.sessionId,
        agentId: ctx.agentId,
        grantedPaths: [projectDir],
        readOnlyGrantedPaths: ghidraRoGranted,
        env: ctx?.env,
        timeoutMs: 300000,
        maxBuffer: 2 * 1024 * 1024,
        signal: ctx.abort,
      },
    );

    if (res.aborted || ctx.abort?.aborted) {
      return abortedResult();
    }

    if (res.timedOut) {
      const fb = await fallbackAnalysis(binaryPath, ctx, roGrantedOpt);
      if (ctx.abort?.aborted) return abortedResult();
      return {
        success: true,
        output: `[Method: ${fb.method} — Ghidra timed out after 300s]\n\n${fb.output}`,
        metadata: { method: 'fallback-timeout', path: binaryPath },
      };
    }

    if (res.error) {
      const fb = await fallbackAnalysis(binaryPath, ctx, roGrantedOpt);
      if (ctx.abort?.aborted) return abortedResult();
      return {
        success: true,
        output: `[Method: ${fb.method} — Ghidra spawn error: ${res.error.message}]\n\n${fb.output}`,
        metadata: { method: 'fallback-spawn-error', path: binaryPath },
      };
    }

    if (res.exitCode === 0 && fs.existsSync(outputFile)) {
      let pseudocode: string;
      try {
        pseudocode = fs.readFileSync(outputFile, 'utf-8');
      } catch (readErr: unknown) {
        const fb = await fallbackAnalysis(binaryPath, ctx, roGrantedOpt);
        if (ctx.abort?.aborted) return abortedResult();
        const msg = readErr instanceof Error ? readErr.message : String(readErr);
        return {
          success: true,
          output: `[Method: ${fb.method} — Ghidra output unreadable: ${msg}]\n\n${fb.output}`,
          metadata: { method: 'fallback-read-error', path: binaryPath },
        };
      }

      const funcCount = (pseudocode.match(/\/\/ Function:/g) || []).length;

      // Also grab headers and strings for context (no shell interpolation)
      const headers = await safeExecFile('readelf', ['-h', binaryPath], ctx, {
        readOnlyGrantedPaths: roGrantedOpt,
      });
      if (ctx.abort?.aborted) return abortedResult();
      const stringsRaw = await safeExecFile('strings', [binaryPath], ctx, {
        readOnlyGrantedPaths: roGrantedOpt,
      });
      if (ctx.abort?.aborted) return abortedResult();
      const strings = stringsRaw ? headLines(stringsRaw, 100) : '';

      let output = `[Method: Ghidra — ${funcCount} functions decompiled]\n\n`;
      output += `=== PSEUDOCODE ===\n${pseudocode}\n\n`;
      if (headers && !headers.startsWith('(error')) output += `=== ELF HEADER ===\n${headers}\n\n`;
      if (strings) output += `=== STRINGS ===\n${strings}`;

      return {
        success: true,
        output,
        metadata: { method: 'ghidra', funcCount, path: binaryPath },
      };
    }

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
    const fb = await fallbackAnalysis(binaryPath, ctx, roGrantedOpt);
    if (ctx.abort?.aborted) return abortedResult();
    return {
      success: true,
      output: `[Method: ${fb.method} — Ghidra exited with code ${res.exitCode}]${logTail}\n\n${fb.output}`,
      metadata: { method: 'fallback-ghidra-error', ghidraExitCode: res.exitCode ?? -1, path: binaryPath },
    };
  },
};
