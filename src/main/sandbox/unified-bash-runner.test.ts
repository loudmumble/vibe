import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as executionBackend from './execution-backend';
import * as sandboxConfig from './sandbox-config';
import * as bgProcessManager from '../orchestrator/bg-process-manager';
import {
  buildUnifiedSpawnSpec,
  getRecentUnifiedAuditEntries,
  getUnifiedRunnerStatus,
  runUnifiedBashCommand,
  runUnifiedCommand,
  scrubUnifiedEnv,
} from './unified-bash-runner';

describe('unified-bash-runner (Option B zero-root sandbox + attribution + audit)', () => {
  let tmpDir: string;
  let auditFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-unified-runner-'));
    auditFile = path.join(tmpDir, 'logs', 'agent-exec-audit.jsonl');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE: executes structured binary invocations through /bin/bash without shell metacharacter injection', async () => {
    const markerFile = path.join(tmpDir, 'pwned');
    const maliciousArg = `$(touch "${markerFile}") ; \`touch "${markerFile}"\` | echo injected`;

    const res = await runUnifiedCommand('printf', ['%s', maliciousArg], {
      toolId: 'test_printf',
      cwd: tmpDir,
      backend: 'host',
      auditLogPath: auditFile,
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe(maliciousArg);
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('POSITIVE: buildUnifiedSpawnSpec layers bwrap workspace isolation inside systemd-run --user vibe-agent.slice scope', () => {
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('bwrap');
    vi.spyOn(bgProcessManager, 'isSystemdUserScopeAvailable').mockReturnValue(true);

    const spec = buildUnifiedSpawnSpec(['-c', 'echo ok'], {
      toolId: 'git_diff',
      cwd: tmpDir,
      sessionId: 'sess-1234567890',
      backend: 'bwrap',
      allowNetwork: false,
    });

    expect(spec.executable).toBe('systemd-run');
    expect(spec.systemdScoped).toBe(true);
    expect(spec.isolated).toBe(true);
    expect(spec.backend).toBe('bwrap');
    expect(spec.unitName).toMatch(/^vibe-exec-git_diff-[0-9a-f]{8}\.scope$/);
    expect(spec.args).toContain('--user');
    expect(spec.args).toContain('--scope');
    expect(spec.args).toContain(`--slice=${bgProcessManager.SYSTEMD_AGENT_SLICE}`);
    expect(spec.args).toContain(`--unit=${spec.unitName}`);
    expect(spec.args).toContain('--property=OOMPolicy=kill');

    const sepIdx = spec.args.indexOf('--');
    expect(sepIdx).toBeGreaterThan(-1);
    expect(spec.args[sepIdx + 1]).toBe('bwrap');
    expect(spec.args).toContain('--unshare-net');
    expect(spec.args).toContain('--bind');
    expect(spec.args).toContain(tmpDir);
    expect(spec.args).toContain('/bin/bash');
  });

  it('NEGATIVE: fails closed when an explicitly configured isolation backend is unavailable', () => {
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
      backend: 'bwrap',
      containerImage: 'ubuntu:24.04',
      allowNetworkInAgent: true,
    });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

    expect(() =>
      buildUnifiedSpawnSpec(['-c', 'id'], {
        toolId: 'bash',
        cwd: tmpDir,
      }),
    ).toThrow(/configured backend "bwrap" is unavailable/i);
  });

  it('POSITIVE: auto mode skips bare docker for host-toolchain agent-workspace, while explicit docker and exploit-lab still enforce docker', () => {
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
      backend: 'auto',
      containerImage: 'ubuntu:24.04',
      allowNetworkInAgent: true,
    });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('docker');
    vi.spyOn(bgProcessManager, 'isSystemdUserScopeAvailable').mockReturnValue(false);

    const autoSpec = buildUnifiedSpawnSpec(['-c', 'git status'], {
      toolId: 'git_status',
      cwd: tmpDir,
    });
    expect(autoSpec.backend).toBe('host');
    expect(autoSpec.executable).toBe('/bin/bash');

    const explicitDocker = buildUnifiedSpawnSpec(['-c', 'id'], {
      toolId: 'bash',
      cwd: tmpDir,
      backend: 'docker',
    });
    expect(explicitDocker.backend).toBe('docker');
    expect(explicitDocker.executable).toBe('docker');

    const exploitSpec = buildUnifiedSpawnSpec(['-c', 'gdb'], {
      toolId: 'gdb_run',
      cwd: tmpDir,
      profile: 'exploit-lab',
      allowNetwork: false,
    });
    expect(exploitSpec.backend).toBe('docker');
    expect(exploitSpec.executable).toBe('docker');
  });

  it('NEGATIVE: refuses mounting sensitive host directories (~/.ssh, ~/.kube, ~/.config/gh) into bwrap', () => {
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('bwrap');
    vi.spyOn(bgProcessManager, 'isSystemdUserScopeAvailable').mockReturnValue(false);

    for (const forbidden of [
      path.join(os.homedir(), '.ssh'),
      path.join(os.homedir(), '.kube'),
      path.join(os.homedir(), '.config', 'gh'),
    ]) {
      expect(() =>
        buildUnifiedSpawnSpec(['-c', 'ls'], {
          toolId: 'bash',
          cwd: forbidden,
          backend: 'bwrap',
        }),
      ).toThrow(/forbidden/i);
    }
  });

  it('POSITIVE & NEGATIVE: scrubs GitHub tokens, AWS keys, and VIBE_SUDO_PASSWORD from child env', async () => {
    const fakeGhToken = 'ghp_' + 'a'.repeat(38);
    const scrubbed = scrubUnifiedEnv({
      PATH: '/usr/bin:/bin',
      GITHUB_TOKEN: 'secret-gh',
      GH_TOKEN: 'secret-gh-2',
      CUSTOM_LEAK: fakeGhToken,
      VIBE_SUDO_PASSWORD: 'super-secret-password',
      SAFE_VAR: 'hello',
    });
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
    expect(scrubbed.GH_TOKEN).toBeUndefined();
    expect(scrubbed.CUSTOM_LEAK).toBeUndefined();
    expect(scrubbed.VIBE_SUDO_PASSWORD).toBeUndefined();
    expect(scrubbed.SAFE_VAR).toBe('hello');

    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.AWS_SECRET_ACCESS_KEY = 'leaked-aws-secret';
    process.env.GITHUB_TOKEN = fakeGhToken;
    try {
      const res = await runUnifiedCommand(
        process.execPath,
        [
          '-e',
          'console.log(JSON.stringify({ aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, gh: process.env.GITHUB_TOKEN ?? null, path: Boolean(process.env.PATH) }))',
        ],
        {
          toolId: 'env_check',
          cwd: tmpDir,
          backend: 'host',
          auditLogPath: auditFile,
        },
      );
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual({ aws: null, gh: null, path: true });
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }
  });

  it('POSITIVE: writes 0600 JSONL audit entries with secrets redacted and populates in-memory ring buffer', async () => {
    const secretTok = 'ghp_' + 'Z'.repeat(38);
    const res = await runUnifiedBashCommand(`echo "API_KEY=sk-proj-supersecretvalue1234567890 ${secretTok}" >/dev/null`, {
      toolId: 'bash_audit_test',
      cwd: tmpDir,
      sessionId: 'audit-sess-1',
      agentId: 'build',
      backend: 'host',
      auditLogPath: auditFile,
    });

    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(auditFile)).toBe(true);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(auditFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const raw = fs.readFileSync(auditFile, 'utf8').trim();
    expect(raw).not.toContain(secretTok);
    expect(raw).not.toContain('sk-proj-supersecretvalue1234567890');
    const parsed = JSON.parse(raw);
    expect(parsed.toolId).toBe('bash_audit_test');
    expect(parsed.sessionId).toBe('audit-sess-1');
    expect(parsed.exitCode).toBe(0);

    const recent = getRecentUnifiedAuditEntries(5);
    expect(recent.some((e) => e.toolId === 'bash_audit_test' && e.sessionId === 'audit-sess-1')).toBe(true);

    const status = getUnifiedRunnerStatus();
    expect(typeof status.uid).toBe('number');
    expect(status.slice).toBe(bgProcessManager.SYSTEMD_AGENT_SLICE);
  });

  it('POSITIVE: terminates running child cleanly on AbortSignal and timeoutMs', async () => {
    const controller = new AbortController();
    const startAbort = Date.now();
    setTimeout(() => controller.abort(), 80);
    const abortRes = await runUnifiedCommand(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      toolId: 'abort_test',
      cwd: tmpDir,
      backend: 'host',
      timeoutMs: 10_000,
      signal: controller.signal,
      auditLogPath: auditFile,
    });
    expect(abortRes.aborted).toBe(true);
    expect(Date.now() - startAbort).toBeLessThan(3000);

    const startTimeout = Date.now();
    const timeoutRes = await runUnifiedCommand(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      toolId: 'timeout_test',
      cwd: tmpDir,
      backend: 'host',
      timeoutMs: 500,
      auditLogPath: auditFile,
    });
    expect(timeoutRes.timedOut).toBe(true);
    expect(Date.now() - startTimeout).toBeLessThan(3000);
  });
});
