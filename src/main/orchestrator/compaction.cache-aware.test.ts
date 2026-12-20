import { describe, it, expect, vi } from 'vitest';
import {
  ContextCompactor,
  capToolOutput,
  groupMessagesByApiRound,
  stripMediaForCompaction,
  extractVerbatimUserRequests,
  microcompactCacheAware,
} from './compaction';
import { SessionManager } from './session-manager';
import type { ProviderMessage, ProviderStreamChunk } from './providers/types';

describe('groupMessagesByApiRound', () => {
  it('returns empty array for empty input', () => {
    expect(groupMessagesByApiRound([])).toEqual([]);
  });

  it('keeps plain system, user, and non-tool assistant messages in single-item rounds', () => {
    const msgs: ProviderMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'assistant', content: 'empty tools', toolCalls: [] },
    ];
    const rounds = groupMessagesByApiRound(msgs);
    expect(rounds).toHaveLength(4);
    expect(rounds.map((r) => r.length)).toEqual([1, 1, 1, 1]);
    expect(rounds.flat()).toEqual(msgs);
  });

  it('groups assistant toolCalls atomically with all immediately following tool messages', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'inspect files' },
      {
        role: 'assistant',
        content: 'reading two files',
        toolCalls: [
          { id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } },
          { id: 'tc2', name: 'read_file', arguments: { path: 'b.ts' } },
        ],
      },
      { role: 'tool', content: 'contents of a', toolCallId: 'tc1', toolName: 'read_file' },
      { role: 'tool', content: 'contents of b', toolCallId: 'tc2', toolName: 'read_file' },
      { role: 'assistant', content: 'done reading' },
    ];

    const rounds = groupMessagesByApiRound(msgs);
    expect(rounds).toHaveLength(3);
    expect(rounds[0]).toEqual([msgs[0]]);
    expect(rounds[1]).toEqual([msgs[1], msgs[2], msgs[3]]);
    expect(rounds[2]).toEqual([msgs[4]]);
    expect(rounds.flat()).toEqual(msgs);
  });

  it('keeps orphaned tool messages as standalone rounds without crashing', () => {
    const msgs: ProviderMessage[] = [
      { role: 'tool', content: 'orphan', toolCallId: 'tc0', toolName: 'bash' },
      { role: 'user', content: 'next' },
    ];
    const rounds = groupMessagesByApiRound(msgs);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toEqual([msgs[0]]);
    expect(rounds[1]).toEqual([msgs[1]]);
  });
});

describe('stripMediaForCompaction', () => {
  it('replaces image, document, and media parts with compact text placeholders without mutating input', () => {
    const original: ProviderMessage[] = [
      { role: 'user', content: 'plain text only' },
      {
        role: 'user',
        content: 'see attachments',
        contentParts: [
          { type: 'text', text: 'see attachments' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA'.repeat(1000) } },
          { type: 'document', name: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'BBBB'.repeat(1000) } },
          { type: 'media', name: 'demo.mp4', source: { type: 'file_uri', media_type: 'video/mp4', data: 'file://demo.mp4' } },
        ],
      },
    ];

    const stripped = stripMediaForCompaction(original);

    expect(stripped[0]).toBe(original[0]);
    expect(stripped[1]).not.toBe(original[1]);
    expect(stripped[1].contentParts).toEqual([
      { type: 'text', text: 'see attachments' },
      { type: 'text', text: '[image omitted]' },
      { type: 'text', text: '[document: spec.pdf omitted]' },
      { type: 'text', text: '[media: demo.mp4 omitted]' },
    ]);

    // Original input remains unmutated
    expect(original[1].contentParts?.[1].type).toBe('image');
    expect(original[1].contentParts?.[2].type).toBe('document');
    expect(original[1].contentParts?.[3].type).toBe('media');
  });
});

