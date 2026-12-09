import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildSandboxCommand,
  detectSandboxBackends,
  execSandboxed,
  resolveSandboxBackend,
} from './execution-backend';
import { getSandboxConfig, setSandboxConfig } from './sandbox-config';

const createdDirs: string[] = [];

function mkTempDir(prefix = 'vibe-sandbox-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function hasFlagPair(args: string[], flag: string, value: string): boolean {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) {
      return true;
    }
  }
  return false;
}

function hasFlagTriple(args: string[], flag: string, first: string, second: string): boolean {
  for (let i = 0; i < args.length - 2; i++) {
    if (args[i] === flag && args[i + 1] === first && args[i + 2] === second) {
      return true;
    }
  }
  return false;
}

const originalHome = process.env.HOME;

function withFakeHome(): string {
  const fakeHome = mkTempDir('vibe-home-');
  process.env.HOME = fakeHome;
  return fakeHome;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('sandbox-config persistence', () => {
  it('returns defaults when ~/.vibe/sandbox.json does not exist', () => {
    withFakeHome();

    expect(getSandboxConfig()).toEqual({
      backend: 'auto',
      allowNetworkInAgent: true,
      containerImage: 'ubuntu:24.04',
    });
  });

  it('persists partial updates to ~/.vibe/sandbox.json with 0o600 permissions', () => {
    const fakeHome = withFakeHome();

    const updated = setSandboxConfig({ backend: 'bwrap', allowNetworkInAgent: false });
    expect(updated).toEqual({
      backend: 'bwrap',
      allowNetworkInAgent: false,
      containerImage: 'ubuntu:24.04',
    });

    const configFile = path.join(fakeHome, '.vibe', 'sandbox.json');
    expect(fs.existsSync(configFile)).toBe(true);
    const stat = fs.statSync(configFile);
    expect(stat.mode & 0o777).toBe(0o600);

    const updated2 = setSandboxConfig({ containerImage: 'debian:bookworm-slim' });
    expect(updated2).toEqual({
      backend: 'bwrap',
      allowNetworkInAgent: false,
      containerImage: 'debian:bookworm-slim',
    });
    expect(getSandboxConfig()).toEqual(updated2);
  });

  it('falls back to defaults when config file contains invalid values', () => {
    const fakeHome = withFakeHome();

    const vibeDir = path.join(fakeHome, '.vibe');
    fs.mkdirSync(vibeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vibeDir, 'sandbox.json'),
      JSON.stringify({ backend: 'invalid-backend', allowNetworkInAgent: 'yes', containerImage: '' }),
      'utf-8'
    );

    expect(getSandboxConfig()).toEqual({
      backend: 'auto',
      allowNetworkInAgent: true,
      containerImage: 'ubuntu:24.04',
    });
  });
});

describe('detectSandboxBackends & resolveSandboxBackend', () => {
  const originalSocketEnv = process.env.VIBE_TOOL_RUNNER_SOCKET;

  afterEach(() => {
    if (originalSocketEnv === undefined) {
      delete process.env.VIBE_TOOL_RUNNER_SOCKET;
    } else {
      process.env.VIBE_TOOL_RUNNER_SOCKET = originalSocketEnv;
    }
    detectSandboxBackends(true);
  });

  it('always reports host as available and detects VIBE_TOOL_RUNNER_SOCKET when present', () => {
    const tmpDir = mkTempDir('vibe-sock-');
    const fakeSock = path.join(tmpDir, 'runner.sock');
    fs.writeFileSync(fakeSock, '');
    process.env.VIBE_TOOL_RUNNER_SOCKET = fakeSock;

    const detected = detectSandboxBackends(true);
    expect(detected.details.host.available).toBe(true);
    expect(detected.available).toContain('host');
    expect(detected.details['vibe-agent'].available).toBe(true);
    expect(detected.available).toContain('vibe-agent');
    expect(resolveSandboxBackend('vibe-agent')).toBe('vibe-agent');
    expect(resolveSandboxBackend('host')).toBe('host');
  });

  it('falls back to host when requesting an unavailable backend', () => {
    delete process.env.VIBE_TOOL_RUNNER_SOCKET;
    const detected = detectSandboxBackends(true);
    const unavailable = (['bwrap', 'vibe-agent', 'podman', 'docker'] as const).find(
      (b) => !detected.details[b].available
    );
    if (unavailable) {
      expect(resolveSandboxBackend(unavailable)).toBe('host');
    }
    expect(resolveSandboxBackend('auto')).toBe(detected.preferred);
  });
});

