import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { AnthropicProvider } from './providers/anthropic';
import { GoogleProvider } from './providers/google';
import { SessionManager } from './session-manager';
import { extractScopedDiff, runAuditRemediationLoop } from './auto-auditor';
import { CheckpointManager } from './checkpoint-manager';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Phase 3 regression suite (D-08, D-09, D-10, D-26, D-28, D-29, D-30)', () => {
  it('D-08 & D-30: Anthropic concatenates multiple system messages and disables thinking when structured format forces tool_choice', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const encoder = new TextEncoder();
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"claude-sonnet-4-5","usage":{"input_tokens":10}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse));
              controller.close();
            },
          }),
        };
      }),
    );

    const provider = new AnthropicProvider();
    provider.configure({ id: 'anthropic', enabled: true, apiKey: 'sk-ant-test' });

    const chunks = [];
    for await (const chunk of provider.stream({
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'Base system instructions' },
        { role: 'system', content: 'Memory context block' },
        { role: 'user', content: 'Hello' },
      ],
      format: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      enableThinking: true,
      enablePromptCaching: false,
    })) {
      chunks.push(chunk);
    }

    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.system).toBe('Base system instructions\n\nMemory context block');
    expect(capturedBody!.tool_choice).toEqual({ type: 'tool', name: '__vibe_structured_output' });
    expect(capturedBody!.thinking).toBeUndefined();
    expect(chunks.some((c) => c.type === 'done')).toBe(true);
  });

  it('D-10: GoogleProvider merges consecutive tool result turns into a single user content entry', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const encoder = new TextEncoder();
    const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}]}\n\n';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return {
          ok: true,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse));
              controller.close();
            },
          }),
        };
      }),
    );

    const provider = new GoogleProvider();
    provider.configure({
      id: 'google',
      enabled: true,
      google: { useAntigravity: false, geminiApiKey: 'test-key', accounts: [], endpointStyle: 'antigravity' },
    });

    for await (const _chunk of provider.stream({
      model: 'gemini-2.5-flash',
      messages: [
        { role: 'user', content: 'Inspect files' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } },
            { id: 'c2', name: 'read_file', arguments: { path: 'b.ts' } },
          ],
        },
        { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'content A' },
        { role: 'tool', toolCallId: 'c2', toolName: 'read_file', content: 'content B' },
      ],
    })) {
      // consume
    }

    const contents = ((capturedBody as unknown) as { contents?: Array<{ role: string; parts: unknown[] }> } | null)?.contents ?? [];
    // Expected: [user, model, user(with BOTH functionResponses)]
    expect(contents).toHaveLength(3);
    expect(contents[2].role).toBe('user');
    expect(contents[2].parts).toHaveLength(2);
  });

  it('D-09 & D-26: SessionManager resolves toolName from assistant.toolCalls, aligns compaction cut boundary, and remaps firstKeptEntryId on fork', () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ id: 'u1', role: 'user', content: 'Turn 1', timestamp: 1 });
    sm.appendMessage({
      id: 'a1',
      role: 'assistant',
      content: 'Calling tool',
      toolCalls: [{ id: 'call_1', function: { name: 'read_file', arguments: { path: 'foo.ts' } } }],
      timestamp: 2,
    });
    sm.appendToolResult('call_1', 'file contents');
    sm.appendMessage({ id: 'u2', role: 'user', content: 'Turn 2', timestamp: 3 });
    sm.appendMessage({ id: 'a2', role: 'assistant', content: 'Reply 2', timestamp: 4 });
    sm.appendMessage({ id: 'u3', role: 'user', content: 'Turn 3', timestamp: 5 });

    // D-09: toolName resolved from assistant.toolCalls
    const ctx = sm.buildSessionContext();
    const toolMsg = ctx.messages.find((m) => m.role === 'tool');
    expect(toolMsg?.toolName).toBe('read_file');

    // D-26: compaction candidate cut must never split assistant.toolCalls from its tool_result
    const candidates = sm.getCompactionCandidates();
    const lastCand = candidates[candidates.length - 1];
    if (lastCand && lastCand.type === 'message' && lastCand.message.role === 'assistant') {
      expect(lastCand.message.toolCalls?.length ?? 0).toBe(0);
    }

    // D-26: forkSession remaps compaction.firstKeptEntryId so kept messages survive fork
    const branch = sm.getBranch();
    const keptEntry = branch.find((e) => e.type === 'message' && e.message.content === 'Turn 2')!;
    sm.appendCompaction('Summary of turn 1', keptEntry.id, 100);
    sm.forkSession();
    const forkedCtx = sm.buildSessionContext();
    expect(forkedCtx.messages.some((m) => m.content.includes('Summary of turn 1'))).toBe(true);
    expect(forkedCtx.messages.some((m) => m.content === 'Turn 2')).toBe(true);
  });

  it('D-28 & D-29: extractScopedDiff captures untracked files, overridden degrades on verify fail, and CheckpointManager restores cleanly without clobbering index', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-p3-repo-'));
    try {
      execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@vibe.local'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Vibe Test'], { cwd: tmpRepo, stdio: 'ignore' });
      fs.writeFileSync(path.join(tmpRepo, 'base.txt'), 'initial\n');
      execFileSync('git', ['add', 'base.txt'], { cwd: tmpRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });

      const cpMgr = new CheckpointManager(path.join(tmpRepo, '.cp-store'));
      const cp = await cpMgr.createCheckpoint(tmpRepo, 'before-agent');

      // Create an untracked file and modify tracked file
      fs.writeFileSync(path.join(tmpRepo, 'new-file.ts'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(tmpRepo, 'base.txt'), 'modified\n');

      // D-28: extractScopedDiff must include untracked new-file.ts
      const extracted = await extractScopedDiff(tmpRepo, cp.treeHash);
      expect(extracted.diff).toContain('new-file.ts');
      expect(extracted.diff).toContain('export const x = 1;');

      // D-29: restoreCheckpoint removes post-checkpoint untracked file & restores base.txt
      const restored = await cpMgr.restoreCheckpoint(tmpRepo, cp.id);
      expect(restored.success).toBe(true);
      expect(fs.existsSync(path.join(tmpRepo, 'new-file.ts'))).toBe(false);
      expect(fs.readFileSync(path.join(tmpRepo, 'base.txt'), 'utf-8')).toBe('initial\n');

      // D-28: overridden findings must degrade to unresolved when verifyGate fails
      const auditReport = await runAuditRemediationLoop({
        cwd: tmpRepo,
        authorProvider: 'anthropic',
        authorModel: 'claude-sonnet-4-5',
        candidateModels: [{ provider: 'google', model: 'gemini-2.5-pro' }],
        config: { enabled: true, minSeverity: 'high', maxRounds: 2, autoRemediate: true, verifyGateEnabled: true },
        getDiff: async () => ({
          diff: 'diff --git a/a.ts b/a.ts\n+const x = 1;',
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
        }),
        verifyGate: async () => ({
          passed: false,
          command: 'npm test',
          exitCode: 1,
          summary: '1 test failed',
          durationMs: 10,
        }),
        callAuditor: async () => ({
          text: JSON.stringify({
            findings: [
              {
                id: 'F-1',
                severity: 'high',
                category: 'bug',
                file: 'a.ts',
                title: 'Potential bug',
                description: 'Desc',
                confidence: 0.9,
              },
            ],
          }),
          costUsd: 0.001,
        }),
        runAuthorTurn: async () => '[OVERRIDE F-1] Intentional behavior',
      });
      expect(auditReport.status).toBe('unresolved');
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
