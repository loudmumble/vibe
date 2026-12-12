import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: execFileMock,
  };
});

import type { LspDiagnosticItem } from '../../lsp-manager';
import { lspManager } from '../../lsp-manager';
import * as sandboxConfig from '../../sandbox/sandbox-config';
import * as executionBackend from '../../sandbox/execution-backend';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import {
  clearPostEditDiagnosticCache,
  formatLspDiagnostics,
  runPostEditDiagnostics,
} from './post-edit-diagnostics';

describe('post-edit-diagnostics', () => {
  beforeEach(() => {
    clearPostEditDiagnosticCache();
    vi.restoreAllMocks();
    execFileMock.mockReset();
  });

  it('formats LSP errors and highlights newly introduced errors on subsequent edits', () => {
    const diag1: LspDiagnosticItem = {
      range: { start: { line: 4, character: 2 }, end: { line: 4, character: 10 } },
      severity: 1,
      code: 'TS2322',
      source: 'ts',
      message: "Type 'string' is not assignable to type 'number'.",
    };
    const diag2: LspDiagnosticItem = {
      range: { start: { line: 9, character: 0 }, end: { line: 9, character: 5 } },
      severity: 1,
      code: 'TS2304',
      source: 'ts',
      message: "Cannot find name 'foo'.",
    };
    const warn: LspDiagnosticItem = {
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } },
      severity: 2,
      message: 'Unused variable',
    };

    const first = formatLspDiagnostics([diag1, warn], '/repo/src/a.ts', '/repo', 8);
    expect(first.formatted).toContain('[Auto-Diagnostics] 1 error(s) in src/a.ts');
    expect(first.formatted).toContain('src/a.ts:5:3 [TS2322]');
    expect(first.formatted).not.toContain('Unused variable');

    // Unchanged errors on a subsequent edit must return formatted: null with current keys
    const unchanged = formatLspDiagnostics([diag1, warn], '/repo/src/a.ts', '/repo', 8, first.keys);
    expect(unchanged.formatted).toBeNull();
    expect(unchanged.keys.size).toBe(1);

    const second = formatLspDiagnostics([diag1, diag2], '/repo/src/a.ts', '/repo', 8, first.keys);
    expect(second.formatted).toContain('(1 newly introduced)');
    expect(second.formatted).toContain("Cannot find name 'foo'");
    expect(second.formatted).not.toContain('TS2322');
  });

  it('returns null when LSP reports zero errors', () => {
    const res = formatLspDiagnostics([], '/repo/src/clean.ts', '/repo', 8);
    expect(res.formatted).toBeNull();
    expect(res.keys.size).toBe(0);
  });

  it('uses warm LSP diagnostics when available and caches per session/file', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-post-edit-'));
    try {
      const file = path.join(tmp, 'sample.ts');
      fs.writeFileSync(file, 'const x: number = "bad";\n', 'utf-8');

      vi.spyOn(lspManager, 'syncAndCollectDiagnostics').mockResolvedValueOnce([
        {
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
          severity: 1,
          code: 'TS2322',
          source: 'ts',
          message: "Type 'string' is not assignable to type 'number'.",
        },
      ]);

      const out = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-1' });
      expect(out).toContain('[Auto-Diagnostics]');
      expect(out).toContain('TS2322');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips host CLI checkers under Tool Runner required or routed auto mode, and runs them in unrouted auto control case', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-post-edit-req-'));
    try {
      const file = path.join(tmp, 'bad.py');
      fs.writeFileSync(file, 'def broken(:\n  pass\n', 'utf-8');

      execFileMock.mockImplementation((cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
        if ((cmd === 'which' || cmd === 'where') && args[0] === 'ty') {
          cb(null, '/usr/bin/ty\n', '');
          return;
        }
        if (cmd === 'ty') {
          cb(null, 'bad.py:1:12: error: invalid syntax\n', '');
          return;
        }
        cb(new Error('not found'), '', '');
      });

      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      // 1. Required mode: neither desktop LSP nor host CLI runs
      const lspSpy = vi.spyOn(lspManager, 'syncAndCollectDiagnostics').mockResolvedValue(null);
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');
      const reqOut = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-req' });
      expect(reqOut).toBeNull();
      expect(lspSpy).not.toHaveBeenCalled();
      expect(execFileMock).not.toHaveBeenCalled();

      // 2. Auto mode with installed/available Tool Runner routing edits: neither desktop LSP nor host CLI runs
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('auto');
      vi.spyOn(toolRunnerClient, 'route').mockResolvedValueOnce(true);
      const autoRoutedOut = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-auto-routed' });
      expect(autoRoutedOut).toBeNull();
      expect(lspSpy).not.toHaveBeenCalled();
      expect(execFileMock).not.toHaveBeenCalled();

      // 3. Auto mode with unknown routing (rejected/timeout): fails closed and skips desktop LSP & host CLI
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('auto');
      vi.spyOn(toolRunnerClient, 'route').mockRejectedValueOnce(new Error('ping stalled'));
      const unknownRouteOut = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-auto-unknown' });
      expect(unknownRouteOut).toBeNull();
      expect(lspSpy).not.toHaveBeenCalled();
      expect(execFileMock).not.toHaveBeenCalled();

      // 4. Language without host CLI fallback or warm LSP (.go) skips runner routing entirely
      const goFile = path.join(tmp, 'main.go');
      fs.writeFileSync(goFile, 'package main\n', 'utf-8');
      const routeSpy = vi.spyOn(toolRunnerClient, 'route');
      routeSpy.mockClear();
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('auto');
      const goOut = await runPostEditDiagnostics(goFile, tmp, { sessionId: 'sess-go' });
      expect(goOut).toBeNull();
      expect(routeSpy).not.toHaveBeenCalled();

      // 5. Auto mode control case (Tool Runner not installed -> route === false): mock observes CLI check
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('auto');
      vi.spyOn(toolRunnerClient, 'route').mockResolvedValueOnce(false);
      const autoLocalOut = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-auto-local' });
      expect(autoLocalOut).toContain('Python (ty) issues');
      expect(autoLocalOut).toContain('invalid syntax');
      expect(execFileMock).toHaveBeenCalledWith(
        'ty',
        expect.arrayContaining(['check', file]),
        expect.any(Object),
        expect.any(Function),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
