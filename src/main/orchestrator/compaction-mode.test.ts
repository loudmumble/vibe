import { describe, it, expect, vi } from 'vitest';
import { ContextCompactor } from './compaction';
import {
  createCompactContextTool,
  registerCompactionSession,
  unregisterCompactionSession,
} from './tools/compact-context';
import { buildHarnessPromptContext } from './harness-middleware';
import { PLAN_MODE_ALLOWED_TOOLS } from './tool-pipeline';
import { isToolAllowedForAgent } from './tool-registry';
import { getAgent } from './agents';
import type { CompactionMode, ProviderMessage, ProviderStreamChunk } from './providers/types';
import type { AgentDefinition } from './types';

function makeHeavyCompactorHarness(mode: CompactionMode) {
  const streamSpy = vi.fn(async function* (): AsyncGenerator<ProviderStreamChunk> {
    yield { type: 'text', text: 'Layer 2 LLM summary.' };
  });
  const mockProvider = {
    isConfigured: () => true,
    stream: streamSpy,
  };

  // Large message history that stays above threshold after Layer 1 masking
  const bigMsg = 'x'.repeat(250_000);
  const messages: ProviderMessage[] = [
    { role: 'user', content: 'Build the feature.' },
    { role: 'assistant', content: bigMsg },
  ];
  const candidates = [
    { id: 'e1', type: 'message', message: { id: 'm1', role: 'user', content: 'Build the feature across all modules. '.repeat(120) } },
    { id: 'e2', type: 'message', message: { id: 'm2', role: 'assistant', content: 'Inspecting files and applying edits. '.repeat(120) } },
  ];

  const shouldCompact = vi.fn((threshold: number) => 80_000 >= threshold);
  const sessionManager = {
    shouldCompact,
    buildSessionContext: vi.fn(() => ({ messages })),
    maskObservations: vi.fn((msgs: ProviderMessage[]) => msgs),
    getCompactionCandidates: vi.fn(() => candidates),
    getBranch: vi.fn(() => [...candidates, { id: 'e3', type: 'message', message: { id: 'm3', role: 'user', content: 'latest' } }]),
    getTokenUsage: vi.fn(() => 80_000),
    getLeafId: vi.fn(() => 'e3'),
    appendCompaction: vi.fn(),
  };

  const modelManager = {
    getAssignment: vi.fn(() => ({ provider: 'anthropic', modelName: 'claude-sonnet-4-20250514' })),
    getModel: vi.fn(() => ({ provider: 'anthropic', contextLength: 100_000 })),
  };

  const providerRegistry = {
    getProvider: vi.fn(() => mockProvider),
    getSettings: vi.fn(() => ({ compactionMode: mode })),
  };

  const emit = vi.fn();
  const compactor = new ContextCompactor({
    sessionManager: sessionManager as never,
    modelManager: modelManager as never,
    providerRegistry: providerRegistry as never,
    emit,
  });

  return { compactor, sessionManager, shouldCompact, streamSpy, emit };
}

describe('CompactionMode 3-way toggle', () => {
  it('deterministic mode runs Layer 1 and never calls Layer 2 LLM summarization', async () => {
    const { compactor, streamSpy } = makeHeavyCompactorHarness('deterministic');

    const res = await compactor.maybeCompact('req-det', 100_000, new AbortController().signal, 'build');

    expect(res.compacted).toBe(true);
    expect(res.layer).toBe(1);
    expect(streamSpy).not.toHaveBeenCalled();
  });

  it('hybrid mode falls back to Layer 2 LLM summarization when Layer 1 is not enough', async () => {
    const { compactor, streamSpy, sessionManager } = makeHeavyCompactorHarness('hybrid');

    const res = await compactor.maybeCompact('req-hyb', 100_000, new AbortController().signal, 'build');

    expect(res.compacted).toBe(true);
    expect(res.layer).toBe(2);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(sessionManager.appendCompaction).toHaveBeenCalled();
  });

  it('model mode stays hands-off below 90% even with reduced triggerRatioOverride and triggers safety guard at >= 90%', async () => {
    const { compactor, shouldCompact, streamSpy } = makeHeavyCompactorHarness('model');

    // Usage is 80,000 / 100,000 (80%) — even with triggerRatioOverride=0.25, model mode compares against 90% of real limit
    const skipped = await compactor.maybeCompact('req-mod-1', 100_000, new AbortController().signal, 'build', undefined, 0.25);
    expect(skipped).toEqual({ compacted: false, layer: null });
    expect(shouldCompact).toHaveBeenCalledWith(90_000);
    expect(streamSpy).not.toHaveBeenCalled();

    // Simulate 92% usage — safety guard kicks in
    shouldCompact.mockImplementation((threshold: number) => 92_000 >= threshold);
    const guardRes = await compactor.maybeCompact('req-mod-2', 100_000, new AbortController().signal, 'build', undefined, 0.50);
    expect(guardRes.compacted).toBe(true);
    expect(streamSpy).toHaveBeenCalledTimes(1);
  });
});

