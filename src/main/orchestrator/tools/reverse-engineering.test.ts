import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  formatHexDump,
  parseHexPattern,
  parseCallGraphFromObjdump,
  extractGadgetsFromObjdump,
  runSubprocessAsync,
  hexInspectTool,
  heapAnalyzeTool,
  gdbRunTool,
  reverseEngineeringTools,
} from './reverse-engineering';
import { builtinTools } from './index';
import { ToolRegistry, isToolAllowedForAgent } from '../tool-registry';
import { getAgent } from '../agents';
import { DESTRUCTIVE_TOOLS } from '../providers/types';
import { isParallelSafeTool, PLAN_MODE_ALLOWED_TOOLS } from '../tool-pipeline';
import { RUNNER_TOOL_IDS } from '../../tool-runner/protocol';
import { ToolRunnerClient, viaToolRunner } from '../tool-runner-client';
import { PermissionStore } from '../permission-store';
import * as executionBackend from '../../sandbox/execution-backend';
import * as sandboxConfig from '../../sandbox/sandbox-config';
import type { ToolContext } from '../tool-registry';

function makeCtx(cwd: string): ToolContext {
  return {
    sessionId: 're-test',
    messageId: 'm1',
    agentId: 'security',
    abort: new AbortController().signal,
    cwd,
  };
}

