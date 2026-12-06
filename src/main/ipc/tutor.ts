import { ipcMain } from 'electron';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getSandboxConfig } from '../sandbox/sandbox-config';
import { buildSandboxCommand, resolveSandboxBackend } from '../sandbox/execution-backend';

export function registerTutorHandlers(): void {
  // ─── Tutor Test Runner ──────────────────────────────────────────────────
  ipcMain.handle('tutor:run-tests', async (_event, args: {
    code: string;
    language: string;
    testCases: Array<{ name: string; input: string; expectedOutput: string; regex?: boolean }>;
  }) => {
    const tmpBase = path.join(os.tmpdir(), `vibe-tutor-${Date.now()}`);
    fs.mkdirSync(tmpBase, { recursive: true });

    const langCommands: Record<string, { ext: string; run: (f: string) => [string, ...string[]]; compile?: (f: string, out: string) => [string, ...string[]] }> = {
      python:     { ext: '.py',  run: (f) => ['python3', f] },
      javascript: { ext: '.js',  run: (f) => ['node', f] },
      typescript: { ext: '.ts',  run: (f) => ['npx', 'tsx', f] },
      go:         { ext: '.go',  run: (f) => ['go', 'run', f] },
      rust:       { ext: '.rs',  run: (f) => [`${f}.out`], compile: (f, o) => ['rustc', f, '-o', o] },
      c:          { ext: '.c',   run: (f) => [`${f}.out`], compile: (f, o) => ['gcc', f, '-o', o] },
      cpp:        { ext: '.cpp', run: (f) => [`${f}.out`], compile: (f, o) => ['g++', f, '-o', o] },
      bash:       { ext: '.sh',  run: (f) => ['bash', f] },
    };

    const langConfig = langCommands[args.language];
    if (!langConfig) {
      return { success: false, error: `Unsupported language: ${args.language}`, results: [] };
    }

    const solutionFile = path.join(tmpBase, `solution${langConfig.ext}`);
    fs.writeFileSync(solutionFile, args.code, 'utf-8');

    // Pre-compile if needed (rust, c, cpp)
    const compiledBinary = path.join(tmpBase, 'solution.out');
    if (langConfig.compile) {
      try {
        const [compileBin, ...compileArgs] = langConfig.compile(solutionFile, compiledBinary);
        execFileSync(compileBin, compileArgs, {
          timeout: 15000,
          maxBuffer: 1024 * 1024,
          cwd: tmpBase,
          encoding: 'utf-8',
        });
      } catch (compileErr: unknown) {
        // Clean up and return compile error for all tests
        try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_rmErr: unknown) { void _rmErr; }
        const compileMsg = compileErr instanceof Error ? compileErr.message : String(compileErr);
        return {
          success: true,
          results: args.testCases.map(tc => ({
            name: tc.name,
            passed: false,
            expected: tc.expectedOutput,
            actual: `Compilation error: ${compileMsg.slice(0, 500)}`,
            error: 'compile_error',
          })),
        };
      }
    }

    const backend = resolveSandboxBackend(getSandboxConfig().backend);
    const useSandbox = backend === 'bwrap' || backend === 'podman' || backend === 'docker';
    const results: Array<{ name: string; passed: boolean; expected: string; actual: string; error?: string }> = [];

    for (const tc of args.testCases) {
      try {
        const [runBin, ...runArgs] = langConfig.compile
          ? [compiledBinary]
          : langConfig.run(solutionFile);

        let stdout: string;
        if (useSandbox) {
          const built = buildSandboxCommand(runBin, runArgs, {
            profile: 'tutor-grader',
            cwd: tmpBase,
            backend,
            allowNetwork: false,
          });
          stdout = execFileSync(built.executable, built.args, {
            input: tc.input || undefined,
            timeout: 10000,
            maxBuffer: 1024 * 1024,
            cwd: tmpBase,
            env: built.env,
            encoding: 'utf-8',
          }).replace(/\n$/, '');
        } else {
          stdout = execFileSync(runBin, runArgs, {
            input: tc.input || undefined,
            timeout: 5000,
            maxBuffer: 1024 * 1024,
            cwd: tmpBase,
            encoding: 'utf-8',
          }).replace(/\n$/, '');
        }

        const expected = tc.expectedOutput.replace(/\n$/, '');
        let passed: boolean;
        if (tc.regex) {
          passed = new RegExp(expected).test(stdout);
        } else {
          passed = stdout === expected;
        }

        results.push({ name: tc.name, passed, expected: tc.expectedOutput, actual: stdout });
      } catch (runErr: unknown) {
        let errorKind = 'Runtime error';
        let actual = '';
        if (runErr && typeof runErr === 'object' && 'killed' in runErr && (runErr as { killed: boolean }).killed) {
          errorKind = 'timeout';
          actual = useSandbox ? 'Execution timed out (10s limit)' : 'Execution timed out (5s limit)';
        } else if (runErr instanceof Error) {
          const execError = runErr as Error & { stderr?: string; stdout?: string };
          actual = (execError.stderr || execError.stdout || execError.message).slice(0, 500);
          errorKind = 'runtime_error';
        }
        results.push({ name: tc.name, passed: false, expected: tc.expectedOutput, actual, error: errorKind });
      }
    }

    // Clean up temp files
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_rmErr: unknown) { void _rmErr; }

    return { success: true, results };
  });
}
