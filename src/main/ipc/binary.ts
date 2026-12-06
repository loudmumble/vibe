import { ipcMain } from 'electron';
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { errMsg, loadConfig } from './shared';

export function registerBinaryHandlers(): void {
  // ─── Decompiler / Binary analysis ─────────────────────────────────────────

  ipcMain.handle('decompiler:analyze', async (_e, binaryPath: string) => {
    log.info('Analyzing binary:', binaryPath);
    const config = loadConfig();
    const ghidraPath = config.ghidraHome || process.env.GHIDRA_HOME || '/opt/ghidra';
    const ghidraHeadless = path.join(ghidraPath, 'support/analyzeHeadless');

    // Helper: basic objdump/readelf fallback
    const fallbackAnalysis = () => {
      const run = (cmd: string, args: string[]): string => {
        try { return execFileSync(cmd, args, { encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 30000 }); }
        catch (_e: unknown) { return ''; }
      };
      try {
        const disasm  = run('objdump', ['-d', binaryPath]);
        const headers = run('readelf', ['-h', binaryPath]);
        const strings = run('strings', [binaryPath]).split('\n').slice(0, 100).join('\n');
        if (!disasm && !headers) return { success: false, error: 'Fallback tools failed: no output from objdump or readelf' };
        return { success: true, method: 'objdump' as const, disassembly: disasm, headers, strings };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return { success: false, error: 'Fallback tools failed: ' + msg };
      }
    };

    if (!fs.existsSync(ghidraHeadless)) {
      const result = fallbackAnalysis();
      return { ...result, analysis: 'Basic analysis via objdump/readelf. Install Ghidra for full decompilation.' };
    }

    // Write Ghidra post-analysis decompiler script that exports pseudocode
    const projectDir = path.join(os.homedir(), '.vibe_ghidra');
    const outputFile = path.join(projectDir, 'decompiled.txt');
    fs.mkdirSync(projectDir, { recursive: true });

    // Ghidra Python post-analysis script: decompile up to 50 functions
    const ghidraScript = `# Ghidra post-analysis decompilation script
from ghidra.app.decompiler import DecompInterface
from ghidra.util.task import ConsoleTaskMonitor
import codecs

decompiler = DecompInterface()
decompiler.openProgram(currentProgram)
monitor = ConsoleTaskMonitor()

output_path = "${outputFile.replace(/\\/g, '\\\\')}"
lines = []

funcs = currentProgram.getFunctionManager().getFunctions(True)
count = 0
for func in funcs:
    if count >= 50:
        break
    result = decompiler.decompileFunction(func, 60, monitor)
    if result and result.decompiledFunction:
        lines.append("// Function: " + str(func.getName()))
        lines.append("// Address: " + str(func.getEntryPoint()))
        lines.append(str(result.decompiledFunction.getC()))
        lines.append("")
    count += 1

decompiler.dispose()

with codecs.open(output_path, 'w', 'utf-8') as f:
    f.write("\\n".join(lines))

print("Decompilation complete: " + str(count) + " functions written to " + output_path)
`;

    const scriptPath = path.join(projectDir, 'vibe_decompile.py');
    fs.writeFileSync(scriptPath, ghidraScript, 'utf-8');

    return new Promise((resolve) => {
      const proc = spawn(ghidraHeadless, [
        projectDir, 'vibe_project',
        '-import', binaryPath,
        '-overwrite',
        '-postScript', scriptPath,
        '-silent',
        '-log', path.join(projectDir, 'ghidra.log'),
      ]);

      proc.stderr?.on('data', () => { /* drain stderr */ });
      proc.on('close', (code: number | null) => {
        if (code === 0 && fs.existsSync(outputFile)) {
          const pseudocode = fs.readFileSync(outputFile, 'utf-8');
          let headers = '';
          let stringsOutput = '';
          try {
            headers = execFileSync('readelf', ['-h', binaryPath], { encoding: 'utf-8' });
          } catch (_readelfErr: unknown) { void _readelfErr; }
          try {
            stringsOutput = execFileSync('strings', [binaryPath], { encoding: 'utf-8' }).split('\n').slice(0, 100).join('\n');
          } catch (_stringsErr: unknown) { void _stringsErr; }
          resolve({
            success: true,
            method: 'ghidra' as const,
            disassembly: pseudocode,
            headers,
            strings: stringsOutput,
            analysis: `Ghidra decompilation: ${pseudocode.split('// Function:').length - 1} functions`,
          });
        } else {
          const fb = fallbackAnalysis();
          resolve({ ...fb, method: 'fallback' as const, analysis: 'Ghidra unavailable, used objdump/readelf.' });
        }
      });
      proc.on('error', () => {
        const fb = fallbackAnalysis();
        resolve({ ...fb, method: 'fallback' as const });
      });
    });
  });

  // ─── Pwntools ─────────────────────────────────────────────────────────────

  ipcMain.handle('pwn:generate-pattern', async (_e, length: number) => {
    try {
      const safeLen = Math.max(0, Math.min(65536, Math.floor(length)));
      const result = execFileSync('python3', ['-c', `from pwn import cyclic; print(cyclic(${safeLen}).decode())`], { encoding: 'utf-8' });
      return { success: true, pattern: result.trim() };
    } catch (_e: unknown) {
      // Cyclic pattern fallback (de Bruijn-like)
      const chars = 'abcdefghijklmnopqrstuvwxyz';
      let pattern = '';
      for (let i = 0; i < length; i++) {
        const a = Math.floor(i / 26 / 26) % 26;
        const b = Math.floor(i / 26) % 26;
        const c = i % 26;
        pattern += chars[a] + chars[b] + chars[c];
        if (pattern.length >= length) break;
      }
      return { success: true, pattern: pattern.slice(0, length), fallback: true };
    }
  });

  ipcMain.handle('pwn:find-offset', async (_e, pattern: string, value: string) => {
    try {
      // Pass value via sys.argv instead of string interpolation to avoid
      // injection and escaping issues (backslash order was previously wrong).
      const pyScript = 'import sys; from pwn import cyclic_find; print(cyclic_find(sys.argv[1].encode()))';
      const result = execFileSync('python3', ['-c', pyScript, value], { encoding: 'utf-8' });
      return { success: true, offset: parseInt(result.trim()) };
    } catch (_e: unknown) {
      const idx = pattern.indexOf(value);
      return { success: idx >= 0, offset: idx };
    }
  });

  // ─── Agent binary analysis ────────────────────────────────────────────────

  ipcMain.handle('agent:analyze-binary', async (_e, binaryPath: string) => {
    try {
      const run = (cmd: string, args: string[]): string => {
        try {
          return execFileSync(cmd, args, { encoding: 'utf-8', timeout: 10000 });
        } catch (_e: unknown) { return ''; }
      };

      let result = '';
      result += `=== FILE TYPE ===\n${run('file', [binaryPath])}\n`;

      const readelf = run('readelf', ['-l', binaryPath]);
      const secFlags = readelf.split('\n').filter(l => /GNU_RELRO|GNU_STACK|PHDR/.test(l)).join('\n');
      result += `=== SECURITY FLAGS ===\n${secFlags}\n`;

      const objdump = run('objdump', ['-d', binaryPath]);
      const plt = objdump.split('\n').filter(l => /@plt>:/.test(l)).slice(0, 30).join('\n');
      result += `=== IMPORTS (PLT) ===\n${plt}\n`;

      const nm = run('nm', ['-D', binaryPath]);
      result += `=== SYMBOLS ===\n${nm.split('\n').slice(0, 40).join('\n')}\n`;

      const strings = run('strings', [binaryPath]);
      const interesting = strings.split('\n')
        .filter(l => /flag|win|sh|\/bin|cat|system|execve|printf|scanf|gets|strcpy|strcat|%s|%p/i.test(l))
        .slice(0, 30).join('\n');
      result += `=== STRINGS ===\n${interesting}\n`;

      return { success: true, result: result || 'No output.' };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // ─── Heap analysis ────────────────────────────────────────────────────────

  ipcMain.handle('heap:analyze', async (_e, pid: number) => {
    try {
      const mapsPath = `/proc/${pid}/maps`;
      if (!fs.existsSync(mapsPath)) return { success: false, error: `Process ${pid} not found` };
      const maps     = fs.readFileSync(mapsPath, 'utf-8');
      const heapLine = maps.split('\n').find(l => l.includes('[heap]'));
      if (!heapLine)   return { success: false, error: `No heap found for PID ${pid}. Is the process running?` };

      const [range]              = heapLine.split(' ');
      const [startHex, endHex]   = range.split('-');
      const start                = parseInt(startHex, 16);
      const end                  = parseInt(endHex, 16);
      const readSize             = Math.min(end - start, 65536);

      let hexDump = '';
      try {
        const safePid = Math.floor(Number(pid));
        const safeStart = Math.floor(Number(start));
        const safeCount = Math.floor(Number(readSize));
        if (isNaN(safePid) || isNaN(safeStart) || isNaN(safeCount)) throw new Error('Invalid numeric input');
        const dd = spawnSync('dd', [`if=/proc/${safePid}/mem`, 'bs=1', `skip=${safeStart}`, `count=${safeCount}`], {
          encoding: 'buffer', maxBuffer: 3 * 1024 * 1024, timeout: 5000,
        });
        if (dd.stdout && dd.stdout.length > 0) {
          const xxd = spawnSync('xxd', [], { input: dd.stdout, encoding: 'utf-8', timeout: 5000 });
          hexDump = xxd.stdout || '';
        }
      } catch (_e: unknown) {
        // /proc/PID/mem requires ptrace_scope=0 or same UID; gracefully handle
        hexDump = '(Permission denied reading /proc/PID/mem — run as root or same user)';
      }

      return { success: true, startAddr: startHex, endAddr: endHex, totalSize: end - start, readSize, hexDump };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });

  // ─── Call graph analysis ─────────────────────────────────────────────────

  ipcMain.handle('callgraph:analyze', async (_e, binaryPath: string) => {
    try {
      const raw = execFileSync('objdump', ['-d', binaryPath], {
        encoding: 'utf-8', maxBuffer: 20 * 1024 * 1024, timeout: 30000,
      });

      const functions = new Map<string, { calls: string[]; address: string; size: number }>();
      let currentFunc = '';
      let lineCount   = 0;

      for (const line of raw.split('\n')) {
        const funcMatch = line.match(/^([0-9a-f]+) <([^>]+)>:/);
        if (funcMatch) {
          currentFunc = funcMatch[2].replace('@plt', '').replace(/^_+/, '');
          if (!functions.has(currentFunc)) functions.set(currentFunc, { calls: [], address: funcMatch[1], size: 0 });
          lineCount = 0;
        }
        if (currentFunc) {
          lineCount++;
          const callMatch = line.match(/(?:call|callq)\s+[0-9a-f]+\s+<([^>@+]+)(?:@plt|[+][0-9a-fx]+)?>/i);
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

      const nodes = Array.from(functions.entries())
        .filter(([name]) => !name.endsWith('@plt'))
        .map(([name, d]) => ({ name, address: d.address, calls: d.calls.filter(c => functions.has(c)), size: d.size }))
        .slice(0, 150);

      return { success: true, nodes };
    } catch (err: unknown) {
      return { success: false, error: errMsg(err) };
    }
  });
}
