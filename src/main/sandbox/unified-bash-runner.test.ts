import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as executionBackend from './execution-backend';
import * as sandboxConfig from './sandbox-config';
import * as systemdScope from './systemd-scope';
import { setSecretRedactionEnabled } from '../orchestrator/secret-redactor';
import {
  buildUnifiedSpawnSpec,
  canUnifiedRunnerEnforceOffline,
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
    setSecretRedactionEnabled(true);
    systemdScope.resetSystemdScopeProbeCache(null, null);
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

  it('POSITIVE: buildUnifiedSpawnSpec layers bwrap RO/RW mounts + env overrides inside systemd-run --user --expand-environment=no scope', () => {
    const roDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ro-grant-'));
    try {
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('bwrap');
      vi.spyOn(systemdScope, 'isSystemdUserScopeAvailable').mockReturnValue(true);
      systemdScope.resetSystemdScopeProbeCache(true, true);

      const spec = buildUnifiedSpawnSpec(['-c', 'echo ok'], {
        toolId: 'git_diff',
        cwd: tmpDir,
        sessionId: 'sess-1234567890',
        backend: 'bwrap',
        allowNetwork: false,
        readOnlyGrantedPaths: [roDir],
        env: {
          BUILD_TARGET: 'release',
          HOME: '/evil/home',
          AWS_SECRET_ACCESS_KEY: 'must-not-pass',
        },
      });

      expect(spec.executable).toBe('systemd-run');
      expect(spec.systemdScoped).toBe(true);
      expect(spec.isolated).toBe(true);
      expect(spec.backend).toBe('bwrap');
      expect(spec.unitName).toMatch(/^vibe-exec-git_diff-[0-9a-f]{8}\.scope$/);
      expect(spec.args).toContain('--user');
      expect(spec.args).toContain('--scope');
      expect(spec.args).toContain('--expand-environment=no');
      expect(spec.args).toContain(`--slice=${systemdScope.SYSTEMD_AGENT_SLICE}`);
      expect(spec.args).toContain(`--unit=${spec.unitName}`);
      expect(spec.args).toContain('--property=OOMPolicy=kill');

      const sepIdx = spec.args.indexOf('--');
      expect(sepIdx).toBeGreaterThan(-1);
      expect(spec.args[sepIdx + 1]).toBe('bwrap');
      expect(spec.args).toContain('--unshare-net');
      expect(spec.args).toContain('--bind');
      expect(spec.args).toContain(tmpDir);
      // Read-only grant uses --ro-bind (not --bind)
      const roIdx = spec.args.findIndex(
        (v, i) => v === '--ro-bind' && spec.args[i + 1] === roDir && spec.args[i + 2] === roDir,
      );
      expect(roIdx).toBeGreaterThan(-1);
      // Scrubbed extra env forwarded after --clearenv, while HOME/AWS_* stay protected
      const buildTargetIdx = spec.args.findIndex(
        (v, i) => v === '--setenv' && spec.args[i + 1] === 'BUILD_TARGET' && spec.args[i + 2] === 'release',
      );
      expect(buildTargetIdx).toBeGreaterThan(-1);
      expect(spec.args.join(' ')).not.toContain('/evil/home');
      expect(spec.args.join(' ')).not.toContain('must-not-pass');
    } finally {
      fs.rmSync(roDir, { recursive: true, force: true });
    }
  });

  it('NEGATIVE: fails closed for unavailable backends, vibe-agent direct spawn, and offline requests on host', () => {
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

    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('vibe-agent');
    expect(() =>
      buildUnifiedSpawnSpec(['-c', 'id'], {
        toolId: 'bash',
        cwd: tmpDir,
        backend: 'vibe-agent',
      }),
    ).toThrow(/vibe-tool-runner/i);

    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
    executionBackend.resetUnshareNetProbeCache(false);
    try {
      expect(() =>
        buildUnifiedSpawnSpec(['-c', 'curl example.com'], {
          toolId: 'bash',
          cwd: tmpDir,
          backend: 'host',
          allowNetwork: false,
        }),
      ).toThrow(/offline execution/i);
    } finally {
      executionBackend.resetUnshareNetProbeCache(null);
    }
  });

  it('POSITIVE: auto mode preserves docker for bash while preferHostToolchain avoids bare docker containers', () => {
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
      backend: 'auto',
      containerImage: 'ubuntu:24.04',
      allowNetworkInAgent: true,
    });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('docker');
    vi.spyOn(systemdScope, 'isSystemdUserScopeAvailable').mockReturnValue(false);

    // Arbitrary shell commands in auto mode honor container runtime (matching base bash behavior)
    const bashAuto = buildUnifiedSpawnSpec(['-c', 'echo hi'], {
      toolId: 'bash',
      cwd: tmpDir,
    });
    expect(bashAuto.backend).toBe('docker');
    expect(bashAuto.executable).toBe('docker');

    // Structured host-toolchain CLIs skip bare container in auto mode unless docker is explicitly configured
    const hostToolchainAuto = buildUnifiedSpawnSpec(['-c', 'exec "$@"', '_', 'git', 'status'], {
      toolId: 'git_status',
      cwd: tmpDir,
      preferHostToolchain: true,
    });
    expect(hostToolchainAuto.backend).toBe('host');
    expect(hostToolchainAuto.executable).toBe('/bin/bash');

    const explicitDocker = buildUnifiedSpawnSpec(['-c', 'id'], {
      toolId: 'git_status',
      cwd: tmpDir,
      backend: 'docker',
      preferHostToolchain: true,
    });
    expect(explicitDocker.backend).toBe('docker');
    expect(explicitDocker.executable).toBe('docker');
  });

  it('NEGATIVE: refuses mounting sensitive host directories AND ancestors that contain them (~/.config, ~/.ssh, ~/.kube, ~/.config/gh)', () => {
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('bwrap');
    vi.spyOn(systemdScope, 'isSystemdUserScopeAvailable').mockReturnValue(false);

    for (const forbidden of [
      path.join(os.homedir(), '.ssh'),
      path.join(os.homedir(), '.kube'),
      path.join(os.homedir(), '.config'),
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

  it('NEGATIVE: returns working-directory error when workspace cwd does not exist instead of falling back to /tmp', async () => {
    const missingDir = path.join(tmpDir, 'does-not-exist');
    const res = await runUnifiedBashCommand('pwd', {
      toolId: 'missing_cwd_test',
      cwd: missingDir,
      backend: 'host',
      auditLogPath: auditFile,
    });
    expect(res.exitCode).toBe(-1);
    expect(res.stderr).toMatch(/working directory does not exist/i);
    const recent = getRecentUnifiedAuditEntries(5);
    const entry = recent.find((e) => e.toolId === 'missing_cwd_test');
    expect(entry?.started).toBe(false);
    expect(entry?.isolated).toBe(false);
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

  it('POSITIVE: force-redacts secrets in 0600 JSONL audit entries even when local session redaction is disabled', async () => {
    setSecretRedactionEnabled(false);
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
    expect(parsed.started).toBe(true);
    expect(parsed.sessionId).toBe('audit-sess-1');
    expect(parsed.exitCode).toBe(0);

    const recent = getRecentUnifiedAuditEntries(5);
    expect(recent.some((e) => e.toolId === 'bash_audit_test' && e.sessionId === 'audit-sess-1')).toBe(true);

    const status = getUnifiedRunnerStatus();
    expect(typeof status.uid).toBe('number');
    expect(status.slice).toBe(systemdScope.SYSTEMD_AGENT_SLICE);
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

  it('NEGATIVE: scrubs token-shaped credential values before bwrap --setenv serialization and populates Error on runner refusals', async () => {
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('bwrap');
    vi.spyOn(systemdScope, 'isSystemdUserScopeAvailable').mockReturnValue(false);

    const leakedPat = 'ghp_' + 'Q'.repeat(38);
    const spec = buildUnifiedSpawnSpec(['-c', 'env'], {
      toolId: 'bash',
      cwd: tmpDir,
      backend: 'bwrap',
      env: {
        CUSTOM_VALUE: leakedPat,
        SAFE_FLAG: 'enabled',
      },
    });
    expect(spec.args.join(' ')).not.toContain(leakedPat);
    expect(spec.args).toContain('SAFE_FLAG');
    expect(spec.args).toContain('enabled');

    // Explicit vibe-agent refusal must return a real Error instance (not just stderr + exitCode -1)
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('vibe-agent');
    const refused = await runUnifiedBashCommand('echo hi', {
      toolId: 'vibe_agent_refusal_test',
      cwd: tmpDir,
      backend: 'vibe-agent',
      auditLogPath: auditFile,
    });
    expect(refused.exitCode).toBe(-1);
    expect(refused.error).toBeInstanceOf(Error);
    expect(refused.error?.message).toMatch(/vibe-tool-runner/i);
  });

  it('POSITIVE & NEGATIVE: preserves split multi-byte UTF-8 across chunks, enforces offline via unshare or fails closed, and names containers', async () => {
    // 1. Split multi-byte UTF-8 (4-byte emoji + 3-byte CJK) across 1-byte writes
    const utf8Res = await runUnifiedCommand(
      process.execPath,
      [
        '-e',
        'const buf = Buffer.from("🚀日本語✓", "utf8"); let i = 0; const tick = () => { if (i >= buf.length) return; process.stdout.write(buf.subarray(i, i + 1)); i++; setTimeout(tick, 5); }; tick();',
      ],
      {
        toolId: 'utf8_chunk_test',
        cwd: tmpDir,
        backend: 'host',
        allowNetwork: true,
        auditLogPath: auditFile,
      },
    );
    expect(utf8Res.exitCode).toBe(0);
    expect(utf8Res.stdout).toBe('🚀日本語✓');
    expect(utf8Res.stdout).not.toContain('\uFFFD');

    // 2. Host offline uses unshare --user --net when available (Linux) and fails closed when unavailable
    vi.spyOn(systemdScope, 'isSystemdUserScopeAvailable').mockReturnValue(false);
    executionBackend.resetUnshareNetProbeCache(true);
    try {
      if (process.platform === 'linux') {
        const offlineSpec = buildUnifiedSpawnSpec(['-c', 'true'], {
          toolId: 'media_ffmpeg',
          cwd: tmpDir,
          backend: 'host',
          allowNetwork: false,
        });
        expect(offlineSpec.executable).toBe('unshare');
        expect(offlineSpec.args.slice(0, 4)).toEqual(['--user', '--net', '--', '/bin/bash']);
      }

      // Strict configured backend mismatch must return false from canUnifiedRunnerEnforceOffline even if unshare is available
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
      expect(canUnifiedRunnerEnforceOffline({ backend: 'bwrap' })).toBe(false);

      executionBackend.resetUnshareNetProbeCache(false);
      expect(() =>
        buildUnifiedSpawnSpec(['-c', 'true'], {
          toolId: 'media_ffmpeg',
          cwd: tmpDir,
          backend: 'host',
          allowNetwork: false,
        }),
      ).toThrow(/offline execution requires/i);
    } finally {
      executionBackend.resetUnshareNetProbeCache(null);
    }

    // 3. Container specs attach a deterministic --name and cleanup env for reliable stop/rm cleanup
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('docker');
    const dockerSpec = buildUnifiedSpawnSpec(['-c', 'sleep 60'], {
      toolId: 'process_start',
      cwd: tmpDir,
      backend: 'docker',
      env: { DOCKER_CONTEXT: 'test-ctx' },
    });
    expect(dockerSpec.containerName).toMatch(/^vibe-exec-process_start-[0-9a-f]{8}$/);
    const nameIdx = dockerSpec.args.indexOf('--name');
    expect(nameIdx).toBeGreaterThan(0);
    expect(dockerSpec.args[nameIdx + 1]).toBe(dockerSpec.containerName);
    expect(dockerSpec.containerCleanupEnv?.DOCKER_CONTEXT).toBe('test-ctx');

    // 4. Installed-but-broken bwrap in auto mode must fail closed instead of downgrading to unsandboxed host
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
    vi.spyOn(executionBackend, 'detectSandboxBackends').mockReturnValue({
      available: ['host'],
      preferred: 'host',
      details: {
        bwrap: { available: false, reason: 'Operation not permitted', installedButBroken: true },
        'vibe-agent': { available: false },
        podman: { available: false },
        docker: { available: false },
        host: { available: true },
      },
    });
    expect(() =>
      buildUnifiedSpawnSpec(['-c', 'echo should-not-run'], {
        toolId: 'bash',
        cwd: tmpDir,
        backend: 'auto',
        allowNetwork: true,
      }),
    ).toThrow(/bubblewrap \(bwrap\) is installed but namespace creation failed/i);
  });
});