describe('extractVerbatimUserRequests', () => {
  it('extracts non-empty user prompts as bullets and excludes tool/assistant/system messages', () => {
    const msgs: ProviderMessage[] = [
      { role: 'system', content: 'You are a coding assistant.' },
      { role: 'user', content: 'Implement cache-aware compaction.' },
      { role: 'assistant', content: 'Sure, let me read compaction.ts.' },
      { role: 'tool', content: 'file contents...', toolCallId: 'tc1', toolName: 'read_file' },
      { role: 'user', content: '   ' },
      { role: 'user', content: 'Do not break surrogate handling.' },
    ];

    expect(extractVerbatimUserRequests(msgs)).toBe(
      '- Implement cache-aware compaction.\n- Do not break surrogate handling.',
    );
  });

  it('falls back to text contentParts when user content is empty', () => {
    const msgs: ProviderMessage[] = [
      {
        role: 'user',
        content: '',
        contentParts: [
          { type: 'text', text: 'Fix this layout bug' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
        ],
      },
    ];

    expect(extractVerbatimUserRequests(msgs)).toBe('- Fix this layout bug');
  });

  it('truncates gracefully to maxChars without leaving lone surrogates', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'Build feature 📦📦📦📦📦📦📦📦📦📦' },
    ];
    const result = extractVerbatimUserRequests(msgs, 20);
    expect(result.length).toBeLessThanOrEqual(20);
    expect(result.endsWith('...')).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result)).toBe(false);
  });

  it('returns empty string when there are no non-empty user messages', () => {
    const msgs: ProviderMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'tool', content: 'tool out', toolCallId: 't1', toolName: 'bash' },
    ];
    expect(extractVerbatimUserRequests(msgs)).toBe('');
  });

  it('excludes synthetic harness nudges from extracted user requests', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'Review this project end-to-end and present a plan BEFORE making ANY changes.' },
      { role: 'user', content: 'STOP REPEATING: You just ran `bash` with repeated arguments 3 times without making progress.' },
      { role: 'user', content: 'COURSE CORRECTION: You have repeated the exact same status message for 6 turns in a row.' },
      { role: 'user', content: 'STOP: You have called `read_file` with repeated arguments 3 times.' },
      { role: 'user', content: 'Your previous response was cut off while making tool calls (bash).' },
      { role: 'user', content: '[Ralph-Loop 2/5] Continue with the next step. When ALL tasks are fully complete, output <promise>DONE</promise>.' },
      { role: 'user', content: '[Ralph-Loop 3/∞] If there are remaining steps, continue with the next one. If the task is already complete, reply with <promise>DONE</promise> to finish.' },
      { role: 'user', content: '[Ralph-Loop 1/500] Your last response was empty. Please reply with your next tool call or final answer.' },
      { role: 'user', content: '[Observation from bash] exit 0' },
      { role: 'user', content: 'If there are remaining steps, continue the migration for the auth module.' },
      { role: 'user', content: 'Also check the Go CLI error handling.' },
    ];

    expect(extractVerbatimUserRequests(msgs)).toBe(
      '- Review this project end-to-end and present a plan BEFORE making ANY changes.\n- If there are remaining steps, continue the migration for the auth module.\n- Also check the Go CLI error handling.',
    );
  });
});

