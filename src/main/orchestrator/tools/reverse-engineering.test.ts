import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  formatHexDump,
  parseHexPattern,
  parseCallGraphFromObjdump,
  extractGadgetsFromObjdump,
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers all 5 RE tools in builtinTools and enforces binary/execute/risky classification', () => {
    const ids = new Set(builtinTools.map((t) => t.id));
    for (const tool of reverseEngineeringTools) {
      expect(ids.has(tool.id)).toBe(true);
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

  it('hex_inspect dumps bounded byte slices and finds hex patterns within cwd while blocking path traversal', async () => {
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

  it('parseCallGraphFromObjdump builds nodes and intra-binary edges cleanly', () => {
    const sampleObjdump = [
      '0000000000401136 <helper>:',
      '  401136: 55                    push   %rbp',
      '  401137: c3                    ret',
      '',
      '0000000000401140 <main>:',
      '  401140: 55                    push   %rbp',
      '  401141: e8 f0 ff ff ff        call   401136 <helper>',
      '  401146: e8 a5 fe ff ff        call   401000 <printf@plt>',
      '  40114b: c3                    ret',
    ].join('\n');

    const nodes = parseCallGraphFromObjdump(sampleObjdump);
    expect(nodes).toHaveLength(2);
    const main = nodes.find((n) => n.name === 'main');
    expect(main).toMatchObject({ name: 'main', address: '0000000000401140', calls: ['helper'] });
    const helper = nodes.find((n) => n.name === 'helper');
    expect(helper).toMatchObject({ name: 'helper', calls: [] });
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

  it('heap_analyze validates PID input and gdb_run validates required commands & path jail', async () => {
    const ctx = makeCtx(tmpDir);
    const badPid = await heapAnalyzeTool.execute({ pid: -5 }, ctx);
    expect(badPid.success).toBe(false);
    expect(badPid.output).toContain('Invalid PID');

    const binPath = path.join(tmpDir, 'target');
    fs.writeFileSync(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const noCmds = await gdbRunTool.execute({ path: 'target', commands: [] }, ctx);
    expect(noCmds.success).toBe(false);
    expect(noCmds.output).toContain('Missing required parameter: commands');
  });
});
