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

      proc.stdout?.on('data', () => { /* drain stdout to prevent pipe buffer deadlock */ });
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
    const safeLen = Math.max(0, Math.min(65536, Math.floor(Number(length) || 0)));
    try {
      const result = execFileSync('python3', ['-c', `from pwn import cyclic; print(cyclic(${safeLen}).decode())`], { encoding: 'utf-8' });
      return { success: true, pattern: result.trim() };
    } catch (_e: unknown) {
      // Cyclic pattern fallback (de Bruijn-like), clamped to safeLen
      const chars = 'abcdefghijklmnopqrstuvwxyz';
      let pattern = '';
      for (let i = 0; i < safeLen; i++) {
        const a = Math.floor(i / 26 / 26) % 26;
        const b = Math.floor(i / 26) % 26;
        const c = i % 26;
        pattern += chars[a] + chars[b] + chars[c];
        if (pattern.length >= safeLen) break;
      }
      return { success: true, pattern: pattern.slice(0, safeLen), fallback: true };
    }
  });

  ipcMain.handle('pwn:find-offset', async (_e, pattern: string, value: string) => {
    const trimmed = String(value ?? '').trim();
    const isHex = /^0x[0-9a-fA-F]+$/i.test(trimmed);
    try {
      // Pass value via sys.argv instead of string interpolation to avoid injection.
      // When value is a hex address (e.g. "0x61616161"), pass integer to cyclic_find
      // so pwntools unpacks it (little-endian) instead of searching literal "0x...".
      const pyScript = [
        'import sys',
        'from pwn import cyclic_find',
        'v = sys.argv[1]',
        'if v.lower().startswith("0x"):',
        '    n = 8 if len(v) > 10 else 4',
        '    print(cyclic_find(int(v, 16), n=n))',
        'else:',
        '    print(cyclic_find(v.encode()))',
      ].join('\n');
      const result = execFileSync('python3', ['-c', pyScript, trimmed], { encoding: 'utf-8' });
      const offset = parseInt(result.trim(), 10);
      if (!Number.isNaN(offset) && offset >= 0) {
        return { success: true, offset };
      }
    } catch (_e: unknown) {
      // Fall through to pure-JS search below
    }

    // Pure-JS fallback: decode hex address bytes (little-endian first, then big-endian)
    if (isHex) {
      let hexDigits = trimmed.slice(2);
      if (hexDigits.length % 2 === 1) hexDigits = '0' + hexDigits;
      const bytes: number[] = [];
      for (let i = 0; i < hexDigits.length; i += 2) {
        bytes.push(parseInt(hexDigits.slice(i, i + 2), 16));
      }
      const beStr = Buffer.from(bytes).toString('latin1');
      const leStr = Buffer.from([...bytes].reverse()).toString('latin1');
      const leIdx = pattern.indexOf(leStr);
      if (leIdx >= 0) return { success: true, offset: leIdx };
      const beIdx = pattern.indexOf(beStr);
      if (beIdx >= 0) return { success: true, offset: beIdx };
      return { success: false, offset: -1 };
    }

    const idx = pattern.indexOf(trimmed);
    return { success: idx >= 0, offset: idx };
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
      const safePid = Math.floor(Number(pid));
      if (!Number.isInteger(safePid) || safePid <= 0 || String(safePid) !== String(pid).trim()) {
        return { success: false, error: `Invalid PID: ${String(pid)}` };
      }
      const mapsPath = `/proc/${safePid}/maps`;
      if (!fs.existsSync(mapsPath)) return { success: false, error: `Process ${safePid} not found` };
      const maps     = fs.readFileSync(mapsPath, 'utf-8');
      const heapLine = maps.split('\n').find(l => l.includes('[heap]'));
      if (!heapLine)   return { success: false, error: `No heap found for PID ${safePid}. Is the process running?` };

      const [range]              = heapLine.split(' ');
      const [startHex, endHex]   = range.split('-');
      const start                = parseInt(startHex, 16);
      const end                  = parseInt(endHex, 16);
      const readSize             = Math.min(end - start, 65536);

      const safeStart = Math.floor(Number(start));
      const safeCount = Math.floor(Number(readSize));
      if (!Number.isFinite(safeStart) || !Number.isFinite(safeCount) || safeStart < 0 || safeCount <= 0) {
        return { success: false, error: 'Invalid heap address range' };
      }

      const dd = spawnSync('dd', [`if=/proc/${safePid}/mem`, 'bs=1', `skip=${safeStart}`, `count=${safeCount}`], {
        encoding: 'buffer', maxBuffer: 3 * 1024 * 1024, timeout: 5000,
      });
      if (dd.error || dd.status !== 0) {
        const stderrText = dd.stderr ? dd.stderr.toString('utf-8').trim() : '';
        const errMessage = dd.error?.message || stderrText || `dd exited with status ${String(dd.status)}`;
        return {
          success: false,
          error: `Failed to read /proc/${safePid}/mem (run as root or same UID with ptrace_scope=0): ${errMessage}`,
          startAddr: startHex,
          endAddr: endHex,
          totalSize: end - start,
          readSize,
          hexDump: '',
        };
      }

      let hexDump = '';
      if (dd.stdout && dd.stdout.length > 0) {
        const xxd = spawnSync('xxd', [], { input: dd.stdout, encoding: 'utf-8', timeout: 5000 });
        if (xxd.error || xxd.status !== 0) {
          return {
            success: false,
            error: `xxd failed: ${xxd.error?.message || (xxd.stderr || '').trim() || `status ${String(xxd.status)}`}`,
          };
        }
        hexDump = xxd.stdout || '';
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
