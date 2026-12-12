import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LspDiagnosticItem } from '../../lsp-manager';
import { lspManager } from '../../lsp-manager';
import { permissionStore } from '../permission-store';
import {
  clearPostEditDiagnosticCache,
  formatLspDiagnostics,
  runPostEditDiagnostics,
} from './post-edit-diagnostics';

describe('post-edit-diagnostics', () => {
  beforeEach(() => {
    clearPostEditDiagnosticCache();
    vi.restoreAllMocks();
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

  it('skips host CLI checkers when Tool Runner mode is required', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-post-edit-req-'));
    try {
      const file = path.join(tmp, 'bad.py');
      fs.writeFileSync(file, 'def broken(:\n  pass\n', 'utf-8');

      vi.spyOn(lspManager, 'syncAndCollectDiagnostics').mockResolvedValueOnce(null);
      vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');

      const out = await runPostEditDiagnostics(file, tmp, { sessionId: 'sess-req' });
      // Must not execute host python/ruff/ty subprocesses when runnerMode is required
      expect(out).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
