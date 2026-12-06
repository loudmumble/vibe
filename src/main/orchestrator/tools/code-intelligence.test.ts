import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findReferencesTool,
  getDiagnosticsTool,
  goToDefinitionTool,
  runQuickFileDiagnostics,
} from './code-intelligence';
import { ToolRegistry } from '../tool-registry';
import { writeFileTool } from './write';
import { executeSingleToolCall } from '../tool-pipeline';
import type { ToolContext } from '../types';

describe('code-intelligence tools (get_diagnostics, find_references, go_to_definition)', () => {
  const tmpDirs: string[] = [];

  function createSampleTsWorkspace(): { cwd: string; ctx: ToolContext } {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-code-intel-'));
    tmpDirs.push(cwd);

    fs.writeFileSync(
      path.join(cwd, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'CommonJS',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*'],
      }),
      'utf-8',
    );
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'src', 'math.ts'),
      'export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(cwd, 'src', 'index.ts'),
      'import { addNumbers } from "./math";\nexport const total = addNumbers(2, 3);\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(cwd, 'src', 'broken.ts'),
      'import { addNumbers } from "./math";\nexport const bad: number = addNumbers("oops", 3);\n',
      'utf-8',
    );

    const ctx: ToolContext = {
      cwd,
      agentId: 'build',
      sessionId: 'ci-test-session',
      messageId: 'ci-msg',
      abort: new AbortController().signal,
    };
    return { cwd, ctx };
  }

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('get_diagnostics reports TS type errors on broken.ts and 0 errors on clean math.ts', async () => {
    const { ctx } = createSampleTsWorkspace();

    const cleanRes = await getDiagnosticsTool.execute({ file: 'src/math.ts' }, ctx);
    expect(cleanRes.success).toBe(true);
    expect((cleanRes.metadata as { count: number }).count).toBe(0);

    const brokenRes = await getDiagnosticsTool.execute({ file: 'src/broken.ts' }, ctx);
    expect(brokenRes.success).toBe(true);
    expect((brokenRes.metadata as { count: number }).count).toBeGreaterThan(0);
    expect(brokenRes.output).toContain('TS2345');
  });

  it('find_references locates cross-file references across math.ts, index.ts, and broken.ts', async () => {
    const { ctx } = createSampleTsWorkspace();

    const res = await findReferencesTool.execute({ file: 'src/math.ts', symbol: 'addNumbers' }, ctx);
    expect(res.success).toBe(true);
    const refs = (res.metadata as { references: Array<{ file: string }> }).references;
    const files = new Set(refs.map((r) => r.file));
    expect(files.has('src/math.ts')).toBe(true);
    expect(files.has('src/index.ts')).toBe(true);
    expect(files.has('src/broken.ts')).toBe(true);
  });

  it('go_to_definition resolves imported symbol from index.ts to math.ts', async () => {
    const { ctx } = createSampleTsWorkspace();

    const res = await goToDefinitionTool.execute({ file: 'src/index.ts', line: 2, col: 24 }, ctx);
    expect(res.success).toBe(true);
    const defs = (res.metadata as { definitions: Array<{ file: string; line: number }> }).definitions;
    expect(defs.length).toBeGreaterThan(0);
    expect(defs[0].file).toBe('src/math.ts');
    expect(defs[0].line).toBe(1);
  });

  it('enforces path-jail checks and blocks files outside workspace', async () => {
    const { ctx } = createSampleTsWorkspace();

    const res = await getDiagnosticsTool.execute({ file: '/etc/passwd' }, ctx);
    expect(res.success).toBe(false);
    expect(res.error).toBe('PathDenied');
  });

  it('runQuickFileDiagnostics returns concise error summary for broken .ts and null for clean .ts or .txt', () => {
    const { cwd } = createSampleTsWorkspace();
    expect(runQuickFileDiagnostics(path.join(cwd, 'src', 'math.ts'), cwd)).toBeNull();
    expect(runQuickFileDiagnostics(path.join(cwd, 'README.txt'), cwd)).toBeNull();

    const diag = runQuickFileDiagnostics(path.join(cwd, 'src', 'broken.ts'), cwd);
    expect(diag).toContain('[Auto-Diagnostics]');
    expect(diag).toContain('TS2345');
  });

  it('tool-pipeline automatically appends [Auto-Diagnostics] after write_file introduces a TS error', async () => {
    const { cwd, ctx } = createSampleTsWorkspace();
    const registry = new ToolRegistry();
    registry.register(writeFileTool);

    const outcome = await executeSingleToolCall({
      toolCall: {
        id: 'tc-diag-1',
        function: {
          name: 'write_file',
          arguments: {
            path: 'src/newly_broken.ts',
            content: 'export const x: number = "not-a-number";\n',
          },
        },
      },
      toolRegistry: registry,
      toolCtx: ctx,
      requestId: 'req-diag',
      cwd,
      approvalMode: 'autoApproveAll',
    });

    expect(outcome.result.success).toBe(true);
    expect(outcome.result.output).toContain('[Auto-Diagnostics]');
    expect(outcome.result.output).toContain('TS2322');
  });
});
