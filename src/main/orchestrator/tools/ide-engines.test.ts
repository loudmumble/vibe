import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createMojoDojoExtraTools,
  createAutoResearchTools,
  createLibraryTools,
  createBenchmarkTools,
  enterNestedEngineSession,
  leaveNestedEngineSession,
  isNestedEngineSession,
} from './ide-engines';
import { isToolAllowedForAgent, ToolRegistry } from '../tool-registry';
import { getAgent, listAgents } from '../agents';
import { DESTRUCTIVE_TOOLS } from '../providers/types';
import { isParallelSafeTool, PLAN_MODE_ALLOWED_TOOLS } from '../tool-pipeline';
import { PermissionStore, permissionStore } from '../permission-store';
import { authorizeToolCall } from '../permissions';
import * as approvalGate from '../approval-gate';
import { toolRunnerClient } from '../tool-runner-client';
import { registerPrivateWorktree, unregisterPrivateWorktree, isPathAllowed } from './path-jail';
import { Library } from '../../library/library-manager';
import { MetaHarnessRunner } from '../meta-harness';
import { VariantEvaluator } from '../meta-harness-evaluator';
import { AgentLoop } from '../agent-loop';
import { SkillRegistry } from '../skills';
import { PromptTemplateRegistry } from '../prompt-templates';
import type { ToolContext } from '../types';
import type { MojoDojoClient } from '../mojodojo-client';
import type { AutoResearchEngine, AutoResearchDeps } from '../autoresearch-engine';
import type { AutoResearchConfig } from '../autoresearch-types';
import type { BenchmarkRunner } from '../benchmark';
import type { ProviderRegistry } from '../providers/registry';
import type { HarnessVariant } from '../meta-harness-types';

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

    // Build agent can access all new IDE engine tools (except Meta-Harness, which is user-only)
    for (const id of [
      'mojodojo_kb_search', 'mojodojo_evaluate', 'autoresearch_start', 'autoresearch_status',
      'library_list', 'library_search', 'library_read', 'library_add_page',
      'benchmark_status', 'benchmark_run',
    ]) {
      expect(isToolAllowedForAgent(buildAgent, id).allowed).toBe(true);
    }

    // Meta-Harness must NEVER be exposed directly to any orchestrator agent
    for (const agent of listAgents()) {
      expect(agent.tools.some((t) => t.startsWith('metaharness_'))).toBe(false);
    }

    // Read-only agents (plan, librarian) can read/search Library, but CANNOT launch engines or ingest
    expect(isToolAllowedForAgent(planAgent, 'library_search').allowed).toBe(true);
    expect(isToolAllowedForAgent(librarianAgent, 'library_read').allowed).toBe(true);
    expect(isToolAllowedForAgent(planAgent, 'autoresearch_start').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'autoresearch_program_write').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'library_add_page').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'library_add_file').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'benchmark_run').allowed).toBe(false);
    expect(isToolAllowedForAgent(planAgent, 'mojodojo_evaluate').allowed).toBe(false);

    // Strictly read-only inspection tools are parallel-safe & allowed in Plan Mode
    for (const id of [
      'mojodojo_kb_search', 'mojodojo_kb_stats', 'mojodojo_list_models', 'mojodojo_specialize_check',
      'autoresearch_status', 'autoresearch_history', 'autoresearch_program_read',
      'library_list', 'library_search', 'library_read',
      'benchmark_status', 'benchmark_history',
    ]) {
      expect(isParallelSafeTool(id)).toBe(true);
      expect(PLAN_MODE_ALLOWED_TOOLS.has(id)).toBe(true);
    }

    // Mutating / executing / stop / network-ingesting tools are serial and risky
    for (const id of [
      'autoresearch_start', 'autoresearch_stop', 'autoresearch_program_write',
      'library_add_page', 'library_add_wikipedia', 'library_add_file',
      'benchmark_run', 'benchmark_stop', 'benchmark_generate_tasks',
      'mojodojo_evaluate',
    ]) {
      expect(isParallelSafeTool(id)).toBe(false);
      expect(DESTRUCTIVE_TOOLS.has(id)).toBe(true);
    }
  });

  it('MojoDojo extended tools call methods safely and format Error and plain-object errors consistently', async () => {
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

    // Plain-object rejection with string message is formatted cleanly (not "[object Object]")
    (mockClient.kbSearch as ReturnType<typeof vi.fn>).mockRejectedValueOnce({ message: 'KB backend timed out' });
    const plainErrRes = await tools.get('mojodojo_kb_search')!.execute({ query: 'rop' }, ctx);
    expect(plainErrRes.success).toBe(false);
    expect(plainErrRes.output).toContain('KB backend timed out');
    expect(plainErrRes.output).not.toContain('[object Object]');
  });

  it('AutoResearch tools enforce clean git root, canonical targetFiles, jailed program.md, non-blocking start, startup failure, and run-scoped stop', async () => {
    let resolveRun!: () => void;
    let running = false;
    let capturedConfig: AutoResearchConfig | null = null;
    const startMock = vi.fn((config: AutoResearchConfig, _deps: unknown, _onProgress: unknown, onStarted?: (runId: string) => void) => {
      capturedConfig = config;
      running = true;
      onStarted?.('ar_test_001');
      return new Promise<void>((resolve) => {
        resolveRun = () => {
          running = false;
          resolve();
        };
      });
    });
    const stopMock = vi.fn(() => {
      running = false;
    });
    const mockEngine = {
      getState: vi.fn(() => ({
        runId: running ? 'ar_test_001' : null,
        resultBranch: null,
        status: running ? 'running' : 'idle',
        config: capturedConfig,
        baselineMetric: null,
        bestMetric: null,
        iteration: 0,
        experiments: [],
        startedAt: null,
        stoppedAt: null,
        lastError: null,
      })),
      readHistory: vi.fn().mockReturnValue([]),
      start: startMock,
      stop: stopMock,
    } as unknown as AutoResearchEngine;

    const tools = new Map(
      createAutoResearchTools({
        getEngine: () => mockEngine,
        getDeps: () => ({} as AutoResearchDeps),
        getWindow: () => null,
        getCallerApprovalPolicy: () => ({ approvalMode: 'destructiveReqConfirm', approvalFollowsToggle: true }),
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

    // Initialize clean git repo (with --no-gpg-sign so developer commit signing configs cannot break tests)
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'train.py'), 'print(1.0)\n');
    fs.mkdirSync(path.join(tmpDir, 'subpkg'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'subpkg', 'mod.py'), 'x = 1\n');
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    // Subdirectory of git repo is rejected (must be repo root)
    const subDirRes = await tools.get('autoresearch_start')!.execute(
      { workspacePath: path.join(tmpDir, 'subpkg'), evalCommand: 'echo 1.0', targetFiles: ['mod.py'], metricName: 'loss' },
      ctx,
    );
    expect(subDirRes.success).toBe(false);
    expect(subDirRes.output).toContain('subdirectory');
    expect(startMock).not.toHaveBeenCalled();

    // Path traversal in targetFiles is rejected
    const escapeTarget = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['../outside.py'], metricName: 'loss' },
      ctx,
    );
    expect(escapeTarget.success).toBe(false);
    expect(escapeTarget.output).toContain('outside');

    // Symlink in targetFiles escaping workspace is rejected
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ar-outside-'));
    try {
      const outsideSecret = path.join(outsideDir, 'secret.py');
      fs.writeFileSync(outsideSecret, 'SECRET=1\n');
      fs.symlinkSync(outsideSecret, path.join(tmpDir, 'escape_link.py'));
      execFileSync('git', ['add', 'escape_link.py'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add link'], { cwd: tmpDir, stdio: 'ignore' });

      const symEscape = await tools.get('autoresearch_start')!.execute(
        { evalCommand: 'echo 1.0', targetFiles: ['escape_link.py'], metricName: 'loss' },
        ctx,
      );
      expect(symEscape.success).toBe(false);
      expect(symEscape.output).toContain('outside');

      // Symlink program.md pointing outside workspace is refused on read, write, AND start (never silently falls back)
      fs.rmSync(path.join(tmpDir, 'program.md'), { force: true });
      fs.symlinkSync(outsideSecret, path.join(tmpDir, 'program.md'));
      const symProgRead = await tools.get('autoresearch_program_read')!.execute({}, ctx);
      expect(symProgRead.success).toBe(false);
      const symProgWrite = await tools.get('autoresearch_program_write')!.execute({ content: 'overwrite' }, ctx);
      expect(symProgWrite.success).toBe(false);
      expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('SECRET=1\n');

      execFileSync('git', ['add', 'program.md'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'sym program'], { cwd: tmpDir, stdio: 'ignore' });
      const symProgStart = await tools.get('autoresearch_start')!.execute(
        { evalCommand: 'echo 1.0', targetFiles: ['train.py'], metricName: 'loss' },
        ctx,
      );
      expect(symProgStart.success).toBe(false);
      expect(startMock).not.toHaveBeenCalled();

      // Restore normal program.md and clean working tree
      fs.rmSync(path.join(tmpDir, 'program.md'), { force: true });
      fs.writeFileSync(path.join(tmpDir, 'program.md'), '# Clean Program\n');
      execFileSync('git', ['add', 'program.md'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'restore program'], { cwd: tmpDir, stdio: 'ignore' });
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Nested session recursion guard refuses start
    enterNestedEngineSession('nested-sess-1');
    expect(isNestedEngineSession('nested-sess-1')).toBe(true);
    const nestedStart = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['train.py'], metricName: 'loss' },
      makeCtx(tmpDir, 'nested-sess-1'),
    );
    expect(nestedStart.success).toBe(false);
    expect(nestedStart.output).toContain('recursively');
    leaveNestedEngineSession('nested-sess-1');

    // Startup rejection (e.g., logDir creation failure) is surfaced as success: false
    startMock.mockRejectedValueOnce(new Error('EACCES: cannot create log directory'));
    const failStart = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo "loss: 0.5"', targetFiles: ['train.py'], metricName: 'loss' },
      ctx,
    );
    expect(failStart.success).toBe(false);
    expect(failStart.output).toContain('EACCES');

    // Valid start returns immediately BEFORE the experiment promise settles,
    // allows tracked filenames starting with ".." (e.g. "..config.py"),
    // and inherits caller approval policy strictly from ToolContext (never escalating).
    fs.writeFileSync(path.join(tmpDir, '..config.py'), 'VALUE = 1\n');
    execFileSync('git', ['add', '..config.py'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'add dotdot file'], { cwd: tmpDir, stdio: 'ignore' });

    const strictCtx: ToolContext = {
      ...ctx,
      approvalMode: 'allReqApproval',
      approvalFollowsToggle: false,
    };
    const okStart = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo "loss: 0.5"', targetFiles: ['train.py', '..config.py'], metricName: 'loss', maxIterations: 3 },
      strictCtx,
    );
    expect(okStart.success).toBe(true);
    expect(okStart.metadata?.runId).toBe('ar_test_001');
    expect(running).toBe(true); // background experiment is still pending!
    const passedArConfig = startMock.mock.calls.at(-1)?.[0] as AutoResearchConfig | undefined;
    expect(passedArConfig?.targetFiles).toEqual(['train.py', '..config.py']);
    expect(passedArConfig?.approvalMode).toBe('allReqApproval');
    expect(passedArConfig?.approvalFollowsToggle).toBe(false);

    // Stop refuses wrong runId and other sessions unless global=true
    const badRunIdStop = await tools.get('autoresearch_stop')!.execute({ runId: 'ar_wrong' }, ctx);
    expect(badRunIdStop.success).toBe(false);
    expect(badRunIdStop.output).toContain('runId mismatch');

    const otherSessStop = await tools.get('autoresearch_stop')!.execute({ runId: 'ar_test_001' }, makeCtx(tmpDir, 'other-session'));
    expect(otherSessStop.success).toBe(false);
    expect(otherSessStop.output).toContain('not started by this session');

    const stopRes = await tools.get('autoresearch_stop')!.execute({ runId: 'ar_test_001' }, ctx);
    expect(stopRes.success).toBe(true);
    expect(stopMock).toHaveBeenCalledTimes(1);
    resolveRun();
  });

  it('AutoResearch start refuses launch when Tool Runner is required and unreachable', async () => {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'train.py'), 'print(1.0)\n');
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');
    vi.spyOn(toolRunnerClient, 'route').mockResolvedValue(
      'Not run: Vibe runs file, shell and git tools as the vibe-agent service account, but could not reach it (Tool Runner Required mode).',
    );

    const startMock = vi.fn();
    const mockEngine = {
      getState: vi.fn().mockReturnValue({ status: 'idle', runId: null }),
      readHistory: vi.fn().mockReturnValue([]),
      start: startMock,
      stop: vi.fn(),
    } as unknown as AutoResearchEngine;

    const tools = new Map(
      createAutoResearchTools({
        getEngine: () => mockEngine,
        getDeps: () => ({} as AutoResearchDeps),
        getWindow: () => null,
      }).map((t) => [t.id, t]),
    );

    const res = await tools.get('autoresearch_start')!.execute(
      { evalCommand: 'echo 1.0', targetFiles: ['train.py'], metricName: 'loss' },
      makeCtx(tmpDir),
    );
    expect(res.success).toBe(false);
    expect(res.output).toContain('Tool Runner');
    expect(startMock).not.toHaveBeenCalled();
  });

  it('Library tools support list/search/read, reject FIFOs/escapes, and prevent path-swap TOCTOU in worker ingestion', async () => {
    const addPageMock = vi.fn().mockResolvedValue({ id: 'src-1', kind: 'web', title: 'Docs', from: 'https://example.com', words: 50, cut: false, intact: true, quotedBy: 0, fetchedAt: '2026-01-01' });
    const addFileBufferMock = vi.fn().mockResolvedValue({ id: 'src-2', kind: 'yours', title: 'notes.md', from: path.join(tmpDir, 'notes.md'), words: 10, cut: false, intact: true, quotedBy: 0, fetchedAt: '2026-01-01' });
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
      addFileBuffer: addFileBufferMock,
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
    expect(addFileBufferMock).toHaveBeenCalledTimes(1);

    // In-process Library TOCTOU test: swap the pathname to point to an outside file between validation/read and persistence
    const libDir = path.join(tmpDir, '.lib-store');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-lib-outside-'));
    const realLib = new Library({ dir: libDir, key: crypto.randomBytes(32) });
    try {
      const outsideSecret = path.join(outsideDir, 'outside-secret.txt');
      fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_DATA\n');
      const swapTarget = path.join(tmpDir, 'swap.txt');
      fs.writeFileSync(swapTarget, 'SAFE_WORKSPACE_CONTENT\n');

      const origAddFileBuffer = realLib.addFileBuffer.bind(realLib);
      vi.spyOn(realLib, 'addFileBuffer').mockImplementation(async (filePath: string, raw: Buffer) => {
        // Simulate attacker swapping pathname to outside symlink before Library persists it (in-process path)
        fs.rmSync(swapTarget, { force: true });
        fs.symlinkSync(outsideSecret, swapTarget);
        return origAddFileBuffer(filePath, raw);
      });

      const realLibTools = new Map(createLibraryTools(() => realLib).map((t) => [t.id, t]));
      const ingestRes = await realLibTools.get('library_add_file')!.execute({ path: 'swap.txt' }, ctx);
      expect(ingestRes.success).toBe(true);
      const parsed = JSON.parse(ingestRes.output) as { id: string };
      const stored = realLib.sourceText(parsed.id);
      expect(stored?.text).toContain('SAFE_WORKSPACE_CONTENT');
      expect(stored?.text).not.toContain('TOP_SECRET_OUTSIDE_DATA');

      // Worker-backed Library test: verify the real child worker process persists pre-read bytes without reopening pathname
      const builtWorker = [
        path.join(__dirname, '..', '..', 'library', 'library-worker.js'),
        path.join(process.cwd(), 'dist', 'main', 'library', 'library-worker.js'),
      ].find((p) => fs.existsSync(p));
      if (builtWorker) {
        const workerLibDir = path.join(tmpDir, '.lib-worker-store');
        const workerLib = new Library({ dir: workerLibDir, key: crypto.randomBytes(32), workerPath: builtWorker });
        try {
          const workerFile = path.join(tmpDir, 'worker-swap.txt');
          fs.writeFileSync(workerFile, 'WORKER_CAPTURED_BYTES\n');
          const origWorkerAdd = workerLib.addFileBuffer.bind(workerLib);
          vi.spyOn(workerLib, 'addFileBuffer').mockImplementation(async (filePath: string, raw: Buffer) => {
            fs.rmSync(workerFile, { force: true });
            fs.symlinkSync(outsideSecret, workerFile);
            return origWorkerAdd(filePath, raw);
          });
          const workerTools = new Map(createLibraryTools(() => workerLib).map((t) => [t.id, t]));
          const workerRes = await workerTools.get('library_add_file')!.execute({ path: 'worker-swap.txt' }, ctx);
          expect(workerRes.success).toBe(true);
          const workerParsed = JSON.parse(workerRes.output) as { id: string };
          const workerStored = workerLib.sourceText(workerParsed.id);
          expect(workerStored?.text).toContain('WORKER_CAPTURED_BYTES');
          expect(workerStored?.text).not.toContain('TOP_SECRET_OUTSIDE_DATA');
          expect(workerLib.started).toBeGreaterThanOrEqual(1);
        } finally {
          workerLib.stop();
        }
      }
    } finally {
      realLib.stop();
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('Benchmark tools enforce recursion, strict model/customTasks validation, runner runId consistency, and run-scoped stop', async () => {
    let bmRunning = false;
    let resolveBmRun!: () => void;
    const bmRun = vi.fn().mockImplementation((_models: unknown, opts?: { onRunCreated?: (id: string) => void }) => {
      bmRunning = true;
      opts?.onRunCreated?.('runner_bm_42');
      return new Promise((resolve) => {
        resolveBmRun = () => {
          bmRunning = false;
          resolve({ id: 'runner_bm_42' });
        };
      });
    });
    const bmAbort = vi.fn(() => { bmRunning = false; });
    const bmGen = vi.fn().mockResolvedValue([{ id: 't1', prompt: 'Explain foo' }]);
    const bmRunner = {
      isRunning: vi.fn(() => bmRunning),
      getLatestRun: vi.fn(() => (bmRunning ? { id: 'runner_bm_42', status: 'running' } : null)),
      getHistory: vi.fn().mockReturnValue([]),
      runBenchmark: bmRun,
      abort: bmAbort,
      generateSelfPlayTasks: bmGen,
    } as unknown as BenchmarkRunner;

    const mockRegistry = {
      isProviderConfigured: vi.fn((id: string) => id === 'llamacpp'),
    } as unknown as ProviderRegistry;

    const bmTools = new Map(
      createBenchmarkTools({
        getRunner: () => bmRunner,
        getDefaultModel: () => ({ provider: 'llamacpp', model: 'qwen4-35b' }),
        getProviderRegistry: () => mockRegistry,
      }).map((t) => [t.id, t]),
    );
    const ctx = makeCtx(tmpDir);

    // Description accurately documents omitting models uses configured default model
    const modelsParam = bmTools.get('benchmark_run')!.parameters.find((p) => p.name === 'models');
    expect(modelsParam?.description).toContain('configured default model');

    // Recursion guard blocks benchmark_run inside nested sessions
    enterNestedEngineSession('nested-sess-1');
    const bmNested = await bmTools.get('benchmark_run')!.execute({}, makeCtx(tmpDir, 'nested-sess-1'));
    expect(bmNested.success).toBe(false);
    expect(bmNested.output).toContain('inner');
    leaveNestedEngineSession('nested-sess-1');

    // Benchmark rejects empty model names, unconfigured providers, and malformed customTasks
    const emptyModel = await bmTools.get('benchmark_run')!.execute({ models: ['llamacpp:'] }, ctx);
    expect(emptyModel.success).toBe(false);
    expect(emptyModel.output).toContain('cannot be empty');

    const unconfiguredProvider = await bmTools.get('benchmark_run')!.execute({ models: ['openai:gpt-5'] }, ctx);
    expect(unconfiguredProvider.success).toBe(false);
    expect(unconfiguredProvider.output).toContain('openai');
    expect(unconfiguredProvider.output).toContain('not configured');

    const nonArrayTasks = await bmTools.get('benchmark_run')!.execute({ customTasks: '{"prompt":"hi"}' }, ctx);
    expect(nonArrayTasks.success).toBe(false);
    expect(nonArrayTasks.output).toContain('non-empty array');

    const partialInvalidTasks = await bmTools.get('benchmark_run')!.execute(
      { customTasks: JSON.stringify([{ prompt: 'valid prompt' }, { prompt: '' }]) },
      ctx,
    );
    expect(partialInvalidTasks.success).toBe(false);
    expect(partialInvalidTasks.output).toContain('customTasks[1]');
    expect(bmRun).not.toHaveBeenCalled();

    // Outer session can start benchmark and receives the exact runner-created ID
    const bmOk = await bmTools.get('benchmark_run')!.execute({}, ctx);
    expect(bmOk.success).toBe(true);
    expect(bmOk.metadata?.runId).toBe('runner_bm_42');
    expect(bmRun).toHaveBeenCalledWith(
      [{ provider: 'llamacpp', model: 'qwen4-35b' }],
      expect.objectContaining({ warmup: false, useVibePreamble: false, onRunCreated: expect.any(Function) }),
    );

    // Run-scoped stop requires matching runner ID + owner session unless global=true
    const wrongBmStop = await bmTools.get('benchmark_stop')!.execute({ runId: 'wrong' }, ctx);
    expect(wrongBmStop.success).toBe(false);
    const okBmStop = await bmTools.get('benchmark_stop')!.execute({ runId: 'runner_bm_42' }, ctx);
    expect(okBmStop.success).toBe(true);
    expect(bmAbort).toHaveBeenCalledTimes(1);
    resolveBmRun();

    // benchmark_generate_tasks enforces path jail
    const badDir = await bmTools.get('benchmark_generate_tasks')!.execute({ sourceDir: '/etc' }, ctx);
    expect(badDir.success).toBe(false);
    expect(badDir.output).toContain('outside');

    const okGen = await bmTools.get('benchmark_generate_tasks')!.execute({ taskCount: 3, categories: ['bugfix'] }, ctx);
    expect(okGen.success).toBe(true);
    expect(bmGen).toHaveBeenCalledTimes(1);
  });

  it('permissions enforce separate destructive confirmation, once-scope program.md workspace grants, private worktree isolation, and protected symlinks', async () => {
    const workspaceA = path.join(tmpDir, 'ws-a');
    // Must be outside both workspaceA AND os.tmpdir() (tmpdir is always allowed by path jail)
    const workspaceB = path.join('/var/tmp', `vibe-outside-ar-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
    try {
      vi.spyOn(permissionStore, 'getAskMode').mockReturnValue('risky');
      vi.spyOn(permissionStore, 'getRiskyTools').mockReturnValue(new Set(DESTRUCTIVE_TOOLS));
      vi.spyOn(permissionStore, 'findMatchingRule').mockReturnValue(null);

      const mockWin = {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: vi.fn() },
      } as never;

      const prompts: Array<{ toolName: string; kind: string }> = [];
      let grantActiveDuringToolPrompt = false;
      vi.spyOn(approvalGate, 'waitForApprovalDecision').mockImplementation(async (_win, _reqId, payload) => {
        prompts.push({ toolName: payload.toolName, kind: payload.kind ?? 'tool' });
        if (payload.kind === 'tool') {
          grantActiveDuringToolPrompt = isPathAllowed(workspaceB, { cwd: workspaceA }, 'write');
        }
        // Approve the folder write grant, then deny the destructive tool launch
        return payload.kind === 'path'
          ? { outcome: 'approved', scope: 'once' }
          : { outcome: 'denied', scope: 'once' };
      });

      const registry = new ToolRegistry();
      const res = await authorizeToolCall({
        window: mockWin,
        requestId: 'req-ar-folder-and-tool',
        toolName: 'autoresearch_start',
        args: { workspacePath: workspaceB, evalCommand: 'echo 1', targetFiles: ['a.py'], metricName: 'loss' },
        cwd: workspaceA,
        runMode: 'destructiveReqConfirm',
        followsToggle: false,
        sensitivePathReason: (p) => registry.sensitivePathReason(p, workspaceA),
      });
      res.release();
      expect(prompts.map((p) => p.kind)).toEqual(['path', 'tool']);
      expect(res.allowed).toBe(false);
      // Once-scope folder grant must NOT be active while follow-up tool approval is pending or denied
      expect(grantActiveDuringToolPrompt).toBe(false);
      expect(isPathAllowed(workspaceB, { cwd: workspaceA }, 'write')).toBe(false);

      // Once-scope approval for autoresearch_program_read grants workspaceB (so both workspaceB and workspaceB/program.md pass)
      fs.writeFileSync(path.join(workspaceB, 'program.md'), '# External Goal\n');
      const onceRead = await authorizeToolCall({
        window: mockWin,
        requestId: 'req-prog-once',
        toolName: 'autoresearch_program_read',
        args: { workspacePath: workspaceB },
        cwd: workspaceA,
        runMode: 'destructiveReqConfirm',
        followsToggle: false,
        sensitivePathReason: (p) => registry.sensitivePathReason(p, workspaceA),
      });
      expect(onceRead.allowed).toBe(true);
      expect(isPathAllowed(workspaceB, { cwd: workspaceA }, 'read')).toBe(true);
      expect(isPathAllowed(path.join(workspaceB, 'program.md'), { cwd: workspaceA }, 'read')).toBe(true);
      onceRead.release();
      expect(isPathAllowed(workspaceB, { cwd: workspaceA }, 'read')).toBe(false);

      // AutoResearch status/history redact cross-workspace diagnostics from unauthorized sessions
      const foreignEngine = {
        getState: vi.fn().mockReturnValue({
          runId: 'ar_foreign_1',
          resultBranch: 'autoresearch/secret',
          status: 'error',
          config: { workspacePath: workspaceB, maxIterations: 5, metricName: 'loss', metricDirection: 'lower' },
          baselineMetric: 1.0,
          bestMetric: 0.8,
          iteration: 1,
          experiments: [{ iteration: 1, kept: true, improved: true, metricBefore: 1.0, metricAfter: 0.8, agentProposal: 'SECRET_PROPOSAL', durationMs: 10 }],
          startedAt: 1,
          stoppedAt: 2,
          lastError: 'SECRET_ERROR_DETAIL',
        }),
        readHistory: vi.fn().mockReturnValue([
          { iteration: 1, timestamp: 1, kept: true, improved: true, metricBefore: 1.0, metricAfter: 0.8, durationMs: 10, agentProposal: 'SECRET_PROPOSAL' },
        ]),
        start: vi.fn(),
        stop: vi.fn(),
      } as unknown as AutoResearchEngine;
      const arTools = new Map(
        createAutoResearchTools({ getEngine: () => foreignEngine, getDeps: () => null, getWindow: () => null }).map((t) => [t.id, t]),
      );
      const foreignStatus = await arTools.get('autoresearch_status')!.execute({}, makeCtx(workspaceA, 'unrelated-sess'));
      expect(foreignStatus.success).toBe(true);
      expect(foreignStatus.output).toContain('"redacted": true');
      expect(foreignStatus.output).not.toContain('SECRET_PROPOSAL');
      expect(foreignStatus.output).not.toContain('SECRET_ERROR_DETAIL');
      const foreignHistory = await arTools.get('autoresearch_history')!.execute({}, makeCtx(workspaceA, 'unrelated-sess'));
      expect(foreignHistory.success).toBe(false);

      // Private isolated worktree cannot be accessed by another session (even one with cwd === parent workspace)
      const privateWt = path.join(workspaceA, '.git', 'vibe-autoresearch', 'ar_priv_1');
      fs.mkdirSync(privateWt, { recursive: true });
      registerPrivateWorktree(privateWt);
      try {
        expect(isPathAllowed(path.join(privateWt, 'train.py'), { cwd: workspaceA }, 'read')).toBe(false);
        expect(isPathAllowed(path.join(privateWt, 'train.py'), { cwd: privateWt }, 'write')).toBe(true);
        const crossSess = await authorizeToolCall({
          window: mockWin,
          requestId: 'req-cross-wt',
          toolName: 'read_file',
          args: { path: path.join(privateWt, 'train.py') },
          cwd: workspaceA,
          runMode: 'autoApproveAll',
          followsToggle: false,
          sensitivePathReason: (p) => registry.sensitivePathReason(p, workspaceA),
        });
        crossSess.release();
        expect(crossSess.allowed).toBe(false);
        expect(crossSess.outcome).toBe('blocked');
      } finally {
        unregisterPrivateWorktree(privateWt);
      }

      // Protected symlink target for program.md is blocked even when pathJailOverride is true
      const sshKey = path.join(os.homedir(), '.ssh', 'id_rsa');
      fs.symlinkSync(sshKey, path.join(workspaceA, 'program.md'));
      const readPerm = await authorizeToolCall({
        window: mockWin,
        requestId: 'req-prog-ssh',
        toolName: 'autoresearch_program_read',
        args: {},
        cwd: workspaceA,
        runMode: 'autoApproveAll',
        followsToggle: false,
        pathJailOverride: true,
        sensitivePathReason: (p) => registry.sensitivePathReason(p, workspaceA),
      });
      readPerm.release();
      expect(readPerm.allowed).toBe(false);
      expect(readPerm.outcome).toBe('blocked');
      expect(readPerm.message).toContain('blocked for every tool');
    } finally {
      fs.rmSync(workspaceB, { recursive: true, force: true });
    }
  });

  it('MetaHarnessRunner pins workspace during active run, guards clearAll while running, and VariantEvaluator does not mutate shared AgentDefinition', async () => {
    const ws1 = path.join(tmpDir, 'proj1');
    const ws2 = path.join(tmpDir, 'proj2');
    const ws3 = path.join(tmpDir, 'proj3');
    const mhBase = path.join(tmpDir, '.mh-base');
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });
    fs.mkdirSync(ws3, { recursive: true });

    const sr1 = new SkillRegistry();
    const sr2 = new SkillRegistry();
    const sr3 = new SkillRegistry();
    const pt1 = new PromptTemplateRegistry();
    const pt2 = new PromptTemplateRegistry();
    const pt3 = new PromptTemplateRegistry();

    const runner = new MetaHarnessRunner(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      sr1,
      pt1,
      ws1,
      mhBase,
    );
    runner.updateWorkspace(ws2, sr2, pt2);
    expect((runner as unknown as { cwd: string }).cwd).toBe(ws2);
    expect((runner as unknown as { skillRegistry: SkillRegistry }).skillRegistry).toBe(sr2);
    expect((runner as unknown as { templateRegistry: PromptTemplateRegistry }).templateRegistry).toBe(pt2);

    // Calling updateWorkspace or clearAll while running throws; queueWorkspaceUpdate defers without mutating active workspace
    vi.spyOn(runner, 'isRunning').mockReturnValue(true);
    expect(() => runner.updateWorkspace(ws3, sr3, pt3)).toThrow('while a run is active');
    expect(() => runner.clearAll()).toThrow('while a run is active');
    expect(runner.queueWorkspaceUpdate(ws3, sr3, pt3)).toBe(false);
    expect((runner as unknown as { cwd: string }).cwd).toBe(ws2);
    vi.restoreAllMocks();

    // VariantEvaluator passes agentOverride to AgentLoop.run instead of mutating getAgent('build')
    const buildBefore = getAgent('build');
    const origTools = [...buildBefore.tools];
    const origTemp = buildBefore.temperature;
    const origMaxTokens = buildBefore.maxTokens;

    let observedOverride: Record<string, unknown> | undefined;
    let buildDuringRunTools: string[] = [];
    vi.spyOn(AgentLoop.prototype, 'run').mockImplementation(async (options) => {
      observedOverride = options.agentOverride as Record<string, unknown> | undefined;
      buildDuringRunTools = [...getAgent('build').tools];
    });

    const mockTraceCollector = {
      startTrace: vi.fn().mockReturnValue(path.join(mhBase, 't1.jsonl')),
      appendEntry: vi.fn(),
      finalizeTrace: vi.fn(),
    };
    const evaluator = new VariantEvaluator({
      window: {} as never,
      toolRegistry: {} as never,
      modelManager: {} as never,
      providerRegistry: { getSettings: () => ({ defaultProvider: 'llamacpp', defaultModel: 'qwen4-35b' }) } as never,
      skillRegistry: sr2,
      templateRegistry: pt2,
      traceCollector: mockTraceCollector as never,
      cwd: ws2,
    });

    const variant: HarnessVariant = {
      id: 'var-1',
      generation: 1,
      parentId: null,
      agentId: 'build',
      systemPrompt: 'Custom override prompt',
      tools: ['read_file'],
      temperature: 0.99,
      topP: 0.9,
      thinkingBudget: 0,
      maxTokens: 1234,
      maxIterations: 10,
      model: 'qwen4-35b',
      mutations: [],
      mutationRationale: 'test',
      createdAt: new Date().toISOString(),
    };

    await evaluator.evaluate(
      variant,
      {
        id: 'suite-1',
        name: 'Test suite',
        description: 'test',
        tasks: [
          {
            id: 'task-1',
            name: 'Test task',
            description: 'Simple test task',
            category: 'bug_fixing',
            prompt: 'Do a test',
            timeoutMs: 5000,
            scorer: { type: 'contains_keywords', keywords: ['done'], minMatches: 1 },
          },
        ],
        categoryWeights: { bug_fixing: 1 },
      },
      {
        targetAgentId: 'build',
        maxIterations: 1,
        candidatesPerIteration: 1,
        convergenceEpsilon: 0.02,
        convergencePatience: 3,
        proposerModel: 'qwen4-35b',
        taskSuiteId: 'suite-1',
        evaluationTimeoutMs: 5000,
        approvalMode: 'destructiveReqConfirm',
        approvalFollowsToggle: false,
      },
      new AbortController().signal,
    );

    expect(observedOverride).toMatchObject({ tools: ['read_file'], temperature: 0.99, maxTokens: 1234 });
    expect(buildDuringRunTools).toEqual(origTools);
    expect(getAgent('build').tools).toEqual(origTools);
    expect(getAgent('build').temperature).toBe(origTemp);
    expect(getAgent('build').maxTokens).toBe(origMaxTokens);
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
    expect(upgraded.has('autoresearch_stop')).toBe(true);
    expect(upgraded.has('benchmark_run')).toBe(true);
    expect(upgraded.has('benchmark_stop')).toBe(true);
    expect(upgraded.has('library_add_page')).toBe(true);
    expect(upgraded.has('mojodojo_evaluate')).toBe(true);

    // Explicit save acknowledges new defaults and honors waiver
    store.setRiskyTools(['bash']);
    const reloaded = new PermissionStore(permsFile);
    const afterWaiver = reloaded.getRiskyTools();
    expect(afterWaiver.has('bash')).toBe(true);
    expect(afterWaiver.has('autoresearch_start')).toBe(false);
    expect(afterWaiver.has('benchmark_run')).toBe(false);
  });
});
