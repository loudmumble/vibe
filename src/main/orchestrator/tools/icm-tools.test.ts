import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildAndLoadIcmGraph,
  icmInstallToolsTool,
  icmValidateTool,
  inspectIcmWorkspace,
  parseIcmGraphJsonl,
} from './icm-tools';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';

describe('ICM Architect tools', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-icm-tools-'));
    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('off');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeCtx = () => ({
    sessionId: 'icm-s1',
    messageId: 'icm-m1',
    agentId: 'sisyphus' as const,
    abort: new AbortController().signal,
    cwd: tmpDir,
  });

  it('installs bundled Python scripts into _tools/ and enforces path jail', async () => {
    const res = await icmInstallToolsTool.execute({}, makeCtx());
    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '_tools', 'links.py'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '_tools', 'viz.py'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '_tools', 'index.py'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '_tools', 'quotes.py'))).toBe(true);

    // Reject path outside workspace jail (and outside /tmp scratch root)
    const escaped = await icmInstallToolsTool.execute({ directory: '/var/lib/outside-icm-denied' }, makeCtx());
    expect(escaped.success).toBe(false);
    expect(escaped.error).toContain('Path outside workspace jail');
  });

  it('refuses direct host execution when Tool Runner is required and unavailable', async () => {
    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');
    vi.spyOn(toolRunnerClient, 'route').mockResolvedValue({
      decision: 'refuse',
      reason: 'Tool runner service is not running',
    });

    const res = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(res.success).toBe(false);
    expect(res.output).toContain('refused');
  });

  it('validates links, detects broken links, builds offline graph JSONL, and inspects ICM workspace status', async () => {
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# Root Entry\n\nSee [Context](CONTEXT.md).\n');
    fs.writeFileSync(path.join(tmpDir, 'CONTEXT.md'), '# Root Context\n\n- [Stage 1](01_intake/CONTEXT.md)\n');
    fs.mkdirSync(path.join(tmpDir, '01_intake'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '01_intake', 'CONTEXT.md'),
      '# Stage 1\n\n## Inputs\n- Reference: `../CONTEXT.md`\n\n## Outputs\n- `output/result.md`\n',
    );

    const status = inspectIcmWorkspace(tmpDir);
    expect(status.isIcmWorkspace).toBe(true);
    expect(status.hasAgentsMd).toBe(true);
    expect(status.hasContextMd).toBe(true);
    expect(status.stageContextFiles).toEqual(['01_intake/CONTEXT.md']);

    const checkOk = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(checkOk.success).toBe(true);
    expect(checkOk.output).toContain('0 broken');

    const graphRes = await buildAndLoadIcmGraph(tmpDir);
    expect(graphRes.ok).toBe(true);
    if (graphRes.ok) {
      expect(graphRes.graph.nodes.map((n) => n.id)).toContain('AGENTS.md');
      expect(graphRes.graph.nodes.map((n) => n.id)).toContain('01_intake/CONTEXT.md');
      expect(graphRes.graph.links.length).toBeGreaterThanOrEqual(2);
      expect(graphRes.graph.brokenCount).toBe(0);
    }

    // Add a broken link and verify detection
    fs.appendFileSync(path.join(tmpDir, 'CONTEXT.md'), '\n- [Missing](missing.md)\n');
    const checkFail = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(checkFail.success).toBe(false);
    expect(checkFail.output).toContain('missing.md');
  });

  it('parses links.py --graph JSONL schema accurately', () => {
    const sample = [
      JSON.stringify({ root: '..' }),
      JSON.stringify({ node: 'AGENTS.md', type: 'catalog', title: 'Entry', description: 'Root', tags: '' }),
      JSON.stringify({ node: '01_stage/CONTEXT.md', type: 'contract', title: 'Stage 1', description: '', tags: '' }),
      JSON.stringify({ edge: ['AGENTS.md', '01_stage/CONTEXT.md'] }),
    ].join('\n');

    const parsed = parseIcmGraphJsonl(sample, '.vibe/icm-graph.jsonl', [], '2 files, 1 links and inputs checked, 0 broken');
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.nodes[0]?.layer).toBe('L0');
    expect(parsed.nodes[1]?.layer).toBe('L2');
    expect(parsed.links).toEqual([{ source: 'AGENTS.md', target: '01_stage/CONTEXT.md', kind: 'link' }]);
  });
});
