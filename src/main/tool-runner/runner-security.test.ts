import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { startRunner } from './runner';
import type { RunnerRequest, RunnerResponse } from './protocol';
import { ToolRunnerClient } from '../orchestrator/tool-runner-client';
import { bashTool } from '../orchestrator/tools/bash';
import { gitTools } from '../orchestrator/tools/git';
import type { ToolContext } from '../orchestrator/types';
import * as sandboxConfig from '../sandbox/sandbox-config';
import * as executionBackend from '../sandbox/execution-backend';
import * as tmuxManager from '../tmux-manager';

function sendRunnerRequest(socketPath: string, req: RunnerRequest): Promise<RunnerResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify(req) + '\n');
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      socket.destroy();
      try {
        resolve(JSON.parse(line) as RunnerResponse);
      } catch (err) {
        reject(err);
      }
    });
    socket.on('error', reject);
  });
}

function makeCtx(cwd: string, extra: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sec-test-session',
    messageId: 'sec-test-msg',
    agentId: 'build',
    abort: new AbortController().signal,
    cwd,
    ...extra,
  };
}

describe('Phase R1.1 — Tool Runner & Sandbox Security/Concurrency Hardening', () => {
  let tmpBase: string;
  let projectDir: string;
  let server: net.Server | null = null;
  let savedUmask: number;

  beforeEach(() => {
    savedUmask = process.umask();
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-r1-1-sec-'));
    projectDir = path.join(tmpBase, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    process.umask(savedUmask);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  describe('1. Concurrent env isolation (no global process.env mutation)', () => {
    it('isolates per-request env across concurrent runner requests without mutating process.env', async () => {
      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      const origGhidra = process.env.GHIDRA_HOME;
      delete process.env.GHIDRA_HOME;

      const socketPath = path.join(tmpBase, 'runner.sock');
      server = startRunner(socketPath);
      await new Promise<void>((resolve) => {
        if (server!.listening) resolve();
        else server!.once('listening', () => resolve());
      });

      const observedDuringFlight: Array<string | undefined> = [];
      const poll = setInterval(() => {
        observedDuringFlight.push(process.env.GHIDRA_HOME);
      }, 15);

      try {
        const reqA: RunnerRequest = {
          type: 'execute',
          toolId: 'bash',
          args: { command: 'sleep 0.15; printf "%s|%s" "$GHIDRA_HOME" "$UNALLOWED_VAR"' },
          ctx: { sessionId: 's1', messageId: 'm1', agentId: 'build', cwd: projectDir },
          env: { GHIDRA_HOME: '/opt/ghidra-A', UNALLOWED_VAR: 'should-not-leak' },
        };
        const reqB: RunnerRequest = {
          type: 'execute',
          toolId: 'bash',
          args: { command: 'sleep 0.05; printf "%s|%s" "$GHIDRA_HOME" "$UNALLOWED_VAR"' },
          ctx: { sessionId: 's2', messageId: 'm2', agentId: 'build', cwd: projectDir },
          env: { GHIDRA_HOME: '/opt/ghidra-B', UNALLOWED_VAR: 'also-blocked' },
        };

        const [resA, resB] = await Promise.all([
          sendRunnerRequest(socketPath, reqA),
          sendRunnerRequest(socketPath, reqB),
        ]);

        expect(resA.type).toBe('result');
        expect(resB.type).toBe('result');
        if (resA.type === 'result') {
          expect(resA.result.success).toBe(true);
          expect(resA.result.output).toBe('/opt/ghidra-A|');
        }
        if (resB.type === 'result') {
          expect(resB.result.success).toBe(true);
          expect(resB.result.output).toBe('/opt/ghidra-B|');
        }

        // Global process.env must never have been mutated during or after execution.
        expect(observedDuringFlight.every((v) => v === undefined)).toBe(true);
        expect(process.env.GHIDRA_HOME).toBeUndefined();
      } finally {
        clearInterval(poll);
        if (origGhidra !== undefined) process.env.GHIDRA_HOME = origGhidra;
        else delete process.env.GHIDRA_HOME;
      }
    });

    it('bashTool merges ctx.env into child env without touching process.env and scrubs GitHub tokens', async () => {
      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      const [r1, r2] = await Promise.all([
        bashTool.execute(
          { command: 'sleep 0.1; printf "%s|%s" "$VIBE_REQ_TAG" "$SNEAKY_GH"' },
          makeCtx(projectDir, {
            env: { VIBE_REQ_TAG: 'alpha', SNEAKY_GH: 'ghp_' + 'x'.repeat(36) },
          }),
        ),
        bashTool.execute(
          { command: 'sleep 0.05; printf "%s|%s" "$VIBE_REQ_TAG" "$GITHUB_TOKEN"' },
          makeCtx(projectDir, {
            env: { VIBE_REQ_TAG: 'beta', GITHUB_TOKEN: 'ghp_' + 'y'.repeat(36) },
          }),
        ),
      ]);

      expect(r1.success).toBe(true);
      expect(r1.output).toBe('alpha|');
      expect(r2.success).toBe(true);
      expect(r2.output).toBe('beta|');
      expect(process.env.VIBE_REQ_TAG).toBeUndefined();
    });
  });

  describe('2. tool-runner-client.ts path-jails args.cwd on bash and git_*', () => {
    const gitStatusTool = gitTools.find((t) => t.id === 'git_status')!;

    it('rejects out-of-jail absolute args.cwd on bash before contacting the runner', async () => {
      const client = new ToolRunnerClient(
        path.join(tmpBase, 'nonexistent.json'),
        path.join(tmpBase, 'nonexistent.sock'),
      );
      const res = await client.execute(bashTool, { command: 'pwd', cwd: '/etc' }, makeCtx(projectDir));
      expect(res.success).toBe(false);
      expect(res.output).toContain('Access denied:');
      expect(res.output).toContain('/etc');
    });

    it('rejects out-of-jail absolute args.cwd on git_status before contacting the runner', async () => {
      const client = new ToolRunnerClient(
        path.join(tmpBase, 'nonexistent.json'),
        path.join(tmpBase, 'nonexistent.sock'),
      );
      const res = await client.execute(gitStatusTool, { cwd: '/etc' }, makeCtx(projectDir));
      expect(res.success).toBe(false);
      expect(res.output).toContain('Access denied:');
      expect(res.output).toContain('/etc');
    });

    it('rejects symlink-escaped args.cwd on bash and git_status', async () => {
      const escapeLink = path.join(projectDir, 'etc-link');
      fs.symlinkSync('/etc', escapeLink);

      const client = new ToolRunnerClient(
        path.join(tmpBase, 'nonexistent.json'),
        path.join(tmpBase, 'nonexistent.sock'),
      );

      const bashRes = await client.execute(bashTool, { command: 'pwd', cwd: 'etc-link' }, makeCtx(projectDir));
      expect(bashRes.success).toBe(false);
      expect(bashRes.output).toContain('Access denied:');

      const gitRes = await client.execute(gitStatusTool, { cwd: escapeLink }, makeCtx(projectDir));
      expect(gitRes.success).toBe(false);
      expect(gitRes.output).toContain('Access denied:');
    });

    it('allows in-jail args.cwd on bash through to the runner', async () => {
      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      const subDir = path.join(projectDir, 'sub');
      fs.mkdirSync(subDir, { recursive: true });

      const socketPath = path.join(tmpBase, 'runner-allowed.sock');
      server = startRunner(socketPath);
      await new Promise<void>((resolve) => {
        if (server!.listening) resolve();
        else server!.once('listening', () => resolve());
      });

      const client = new ToolRunnerClient(path.join(tmpBase, 'nonexistent.json'), socketPath);
      const res = await client.execute(bashTool, { command: 'pwd', cwd: 'sub' }, makeCtx(projectDir));
      expect(res.success).toBe(true);
      expect(res.output).toBe(fs.realpathSync(subDir));

      const unattendedRes = await client.execute(
        bashTool,
        { command: 'git push origin main' },
        { ...makeCtx(projectDir), unattended: true },
      );
      expect(unattendedRes.success).toBe(false);
      expect(unattendedRes.output).toContain('Unattended run guardrail');

      // Even without a live socket (or against an older mixed-version runner daemon),
      // client.execute must still refuse unattended shipping commands locally.
      const offlineClient = new ToolRunnerClient(
        path.join(tmpBase, 'nonexistent.json'),
        path.join(tmpBase, 'nonexistent.sock'),
      );
      const offlineUnattended = await offlineClient.execute(
        bashTool,
        { command: 'git push origin main' },
        { ...makeCtx(projectDir), unattended: true },
      );
      expect(offlineUnattended.success).toBe(false);
      expect(offlineUnattended.output).toContain('Unattended run guardrail');
    });
  });

  describe('3. bash.ts does not bypass ephemeral sandbox when isolated: true', () => {
    it.each(['bwrap', 'podman', 'docker'] as const)(
      'ignores host tmux and runs inside %s sandbox when isolated: true',
      async (backend) => {
        const fakeTmux = {
          isAvailable: true,
          createSession: vi.fn(),
          sendKeys: vi.fn(),
          captureOutput: vi.fn(),
          killSession: vi.fn(),
        };
        vi.spyOn(tmuxManager, 'getTMuxManager').mockReturnValue(
          fakeTmux as unknown as ReturnType<typeof tmuxManager.getTMuxManager>,
        );
        vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
          backend,
          allowNetworkInAgent: false,
          containerImage: 'ubuntu:24.04',
        });
        vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue(backend);
        const buildSpy = vi.spyOn(executionBackend, 'buildSandboxCommand').mockReturnValue({
          executable: '/bin/bash',
          args: ['-c', `echo ran-in-${backend}`],
          backend,
          isolated: true,
          // As in the real backend, keep the user bus environment for systemd-run.
          env: executionBackend.buildScrubbedEnv(),
        });

        const res = await bashTool.execute(
          { command: 'echo hello', isolated: true },
          makeCtx(projectDir),
        );

        expect(fakeTmux.createSession).not.toHaveBeenCalled();
        expect(buildSpy).toHaveBeenCalledTimes(1);
        expect(buildSpy).toHaveBeenCalledWith(
          '/bin/bash',
          ['-c', 'echo hello'],
          expect.objectContaining({ backend, cwd: projectDir }),
        );
        expect(res.success, res.output).toBe(true);
        expect(res.output).toBe(`ran-in-${backend}`);
      },
    );

    it('still allows tmux when backend is host and isolated: true', async () => {
      const fakeTmux = {
        isAvailable: true,
        createSession: vi.fn(),
        sendKeys: vi.fn(),
        captureOutput: vi.fn().mockReturnValue({ lines: ['hello-tmux', '$ '], lastCaptureTime: Date.now() }),
        killSession: vi.fn(),
      };
      vi.spyOn(tmuxManager, 'getTMuxManager').mockReturnValue(
        fakeTmux as unknown as ReturnType<typeof tmuxManager.getTMuxManager>,
      );
      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      const res = await bashTool.execute(
        { command: 'echo hello-tmux', isolated: true, timeout: 3000 },
        makeCtx(projectDir),
      );

      expect(fakeTmux.createSession).toHaveBeenCalledTimes(1);
      expect(fakeTmux.sendKeys).toHaveBeenCalledTimes(1);
      expect(fakeTmux.killSession).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(true);
      expect(res.metadata?.isolated).toBe(true);
    });

    it('scrubs GITHUB_ENTERPRISE_TOKEN from tmux env and unsets it in the session shell', async () => {
      const fakeTmux = {
        isAvailable: true,
        createSession: vi.fn(),
        sendKeys: vi.fn(),
        captureOutput: vi.fn().mockReturnValue({ lines: ['ok', '$ '], lastCaptureTime: Date.now() }),
        killSession: vi.fn(),
      };
      vi.spyOn(tmuxManager, 'getTMuxManager').mockReturnValue(
        fakeTmux as unknown as ReturnType<typeof tmuxManager.getTMuxManager>,
      );
      vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
        backend: 'host',
        allowNetworkInAgent: true,
        containerImage: 'ubuntu:24.04',
      });
      vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

      const ctx = {
        ...makeCtx(projectDir),
        env: {
          GITHUB_ENTERPRISE_TOKEN: 'enterprise-secret-value',
          SPECIAL_VAL: 'a b $HOME `id` \\slash',
        },
      };

      const res = await bashTool.execute(
        { command: 'echo ok', isolated: true, timeout: 3000 },
        ctx,
      );

      expect(res.success).toBe(true);
      const createArg = fakeTmux.createSession.mock.calls[0]?.[0] as { env?: Record<string, string> };
      expect(createArg.env?.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
      expect(createArg.env?.SPECIAL_VAL).toBe('a b $HOME `id` \\slash');
      const sentCommand = fakeTmux.sendKeys.mock.calls[0]?.[1] as string;
      expect(sentCommand).toContain('unset');
      expect(sentCommand).toContain('GITHUB_ENTERPRISE_TOKEN');
    });
  });
});
