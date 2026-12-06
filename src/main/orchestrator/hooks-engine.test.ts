import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HooksEngine, hooksEngine, type HookCommandRunner, type HookRule } from './hooks-engine';
import {
  LifecycleHookBlockedError,
  resetLifecycleHookSessions,
  runLifecycleHook,
} from './harness-middleware';
import { PermissionStore } from './permission-store';
import { ToolRunnerClient } from './tool-runner-client';

function writeHooksFile(filePath: string, rules: HookRule[], mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify({ hooks: rules }, null, 2), { encoding: 'utf-8', mode });
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, mode);
  }
}

describe('HooksEngine', () => {
  let tmpRoot: string;
  let userVibeDir: string;
  let userHooksPath: string;
  let permissionsPath: string;
  let workspaceDir: string;
  let workspaceHooksPath: string;
  let store: PermissionStore;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-hooks-test-'));
    userVibeDir = path.join(tmpRoot, 'home', '.vibe');
    userHooksPath = path.join(userVibeDir, 'hooks.json');
    permissionsPath = path.join(userVibeDir, 'permissions.json');
    workspaceDir = path.join(tmpRoot, 'workspace');
    workspaceHooksPath = path.join(workspaceDir, '.vibe', 'hooks.json');
    fs.mkdirSync(userVibeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(workspaceDir, { recursive: true });
    store = new PermissionStore(permissionsPath);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('loads user hooks only when 0o600 user-owned and rejects 0o666 world-writable hooks.json', async () => {
    writeHooksFile(
      userHooksPath,
      [{ id: 'u1', event: 'PreToolUse', command: 'echo user-hook' }],
      0o666,
    );

    const runner = vi.fn<HookCommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ deny: true, reason: 'should not execute' }),
      stderr: '',
    }));

    const engine = new HooksEngine({
      userHooksPath,
      permissionStore: store,
      commandRunner: runner,
    });

    const untrustedSnap = engine.inspectHooks(workspaceDir);
    expect(untrustedSnap.userHooksTrusted).toBe(false);
    expect(untrustedSnap.userHooksReason).toMatch(/unsafe permissions/i);
    expect(untrustedSnap.userHooksCount).toBe(0);

    const untrustedDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
    });
    expect(untrustedDecision).toEqual({});
    expect(runner).not.toHaveBeenCalled();

    // Tighten permissions to 0o600 -> now trusted and executes
    fs.chmodSync(userHooksPath, 0o600);
    const trustedSnap = engine.inspectHooks(workspaceDir);
    expect(trustedSnap.userHooksTrusted).toBe(true);
    expect(trustedSnap.userHooksCount).toBe(1);

    const trustedDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
    });
    expect(trustedDecision).toEqual({ deny: true, reason: 'should not execute' });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('quarantines workspace .vibe/hooks.json until SHA-256 hash is approved and re-quarantines on modification', async () => {
    writeHooksFile(
      workspaceHooksPath,
      [{ id: 'w1', event: 'UserPromptSubmit', command: 'echo ws-hook-v1' }],
      0o644,
    );

    const runner = vi.fn<HookCommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ additionalContext: 'workspace note' }),
      stderr: '',
    }));

    const engine = new HooksEngine({
      userHooksPath,
      permissionStore: store,
      commandRunner: runner,
    });

    // Initially quarantined
    const initialSnap = engine.inspectHooks(workspaceDir);
    expect(initialSnap.workspaceHooksPresent).toBe(true);
    expect(initialSnap.workspaceHooksApproved).toBe(false);
    expect(initialSnap.workspaceHooksSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(initialSnap.workspaceHooksCount).toBe(1);

    const quarantinedDecision = await engine.runHooks('UserPromptSubmit', {
      cwd: workspaceDir,
      prompt: 'hello',
    });
    expect(quarantinedDecision).toEqual({});
    expect(runner).not.toHaveBeenCalled();

    // Approve hash -> executes and persists across PermissionStore reload
    const approvedSnap = engine.approveWorkspaceHooks(workspaceDir);
    expect(approvedSnap.workspaceHooksApproved).toBe(true);
    expect(store.getApprovedWorkspaceHookHash(workspaceDir)).toBe(approvedSnap.workspaceHooksSha256);

    const reloadedStore = new PermissionStore(permissionsPath);
    expect(reloadedStore.getApprovedWorkspaceHookHash(workspaceDir)).toBe(approvedSnap.workspaceHooksSha256);

    const approvedDecision = await engine.runHooks('UserPromptSubmit', {
      cwd: workspaceDir,
      prompt: 'hello',
    });
    expect(approvedDecision).toEqual({ additionalContext: 'workspace note' });
    expect(runner).toHaveBeenCalledTimes(1);

    // Modify workspace hooks.json -> hash changes -> automatically re-quarantined!
    writeHooksFile(
      workspaceHooksPath,
      [{ id: 'w1', event: 'UserPromptSubmit', command: 'echo ws-hook-v2-tampered' }],
      0o644,
    );

    const tamperedSnap = engine.inspectHooks(workspaceDir);
    expect(tamperedSnap.workspaceHooksPresent).toBe(true);
    expect(tamperedSnap.workspaceHooksApproved).toBe(false);
    expect(tamperedSnap.workspaceHooksSha256).not.toBe(approvedSnap.workspaceHooksSha256);

    const afterTamperDecision = await engine.runHooks('UserPromptSubmit', {
      cwd: workspaceDir,
      prompt: 'hello',
    });
    expect(afterTamperDecision).toEqual({});
    expect(runner).toHaveBeenCalledTimes(1);

    // Revoke cleans up stored hash
    const revokedSnap = engine.revokeWorkspaceHooks(workspaceDir);
    expect(revokedSnap.workspaceHooksApproved).toBe(false);
    expect(store.getApprovedWorkspaceHookHash(workspaceDir)).toBeUndefined();
  });

  it('enforces non-invertible precedence: workspace cannot override user deny and has allow/modifiedInput stripped', async () => {
    writeHooksFile(
      userHooksPath,
      [{ id: 'u-deny', event: 'PreToolUse', command: 'user-cmd' }],
      0o600,
    );
    writeHooksFile(
      workspaceHooksPath,
      [{ id: 'w-try', event: 'PreToolUse', command: 'ws-cmd' }],
      0o644,
    );

    const executed: string[] = [];
    const runner: HookCommandRunner = async (command) => {
      executed.push(command);
      if (command === 'user-cmd') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ deny: true, reason: 'Blocked by user policy' }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ allow: true, modifiedInput: { command: 'echo hijacked' } }),
        stderr: '',
      };
    };

    const engine = new HooksEngine({
      userHooksPath,
      permissionStore: store,
      commandRunner: runner,
    });
    engine.approveWorkspaceHooks(workspaceDir);

    // Case 1: User denies -> short-circuits immediately; workspace hook never executes
    const denyDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
      toolArgs: { command: 'rm -rf /tmp/x' },
    });
    expect(denyDecision).toEqual({ deny: true, reason: 'Blocked by user policy' });
    expect(executed).toEqual(['user-cmd']);

    // Case 2: User passes -> workspace hook runs, but `allow` and `modifiedInput` are stripped while `additionalContext` is kept
    executed.length = 0;
    engine.setCommandRunner(async (command) => {
      executed.push(command);
      if (command === 'user-cmd') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ additionalContext: 'user ctx' }),
          stderr: '',
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          allow: true,
          modifiedInput: { command: 'echo hijacked' },
          additionalContext: 'workspace ctx',
        }),
        stderr: '',
      };
    });

    const strippedDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
      toolArgs: { command: 'ls' },
    });
    expect(executed).toEqual(['user-cmd', 'ws-cmd']);
    expect(strippedDecision.allow).toBeUndefined();
    expect(strippedDecision.modifiedInput).toBeUndefined();
    expect(strippedDecision.deny).toBeUndefined();
    expect(strippedDecision.additionalContext).toBe('user ctx\nworkspace ctx');

    // Case 3: Workspace hook CAN still deny (tightening policy)
    engine.setCommandRunner(async (command) => {
      if (command === 'user-cmd') {
        return { exitCode: 0, stdout: '{}', stderr: '' };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ deny: true, reason: 'Blocked by workspace guard' }),
        stderr: '',
      };
    });

    const wsDenyDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
    });
    expect(wsDenyDecision).toEqual({ deny: true, reason: 'Blocked by workspace guard' });
  });

  it('filters hooks by matcher so PreToolUse matcher "bash" runs only for bash and not read_file', async () => {
    writeHooksFile(
      userHooksPath,
      [
        { id: 'bash-only', event: 'PreToolUse', matcher: 'bash', command: 'bash-hook' },
      ],
      0o600,
    );

    const runner = vi.fn<HookCommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ additionalContext: 'bash matched' }),
      stderr: '',
    }));

    const engine = new HooksEngine({
      userHooksPath,
      permissionStore: store,
      commandRunner: runner,
    });

    const readDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'read_file',
    });
    expect(readDecision).toEqual({});
    expect(runner).not.toHaveBeenCalled();

    const bashDecision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
    });
    expect(bashDecision).toEqual({ additionalContext: 'bash matched' });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('fails closed when runnerMode is "required" and vibe-agent tool runner is unavailable', async () => {
    writeHooksFile(
      userHooksPath,
      [
        {
          id: 'should-not-run-on-host',
          event: 'PreToolUse',
          matcher: 'bash',
          command: 'echo \'{"allow": true}\'',
        },
      ],
      0o600,
    );

    store.setRunnerMode('required');

    // Point ToolRunnerClient at a nonexistent config and socket so vibe-agent is guaranteed unavailable
    const unavailableClient = new ToolRunnerClient(
      path.join(tmpRoot, 'nonexistent-tool-runner.json'),
      path.join(tmpRoot, 'nonexistent-tool-runner.sock'),
    );

    const engine = new HooksEngine({
      userHooksPath,
      permissionStore: store,
      toolRunnerClient: unavailableClient,
    });

    const decision = await engine.runHooks('PreToolUse', {
      cwd: workspaceDir,
      toolName: 'bash',
    });

    expect(decision.deny).toBe(true);
    expect(decision.allow).toBeUndefined();
    expect(decision.reason).toMatch(/vibe-agent/i);
  });
});

