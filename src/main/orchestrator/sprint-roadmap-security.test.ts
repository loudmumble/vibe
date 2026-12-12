/**
 * sprint-roadmap-security.test.ts — Positive AND Negative/Security tests for
 * sprint roadmap features, tool-registry containment, risky-tool invariants,
 * Ollama auto-reprobe, AutoResearch presets, theme sanitization, and crash logging.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OllamaAutoReprober } from './ollama-reprobe';
import {
  AUTORESEARCH_EVAL_PRESETS,
  extractPresetMetric,
  getAutoResearchPresetById,
} from './autoresearch-presets';
import { writeCrashReport } from '../security/crash-reporter';
import { ToolRegistry, isToolAllowedForAgent } from './tool-registry';
import { getAgent } from './agents';
import { PermissionStore } from './permission-store';
import type { ToolDefinition } from './types';

function dummyTool(id: string): ToolDefinition {
  return {
    id,
    description: `Mock tool ${id}`,
    parameters: [],
    execute: async () => ({ success: true, output: 'ok' }),
  };
}

describe('OllamaAutoReprober (positive & negative)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('POSITIVE: recovers automatically when Ollama starts after launch, notifies once, and stops polling', async () => {
    let models = 0;
    const probeOllama = vi
      .fn()
      .mockResolvedValueOnce(0)
      .mockImplementationOnce(async () => {
        models = 3;
        return 3;
      });
    const onRecovered = vi.fn();

    const reprober = new OllamaAutoReprober({
      isOllamaEnabled: () => true,
      getOllamaModelCount: () => models,
      probeOllama,
      onRecovered,
      baseIntervalMs: 100,
      maxIntervalMs: 400,
      maxAttempts: 5,
    });

    expect(reprober.startIfDisconnected()).toBe(true);
    expect(reprober.isActive()).toBe(true);

    // Attempt 1 -> 0 models
    await vi.advanceTimersByTimeAsync(100);
    expect(probeOllama).toHaveBeenCalledTimes(1);
    expect(onRecovered).not.toHaveBeenCalled();

    // Attempt 2 (backoff 200ms) -> 3 models -> recovers and stops
    await vi.advanceTimersByTimeAsync(200);
    expect(probeOllama).toHaveBeenCalledTimes(2);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(onRecovered).toHaveBeenCalledWith(3);
    expect(reprober.isActive()).toBe(false);

    // Further time does NOT cause additional probes
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probeOllama).toHaveBeenCalledTimes(2);
  });

  it('NEGATIVE: never polls when Ollama is disabled or already has discovered models', async () => {
    const probeOllama = vi.fn().mockResolvedValue(2);

    const disabledReprober = new OllamaAutoReprober({
      isOllamaEnabled: () => false,
      getOllamaModelCount: () => 0,
      probeOllama,
      baseIntervalMs: 50,
    });
    expect(disabledReprober.startIfDisconnected()).toBe(false);
    expect(disabledReprober.isActive()).toBe(false);

    const connectedReprober = new OllamaAutoReprober({
      isOllamaEnabled: () => true,
      getOllamaModelCount: () => 1,
      probeOllama,
      baseIntervalMs: 50,
    });
    expect(connectedReprober.startIfDisconnected()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeOllama).not.toHaveBeenCalled();
  });

  it('NEGATIVE: respects maxAttempts cap and stops immediately on stop()', async () => {
    const probeOllama = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const reprober = new OllamaAutoReprober({
      isOllamaEnabled: () => true,
      getOllamaModelCount: () => 0,
      probeOllama,
      baseIntervalMs: 50,
      maxIntervalMs: 50,
      maxAttempts: 2,
    });

    expect(reprober.startIfDisconnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(probeOllama).toHaveBeenCalledTimes(2);
    expect(reprober.getAttemptCount()).toBe(2);
    expect(reprober.isActive()).toBe(false);

    // resetAndArm allows recovery after endpoint change, then stop() halts before firing
    expect(reprober.resetAndArm()).toBe(true);
    reprober.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(probeOllama).toHaveBeenCalledTimes(2);
  });
});

describe('AutoResearch Eval Presets (positive & negative)', () => {
  it('POSITIVE: every curated preset extracts its numeric metric cleanly from sampleOutput', () => {
    expect(AUTORESEARCH_EVAL_PRESETS.length).toBeGreaterThanOrEqual(5);
    for (const preset of AUTORESEARCH_EVAL_PRESETS) {
      expect(getAutoResearchPresetById(preset.id)?.id).toBe(preset.id);
      const val = extractPresetMetric(preset, preset.sampleOutput);
      expect(val).not.toBeNull();
      expect(Number.isFinite(val!)).toBe(true);
      expect(val!).toBeGreaterThan(0);
    }
  });

  it('NEGATIVE: rejects missing/malformed outputs and never contains destructive or network-push commands', () => {
    for (const preset of AUTORESEARCH_EVAL_PRESETS) {
      expect(extractPresetMetric(preset, '')).toBeNull();
      expect(extractPresetMetric(preset, 'completely unrelated log line')).toBeNull();
      expect(extractPresetMetric(preset, 'val_bpb: NaN')).toBeNull();
      expect(preset.evalCommand).not.toMatch(/git\s+push|curl\s|wget\s|rm\s+-rf|;\s*|&&|\|\|/);
    }
    expect(getAutoResearchPresetById('nonexistent-preset')).toBeUndefined();
  });
});

describe('Local Crash Reporter Security (positive & negative)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-crash-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE: writes redacted crash entries to crash.log and caps oversized payloads', () => {
    const secret = 'sk-ant-api03-SECRETTOKENVALUE1234567890ABCDEF';
    const res = writeCrashReport(
      {
        code: 'VIBE-UI-12345',
        component: 'AgentPanel',
        message: `Provider failed with key ${secret}`,
        stack: 'A'.repeat(30_000),
      },
      tmpDir,
    );

    expect(res.success).toBe(true);
    const content = fs.readFileSync(res.logPath, 'utf8');
    expect(content).toContain('[VIBE-UI-12345]');
    expect(content).toContain('[AgentPanel]');
    expect(content).not.toContain(secret);
    expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(8 * 1024 + 64);
  });

  it('NEGATIVE: refuses empty messages and refuses to follow a symlinked crash.log', () => {
    expect(writeCrashReport({ message: '   ' }, tmpDir).success).toBe(false);

    const outsideTarget = path.join(tmpDir, 'victim.txt');
    fs.writeFileSync(outsideTarget, 'ORIGINAL_DATA', 'utf8');
    fs.symlinkSync(outsideTarget, path.join(tmpDir, 'crash.log'));

    const res = writeCrashReport({ message: 'Attempted symlink clobber' }, tmpDir);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/symlink|non-regular/i);
    expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_DATA');
  });
});

describe('ToolRegistry & PermissionStore Containment (positive & negative)', () => {
  it('POSITIVE: execute agents get registered IDE/RE/process tools; read-only agents get read tools', () => {
    const registry = new ToolRegistry();
    for (const id of [
      'read_file',
      'list_dir',
      'process_start',
      'land_side_branch_pr',
      'autoresearch_start',
      'benchmark_run',
      'mojodojo_evaluate',
      'gdb_run',
      'heap_analyze',
    ]) {
      registry.register(dummyTool(id));
    }

    const buildAgent = getAgent('build');
    const buildIds = registry.getForAgent(buildAgent.id, buildAgent.permissions).map((t) => t.id);
    expect(buildIds).toContain('process_start');
    expect(buildIds).toContain('land_side_branch_pr');
    expect(buildIds).toContain('autoresearch_start');
    expect(buildIds).toContain('benchmark_run');
    expect(buildIds).toContain('gdb_run');

    const exploreAgent = getAgent('explore');
    const exploreIds = registry.getForAgent(exploreAgent.id, exploreAgent.permissions).map((t) => t.id);
    expect(exploreIds).toContain('read_file');
    expect(exploreIds).toContain('list_dir');
  });

  it('NEGATIVE: read-only & plan agents NEVER receive mutating/execute tools, and Meta-Harness is not exposed to agents', () => {
    const registry = new ToolRegistry();
    registry.registerBuiltins();
    expect(registry.listIds().some((id) => id.startsWith('metaharness_'))).toBe(false);

    const dangerousExecuteTools = [
      'process_start',
      'process_input',
      'process_stop',
      'land_side_branch_pr',
      'autoresearch_start',
      'autoresearch_stop',
      'autoresearch_program_write',
      'benchmark_run',
      'mojodojo_evaluate',
      'gdb_run',
      'heap_analyze',
    ];
    for (const id of dangerousExecuteTools) {
      registry.register(dummyTool(id));
    }

    for (const readonlyId of ['explore', 'plan', 'oracle', 'momus', 'librarian'] as const) {
      const agent = getAgent(readonlyId);
      const allowedIds = new Set(registry.getForAgent(agent.id, agent.permissions).map((t) => t.id));
      for (const toolId of dangerousExecuteTools) {
        expect(isToolAllowedForAgent(agent, toolId).allowed).toBe(false);
        expect(allowedIds.has(toolId)).toBe(false);
      }
    }
  });

  it('NEGATIVE: PermissionStore retains all newly introduced risky defaults even over legacy custom lists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-perm-test-'));
    try {
      const permPath = path.join(tmp, 'permissions.json');
      // Simulate an older persisted config that only knew about bash
      fs.writeFileSync(permPath, JSON.stringify({ riskyTools: ['bash'] }), 'utf8');
      const store = new PermissionStore(permPath);
      const risky = new Set(store.getRiskyTools());

      for (const required of [
        'bash',
        'gdb_run',
        'heap_analyze',
        'process_start',
        'process_input',
        'process_stop',
        'land_side_branch_pr',
        'autoresearch_start',
        'autoresearch_program_write',
        'benchmark_run',
        'mojodojo_evaluate',
      ]) {
        expect(risky.has(required)).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