describe('buildSandboxCommand - bwrap', () => {
  it('builds agent-workspace bwrap command with rw workspace, network allowed by default, and safe grantedPaths', () => {
    const fakeHome = withFakeHome();

    const workspace = mkTempDir('vibe-ws-');
    const extraSafe = mkTempDir('vibe-extra-');

    const cmd = buildSandboxCommand('python3', ['-c', 'print(1)'], {
      profile: 'agent-workspace',
      cwd: workspace,
      backend: 'bwrap',
      grantedPaths: [
        extraSafe,
        '~/.ssh',
        path.join(fakeHome, '.ssh', 'id_rsa'),
        '~/.gnupg',
        '~/.aws',
        '~/.vibe',
        '/etc/shadow',
        '/etc/sudoers',
        '/etc',
        '/',
        '~',
      ],
    });

    expect(cmd.executable).toBe('bwrap');
    expect(cmd.backend).toBe('bwrap');
    expect(cmd.isolated).toBe(true);

    // Core isolation flags
    expect(cmd.args).toContain('--unshare-pid');
    expect(cmd.args).toContain('--die-with-parent');
    expect(cmd.args).toContain('--new-session');
    expect(hasFlagPair(cmd.args, '--proc', '/proc')).toBe(true);
    expect(hasFlagPair(cmd.args, '--dev', '/dev')).toBe(true);
    expect(hasFlagPair(cmd.args, '--tmpfs', '/tmp')).toBe(true);
    expect(hasFlagTriple(cmd.args, '--ro-bind', '/usr', '/usr')).toBe(true);
    expect(hasFlagTriple(cmd.args, '--ro-bind-try', '/etc/ssl', '/etc/ssl')).toBe(true);
    expect(hasFlagTriple(cmd.args, '--ro-bind-try', '/etc/ca-certificates', '/etc/ca-certificates')).toBe(true);

    // Network enabled by default in agent-workspace
    expect(cmd.args).not.toContain('--unshare-net');
    expect(hasFlagTriple(cmd.args, '--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf')).toBe(true);

    // Workspace and safe grantedPath bound rw
    expect(hasFlagTriple(cmd.args, '--bind', path.resolve(workspace), path.resolve(workspace))).toBe(true);
    expect(hasFlagTriple(cmd.args, '--bind', path.resolve(extraSafe), path.resolve(extraSafe))).toBe(true);
    expect(hasFlagPair(cmd.args, '--chdir', path.resolve(workspace))).toBe(true);

    // Sensitive paths excluded
    const joined = cmd.args.join(' ');
    expect(joined).not.toContain('.ssh');
    expect(joined).not.toContain('.gnupg');
    expect(joined).not.toContain('.aws');
    expect(joined).not.toContain('.vibe');
    expect(joined).not.toContain('/etc/shadow');
    expect(joined).not.toContain('/etc/sudoers');
    expect(hasFlagTriple(cmd.args, '--bind', '/', '/')).toBe(false);
    expect(hasFlagTriple(cmd.args, '--bind', '/etc', '/etc')).toBe(false);
    expect(hasFlagTriple(cmd.args, '--bind', path.resolve(fakeHome), path.resolve(fakeHome))).toBe(false);

    // Environment cleared inside bwrap
    expect(cmd.args).toContain('--clearenv');
    expect(hasFlagTriple(cmd.args, '--setenv', 'HOME', '/tmp')).toBe(true);
    expect(hasFlagTriple(cmd.args, '--setenv', 'TERM', 'xterm-256color')).toBe(true);

    // Command terminator and argv
    const sepIdx = cmd.args.indexOf('--');
    expect(sepIdx).toBeGreaterThan(-1);
    expect(cmd.args.slice(sepIdx + 1)).toEqual(['python3', '-c', 'print(1)']);
  });

  it('disables network in agent-workspace when allowNetwork is false', () => {
    const workspace = mkTempDir('vibe-ws-');
    const cmd = buildSandboxCommand('curl', ['https://example.com'], {
      profile: 'agent-workspace',
      cwd: workspace,
      backend: 'bwrap',
      allowNetwork: false,
    });

    expect(cmd.args).toContain('--unshare-net');
    expect(hasFlagTriple(cmd.args, '--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf')).toBe(false);
  });

  it('enforces read-only cwd and --unshare-net for tutor-grader even if allowNetwork is true', () => {
    const workspace = mkTempDir('vibe-ws-');
    const extraSafe = mkTempDir('vibe-extra-');

    const cmd = buildSandboxCommand('pytest', ['test_lab.py'], {
      profile: 'tutor-grader',
      cwd: workspace,
      backend: 'bwrap',
      allowNetwork: true,
      grantedPaths: [extraSafe],
    });

    expect(cmd.args).toContain('--unshare-net');
    expect(hasFlagTriple(cmd.args, '--ro-bind', path.resolve(workspace), path.resolve(workspace))).toBe(true);
    expect(hasFlagTriple(cmd.args, '--bind', path.resolve(workspace), path.resolve(workspace))).toBe(false);
    expect(hasFlagTriple(cmd.args, '--bind', path.resolve(extraSafe), path.resolve(extraSafe))).toBe(false);
    expect(hasFlagPair(cmd.args, '--chdir', path.resolve(workspace))).toBe(true);
  });

  it('enforces read-only cwd, --chdir /tmp, and --unshare-net for exploit-lab', () => {
    const workspace = mkTempDir('vibe-ws-');

    const cmd = buildSandboxCommand('./vuln', [], {
      profile: 'exploit-lab',
      cwd: workspace,
      backend: 'bwrap',
      allowNetwork: true,
    });

    expect(cmd.args).toContain('--unshare-net');
    expect(hasFlagTriple(cmd.args, '--ro-bind', path.resolve(workspace), path.resolve(workspace))).toBe(true);
    expect(hasFlagPair(cmd.args, '--chdir', '/tmp')).toBe(true);
  });
});