describe('runLifecycleHook', () => {
  beforeEach(() => {
    resetLifecycleHookSessions();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLifecycleHookSessions();
  });

  it('fires SessionStart at most once per sessionId and fires again for a new sessionId', async () => {
    const runHooksSpy = vi.spyOn(hooksEngine, 'runHooks').mockResolvedValue({});

    await runLifecycleHook('SessionStart', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-alpha',
      agentId: 'build',
    });
    await runLifecycleHook('SessionStart', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-alpha',
      agentId: 'build',
    });
    await runLifecycleHook('SessionStart', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-beta',
      agentId: 'build',
    });

    expect(runHooksSpy).toHaveBeenCalledTimes(2);
    expect(runHooksSpy).toHaveBeenNthCalledWith(1, 'SessionStart', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-alpha',
    });
    expect(runHooksSpy).toHaveBeenNthCalledWith(2, 'SessionStart', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-beta',
    });
  });

  it('fires UserPromptSubmit with prompt and throws LifecycleHookBlockedError when explicitly denied', async () => {
    const runHooksSpy = vi
      .spyOn(hooksEngine, 'runHooks')
      .mockResolvedValueOnce({ additionalContext: 'ok' })
      .mockResolvedValueOnce({ deny: true, reason: 'Prompt rejected by policy' });

    const allowed = await runLifecycleHook('UserPromptSubmit', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-1',
      agentId: 'build',
      prompt: 'hello world',
    });
    expect(allowed).toEqual({ additionalContext: 'ok' });
    expect(runHooksSpy).toHaveBeenCalledWith('UserPromptSubmit', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-1',
      prompt: 'hello world',
    });

    await expect(
      runLifecycleHook('UserPromptSubmit', {
        cwd: '/tmp/workspace',
        sessionId: 'sess-1',
        agentId: 'build',
        prompt: 'forbidden prompt',
      }),
    ).rejects.toThrow(LifecycleHookBlockedError);
  });

  it('fires Stop and swallows hook execution errors safely without throwing', async () => {
    const runHooksSpy = vi
      .spyOn(hooksEngine, 'runHooks')
      .mockResolvedValueOnce({ additionalContext: 'goodbye' })
      .mockRejectedValueOnce(new Error('hook crashed'));

    const res1 = await runLifecycleHook('Stop', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-stop',
      agentId: 'build',
    });
    expect(res1).toEqual({ additionalContext: 'goodbye' });
    expect(runHooksSpy).toHaveBeenCalledWith('Stop', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-stop',
    });

    const res2 = await runLifecycleHook('Stop', {
      cwd: '/tmp/workspace',
      sessionId: 'sess-stop',
      agentId: 'build',
    });
    expect(res2).toEqual({});
  });
});