describe('createCompactContextTool', () => {
  it('sets firstKeptEntryId to the entry immediately after the last candidate and emits via session emitter', async () => {
    const appendCompaction = vi.fn();
    let tokenUsage = 42_000;
    const sm = {
      getSessionId: vi.fn(() => 'sess-main'),
      getCompactionCandidates: vi.fn(() => [{ id: 'entry-1' }, { id: 'entry-2' }]),
      getBranch: vi.fn(() => [{ id: 'entry-1' }, { id: 'entry-2' }, { id: 'entry-3' }, { id: 'entry-4' }]),
      getLeafId: vi.fn(() => 'entry-4'),
      getTokenUsage: vi.fn(() => tokenUsage),
      appendCompaction: vi.fn((summary: string, firstKeptId: string, tokensBefore: number) => {
        appendCompaction(summary, firstKeptId, tokensBefore);
        tokenUsage = 1_200;
      }),
    };
    const globalEmit = vi.fn();
    const sessionEmit = vi.fn();

    registerCompactionSession('sess-main', sm as never, sessionEmit);
    try {
      const tool = createCompactContextTool(() => null, globalEmit, () => 'model');
      expect(tool.id).toBe('compact_context');
      expect(PLAN_MODE_ALLOWED_TOOLS.has('compact_context')).toBe(true);

      const res = await tool.execute(
        { summary: 'Goal: ship compaction toggle.\nNext: run tests.' },
        { cwd: '/tmp', sessionId: 'sess-main', messageId: 'msg-42' } as never,
      );

      expect(res.success).toBe(true);
      // Must keep entry-3 (immediately after last summarized candidate entry-2), NOT entry-2!
      expect(appendCompaction).toHaveBeenCalledWith(
        'Goal: ship compaction toggle.\nNext: run tests.',
        'entry-3',
        42_000,
      );
      expect(sessionEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'compaction',
          requestId: 'msg-42',
          summary: 'Goal: ship compaction toggle.\nNext: run tests.',
        }),
      );
      expect(globalEmit).not.toHaveBeenCalled();
    } finally {
      unregisterCompactionSession('sess-main', sm as never);
    }
  });

  it('refuses to write when candidates list is empty', async () => {
    const sm = {
      getSessionId: vi.fn(() => 'sess-short'),
      getCompactionCandidates: vi.fn(() => []),
      getBranch: vi.fn(() => [{ id: 'e1' }]),
      getLeafId: vi.fn(() => 'e1'),
      getTokenUsage: vi.fn(() => 100),
      appendCompaction: vi.fn(),
    };
    const tool = createCompactContextTool(() => sm as never, undefined, () => 'model');
    const res = await tool.execute({ summary: 'Premature summary' }, { cwd: '/tmp' } as never);
    expect(res.success).toBe(false);
    expect(sm.appendCompaction).not.toHaveBeenCalled();
  });

  it('blocks execution outside model compaction mode', async () => {
    const sm = {
      getCompactionCandidates: vi.fn(() => [{ id: 'e1' }]),
      getBranch: vi.fn(() => [{ id: 'e1' }, { id: 'e2' }]),
      getLeafId: vi.fn(() => 'e2'),
      getTokenUsage: vi.fn(() => 5000),
      appendCompaction: vi.fn(),
    };
    const tool = createCompactContextTool(() => sm as never, undefined, () => 'hybrid');
    const res = await tool.execute({ summary: 'Should be denied' }, { cwd: '/tmp' } as never);
    expect(res.success).toBe(false);
    expect(res.error).toBe('CompactionModeDenied');
    expect(sm.appendCompaction).not.toHaveBeenCalled();
  });

  it('refuses to compact a different global session when ctx.sessionId is no longer registered', async () => {
    const otherSession = {
      getSessionId: vi.fn(() => 'sess-other'),
      getCompactionCandidates: vi.fn(() => [{ id: 'e1' }]),
      getBranch: vi.fn(() => [{ id: 'e1' }, { id: 'e2' }]),
      getLeafId: vi.fn(() => 'e2'),
      getTokenUsage: vi.fn(() => 5000),
      appendCompaction: vi.fn(),
    };
    const tool = createCompactContextTool(() => otherSession as never, undefined, () => 'model');
    const res = await tool.execute(
      { summary: 'Late summary from old session' },
      { cwd: '/tmp', sessionId: 'sess-old' } as never,
    );
    expect(res.success).toBe(false);
    expect(otherSession.appendCompaction).not.toHaveBeenCalled();
  });

  it('rejects empty summary cleanly', async () => {
    const sm = {
      getCompactionCandidates: vi.fn(() => [{ id: 'e1' }]),
      getBranch: vi.fn(() => [{ id: 'e1' }, { id: 'e2' }]),
      getLeafId: vi.fn(() => 'e2'),
      getTokenUsage: vi.fn(() => 100),
      appendCompaction: vi.fn(),
    };
    const tool = createCompactContextTool(() => sm as never, undefined, () => 'model');
    const res = await tool.execute({ summary: '   ' }, { cwd: '/tmp' } as never);
    expect(res.success).toBe(false);
    expect(sm.appendCompaction).not.toHaveBeenCalled();
  });
});

