import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  bgProcessManager,
  resetSystemdScopeProbeCache,
  wrapWithSystemdOomScope,
} from './bg-process-manager';
import { resolveRecoverableCwd } from './tools/bash';
import * as sandboxConfig from '../sandbox/sandbox-config';
import * as executionBackend from '../sandbox/execution-backend';

describe('bg-process-manager & bash resilience', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-bgproc-'));
    resetSystemdScopeProbeCache(false);
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
      backend: 'host',
      containerImage: 'ubuntu:24.04',
      allowNetworkInAgent: true,
    });
  });

  afterEach(() => {
    bgProcessManager.resetForTests();
    resetSystemdScopeProbeCache(null);
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts, reads output, sends stdin, lists, and stops a managed background process', async () => {
    const proc = bgProcessManager.start({
      sessionId: 'sess-bg-1',
      command: 'while IFS= read -r line; do echo "ECHO:$line"; [ "$line" = "quit" ] && break; done',
      cwd: tmpDir,
      label: 'echo-loop',
    });
    expect(proc.id).toMatch(/^proc_/);
    expect(proc.state).toBe('running');
    expect(bgProcessManager.list('sess-bg-1').length).toBe(1);

    expect(bgProcessManager.sendInput(proc.id, 'hello-world')).toBe(true);
    await new Promise((r) => setTimeout(r, 150));

    const out = bgProcessManager.getOutput(proc.id);
    expect(out).not.toBeNull();
    expect(out!.output).toContain('ECHO:hello-world');

    const stopping = bgProcessManager.stop(proc.id);
    expect(['stopping', 'stopped']).toContain(stopping?.state);
    const deadline = Date.now() + 3_000;
    let afterExit = bgProcessManager.list('sess-bg-1').find((p) => p.id === proc.id);
    while (afterExit?.state !== 'stopped' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      afterExit = bgProcessManager.list('sess-bg-1').find((p) => p.id === proc.id);
    }
    expect(afterExit?.state).toBe('stopped');
  });

  it('redacts secrets in managed background process output', async () => {
    const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const proc = bgProcessManager.start({
      sessionId: 'sess-bg-redact',
      command: `echo "LEAK=${secret}"`,
      cwd: tmpDir,
    });
    await new Promise((r) => setTimeout(r, 150));
    const out = bgProcessManager.getOutput(proc.id);
    expect(out?.output).not.toContain(secret);
    expect(out?.output).toContain('[REDACTED]');
  });

  it('fails closed when configured isolation backend is unavailable instead of falling back to host', () => {
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({
      backend: 'bwrap',
      containerImage: 'ubuntu:24.04',
      allowNetworkInAgent: true,
    });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');

    expect(() =>
      bgProcessManager.start({
        sessionId: 'sess-bg-failclosed',
        command: 'echo should-not-run',
        cwd: tmpDir,
      }),
    ).toThrow(/configured backend "bwrap" is unavailable/i);
  });

  it('wraps Linux host commands with systemd-run OOMPolicy=kill when probe succeeds', () => {
    resetSystemdScopeProbeCache(true);
    const wrapped = wrapWithSystemdOomScope('/bin/bash', ['-c', 'echo hi']);
    if (process.platform === 'linux') {
      expect(wrapped.isolatedWithSystemd).toBe(true);
      expect(wrapped.executable).toBe('systemd-run');
      expect(wrapped.args).toContain('--property=OOMPolicy=kill');
    }

    resetSystemdScopeProbeCache(false);
    const plain = wrapWithSystemdOomScope('/bin/bash', ['-c', 'echo hi']);
    expect(plain.isolatedWithSystemd).toBe(false);
    expect(plain.executable).toBe('/bin/bash');
  });

  it('recovers missing cwd by walking up to nearest existing ancestor inside workspace', () => {
    const sub = path.join(tmpDir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    const deleted = path.join(sub, 'ephemeral-worktree', 'nested');

    const res = resolveRecoverableCwd(deleted, tmpDir);
    expect(res.cwd).toBe(sub);
    expect(res.recoveredNotice).toContain('Recovered missing cwd');
  });
});
