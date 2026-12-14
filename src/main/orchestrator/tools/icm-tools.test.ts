import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildAndLoadIcmGraph,
  icmInstallToolsTool,
  icmValidateTool,
  inspectIcmWorkspace,
  parseIcmGraphJsonl,
  readIcmGraphFile,
} from './icm-tools';
import { permissionStore } from '../permission-store';
import { toolRunnerClient } from '../tool-runner-client';
import * as unifiedRunner from '../../sandbox/unified-bash-runner';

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

  it('refuses direct host execution in both icm_validate and buildAndLoadIcmGraph when Tool Runner is required and unavailable', async () => {
    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');
    vi.spyOn(toolRunnerClient, 'route').mockResolvedValue('Tool runner service is not running');

    const res = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(res.success).toBe(false);
    expect(res.output).toContain('refused');

    const graphRes = await buildAndLoadIcmGraph(tmpDir);
    expect(graphRes.ok).toBe(false);
    if (!graphRes.ok) {
      expect(graphRes.error).toContain('refused');
    }
  });

  it('validates links (including titled markdown links), detects broken links, builds offline graph with cwd, and enforces symlink containment', async () => {
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# Root Entry\n\nSee [Context](CONTEXT.md "Root Context").\n');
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

    // When this CI host lacks bwrap, verify icm_validate fails closed on allowNetwork:false first,
    // then stub runUnifiedCommand (asserting allowNetwork:false) to validate the Python scripts.
    if (!unifiedRunner.canUnifiedRunnerEnforceOffline({ preferHostToolchain: true })) {
      const refused = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
      expect(refused.success).toBe(false);
      expect(refused.output).toMatch(/offline execution|sandbox refused/i);

      vi.spyOn(unifiedRunner, 'runUnifiedCommand').mockImplementation(async (bin, args, opts) => {
        expect(opts.allowNetwork).toBe(false);
        try {
          const out = execFileSync(bin, args, {
            cwd: opts.cwd,
            encoding: 'utf-8',
            env: { ...process.env, ...(opts.env ?? {}) },
          });
          return {
            stdout: out,
            stderr: '',
            exitCode: 0,
            timedOut: false,
            aborted: false,
            truncated: false,
            durationMs: 1,
            backend: 'bwrap',
            isolated: true,
            systemdScoped: false,
          };
        } catch (err: unknown) {
          const e = err as { stdout?: string; stderr?: string; status?: number };
          return {
            stdout: String(e.stdout ?? ''),
            stderr: String(e.stderr ?? ''),
            exitCode: typeof e.status === 'number' ? e.status : 1,
            timedOut: false,
            aborted: false,
            truncated: false,
            durationMs: 1,
            backend: 'bwrap',
            isolated: true,
            systemdScoped: false,
          };
        }
      });
    }

    const checkOk = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(checkOk.success).toBe(true);
    expect(checkOk.output).toContain('0 broken');

    const graphRes = await buildAndLoadIcmGraph(tmpDir);
    expect(graphRes.ok).toBe(true);
    if (graphRes.ok) {
      expect(graphRes.graph.cwd).toBe(fs.realpathSync(tmpDir));
      expect(graphRes.graph.nodes.map((n) => n.id)).toContain('AGENTS.md');
      expect(graphRes.graph.nodes.map((n) => n.id)).toContain('01_intake/CONTEXT.md');
      expect(graphRes.graph.links.length).toBeGreaterThanOrEqual(2);
      expect(graphRes.graph.brokenCount).toBe(0);
    }

    // Add a broken link and verify detection + fresh graph still returns with brokenCount > 0
    fs.appendFileSync(path.join(tmpDir, 'CONTEXT.md'), '\n- [Missing](missing.md)\n');
    const checkFail = await icmValidateTool.execute({ mode: 'links' }, makeCtx());
    expect(checkFail.success).toBe(false);
    expect(checkFail.output).toContain('missing.md');

    const brokenGraph = await buildAndLoadIcmGraph(tmpDir);
    expect(brokenGraph.ok).toBe(true);
    if (brokenGraph.ok) {
      expect(brokenGraph.graph.brokenCount).toBeGreaterThanOrEqual(1);
    }

    // Replace .vibe/icm-graph.jsonl with a symlink pointing outside workspace -> must reject
    const outsideFile = path.join(os.tmpdir(), `vibe-icm-outside-${Date.now()}.jsonl`);
    fs.writeFileSync(outsideFile, 'DO_NOT_OVERWRITE');
    try {
      const graphPath = path.join(tmpDir, '.vibe', 'icm-graph.jsonl');
      fs.rmSync(graphPath, { force: true });
      fs.symlinkSync(outsideFile, graphPath);

      const blocked = await buildAndLoadIcmGraph(tmpDir);
      expect(blocked.ok).toBe(false);
      expect(fs.readFileSync(outsideFile, 'utf-8')).toBe('DO_NOT_OVERWRITE');
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  });

  it('readIcmGraphFile enforces canonical containment inside graphCwd and rejects traversal or symlink escapes', () => {
    fs.writeFileSync(path.join(tmpDir, 'AGENTS.md'), '# Allowed\n');
    const outsideFile = path.join(os.tmpdir(), `vibe-icm-secret-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'SECRET');
    fs.symlinkSync(outsideFile, path.join(tmpDir, 'escape.md'));
    try {
      const ok = readIcmGraphFile(tmpDir, 'AGENTS.md');
      expect(ok.success).toBe(true);
      expect(ok.content).toContain('# Allowed');

      expect(readIcmGraphFile(tmpDir, '../escape.md').success).toBe(false);
      expect(readIcmGraphFile(tmpDir, outsideFile).success).toBe(false);
      expect(readIcmGraphFile(tmpDir, 'escape.md').success).toBe(false);
    } finally {
      fs.rmSync(outsideFile, { force: true });
    }
  });

  it('hardens bundled quotes.py against Unicode stripping, empty quotes, alias traversal, continuation lines, and draft.txt keep-out leaks', () => {
    const quotesScript = path.resolve(process.cwd(), 'resources', 'skills', 'icm-architect', 'scripts', 'quotes.py');
    fs.mkdirSync(path.join(tmpDir, 'sources', 'raw'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '_meta'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'sources', 'raw', 'talk.txt'),
      '[01:00] Café résumé line one\ncontinuation line two\n',
    );
    fs.writeFileSync(path.join(tmpDir, '_meta', 'keep-out.txt'), 'SecretName\n');
    fs.writeFileSync(
      path.join(tmpDir, 'note.md'),
      '# Note\n\n"Café résumé line one continuation line two" (talk 01:00)\n',
    );

    const out = execFileSync('python3', [quotesScript, tmpDir], { encoding: 'utf-8' });
    expect(out).toContain('ok: every quote matches its source');

    // Publishable draft.txt containing keep-out term must fail
    fs.writeFileSync(path.join(tmpDir, 'draft.txt'), 'Do not publish SecretName here.\n');
    let failed = false;
    try {
      execFileSync('python3', [quotesScript, tmpDir], { encoding: 'utf-8' });
    } catch (err: unknown) {
      failed = true;
      expect(String((err as { stdout?: string }).stdout)).toContain('draft.txt');
    }
    expect(failed).toBe(true);
  });

  it('parses links.py --graph JSONL schema accurately', () => {
    const sample = [
      JSON.stringify({ root: '..' }),
      JSON.stringify({ node: 'AGENTS.md', type: 'catalog', title: 'Entry', description: 'Root', tags: '' }),
      JSON.stringify({ node: '01_stage/CONTEXT.md', type: 'contract', title: 'Stage 1', description: '', tags: '' }),
      JSON.stringify({ edge: ['AGENTS.md', '01_stage/CONTEXT.md'] }),
    ].join('\n');

    const parsed = parseIcmGraphJsonl(sample, '.vibe/icm-graph.jsonl', [], '2 files, 1 links and inputs checked, 0 broken', tmpDir);
    expect(parsed.cwd).toBe(tmpDir);
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.nodes[0]?.layer).toBe('L0');
    expect(parsed.nodes[1]?.layer).toBe('L2');
    expect(parsed.links).toEqual([{ source: 'AGENTS.md', target: '01_stage/CONTEXT.md', kind: 'link' }]);
  });
});