describe('buildSandboxCommand - podman & docker', () => {
  it.each(['podman', 'docker'] as const)(
    'applies container hardening flags for %s',
    (backend) => {
      const workspace = mkTempDir('vibe-ws-');

      const graderCmd = buildSandboxCommand('python3', ['grade.py'], {
        profile: 'tutor-grader',
        cwd: workspace,
        backend,
        allowNetwork: true,
        containerImage: 'python:3.12-slim',
      });

      expect(graderCmd.executable).toBe(backend);
      expect(graderCmd.backend).toBe(backend);
      expect(graderCmd.isolated).toBe(true);
      expect(graderCmd.args).toContain('run');
      expect(graderCmd.args).toContain('--rm');
      expect(graderCmd.args).toContain('--init');
      expect(graderCmd.args).toContain('--read-only');
      expect(graderCmd.args).toContain('--cap-drop=ALL');
      expect(graderCmd.args).toContain('--security-opt=no-new-privileges');
      expect(graderCmd.args).toContain('--pids-limit=128');
      expect(graderCmd.args).toContain('--memory=512m');
      expect(graderCmd.args).toContain('--network=none');
      expect(hasFlagPair(graderCmd.args, '--tmpfs', '/tmp:rw,nosuid,size=128m')).toBe(true);
      expect(
        hasFlagPair(graderCmd.args, '-v', `${path.resolve(workspace)}:${path.resolve(workspace)}:ro`)
      ).toBe(true);
      expect(hasFlagPair(graderCmd.args, '-w', path.resolve(workspace))).toBe(true);
      expect(graderCmd.args.slice(-3)).toEqual(['python:3.12-slim', 'python3', 'grade.py']);

      const agentCmd = buildSandboxCommand('npm', ['test'], {
        profile: 'agent-workspace',
        cwd: workspace,
        backend,
        allowNetwork: true,
      });
      expect(agentCmd.args).not.toContain('--network=none');
      expect(
        hasFlagPair(agentCmd.args, '-v', `${path.resolve(workspace)}:${path.resolve(workspace)}:rw`)
      ).toBe(true);
      expect(agentCmd.args.slice(-3)).toEqual(['ubuntu:24.04', 'npm', 'test']);
    }
  );
});

