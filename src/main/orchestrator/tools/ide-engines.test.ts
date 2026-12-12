import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createMojoDojoExtraTools,
  createAutoResearchTools,
  createLibraryTools,
  createMetaHarnessTools,
  createBenchmarkTools,
  enterNestedEngineSession,
  leaveNestedEngineSession,
  isNestedEngineSession,
} from './ide-engines';
import { isToolAllowedForAgent } from '../tool-registry';
import { getAgent } from '../agents';
import { DESTRUCTIVE_TOOLS } from '../providers/types';
import { isParallelSafeTool, PLAN_MODE_ALLOWED_TOOLS } from '../tool-pipeline';
import { PermissionStore } from '../permission-store';
import type { ToolContext } from '../types';
import type { MojoDojoClient } from '../mojodojo-client';
import type { AutoResearchEngine, AutoResearchDeps } from '../autoresearch-engine';
import type { Library } from '../../library/library-manager';
import type { MetaHarnessRunner } from '../meta-harness';
import type { BenchmarkRunner } from '../benchmark';

function makeCtx(cwd: string, sessionId = 'outer-session'): ToolContext {
  return {
    sessionId,
    messageId: 'm1',
    agentId: 'build',
    abort: new AbortController().signal,
    cwd,
  };
}

describe('IDE engine orchestrator tools', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ide-tools-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    leaveNestedEngineSession('nested-sess-1');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces agent permissions, Plan Mode / parallel-safe classification, and DESTRUCTIVE_TOOLS gating', () => {
    const buildAgent = getAgent('build');
    const planAgent = getAgent('plan');
    const librarianAgent = getAgent('librarian');

    // Build agent can access all new IDE engine tools
    for (const id of [
      'mojodojo_kb_search', 'mojodojo_evaluate', 'autoresearch_start', 'autoresearch_status',
      'library_list', 'library_search', 'library_read', 'library_add_page',
      'metaharness_status', 'metaharness_start', 'benchmark_status', 'benchmark_run',
    ]) {
      expect(isToolAllowedForAgent(buildAgent, id).allowed).toBe(true);
    }

    // Read-only agents (plan, librarian) can read/search Library, but CANNOT launch engines or ingest
    expect(isToolAllowedForAgent(planAgent, 'library_search').allowed).toBe(true);
    expect(isToolAllowedForAgent(librarianAgent, 'library_read').allowed).toBe(true);
    expect(isToolAllowedForAgent(planAgent, 'autoresearch_start').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'autoresearch_program_write').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'library_add_page').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'library_add_file').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'metaharness_start').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'benchmark_run').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'mojodojo_evaluate').allowed).toBe(false);

    // Strictly read-only inspection tools are parallel-safe & allowed in Plan Mode
    for (const id of [
      'mojodojo_kb_search', 'mojodojo_kb_stats', 'mojodojo_list_models', 'mojodojo_specialize_check',
      'autoresearch_status', 'autoresearch_history', 'autoresearch_program_read',
      'library_list', 'library_search', 'library_read',
      'metaharness_status', 'metaharness_history', 'metaharness_variants',
      'benchmark_status', 'benchmark_history',
    ]) {
      expect(isParallelSafeTool(id)).toBe(true);
      expect(PLAN_MODE_ALLOWED_TOOLS.has(id)).toBe(true);
    }

    // Mutating / executing / network-ingesting tools are serial and risky
    for (const id of [
      'autoresearch_start', 'autoresearch_program_write',
      'library_add_page', 'library_add_wikipedia', 'library_add_file',
      'metaharness_start', 'benchmark_run', 'benchmark_generate_tasks',
      'mojodojo_evaluate',
    ]) {
      expect(isParallelSafeTool(id)).toBe(false);
      expect(DESTRUCTIVE_TOOLS.has(id)).toBe(true);
    }
  });

  it('MojoDojo extended tools call kbSearch, kbStats, listModels, specializeCheck, and evaluate safely', async () => {
    const mockClient = {
      probe: vi.fn().mockResolvedValue(true),
      getStatus: vi.fn().mockReturnValue({ baseUrl: 'http://localhost:9302', isConnected: true }),
      kbSearch: vi.fn().mockResolvedValue({ query: 'rop', results: [{ title: 'ROP notes', score: 0.91 }] }),
      kbStats: vi.fn().mockResolvedValue({ totalDocuments: 12, totalChunks: 420, totalTokens: 50000, collections: [] }),
      listModels: vi.fn().mockResolvedValue([{ name: 'qwen3:32b', size: '20GB', family: 'qwen', quantization: 'Q4', modifiedAt: '2026-01-01' }]),
      specializeCheck: vi.fn().mockResolvedValue({ model: 'qwen3:32b', status: 'idle', progress: 0, message: 'ready' }),
      evaluate: vi.fn().mockResolvedValue({ model: 'qwen3:32b', scores: [], averageScore: 0.95 }),
    } as unknown as MojoDojoClient;

    const tools = new Map(createMojoDojoExtraTools(() => mockClient).map((t) => [t.id, t]));
    const ctx = makeCtx(tmpDir);

    const kbRes = await tools.get('mojodojo_kb_search')!.execute({ query: 'rop', limit: 5 }, ctx);
    expect(kbRes.success).toBe(true);
    expect(kbRes.output).toContain('ROP notes');

    const statsRes = await tools.get('mojodojo_kb_stats')!.execute({}, ctx);
    expect(statsRes.success).toBe(true);
    expect(statsRes.output).toContain('"totalDocuments": 12');

    const modelsRes = await tools.get('mojodojo_list_models')!.execute({}, ctx);
    expect(modelsRes.success).toBe(true);
    expect(modelsRes.output).toContain('qwen3:32b');

    const specRes = await tools.get('mojodojo_specialize_check')!.execute({ model: 'qwen3:32b' }, ctx);
    expect(specRes.success).toBe(true);
    expect(specRes.output).toContain('"status": "idle"');

    const evalRes = await tools.get('mojodojo_evaluate')!.execute(
      { model: 'qwen3:32b', prompts: JSON.stringify([{ prompt: '2+2?', expectedKeywords: ['4'] }]) },
      ctx,
    );
    expect(evalRes.success).toBe(true);
    expect(evalRes.output).toContain('0.95');

    // Invalid JSON prompts fails gracefully
    const badEval = await tools.get('mojodojo_evaluate')!.execute({ model: 'qwen3:32b', prompts: '{bad' }, ctx);
    expect(badEval.success).toBe(false);
    expect(badEval.output).toContain('Invalid prompts');
  });

  it('AutoResearch tools enforce clean git repo, path jail, recursion guard, and program.md read/write', async () => {
    const startMock = vi.fn().mockResolvedValue(undefined);
    const stopMock = vi.fn();
    const mockEngine = {
      getState: vi.fn().mockReturnValue({
        status: 'idle',
        config: null,
        baselineMetric: null,
        bestMetric: null,
        iteration: 0,
        experiments: [],
        startedAt: null,
        stoppedAt: null,
        lastError: null,
      }),
      readHistory: vi.fn().mockReturnValue([]),
      start: startMock,
      stop: stopMock,
    } as unknown as AutoResearchEngine;

    const tools = new Map(
      createAutoResearchTools({
        getEngine: () => mockEngine,
        getDeps: () => ({} as AutoResearchDeps),
        getWindow: () => null,
      }).map((t) => [t.id, t]),
    );
    const ctx = makeCtx(tmpDir);

    // program.md write + read inside workspace
    const writeRes = await tools.get('autoresearch_program_write')!.execute({ content: '# Custom Goal\nOptimize latency' }, ctx);
    expect(writeRes.success).toBe(true);
    const readRes = await tools.get('autoresearch_program_read')!.execute({}, ctx);
    expect(readRes.success).toBe(true);
    expect(readRes.output).toContain('Optimize latency');

    // Non-git workspace is refused synchronously before calling start()
    const notGit = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['train.py'], metricName: 'loss' },
      ctx,
    );
    expect(notGit.success).toBe(false);
    expect(notGit.output).toContain('not a git repository');
    expect(startMock).not.toHaveBeenCalled();

    // Initialize clean git repo
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'train.py'), 'print(1.0)\n');
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    // Path traversal in targetFiles is rejected
    const escapeTarget = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['../outside.py'], metricName: 'loss' },
      ctx,
    );
    expect(escapeTarget.success).toBe(false);
    expect(escapeTarget.output).toContain('outside');

    // Nested session recursion guard refuses start & stop
    enterNestedEngineSession('nested-sess-1');
    expect(isNestedEngineSession('nested-sess-1')).toBe(true);
    const nestedStart = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['train.py'], metricName: 'loss' },
      makeCtx(tmpDir, 'nested-sess-1'),
    );
    expect(nestedStart.success).toBe(false);
    expect(nestedStart.output).toContain('recursively');
    leaveNestedEngineSession('nested-sess-1');

    // Valid start launches engine asynchronously and returns immediately
    const okStart = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo "loss: 0.5"', targetFiles: ['train.py'], metricName: 'loss', maxIterations: 3 },
      ctx,
    );
    expect(okStart.success).toBe(true);
    expect(startMock).toHaveBeenCalledTimes(1);

    const stopRes = await tools.get('autoresearch_stop')!.execute({}, ctx);
    expect(stopRes.success).toBe(true);
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it('Library tools support list/search/read and guarded raw source ingestion without exposing approve/review', async () => {
    const addPageMock = vi.fn().mockResolvedValue({ id: 'src-1', kind: 'web', title: 'Docs', from: 'https://example.com', words: 50, cut: false, intact: true, quotedBy: 0, fetchedAt: '2026-01-01' });
    const addFileMock = vi.fn().mockResolvedValue({ id: 'src-2', kind: 'file', title: 'notes.md', from: path.join(tmpDir, 'notes.md'), words: 10, cut: false, intact: true, quotedBy: 0, fetchedAt: '2026-01-01' });
    const mockLib = {
      overview: vi.fn().mockReturnValue({
        entries: [{ entry: { id: 'e1', title: 'ELF Notes' }, approved: true, sealed: true }],
        drafts: [],
        sources: [{ id: 's1', kind: 'web', title: 'Spec', from: 'https://example.com', words: 100, intact: true }],
        unaccounted: [],
        historyBrokenAt: null,
      }),
      search: vi.fn().mockResolvedValue([{ where: 'entry', id: 'e1', title: 'ELF Notes', snippet: '...ELF...', score: 1 }]),
      forAgent: vi.fn().mockReturnValue('=== ELF Notes ===\nHeader magic is 7f454c46'),
      sourceText: vi.fn().mockReturnValue({ source: { id: 's1', kind: 'web', title: 'Spec', from: 'https://example.com' }, text: 'Raw spec body' }),
      addPage: addPageMock,
      addWikipedia: vi.fn().mockResolvedValue({ id: 'src-w', title: 'ELF (Wikipedia)' }),
      addFile: addFileMock,
    } as unknown as Library;

    const libTools = createLibraryTools(() => mockLib);
    const ids = libTools.map((t) => t.id);
    // Human-only sealing and review operations must NEVER be exposed as agent tools
    expect(ids.some((id) => id.includes('approve') || id.includes('review') || id.includes('remove'))).toBe(false);

    const tools = new Map(libTools.map((t) => [t.id, t]));
    const ctx = makeCtx(tmpDir);

    const listRes = await tools.get('library_list')!.execute({}, ctx);
    expect(listRes.success).toBe(true);
    expect(listRes.output).toContain('ELF Notes');

    const readEntry = await tools.get('library_read')!.execute({ id: 'e1' }, ctx);
    expect(readEntry.success).toBe(true);
    expect(readEntry.output).toContain('7f454c46');

    const readSource = await tools.get('library_read')!.execute({ id: 's1', kind: 'source' }, ctx);
    expect(readSource.success).toBe(true);
    expect(readSource.output).toContain('Raw spec body');

    // Non-http/https URL scheme is rejected
    const badScheme = await tools.get('library_add_page')!.execute({ url: 'file:///etc/passwd' }, ctx);
    expect(badScheme.success).toBe(false);
    expect(badScheme.output).toContain('http:// and https://');

    const okPage = await tools.get('library_add_page')!.execute({ url: 'https://example.com/docs' }, ctx);
    expect(okPage.success).toBe(true);
    expect(addPageMock).toHaveBeenCalledWith('https://example.com/docs');

    // library_add_file enforces path jail and rejects FIFOs
    const outFile = await tools.get('library_add_file')!.execute({ path: '/etc/hosts' }, ctx);
    expect(outFile.success).toBe(false);
    expect(outFile.output).toContain('outside');

    if (process.platform === 'linux') {
      const fifo = path.join(tmpDir, 'pipe.fifo');
      execFileSync('mkfifo', [fifo]);
      const fifoRes = await tools.get('library_add_file')!.execute({ path: 'pipe.fifo' }, ctx);
      expect(fifoRes.success).toBe(false);
      expect(fifoRes.output).toContain('non-regular file');
    }

    const notePath = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(notePath, '# Notes\nhello\n');
    const okFile = await tools.get('library_add_file')!.execute({ path: 'notes.md' }, ctx);
    expect(okFile.success).toBe(true);
    expect(addFileMock).toHaveBeenCalledTimes(1);
  });

  it('Meta-Harness and Benchmark tools enforce recursion and single-run guards', async () => {
    const mhStart = vi.fn().mockResolvedValue({});
    const mhRunner = {
      isRunning: vi.fn().mockReturnValue(false),
      getActiveRun: vi.fn().mockReturnValue(null),
      getHistory: vi.fn().mockReturnValue([]),
      getVariantsForRun: vi.fn().mockReturnValue([]),
      start: mhStart,
      abort: vi.fn(),
    } as unknown as MetaHarnessRunner;

    const bmRun = vi.fn().mockResolvedValue({});
    const bmGen = vi.fn().mockResolvedValue([{ id: 't1', prompt: 'Explain foo' }]);
    const bmRunner = {
      isRunning: vi.fn().mockReturnValue(false),
      getLatestRun: vi.fn().mockReturnValue(null),
      getHistory: vi.fn().mockReturnValue([]),
      runBenchmark: bmRun,
      abort: vi.fn(),
      generateSelfPlayTasks: bmGen,
    } as unknown as BenchmarkRunner;

    const mhTools = new Map(createMetaHarnessTools(() => mhRunner).map((t) => [t.id, t]));
    const bmTools = new Map(
      createBenchmarkTools({
        getRunner: () => bmRunner,
        getDefaultModel: () => ({ provider: 'llamacpp', model: 'qwen4-35b' }),
      }).map((t) => [t.id, t]),
    );
    const ctx = makeCtx(tmpDir);

    // Recursion guard blocks both start tools inside nested sessions
    enterNestedEngineSession('nested-sess-1');
    const mhNested = await mhTools.get('metaharness_start')!.execute({ targetAgentId: 'build' }, makeCtx(tmpDir, 'nested-sess-1'));
    expect(mhNested.success).toBe(false);
    expect(mhNested.output).toContain('recursively');
    const bmNested = await bmTools.get('benchmark_run')!.execute({}, makeCtx(tmpDir, 'nested-sess-1'));
    expect(bmNested.success).toBe(false);
    expect(bmNested.output).toContain('inner');
    leaveNestedEngineSession('nested-sess-1');

    // Outer session can start both
    const mhOk = await mhTools.get('metaharness_start')!.execute({ targetAgentId: 'build', maxIterations: 2 }, ctx);
    expect(mhOk.success).toBe(true);
    expect(mhStart).toHaveBeenCalledTimes(1);

    const bmOk = await bmTools.get('benchmark_run')!.execute({}, ctx);
    expect(bmOk.success).toBe(true);
    expect(bmRun).toHaveBeenCalledWith([{ provider: 'llamacpp', model: 'qwen4-35b' }], { warmup: false, useVibePreamble: false });

    // benchmark_generate_tasks enforces path jail
    const badDir = await bmTools.get('benchmark_generate_tasks')!.execute({ sourceDir: '/etc' }, ctx);
    expect(badDir.success).toBe(false);
    expect(badDir.output).toContain('outside');

    const okGen = await bmTools.get('benchmark_generate_tasks')!.execute({ taskCount: 3, categories: ['bugfix'] }, ctx);
    expect(okGen.success).toBe(true);
    expect(bmGen).toHaveBeenCalledTimes(1);
  });

  it('PermissionStore retains newly introduced risky IDE engine tools on legacy custom lists until explicitly waived', () => {
    const permsFile = path.join(tmpDir, 'permissions.json');
    fs.writeFileSync(
      permsFile,
      JSON.stringify({ version: 1, askMode: 'risky', riskyTools: ['bash'], folders: [], rules: [] }),
      'utf-8',
    );

    const store = new PermissionStore(permsFile);
    const upgraded = store.getRiskyTools();
    expect(upgraded.has('autoresearch_start')).toBe(true);
    expect(upgraded.has('metaharness_start')).toBe(true);
    expect(upgraded.has('benchmark_run')).toBe(true);
    expect(upgraded.has('library_add_page')).toBe(true);
    expect(upgraded.has('mojodojo_evaluate')).toBe(true);

    // Explicit save acknowledges new defaults and honors waiver
    store.setRiskyTools(['bash']);
    const reloaded = new PermissionStore(permsFile);
    const afterWaiver = reloaded.getRiskyTools();
    expect(afterWaiver.has('bash')).toBe(true);
    expect(afterWaiver.has('autoresearch_start')).toBe(false);
    expect(afterWaiver.has('metaharness_start')).toBe(false);
  });
});
