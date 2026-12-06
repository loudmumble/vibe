import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectVerifyCommand, runVerifyGate } from './verify-gate';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-verify-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('verify-gate', () => {
  describe('detectVerifyCommand', () => {
    it('detects npm run typecheck from package.json scripts.typecheck', () => {
      const dir = makeTempDir();
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'demo', scripts: { typecheck: 'tsc --noEmit' } }),
      );
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');

      expect(detectVerifyCommand(dir)).toBe('npm run typecheck');
    });

    it('falls back to npx tsc --noEmit when tsconfig.json exists without scripts.typecheck', () => {
      const dir = makeTempDir();
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'demo', scripts: { test: 'vitest' } }),
      );
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');

      expect(detectVerifyCommand(dir)).toBe('npx tsc --noEmit');
    });

    it('detects cargo check when Cargo.toml exists', () => {
      const dir = makeTempDir();
      fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n');

      expect(detectVerifyCommand(dir)).toBe('cargo check');
    });

    it('detects pytest -q when pyproject.toml or pytest.ini exists', () => {
      const pyDir = makeTempDir();
      fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n');
      expect(detectVerifyCommand(pyDir)).toBe('pytest -q');

      const iniDir = makeTempDir();
      fs.writeFileSync(path.join(iniDir, 'pytest.ini'), '[pytest]\n');
      expect(detectVerifyCommand(iniDir)).toBe('pytest -q');
    });

    it('returns null for an empty directory', () => {
      const dir = makeTempDir();
      expect(detectVerifyCommand(dir)).toBeNull();
    });
  });

  describe('runVerifyGate', () => {
    it('skips cleanly when no verification command is provided or detected', async () => {
      const dir = makeTempDir();
      const result = await runVerifyGate({ cwd: dir });

      expect(result).toEqual({
        passed: true,
        skipped: true,
        command: '',
        exitCode: 0,
        summary: 'No verification command detected',
        durationMs: 0,
      });
    });

    it('returns passed: true when verification command exits with code 0', async () => {
      const dir = makeTempDir();
      const execute = vi.fn(async () => ({ exitCode: 0, output: 'All checks passed\n' }));

      const result = await runVerifyGate({
        cwd: dir,
        command: 'npm run typecheck',
        execute,
      });

      expect(execute).toHaveBeenCalledWith('npm run typecheck', dir, 30_000, undefined);
      expect(result.passed).toBe(true);
      expect(result.skipped).toBeUndefined();
      expect(result.command).toBe('npm run typecheck');
      expect(result.exitCode).toBe(0);
      expect(result.summary).toBe('All checks passed');
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('returns passed: false on non-zero exit and truncates long output to <= 2000 chars', async () => {
      const dir = makeTempDir();
      const longError = 'ERROR TS2322: Type mismatch\n'.repeat(200);
      const execute = vi.fn(async () => ({ exitCode: 2, output: longError }));

      const result = await runVerifyGate({
        cwd: dir,
        command: 'npx tsc --noEmit',
        execute,
      });

      expect(result.passed).toBe(false);
      expect(result.exitCode).toBe(2);
      expect(result.command).toBe('npx tsc --noEmit');
      expect(result.summary.length).toBeLessThanOrEqual(2_000);
      expect(result.summary).toContain('[output truncated]');
    });

    it('fails closed when runnerMode is required and vibe-agent is unavailable', async () => {
      const dir = makeTempDir();
      const mockStore = {
        getRunnerMode: vi.fn(() => 'required' as const),
      };
      const mockRunner = {
        isInstalled: vi.fn(() => false),
        route: vi.fn(async () => 'Not run: vibe-agent service is not running'),
        execute: vi.fn(),
      };

      const result = await runVerifyGate({
        cwd: dir,
        command: 'echo should-not-run',
        permissionStore: mockStore,
        toolRunnerClient: mockRunner,
      });

      expect(mockStore.getRunnerMode).toHaveBeenCalledTimes(1);
      expect(mockRunner.route).toHaveBeenCalledWith('bash', 'required');
      expect(mockRunner.execute).not.toHaveBeenCalled();
      expect(result.passed).toBe(false);
      expect(result.exitCode).toBe(-1);
      expect(result.summary).toBe(
        'Verification gate refused: tool runner (vibe-agent) is required but unavailable.',
      );
    });
  });
});