describe('microcompactCacheAware', () => {
  function makeToolRound(id: string, outputLen: number): ProviderMessage[] {
    return [
      {
        role: 'assistant',
        content: `calling tool ${id}`,
        toolCalls: [{ id, name: 'read_file', arguments: { path: `${id}.ts` } }],
      },
      {
        role: 'tool',
        content: 'x'.repeat(outputLen),
        toolCallId: id,
        toolName: 'read_file',
      },
    ];
  }

  it('defers mutations when currentTokens < tokenBudget * cacheBreakRatio (default 0.70)', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'start' },
      ...makeToolRound('r1', 2000),
      ...makeToolRound('r2', 2000),
      ...makeToolRound('r3', 2000),
      ...makeToolRound('r4', 2000),
      ...makeToolRound('r5', 2000),
    ];

    const res = microcompactCacheAware(msgs, {
      tokenBudget: 10000,
      currentTokens: 6999,
    });

    expect(res.deferredForCache).toBe(true);
    expect(res.clearedCount).toBe(0);
    expect(res.messages).toBe(msgs);
  });

  it('clears bulky (>800 chars) old tool outputs outside keepRecentRounds while preserving atomic rounds', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'start' },       // round 0
      ...makeToolRound('r1', 1500),             // round 1 (old, bulky -> cleared)
      ...makeToolRound('r2', 500),              // round 2 (old, small -> kept)
      ...makeToolRound('r3', 1200),             // round 3 (recent)
      ...makeToolRound('r4', 1200),             // round 4 (recent)
      ...makeToolRound('r5', 1200),             // round 5 (recent)
      ...makeToolRound('r6', 1200),             // round 6 (recent)
    ];

    const res = microcompactCacheAware(msgs, {
      tokenBudget: 10000,
      currentTokens: 7500,
      keepRecentRounds: 4,
    });

    expect(res.deferredForCache).toBe(false);
    expect(res.clearedCount).toBe(1);

    // Atomic round structure is preserved
    const rounds = groupMessagesByApiRound(res.messages);
    expect(rounds).toHaveLength(7);

    // Round 1 tool output was cleared while preserving toolCallId & toolName
    const r1Tool = rounds[1][1];
    expect(r1Tool.role).toBe('tool');
    expect(r1Tool.toolCallId).toBe('r1');
    expect(r1Tool.toolName).toBe('read_file');
    expect(r1Tool.content).toBe('[cleared tool output: 1500 chars]');

    // Round 2 small tool output (<= 800) untouched
    expect(rounds[2][1].content).toBe('x'.repeat(500));

    // Recent 4 rounds (r3..r6) untouched
    for (let i = 3; i <= 6; i++) {
      expect(rounds[i][1].content).toBe('x'.repeat(1200));
    }
  });
});

