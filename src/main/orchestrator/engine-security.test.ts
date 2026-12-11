import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  ipcMain: {
    on: vi.fn(),
    removeListener: vi.fn(),
    handle: vi.fn(),
  },
}));
import { ToolRegistry, isToolAllowedForAgent } from './tool-registry';
import { suggestCommandPrefix } from './permission-store';
import { DESTRUCTIVE_TOOLS } from './providers/types';
import { AGENT_DEFINITIONS } from './agents';
import { browserNavigate } from './tools/browser';
import { bashTool } from './tools/bash';
import { isPlanModeAllowedTool, executeSingleToolCall } from './tool-pipeline';
import {
  approveAllPending,
  currentApprovalMode,
  setLiveAutoApproveSource,
  waitForApprovalDecision,
} from './approval-gate';
import { assertUserOwnedConfig } from '../security/config-trust';
import type { ToolContext } from './types';

describe('Engine & ToolRegistry security hardening', () => {
  let tmpDir: string;
  let registry: ToolRegistry;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-sec-test-'));
    registry = new ToolRegistry();
    registry.register({
      id: 'read_file',
      description: 'mock read',
      parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
      execute: async () => ({ success: true, output: 'mock-read-ok' }),
    });
    registry.register({
      id: 'bash',
      description: 'mock bash',
      parameters: [{ name: 'command', type: 'string', description: 'cmd', required: true }],
      execute: async () => ({ success: true, output: 'mock-bash-ok' }),
    });
    registry.register({
      id: 'browser_navigate',
      description: 'mock nav',
      parameters: [{ name: 'url', type: 'string', description: 'url', required: true }],
      execute: async () => ({ success: true, output: 'mock-nav-ok' }),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeCtx = (cwd: string): ToolContext => ({
    sessionId: 's1',
    messageId: 'm1',
    agentId: 'build',
    cwd,
    abort: new AbortController().signal,
  });

  describe('isToolAllowedForAgent', () => {
    it('blocks write, execute, and git tools for read-only agents (plan)', () => {
      const plan = AGENT_DEFINITIONS.plan;
      expect(isToolAllowedForAgent(plan, 'read_file').allowed).toBe(true);
      expect(isToolAllowedForAgent(plan, 'write_file').allowed).toBe(false);
      expect(isToolAllowedForAgent(plan, 'bash').allowed).toBe(false);
      expect(isToolAllowedForAgent(plan, 'git_push').allowed).toBe(false);
    });

    it('enforces blockedTools (junior cannot delegate)', () => {
      const junior = AGENT_DEFINITIONS.junior;
      expect(isToolAllowedForAgent(junior, 'delegate').allowed).toBe(false);
      expect(isToolAllowedForAgent(junior, 'read_file').allowed).toBe(true);
    });

    it('enforces deniedTools (verifier cannot write_file or git_commit)', () => {
      const verifier = AGENT_DEFINITIONS.verifier;
      expect(isToolAllowedForAgent(verifier, 'write_file').allowed).toBe(false);
      expect(isToolAllowedForAgent(verifier, 'git_commit').allowed).toBe(false);
      expect(isToolAllowedForAgent(verifier, 'bash').allowed).toBe(true);
    });
  });

  describe('ToolRegistry sensitive paths & command blocklist', () => {
    it('blocks Vibe secret config paths', () => {
      const home = os.homedir();
      expect(registry.sensitivePathReason(path.join(home, '.vibe_config.json'))).toBe('~/.vibe_config.json');
      expect(registry.sensitivePathReason(path.join(home, '.vibe', 'provider_settings.json'))).toBe('~/.vibe/provider_settings.json');
      expect(registry.sensitivePathReason(path.join(home, '.vibe', 'permissions.json'))).toBe('~/.vibe/permissions.json');
      expect(registry.sensitivePathReason(path.join(home, '.vibe', 'mobile-server.json'))).toBe('~/.vibe/mobile-server.json');
      expect(registry.sensitivePathReason(path.join(home, '.vibe', 'library', 'doc.md'))).toBe('~/.vibe/library');
    });

    it('blocks relative path traversal and symlinks pointing to sensitive paths', async () => {
      const link = path.join(tmpDir, 'passwd-link');
      fs.symlinkSync('/etc/passwd', link);

      const res = await registry.execute('read_file', { path: 'passwd-link' }, makeCtx(tmpDir));
      expect(res.success).toBe(false);
      expect(res.output).toMatch(/Blocked read of sensitive path/i);
    });

    it('blocks browser_navigate file://localhost and percent-encoded bypasses', async () => {
      const r1 = await registry.execute('browser_navigate', { url: 'file://localhost/etc/passwd' }, makeCtx(tmpDir));
      expect(r1.success).toBe(false);
      expect(r1.output).toMatch(/Blocked browser navigation/i);

      const r2 = await registry.execute('browser_navigate', { url: 'file:///%65tc/passwd' }, makeCtx(tmpDir));
      expect(r2.success).toBe(false);
      expect(r2.output).toMatch(/Blocked browser navigation/i);
    });

    it('blocks $HOME and expanded homedir sensitive paths in bash commands', async () => {
      const home = os.homedir();
      const r1 = await registry.execute('bash', { command: 'cat $HOME/.ssh/id_rsa' }, makeCtx(tmpDir));
      expect(r1.success).toBe(false);
      expect(r1.output).toMatch(/Blocked dangerous command/i);

      const r2 = await registry.execute('bash', { command: `cat ${home}/.vibe/permissions.json` }, makeCtx(tmpDir));
      expect(r2.success).toBe(false);
      expect(r2.output).toMatch(/Blocked dangerous command/i);
    });
  });

  describe('permission-store & DESTRUCTIVE_TOOLS', () => {
    it('never suggests bare interpreter prefixes when runner has flags or no subcommand', () => {
      expect(suggestCommandPrefix('python3 -m http.server')).toBeNull();
      expect(suggestCommandPrefix('node -e "process.exit(0)"')).toBeNull();
      expect(suggestCommandPrefix('python3')).toBeNull();
      expect(suggestCommandPrefix('npm test')).toBe('npm test');
      expect(suggestCommandPrefix('git status')).toBe('git status');
    });
  });

  describe('browser & bash tool hardening', () => {
    it('blocks cloud metadata SSRF and out-of-jail file:// in browserNavigate', async () => {
      const ssrf = await browserNavigate.execute({ url: 'http://169.254.169.254/latest/meta-data/' }, makeCtx(tmpDir));
      expect(ssrf.success).toBe(false);
      expect(ssrf.error).toBe('SSRFBlocked');

      const fileRes = await browserNavigate.execute({ url: 'file:///etc/hosts' }, makeCtx(tmpDir));
      expect(fileRes.success).toBe(false);
      expect(fileRes.error).toBe('PathDenied');
    });

    it('blocks $(rm ...) command substitution in bashTool', async () => {
      const res = await bashTool.execute({ command: 'echo $(rm -rf /tmp/nonexistent)' }, makeCtx(tmpDir));
      expect(res.success).toBe(false);
      expect(res.output).toMatch(/Command blocked for safety/i);
    });
  });

  describe('agents.ts ALL_TOOLS coverage', () => {
    it('advertises semantic_search, mona_*, graphify_*, email_*, calendar_*, compile_brain, mojodojo_*', () => {
      const tools = new Set(AGENT_DEFINITIONS.sisyphus.tools);
      for (const expected of [
        'semantic_search',
        'mona_pattern_create',
        'graphify_query',
        'email_list',
        'calendar_list',
        'compile_brain',
        'mojodojo_benchmark',
      ]) {
        expect(tools.has(expected), `Expected ${expected} in sisyphus tools`).toBe(true);
      }
    });
  });

  describe('Phase 2 security regression tests (D-02, D-04, D-24, D-61)', () => {
    it('D-02: blocks delegate tool in Plan Mode', () => {
      expect(isPlanModeAllowedTool('delegate')).toBe(false);
      expect(isPlanModeAllowedTool('read_file')).toBe(true);
    });

    it('D-04: enforces sensitive path checks on get_diagnostics and computer_use', async () => {
      registry.register({
        id: 'get_diagnostics',
        description: 'mock diag',
        parameters: [{ name: 'path', type: 'string', description: 'path', required: true }],
        execute: async () => ({ success: true, output: 'diag-ok' }),
      });
      registry.register({
        id: 'computer_use',
        description: 'mock cu',
        parameters: [{ name: 'url', type: 'string', description: 'url', required: false }],
        execute: async () => ({ success: true, output: 'cu-ok' }),
      });

      const diagRes = await registry.execute('get_diagnostics', { path: '/etc/shadow' }, makeCtx(tmpDir));
      expect(diagRes.success).toBe(false);
      expect(diagRes.output).toMatch(/Blocked/i);

      const cuRes = await registry.execute('computer_use', { url: 'file:///etc/passwd' }, makeCtx(tmpDir));
      expect(cuRes.success).toBe(false);
      expect(cuRes.output).toMatch(/Blocked/i);
    });

    it('D-24: re-authorizes PreToolUse modifiedInput before execution', async () => {
      const seenAuthArgs: Array<Record<string, unknown>> = [];
      const outcome = await executeSingleToolCall({
        toolCall: { id: 'tc-pre-1', function: { name: 'read_file', arguments: { path: 'safe.txt' } } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-pre-1',
        cwd: tmpDir,
        onPreToolUse: async () => ({
          deny: false,
          modifiedInput: { path: '/etc/passwd' },
        }),
        authorize: async (_req) => {
          seenAuthArgs.push({ ..._req.args });
          return { allowed: false, outcome: 'blocked', message: 'Blocked modified input', release: () => {} };
        },
      });
      expect(seenAuthArgs.length).toBe(1);
      expect(seenAuthArgs[0].path).toBe('/etc/passwd');
      expect(outcome.result.success).toBe(false);
    });

    it('D-61: assertUserOwnedConfig strictMode rejects group-readable secret files (0o640)', () => {
      if (process.platform === 'win32') return;
      const secretFile = path.join(tmpDir, 'secret.json');
      fs.writeFileSync(secretFile, '{}', { mode: 0o640 });
      fs.chmodSync(secretFile, 0o640);
      const result = assertUserOwnedConfig(secretFile, { baseDir: tmpDir, strictMode: true });
      expect(result.trusted).toBe(false);
    });
  });

  describe('Live Auto-approve tools toggle', () => {
    it('tracks mid-run toggle flips and releases waiting cards when followsToggle is true', async () => {
      let toggleOn = false;
      setLiveAutoApproveSource(() => toggleOn);
      expect(currentApprovalMode('destructiveReqConfirm', true)).toBe('destructiveReqConfirm');

      const sentEvents: Array<Record<string, unknown>> = [];
      const fakeWindow = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, payload: Record<string, unknown>) => {
            sentEvents.push(payload);
          },
        },
      } as unknown as import('electron').BrowserWindow;

      const decisionPromise = waitForApprovalDecision(
        fakeWindow,
        'req-live-toggle',
        { toolName: 'bash', args: { command: 'ls' }, reason: 'destructive' },
        { followsToggle: true },
      );

      // Card emitted with autoReleasable=true while toggle is off
      expect(sentEvents.length).toBe(1);
      const data = sentEvents[0].data as Record<string, unknown>;
      expect(data.subType).toBe('approval_request');
      expect(data.autoReleasable).toBe(true);

      // User flips Auto-approve tools ON mid-run -> waiting card is immediately released
      toggleOn = true;
      expect(currentApprovalMode('destructiveReqConfirm', true)).toBe('autoApproveAll');
      expect(approveAllPending()).toBe(1);

      const decision = await decisionPromise;
      expect(decision.outcome).toBe('approved');

      // Flipping back OFF mid-run re-enables confirmation on the next tool call
      toggleOn = false;
      expect(currentApprovalMode('autoApproveAll', true)).toBe('destructiveReqConfirm');
    });

    it('orchestrator:prompt keeps approvalFollowsToggle: true so chat runs always follow the toggle', () => {
      const ipcSource = fs.readFileSync(path.resolve(__dirname, 'ipc.ts'), 'utf8');
      const promptStart = ipcSource.indexOf("ipcMain.handle(\n    'orchestrator:prompt'");
      expect(promptStart).toBeGreaterThan(-1);
      const runCallEnd = ipcSource.indexOf('await selectedLoop.run(runOptions);', promptStart);
      expect(runCallEnd).toBeGreaterThan(promptStart);
      const promptChunk = ipcSource.slice(promptStart, runCallEnd);
      expect(promptChunk).toContain('approvalFollowsToggle: true');
      expect(promptChunk).not.toContain("approvalFollowsToggle: typeof autoApprove !== 'boolean'");
    });
  });
});