describe('buildSandboxCommand - host fallback & env scrubbing', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const testKeys = [
    'MY_SERVICE_API_KEY',
    'AUTH_TOKEN',
    'CLIENT_SECRET',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GOOGLE_CLOUD_PROJECT',
    'SAFE_TEST_VAR',
  ];

  beforeEach(() => {
    for (const k of testKeys) {
      savedEnv[k] = process.env[k];
    }
    process.env.MY_SERVICE_API_KEY = 'secret-1';
    process.env.AUTH_TOKEN = 'secret-2';
    process.env.CLIENT_SECRET = 'secret-3';
    process.env.GITHUB_TOKEN = 'secret-4';
    process.env.GH_ENTERPRISE_TOKEN = 'secret-5';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-6';
    process.env.ANTHROPIC_API_KEY = 'secret-7';
    process.env.OPENAI_API_KEY = 'secret-8';
    process.env.GOOGLE_CLOUD_PROJECT = 'secret-9';
    process.env.SAFE_TEST_VAR = 'keep-me';
  });

  afterEach(() => {
    for (const k of testKeys) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
  });

  it('scrubs sensitive env vars while preserving safe vars for host and vibe-agent', () => {
    const workspace = mkTempDir('vibe-ws-');

    const hostCmd = buildSandboxCommand('echo', ['ok'], {
      profile: 'tutor-grader',
      cwd: workspace,
      backend: 'host',
      env: { EXTRA_SAFE: 'yes', CUSTOM_TOKEN: 'drop-me' },
    });

    expect(hostCmd.backend).toBe('host');
    expect(hostCmd.isolated).toBe(false);
    expect(hostCmd.executable).toBe('echo');
    expect(hostCmd.args).toEqual(['ok']);

    expect(hostCmd.env.SAFE_TEST_VAR).toBe('keep-me');
    expect(hostCmd.env.EXTRA_SAFE).toBe('yes');
    expect(hostCmd.env.MY_SERVICE_API_KEY).toBeUndefined();
    expect(hostCmd.env.AUTH_TOKEN).toBeUndefined();
    expect(hostCmd.env.CLIENT_SECRET).toBeUndefined();
    expect(hostCmd.env.GITHUB_TOKEN).toBeUndefined();
    expect(hostCmd.env.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(hostCmd.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(hostCmd.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(hostCmd.env.OPENAI_API_KEY).toBeUndefined();
    expect(hostCmd.env.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(hostCmd.env.CUSTOM_TOKEN).toBeUndefined();

    const agentCmd = buildSandboxCommand('echo', ['ok'], {
      profile: 'agent-workspace',
      cwd: workspace,
      backend: 'vibe-agent',
    });
    expect(agentCmd.backend).toBe('vibe-agent');
    // Direct spawn via buildSandboxCommand does not go through the vibe-agent socket,
    // so it accurately reports isolated: false (D-03).
    expect(agentCmd.isolated).toBe(false);
    expect(agentCmd.env.OPENAI_API_KEY).toBeUndefined();
  });

  it('rejects forbidden sensitive directories as cwd in bwrap/container profiles (D-03)', () => {
    const home = os.homedir();
    expect(() =>
      buildSandboxCommand('echo', ['ok'], {
        profile: 'agent-workspace',
        cwd: path.join(home, '.ssh'),
        backend: 'bwrap',
      }),
    ).toThrow(/forbidden/i);
  });

  it('fails closed in execSandboxed when an explicit isolated backend is unavailable (D-03)', async () => {
    const tmpdir = mkTempDir('vibe-failclosed-');
    // Only test with a backend that is definitely unavailable on this host
    const detection = detectSandboxBackends(true);
    const unavailable = (['bwrap', 'podman', 'docker'] as const).find((b) => !detection.details[b].available);
    if (unavailable) {
      const res = await execSandboxed('echo', ['hello'], {
        profile: 'agent-workspace',
        cwd: tmpdir,
        backend: unavailable,
      });
      expect(res.exitCode).toBe(-1);
      expect(res.isolated).toBe(false);
      expect(res.stderr).toMatch(/Sandbox refused.*unavailable/i);
    }
  });
});

describe('execSandboxed live execution', () => {
  it('runs echo hello on host backend', async () => {
    const tmpdir = mkTempDir('vibe-exec-');
    const res = await execSandboxed('echo', ['hello'], {
      profile: 'tutor-grader',
      cwd: tmpdir,
      backend: 'host',
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('hello');
    expect(res.stderr).toBe('');
    expect(res.timedOut).toBe(false);
    expect(res.backend).toBe('host');
    expect(res.isolated).toBe(false);
  });

  it('passes stdin input and strips sensitive env vars in child process', async () => {
    const tmpdir = mkTempDir('vibe-exec-');
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-should-not-leak';
    try {
      const catRes = await execSandboxed('cat', [], {
        profile: 'tutor-grader',
        cwd: tmpdir,
        backend: 'host',
        input: 'piped-payload',
      });
      expect(catRes.exitCode).toBe(0);
      expect(catRes.stdout).toBe('piped-payload');

      const envRes = await execSandboxed(
        process.execPath,
        ['-e', 'process.stdout.write(String(process.env.OPENAI_API_KEY || "SCRUBBED"))'],
        {
          profile: 'tutor-grader',
          cwd: tmpdir,
          backend: 'host',
        }
      );
      expect(envRes.exitCode).toBe(0);
      expect(envRes.stdout).toBe('SCRUBBED');
    } finally {
      if (prevKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = prevKey;
      }
    }
  });

  it('enforces timeoutMs and marks timedOut true', async () => {
    const tmpdir = mkTempDir('vibe-exec-');
    const res = await execSandboxed(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      {
        profile: 'tutor-grader',
        cwd: tmpdir,
        backend: 'host',
        timeoutMs: 100,
      }
    );

    expect(res.timedOut).toBe(true);
  });

  it('respects AbortSignal cancellation', async () => {
    const tmpdir = mkTempDir('vibe-exec-');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const res = await execSandboxed(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      {
        profile: 'tutor-grader',
        cwd: tmpdir,
        backend: 'host',
        signal: controller.signal,
      }
    );

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).not.toBe(0);
  });

  const bwrapAvailable = detectSandboxBackends(true).details.bwrap.available;
  it.skipIf(!bwrapAvailable)('runs live bwrap isolation when bwrap is installed', async () => {
    const tmpdir = mkTempDir('vibe-bwrap-live-');
    const res = await execSandboxed('echo', ['hello-bwrap'], {
      profile: 'tutor-grader',
      cwd: tmpdir,
      backend: 'bwrap',
    });

    expect(res.backend).toBe('bwrap');
    expect(res.isolated).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('hello-bwrap');
  });
});