describe('ContextCompactor integration', () => {
  it('defers Layer 1 when below cacheBreakRatio on cloud/Anthropic model', async () => {
    const maskObservations = vi.fn((msgs) => msgs);
    const sessionManager = {
      shouldCompact: vi.fn(() => true),
      buildSessionContext: vi.fn(() => ({
        messages: [
          { role: 'user', content: 'short prompt' },
          { role: 'assistant', content: 'short reply' },
        ],
      })),
      maskObservations,
      getCompactionCandidates: vi.fn(() => []),
      getBranch: vi.fn(() => []),
      getTokenUsage: vi.fn(() => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 })),
      appendCompaction: vi.fn(),
    };
    const modelManager = {
      getAssignment: vi.fn(() => ({ provider: 'anthropic', modelName: 'claude-sonnet-4-20250514' })),
      getModel: vi.fn(() => ({ provider: 'anthropic', contextLength: 200000 })),
    };
    const providerRegistry = {
      getProvider: vi.fn(),
    };

    const compactor = new ContextCompactor({
      sessionManager: sessionManager as never,
      modelManager: modelManager as never,
      providerRegistry: providerRegistry as never,
      emit: vi.fn(),
    });

    const result = await compactor.maybeCompact('req-1', 200000, new AbortController().signal, 'build');
    expect(result).toEqual({ compacted: false, layer: null });
    expect(maskObservations).not.toHaveBeenCalled();
  });

  it('injects ## User Requests (Verbatim) and strips media in Layer 2 prompt', async () => {
    let capturedMessages: ProviderMessage[] = [];
    const mockProvider = {
      isConfigured: () => true,
      async *stream(req: { messages: ProviderMessage[] }): AsyncGenerator<ProviderStreamChunk> {
        capturedMessages = req.messages;
        yield { type: 'text', text: 'Concise summary preserving requirements.' };
      },
    };

    const candidates = [
      {
        id: 'e1',
        type: 'message',
        message: {
          id: 'm1',
          role: 'user',
          content: 'Never break the public API.',
          contentParts: [
            { type: 'text', text: 'Never break the public API.' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SUPER_LARGE_BASE64_PAYLOAD' } },
          ],
        },
      },
      {
        id: 'e2',
        type: 'message',
        message: {
          id: 'm2',
          role: 'assistant',
          content: 'Understood, inspecting now.',
        },
      },
    ];

    const sessionManager = {
      shouldCompact: vi.fn(() => true),
      buildSessionContext: vi.fn(() => ({ messages: [] })),
      maskObservations: vi.fn((msgs) => msgs),
      getCompactionCandidates: vi.fn(() => candidates),
      getBranch: vi.fn(() => [...candidates, { id: 'e3', type: 'message', message: { id: 'm3', role: 'user', content: 'kept' } }]),
      getTokenUsage: vi.fn(() => ({ promptTokens: 100, completionTokens: 50, totalTokens: 150 })),
      appendCompaction: vi.fn(),
    };
    const modelManager = {
      getAssignment: vi.fn(() => ({ provider: 'anthropic', modelName: 'claude-sonnet-4-20250514' })),
      getModel: vi.fn(() => ({ provider: 'anthropic', contextLength: 100000 })),
    };
    const providerRegistry = {
      getProvider: vi.fn(() => mockProvider),
    };

    const compactor = new ContextCompactor({
      sessionManager: sessionManager as never,
      modelManager: modelManager as never,
      providerRegistry: providerRegistry as never,
      emit: vi.fn(),
    });

    const result = await compactor.forceCompact('req-2', 100000, new AbortController().signal, 'build');
    expect(result.compacted).toBe(true);
    expect(result.layer).toBe(2);

    const userPrompt = capturedMessages.find((m) => m.role === 'user')?.content ?? '';
    expect(userPrompt).toContain('## User Requests (Verbatim)');
    expect(userPrompt).toContain('- Never break the public API.');
    expect(userPrompt).toContain('[image omitted]');
    expect(userPrompt).not.toContain('SUPER_LARGE_BASE64_PAYLOAD');
  });

  it('escalates to Layer 2 at >= 85% raw context even when Layer 1 masking reduces outbound tokens below threshold', async () => {
    const streamSpy = vi.fn(async function* (): AsyncGenerator<ProviderStreamChunk> {
      yield { type: 'text', text: 'Compacted summary of heavy tool outputs.' };
    });
    const mockProvider = { isConfigured: () => true, stream: streamSpy };

    // Build a real in-memory session filled to ~100% of a 10,000-token window with read_file outputs
    const sm = SessionManager.inMemory();
    for (let i = 0; i < 6; i++) {
      const tcId = `tc-${i}`;
      sm.appendMessage({ id: `u-${i}`, role: 'user', content: `Inspect file ${i}`, timestamp: i * 10 });
      sm.appendMessage({
        id: `a-${i}`,
        role: 'assistant',
        content: `Reading file ${i}`,
        toolCalls: [{ id: tcId, function: { name: 'read_file', arguments: { path: `f${i}.ts` } } }],
        timestamp: i * 10 + 1,
      });
      sm.appendToolCall({ id: tcId, toolId: 'read_file', input: { path: `f${i}.ts` }, state: 'completed', startedAt: i * 10 + 1 });
      sm.appendToolResult(tcId, `[read_file] f${i}.ts\n` + 'a'.repeat(5000));
    }

    const usageBefore = sm.getTokenUsage();
    expect(usageBefore).toBeGreaterThan(10_000); // > 100% of 10k context

    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'anthropic', modelName: 'claude-sonnet-4-20250514' })),
        getModel: vi.fn(() => ({ provider: 'anthropic', contextLength: 10_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => mockProvider),
        getSettings: vi.fn(() => ({ compactionMode: 'hybrid' })),
      } as never,
      emit: vi.fn(),
    });

    const res = await compactor.maybeCompact('req-100pct', 10_000, new AbortController().signal, 'build');
    expect(res.compacted).toBe(true);
    expect(res.layer).toBe(2);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    // SessionManager token usage must actually drop after Layer 2 compaction
    expect(sm.getTokenUsage()).toBeLessThan(usageBefore);
  });

  it('supports rolling compactions across kept pre-compaction entries and carries forward prior summary', async () => {
    const capturedPrompts: string[] = [];
    const mockProvider = {
      isConfigured: () => true,
      async *stream(req: { messages: ProviderMessage[] }): AsyncGenerator<ProviderStreamChunk> {
        capturedPrompts.push(req.messages.find((m) => m.role === 'user')?.content ?? '');
        yield { type: 'text', text: `Rolling summary #${capturedPrompts.length}` };
      },
    };

    const sm = SessionManager.inMemory();
    for (let i = 0; i < 10; i++) {
      sm.appendMessage({
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'detail '.repeat(500),
        timestamp: i,
      });
    }

    const compactor = new ContextCompactor({
      sessionManager: sm,
      modelManager: {
        getAssignment: vi.fn(() => ({ provider: 'anthropic', modelName: 'claude-sonnet-4-20250514' })),
        getModel: vi.fn(() => ({ provider: 'anthropic', contextLength: 10_000 })),
      } as never,
      providerRegistry: {
        getProvider: vi.fn(() => mockProvider),
        getSettings: vi.fn(() => ({ compactionMode: 'hybrid' })),
      } as never,
      emit: vi.fn(),
    });

    // Compaction #1
    const first = await compactor.maybeCompact('req-roll-1', 10_000, new AbortController().signal, 'build');
    expect(first.compacted).toBe(true);
    expect(first.layer).toBe(2);
    const usageAfterFirst = sm.getTokenUsage();

    // Add just 1 large turn after Compaction #1 (previously stranded the kept 60% and returned [] candidates!)
    sm.appendMessage({
      id: 'm-10',
      role: 'user',
      content: 'Follow-up turn: ' + 'payload '.repeat(1500),
      timestamp: 11,
    });
    const usageBeforeSecond = sm.getTokenUsage();
    expect(usageBeforeSecond).toBeGreaterThan(usageAfterFirst);

    // Compaction #2 MUST find kept candidates from before C1, carry forward summary #1, and shrink usage
    const second = await compactor.maybeCompact('req-roll-2', 10_000, new AbortController().signal, 'build');
    expect(second.compacted).toBe(true);
    expect(second.layer).toBe(2);
    expect(capturedPrompts[1]).toContain('[previous_summary] Rolling summary #1');
    expect(sm.getTokenUsage()).toBeLessThan(usageBeforeSecond);
  });

  it('capToolOutput never zeroes out tool results or inflates short outputs when context is at 100%', () => {
    // 14-char output at 100% context (remainingTokens = 0) must pass through untouched
    expect(capToolOutput('0 /tmp/r_d.txt', 32_000, 35_000)).toBe('0 /tmp/r_d.txt');
    // 29-char output at 100% context must pass through untouched
    expect(capToolOutput('Task list updated (3 items).', 32_000, 32_000)).toBe('Task list updated (3 items).');
    // Large output at 100% context still keeps at least 2000 readable chars (never 0!)
    const huge = 'line\n'.repeat(3000);
    const capped = capToolOutput(huge, 32_000, 32_000);
    expect(capped.startsWith('line\n')).toBe(true);
    expect(capped).toContain('[OUTPUT CAPPED');
    expect(capped).toContain('showing first 2000 chars');
    expect(capped.length).toBeLessThan(huge.length);
  });
});