describe('reverse-engineering tools', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-re-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers all 5 RE tools in builtinTools and enforces binary/execute/risky classification', () => {
    const ids = new Set(builtinTools.map((t) => t.id));
    for (const tool of reverseEngineeringTools) {
      expect(ids.has(tool.id)).toBe(true);
      expect(RUNNER_TOOL_IDS).toContain(tool.id);
    }

    // Security & build agents can use all RE tools
    const secAgent = getAgent('security');
    for (const id of ['callgraph_analyze', 'hex_inspect', 'rop_gadgets', 'heap_analyze', 'gdb_run']) {
      expect(isToolAllowedForAgent(secAgent, id).allowed).toBe(true);
    }

    // Read-only plan agent (canExecute=false) cannot invoke gdb_run or heap_analyze
    const planAgent = getAgent('plan');
    expect(isToolAllowedForAgent(planAgent, 'gdb_run').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'heap_analyze').allowed).toBe(false);

    // Static RE tools are parallel-safe & Plan Mode allowed; dynamic ones are risky & serial
    expect(isParallelSafeTool('callgraph_analyze')).toBe(true);
    expect(isParallelSafeTool('hex_inspect')).toBe(true);
    expect(isParallelSafeTool('rop_gadgets')).toBe(true);
    expect(PLAN_MODE_ALLOWED_TOOLS.has('hex_inspect')).toBe(true);
    expect(isParallelSafeTool('gdb_run')).toBe(false);
    expect(isParallelSafeTool('heap_analyze')).toBe(false);
    expect(DESTRUCTIVE_TOOLS.has('gdb_run')).toBe(true);
    expect(DESTRUCTIVE_TOOLS.has('heap_analyze')).toBe(true);
  });

  it('viaToolRunner blocks RE tools in required mode when service is unreachable and preserves direct execution in off mode', async () => {
    const binPath = path.join(tmpDir, 'sample.bin');
    fs.writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const ctx = makeCtx(tmpDir);

    const client = new ToolRunnerClient(
      path.join(tmpDir, 'nonexistent-runner.json'),
      path.join(tmpDir, 'nonexistent-runner.sock'),
    );

    const requiredHex = viaToolRunner(hexInspectTool, () => 'required', client);
    const refused = await requiredHex.execute({ path: 'sample.bin' }, ctx);
    expect(refused.success).toBe(false);
    expect(refused.output).toContain('vibe-agent');

    const requiredGdb = viaToolRunner(gdbRunTool, () => 'required', client);
    const refusedGdb = await requiredGdb.execute({ path: 'sample.bin', commands: ['info functions'] }, ctx);
    expect(refusedGdb.success).toBe(false);
    expect(refusedGdb.output).toContain('vibe-agent');

    const offHex = viaToolRunner(hexInspectTool, () => 'off', client);
    const direct = await offHex.execute({ path: 'sample.bin', length: 4 }, ctx);
    expect(direct.success).toBe(true);
    expect(direct.output).toContain('7f45 4c46');
  });

  it('formatHexDump and parseHexPattern format bytes and parse hex search patterns accurately', () => {
    const buf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const dump = formatHexDump(buf, 0x10);
    expect(dump).toContain('00000010: 7f45 4c46 0201 0100');
    expect(dump).toContain('|.ELF....|');

    expect(parseHexPattern('7f 45 4c 46')?.toString('hex')).toBe('7f454c46');
    expect(parseHexPattern('0x9090')?.toString('hex')).toBe('9090');
    expect(parseHexPattern('xyz')).toBeNull();
    expect(parseHexPattern('abc')).toBeNull(); // odd nibble count
  });

  it('hex_inspect dumps bounded byte slices, allows in-bounds symlinks, and rejects FIFOs and escaping symlinks', async () => {
    const binPath = path.join(tmpDir, 'sample.bin');
    fs.writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x90, 0x90, 0xc3, 0x41, 0x42, 0x43]));

    const ctx = makeCtx(tmpDir);
    const dumpRes = await hexInspectTool.execute({ path: 'sample.bin', offset: 0, length: 10 }, ctx);
    expect(dumpRes.success).toBe(true);
    expect(dumpRes.output).toContain('7f45 4c46 9090 c341');
    expect(dumpRes.output).toContain('|.ELF...ABC|');

    const findRes = await hexInspectTool.execute({ path: 'sample.bin', pattern: '90 90 c3' }, ctx);
    expect(findRes.success).toBe(true);
    expect(findRes.output).toContain('0x00000004 (4)');

    // Symlink inside cwd resolving to regular file inside cwd is allowed
    const okLink = path.join(tmpDir, 'sample-link.bin');
    fs.symlinkSync(binPath, okLink);
    const linkRes = await hexInspectTool.execute({ path: 'sample-link.bin', length: 4 }, ctx);
    expect(linkRes.success).toBe(true);
    expect(linkRes.output).toContain('7f45 4c46');

    // Symlink inside cwd resolving outside cwd is rejected
    const escapeLink = path.join(tmpDir, 'escape-link');
    fs.symlinkSync('/etc/hosts', escapeLink);
    const escapeRes = await hexInspectTool.execute({ path: 'escape-link' }, ctx);
    expect(escapeRes.success).toBe(false);
    expect(escapeRes.output).toContain('outside');

    // Named pipe (FIFO) is rejected immediately without blocking on open
    if (process.platform === 'linux') {
      const fifoPath = path.join(tmpDir, 'blocker.fifo');
      execFileSync('mkfifo', [fifoPath]);
      const fifoRes = await hexInspectTool.execute({ path: 'blocker.fifo', pattern: '90' }, ctx);
      expect(fifoRes.success).toBe(false);
      expect(fifoRes.output).toContain('FIFO');
    }

    // Path jail rejects files outside cwd/tmp
    const denied = await hexInspectTool.execute({ path: '/etc/hosts' }, ctx);
    expect(denied.success).toBe(false);
    expect(denied.output).toContain('outside');

    // ToolRegistry sensitive path blocklist rejects ~/.ssh even with override
    const reg = new ToolRegistry();
    reg.register(hexInspectTool);
    const blocked = await reg.execute('hex_inspect', { path: path.join(os.homedir(), '.ssh/id_rsa') }, { ...ctx, pathJailOverride: true });
    expect(blocked.success).toBe(false);
    expect(blocked.output).toContain('Blocked read of sensitive path');
  });

  it('parseCallGraphFromObjdump preserves functions beyond index 150 so filtered lookups and callers work', () => {
    const blocks: string[] = [];
    for (let i = 0; i < 165; i++) {
      const addr = (0x401000 + i * 0x10).toString(16).padStart(16, '0');
      blocks.push(`${addr} <fn_${i}>:`);
      blocks.push(`  ${(0x401000 + i * 0x10).toString(16)}: 55 push %rbp`);
      if (i === 5) {
        blocks.push(`  ${(0x401000 + i * 0x10 + 1).toString(16)}: e8 00 00 00 00 call 401a00 <fn_160>`);
      }
      blocks.push(`  ${(0x401000 + i * 0x10 + 6).toString(16)}: c3 ret`);
      blocks.push('');
    }
    const raw = blocks.join('\n');

    const allNodes = parseCallGraphFromObjdump(raw);
    expect(allNodes).toHaveLength(165);
    const lateFn = allNodes.find((n) => n.name === 'fn_160');
    expect(lateFn).toBeDefined();
    const caller = allNodes.find((n) => n.calls.includes('fn_160'));
    expect(caller?.name).toBe('fn_5');

    // Explicit maxNodes limit still works when requested
    expect(parseCallGraphFromObjdump(raw, 150)).toHaveLength(150);
  });

  it('extractGadgetsFromObjdump extracts ret and syscall gadget sequences', () => {
    const sampleDisasm = [
      '0000000000401200 <gadgets>:',
      '  401200: 5f                    pop    %rdi',
      '  401201: c3                    ret',
      '  401202: 0f 05                 syscall',
    ].join('\n');

    const gadgets = extractGadgetsFromObjdump(sampleDisasm, 20);
    expect(gadgets.some((g) => g.includes('0x401200: pop %rdi ; ret'))).toBe(true);
    expect(gadgets.some((g) => g.includes('0x401202: syscall'))).toBe(true);
  });

  it('heap_analyze validates PID input and refuses self PID and out-of-workspace processes', async () => {
    const ctx = makeCtx(tmpDir);
    const badPid = await heapAnalyzeTool.execute({ pid: -5 }, ctx);
    expect(badPid.success).toBe(false);
    expect(badPid.output).toContain('Invalid PID');

    // Refuses inspecting the agent/IDE process itself
    const selfRes = await heapAnalyzeTool.execute({ pid: process.pid }, ctx);
    expect(selfRes.success).toBe(false);
    expect(selfRes.output).toContain('cannot inspect the host agent/IDE process itself');

    // Refuses an unrelated same-user process running outside ctx.cwd
    if (process.platform === 'linux') {
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-re-other-'));
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { cwd: otherDir, stdio: 'ignore' });
      try {
        expect(child.pid).toBeDefined();
        const outOfScope = await heapAnalyzeTool.execute({ pid: child.pid! }, ctx);
        expect(outOfScope.success).toBe(false);
        expect(outOfScope.output).toContain('does not belong to the active workspace');
      } finally {
        child.kill('SIGKILL');
        fs.rmSync(otherDir, { recursive: true, force: true });
      }
    }
  });

  it('gdb_run enforces sandbox isolation without host fallback, supports podman exploit-lab, and canonicalizes symlinks', async () => {
    const ctx = makeCtx(tmpDir);
    const binPath = path.join(tmpDir, 'target');
    fs.writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

    const noCmds = await gdbRunTool.execute({ path: 'target', commands: [] }, ctx);
    expect(noCmds.success).toBe(false);
    expect(noCmds.output).toContain('Missing required parameter: commands');

    // Explicitly configured bwrap unavailable -> fails closed, never falls back to host
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({ backend: 'bwrap', containerImage: 'ubuntu:24.04', allowNetworkInAgent: true });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
    const failClosed = await gdbRunTool.execute({ path: 'target', commands: ['info functions'] }, ctx);
    expect(failClosed.success).toBe(false);
    expect(failClosed.output).toContain('configured sandbox backend "bwrap" is unavailable');

    // Host backend -> refused even if auto resolves to host
    vi.spyOn(sandboxConfig, 'getSandboxConfig').mockReturnValue({ backend: 'auto', containerImage: 'ubuntu:24.04', allowNetworkInAgent: true });
    vi.spyOn(executionBackend, 'resolveSandboxBackend').mockReturnValue('host');
    const noHost = await gdbRunTool.execute({ path: 'target', commands: ['info functions'] }, ctx);
    expect(noHost.success).toBe(false);
    expect(noHost.output).toContain('requires an isolated sandbox backend');

    // Podman exploit-lab uses /tmp workdir for single-file read-only bind and scrubs AWS_ env keys
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws-value';
    try {
      const built = executionBackend.buildSandboxCommand('gdb', ['-q', '--nx', '--batch', binPath], {
        profile: 'exploit-lab',
        cwd: binPath,
        backend: 'podman',
        allowNetwork: false,
      });
      expect(built.executable).toBe('podman');
      expect(built.args).toContain(`${binPath}:${binPath}:ro`);
      expect(built.args).toContain('--network=none');
      const wIdx = built.args.indexOf('-w');
      expect(wIdx).toBeGreaterThan(-1);
      expect(built.args[wIdx + 1]).toBe('/tmp');
      expect(built.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(built.env.PATH).toBeDefined();
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }

    // Escaping symlink is rejected before invoking sandbox
    const badLink = path.join(tmpDir, 'bad-gdb-link');
    fs.symlinkSync('/etc/hosts', badLink);
    const badLinkRes = await gdbRunTool.execute({ path: 'bad-gdb-link', commands: ['info functions'] }, ctx);
    expect(badLinkRes.success).toBe(false);
    expect(badLinkRes.output).toContain('outside');
  });

  it('runSubprocessAsync scrubs AWS_ env keys and terminates child cleanly on AbortSignal', async () => {
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'leaked-aws-key';
    try {
      const envRes = await runSubprocessAsync(
        process.execPath,
        ['-e', 'console.log(JSON.stringify({ aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, hasPath: Boolean(process.env.PATH) }))'],
        { cwd: tmpDir, timeoutMs: 5000, maxBuffer: 65536 },
      );
      expect(envRes.exitCode).toBe(0);
      expect(JSON.parse(envRes.stdout.trim())).toEqual({ aws: null, hasPath: true });
    } finally {
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 50);
    const abortRes = await runSubprocessAsync(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 15000)'],
      { cwd: tmpDir, timeoutMs: 15000, maxBuffer: 65536, signal: controller.signal },
    );
    expect(abortRes.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(3000);
  });

  it('PermissionStore keeps newly introduced gdb_run and heap_analyze risky on legacy custom lists until explicitly waived', () => {
    const permsFile = path.join(tmpDir, 'permissions.json');
    fs.writeFileSync(
      permsFile,
      JSON.stringify({ version: 1, askMode: 'risky', riskyTools: ['bash'], folders: [], rules: [] }),
      'utf-8',
    );

    const store = new PermissionStore(permsFile);
    const upgraded = store.getRiskyTools();
    expect(upgraded.has('bash')).toBe(true);
    expect(upgraded.has('gdb_run')).toBe(true);
    expect(upgraded.has('heap_analyze')).toBe(true);

    // Explicitly saving a custom list acknowledges the new defaults and honors the waiver
    store.setRiskyTools(['bash']);
    const reloaded = new PermissionStore(permsFile);
    const afterWaiver = reloaded.getRiskyTools();
    expect(afterWaiver.has('bash')).toBe(true);
    expect(afterWaiver.has('gdb_run')).toBe(false);
    expect(afterWaiver.has('heap_analyze')).toBe(false);
  });
});

