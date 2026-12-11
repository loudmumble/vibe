import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { TraceCollector, extractVariantIdFromTraceFilename } from './meta-harness-trace';
import { MetaHarnessRunner } from './meta-harness';
import { getAgent } from './agents';
import type { HarnessVariant } from './meta-harness-types';

describe('Meta-Harness (D-54)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibe-mh-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('extracts seed_<hex> and var_<hex> variantIds from trace filenames and loads/deletes run traces', () => {
    const collector = new TraceCollector(join(tmpDir, 'traces'));
    const seedId = 'seed_a1b2c3d4-e5f';
    const varId = 'var_99887766-543';
    const otherId = 'var_deadbeef-000';

    expect(extractVariantIdFromTraceFilename(`${seedId}_task1_1700000000.jsonl`)).toBe(seedId);
    expect(extractVariantIdFromTraceFilename(`${varId}_task_code_1700000001.jsonl`)).toBe(varId);

    const p1 = collector.startTrace({ variantId: seedId, taskId: 'task1', agentId: 'build', model: 'm', startedAt: new Date().toISOString() });
    const p2 = collector.startTrace({ variantId: varId, taskId: 'task2', agentId: 'build', model: 'm', startedAt: new Date().toISOString() });
    const p3 = collector.startTrace({ variantId: otherId, taskId: 'task3', agentId: 'build', model: 'm', startedAt: new Date().toISOString() });

    const loaded = collector.loadTracesForRun([seedId, varId]);
    expect(loaded.map(t => t.header.variantId).sort()).toEqual([seedId, varId].sort());

    const deleted = collector.deleteTracesForRun([seedId, varId]);
    expect(deleted).toBe(2);
    expect(existsSync(p1)).toBe(false);
    expect(existsSync(p2)).toBe(false);
    expect(existsSync(p3)).toBe(true);
  });

  it('preserves true original baseline across repeated applyVariant() calls and rejects unsafe runId/variantId', () => {
    const fakeWindow = { isDestroyed: () => false, webContents: { send: () => {} } } as any;
    const runner = new MetaHarnessRunner(
      fakeWindow,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      tmpDir,
      tmpDir,
    );

    // Path traversal IDs must be rejected
    expect(runner.getRun('../escape')).toBeNull();
    expect(runner.deleteRun('../../etc/passwd')).toBe(false);
    expect(runner.getVariant('../escape')).toBeNull();
    expect(runner.applyVariant('../escape', 'mhr_1')).toBe(false);

    const agent = getAgent('build');
    const origPrompt = agent.systemPrompt;
    const origTemp = agent.temperature;
    const origTools = [...agent.tools];

    const v1: HarnessVariant = {
      id: 'var_1111aaaa',
      parentId: 'seed_0000',
      agentId: 'build',
      generation: 1,
      createdAt: new Date().toISOString(),
      systemPrompt: 'Variant 1 prompt',
      temperature: 0.11,
      topP: 0.9,
      maxIterations: 12,
      thinkingBudget: 1024,
      maxTokens: 4096,
      tools: ['read_file'],
      mutations: [],
      mutationRationale: 'v1',
    };
    const v2: HarnessVariant = {
      ...v1,
      id: 'var_2222bbbb',
      generation: 2,
      systemPrompt: 'Variant 2 prompt',
      temperature: 0.22,
      tools: ['read_file', 'write_file'],
    };

    writeFileSync(join(tmpDir, 'variants', `${v1.id}.json`), JSON.stringify(v1), 'utf-8');
    writeFileSync(join(tmpDir, 'variants', `${v2.id}.json`), JSON.stringify(v2), 'utf-8');

    try {
      expect(runner.applyVariant(v1.id, 'mhr_run1')).toBe(true);
      expect(agent.systemPrompt).toBe('Variant 1 prompt');
      expect(agent.temperature).toBe(0.11);

      // Second applyVariant must preserve the true pre-v1 baseline!
      expect(runner.applyVariant(v2.id, 'mhr_run1')).toBe(true);
      expect(agent.systemPrompt).toBe('Variant 2 prompt');
      expect(agent.temperature).toBe(0.22);

      expect(runner.revertVariant('build')).toBe(true);
      expect(agent.systemPrompt).toBe(origPrompt);
      expect(agent.temperature).toBe(origTemp);
      expect(agent.tools).toEqual(origTools);
    } finally {
      agent.systemPrompt = origPrompt;
      agent.temperature = origTemp;
      agent.tools = origTools;
    }
  });
});