describe('isToolAllowedForAgent compact_context permission parity', () => {
  const buildAgent: AgentDefinition = getAgent('build');

  const optOutAgent: AgentDefinition = {
    ...buildAgent,
    blockedTools: ['compact_context'],
  };

  it('allows compact_context only in model mode and respects explicit opt-out', () => {
    expect(isToolAllowedForAgent(buildAgent, 'compact_context', { compactionMode: 'hybrid' }).allowed).toBe(false);
    expect(isToolAllowedForAgent(buildAgent, 'compact_context', { compactionMode: 'deterministic' }).allowed).toBe(false);
    expect(isToolAllowedForAgent(buildAgent, 'compact_context').allowed).toBe(false);
    expect(isToolAllowedForAgent(buildAgent, 'compact_context', { compactionMode: 'model' }).allowed).toBe(true);
    expect(isToolAllowedForAgent(optOutAgent, 'compact_context', { compactionMode: 'model' }).allowed).toBe(false);
  });
});

describe('buildHarnessPromptContext self-compaction prompt', () => {
  it('injects <self_compaction> only when compactionMode === model', () => {
    const base = { sessionId: 'sess-1', cwd: '/repo', allTools: [] as Array<{ id: string; description: string }> };
    const det = buildHarnessPromptContext({ ...base, compactionMode: 'deterministic', contextUsagePct: 70 }).supplementaryBlocks.join('\n');
    const hyb = buildHarnessPromptContext({ ...base, compactionMode: 'hybrid', contextUsagePct: 70 }).supplementaryBlocks.join('\n');
    const modLow = buildHarnessPromptContext({ ...base, compactionMode: 'model', contextUsagePct: 30 }).supplementaryBlocks.join('\n');
    const modHigh = buildHarnessPromptContext({ ...base, compactionMode: 'model', contextUsagePct: 68 }).supplementaryBlocks.join('\n');

    expect(det).not.toContain('<self_compaction>');
    expect(hyb).not.toContain('<self_compaction>');
    expect(modLow).toContain('<self_compaction>');
    expect(modLow).not.toContain('Current context usage is ~');
    expect(modHigh).toContain('<self_compaction>');
    expect(modHigh).toContain('Current context usage is ~68%');
  });
});
