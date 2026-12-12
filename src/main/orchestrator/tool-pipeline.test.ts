import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeSingleToolCall, isPlanModeAllowedTool, parseToolArguments } from './tool-pipeline';
import { ToolRegistry } from './tool-registry';
import { AGENT_DEFINITIONS } from './agents';
import { UndoManager } from './undo-manager';
import type { ToolContext } from './types';
import type { AuthorizeResult } from './permissions';

describe('tool-pipeline', () => {
  let tmpDir: string;
  let registry: ToolRegistry;

  const makeCtx = (cwd: string): ToolContext => ({
    sessionId: 'sess-1',
    messageId: 'msg-1',
    agentId: 'build',
    cwd,
    abort: new AbortController().signal,
  });

  const allowAuth = () => {
    const release = vi.fn();
    const authorize = vi.fn<typeof import('./permissions').authorizeToolCall>(
      async (): Promise<AuthorizeResult> => ({
        allowed: true,
        outcome: 'allowed',
        release,
      }),
    );
    return { authorize, release };
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pipeline-test-'));
    registry = new ToolRegistry();
    registry.register({
      id: 'read_file',
      description: 'Read a file',
      parameters: [{ name: 'path', type: 'string', description: 'File path', required: true }],
      execute: async (args) => ({ success: true, output: `read:${String(args.path)}` }),
    });
    registry.register({
      id: 'write_file',
      description: 'Write a file',
      parameters: [
        { name: 'path', type: 'string', description: 'File path', required: true },
        { name: 'content', type: 'string', description: 'File content', required: true },
      ],
      execute: async (args, ctx) => {
        const target = path.resolve(ctx.cwd, String(args.path));
        fs.writeFileSync(target, String(args.content), 'utf-8');
        return { success: true, output: `wrote:${target}` };
      },
    });
    registry.register({
      id: 'bash',
      description: 'Run bash command',
      parameters: [{ name: 'command', type: 'string', description: 'Command', required: true }],
      execute: async (args) => ({ success: true, output: `ran:${String(args.command)}` }),
    });
    registry.register({
      id: 'git_status',
      description: 'Show git status',
      parameters: [{ name: 'cwd', type: 'string', description: 'Working dir', required: false }],
      execute: async () => ({ success: true, output: 'clean working tree' }),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseToolArguments', () => {
    it('parses valid JSON object strings and plain objects', () => {
      expect(parseToolArguments('{"path":"foo.ts"}', 'read_file')).toEqual({
        ok: true,
        args: { path: 'foo.ts' },
      });
      expect(parseToolArguments({ path: 'bar.ts' }, 'read_file')).toEqual({
        ok: true,
        args: { path: 'bar.ts' },
      });
      expect(parseToolArguments('', 'git_status')).toEqual({ ok: true, args: {} });
      expect(parseToolArguments(undefined, 'git_status')).toEqual({ ok: true, args: {} });
    });

    it('rejects malformed JSON strings, JSON arrays, and non-object values', () => {
      const badJson = parseToolArguments('{"path": broken}', 'read_file');
      expect(badJson.ok).toBe(false);
      if (!badJson.ok) expect(badJson.error).toMatch(/Malformed JSON arguments/);

      const arrayJson = parseToolArguments('["a", "b"]', 'read_file');
      expect(arrayJson.ok).toBe(false);

      const primitiveArg = parseToolArguments(42, 'read_file');
      expect(primitiveArg.ok).toBe(false);
    });
  });

  describe('invalid JSON argument handling', () => {
    it('returns structured MalformedArgs error without calling authorize or execute', async () => {
      const { authorize } = allowAuth();
      const executeSpy = vi.spyOn(registry, 'execute');

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-1', function: { name: 'read_file', arguments: '{not-valid-json' } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-1',
        cwd: tmpDir,
        authorize,
      });

      expect(out.denied).toBe(false);
      expect(out.aborted).toBe(false);
      expect(out.result.success).toBe(false);
      expect(out.result.error).toBe('MalformedArgs');
      expect(out.result.output).toMatch(/Malformed JSON arguments/);
      expect(authorize).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    });
  });

  describe('zero-argument validation', () => {
    it('allows zero-arg tools when no parameter is required', async () => {
      const { authorize, release } = allowAuth();

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-2', function: { name: 'git_status', arguments: '{}' } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-2',
        cwd: tmpDir,
        authorize,
      });

      expect(out.denied).toBe(false);
      expect(out.result.success).toBe(true);
      expect(out.result.output).toBe('clean working tree');
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('rejects empty arguments when the tool has at least one required parameter', async () => {
      const { authorize } = allowAuth();
      const executeSpy = vi.spyOn(registry, 'execute');

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-3', function: { name: 'read_file', arguments: {} } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-3',
        cwd: tmpDir,
        authorize,
      });

      expect(out.denied).toBe(false);
      expect(out.result.success).toBe(false);
      expect(out.result.error).toBe('MissingArgs');
      expect(out.result.output).toMatch(/Missing required parameters: path/);
      expect(authorize).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    });
  });

  describe('agent permission enforcement', () => {
    it('blocks read-only agent (plan) from calling bash and write_file', async () => {
      const { authorize } = allowAuth();
      const executeSpy = vi.spyOn(registry, 'execute');
      const planAgent = AGENT_DEFINITIONS.plan;

      const bashOut = await executeSingleToolCall({
        toolCall: { id: 'tc-4', function: { name: 'bash', arguments: { command: 'ls' } } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-4',
        agent: planAgent,
        cwd: tmpDir,
        authorize,
      });
      expect(bashOut.denied).toBe(true);
      expect(bashOut.result.success).toBe(false);
      expect(bashOut.result.error).toBe('AgentToolDenied');
      expect(bashOut.result.output).toMatch(/Permission denied/);

      const writeOut = await executeSingleToolCall({
        toolCall: {
          id: 'tc-5',
          function: { name: 'write_file', arguments: { path: 'a.txt', content: 'hi' } },
        },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-5',
        agent: planAgent,
        cwd: tmpDir,
        authorize,
      });
      expect(writeOut.denied).toBe(true);
      expect(writeOut.result.success).toBe(false);
      expect(writeOut.result.error).toBe('AgentToolDenied');

      expect(authorize).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    });
  });

  describe('authorizeToolCall denial short-circuiting', () => {
    it('short-circuits execution, releases grant, and marks denied when authorization fails', async () => {
      const release = vi.fn();
      const authorize = vi.fn(async (): Promise<AuthorizeResult> => ({
        allowed: false,
        outcome: 'denied',
        message: 'User denied bash execution.',
        release,
      }));
      const executeSpy = vi.spyOn(registry, 'execute');
      const onBeforeExecute = vi.fn();

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-6', function: { name: 'bash', arguments: { command: 'rm -rf foo' } } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-6',
        cwd: tmpDir,
        authorize,
        onBeforeExecute,
      });

      expect(out.denied).toBe(true);
      expect(out.aborted).toBe(false);
      expect(out.result.success).toBe(false);
      expect(out.result.error).toBe('Denied');
      expect(out.result.output).toBe('User denied bash execution.');
      expect(release).toHaveBeenCalledTimes(1);
      expect(onBeforeExecute).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
    });

    it('sets aborted=true when authorization outcome is aborted', async () => {
      const release = vi.fn();
      const authorize = vi.fn(async (): Promise<AuthorizeResult> => ({
        allowed: false,
        outcome: 'aborted',
        message: 'Stopped by user.',
        release,
      }));

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-7', function: { name: 'bash', arguments: { command: 'echo hi' } } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-7',
        cwd: tmpDir,
        authorize,
      });

      expect(out.denied).toBe(true);
      expect(out.aborted).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  describe('undoManager snapshotting', () => {
    it('invokes undoManager.captureBeforeToolExecution before write_file modifies the file', async () => {
      const { authorize } = allowAuth();
      const targetFile = path.join(tmpDir, 'notes.txt');
      fs.writeFileSync(targetFile, 'original-content', 'utf-8');

      const undoManager = new UndoManager();
      undoManager.startTurn('turn-1', null);
      const captureSpy = vi.spyOn(undoManager, 'captureBeforeToolExecution');

      const out = await executeSingleToolCall({
        toolCall: {
          id: 'tc-8',
          function: {
            name: 'write_file',
            arguments: { path: 'notes.txt', content: 'updated-content' },
          },
        },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-8',
        cwd: tmpDir,
        undoManager,
        authorize,
      });

      expect(out.denied).toBe(false);
      expect(out.result.success).toBe(true);
      expect(captureSpy).toHaveBeenCalledWith(
        'write_file',
        { path: 'notes.txt', content: 'updated-content' },
        tmpDir,
      );
      expect(fs.readFileSync(targetFile, 'utf-8')).toBe('updated-content');

      // Verify the snapshot actually captured the pre-write content before execution.
      undoManager.finalizeTurn();
      const reverted = undoManager.revertFiles('turn-1');
      expect(reverted).toContain(targetFile);
      expect(fs.readFileSync(targetFile, 'utf-8')).toBe('original-content');
    });

    it('does not invoke undoManager for non-mutating tools like read_file', async () => {
      const { authorize } = allowAuth();
      const captureBeforeToolExecution = vi.fn();

      await executeSingleToolCall({
        toolCall: {
          id: 'tc-9',
          function: { name: 'read_file', arguments: { path: 'notes.txt' } },
        },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-9',
        cwd: tmpDir,
        undoManager: { captureBeforeToolExecution },
        authorize,
      });

      expect(captureBeforeToolExecution).not.toHaveBeenCalled();
    });
  });

  describe('ToolRegistry.execute routing', () => {
    it('routes successful execution through ToolRegistry.execute with normalized tool name and timing', async () => {
      const { authorize, release } = allowAuth();
      const executeSpy = vi.spyOn(registry, 'execute');
      const onBeforeExecute = vi.fn();
      const ctx = makeCtx(tmpDir);

      const out = await executeSingleToolCall({
        toolCall: {
          id: 'tc-10',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/index.ts' }) },
        },
        toolRegistry: registry,
        toolCtx: ctx,
        requestId: 'req-10',
        agent: AGENT_DEFINITIONS.build,
        cwd: tmpDir,
        approvalMode: 'autoApproveAll',
        authorize,
        onBeforeExecute,
      });

      expect(out.normalizedId).toBe('read_file');
      expect(out.parsedArgs).toEqual({ path: 'src/index.ts' });
      expect(out.denied).toBe(false);
      expect(out.aborted).toBe(false);
      expect(out.durationMs).toBeGreaterThanOrEqual(0);
      expect(out.result.success).toBe(true);
      expect(out.result.output).toBe('read:src/index.ts');
      expect(onBeforeExecute).toHaveBeenCalledWith('read_file', { path: 'src/index.ts' });
      expect(executeSpy).toHaveBeenCalledWith(
        'read_file',
        { path: 'src/index.ts' },
        expect.objectContaining({ ...ctx, approvalMode: 'autoApproveAll', approvalFollowsToggle: false }),
      );
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('returns ToolNotFound when tool is not registered', async () => {
      const { authorize } = allowAuth();

      const out = await executeSingleToolCall({
        toolCall: { id: 'tc-11', function: { name: 'nonexistent_tool', arguments: {} } },
        toolRegistry: registry,
        toolCtx: makeCtx(tmpDir),
        requestId: 'req-11',
        cwd: tmpDir,
        authorize,
      });

      expect(out.denied).toBe(false);
      expect(out.result.success).toBe(false);
      expect(out.result.error).toBe('ToolNotFound');
      expect(authorize).not.toHaveBeenCalled();
    });

    it('allows task_complete and update_task_list in Plan Mode while blocking mutating tools', () => {
      expect(isPlanModeAllowedTool('task_complete')).toBe(true);
      expect(isPlanModeAllowedTool('update_task_list')).toBe(true);
      expect(isPlanModeAllowedTool('read_file')).toBe(true);
      expect(isPlanModeAllowedTool('bash')).toBe(false);
      expect(isPlanModeAllowedTool('write_file')).toBe(false);
      expect(isPlanModeAllowedTool('edit_file')).toBe(false);
    });
  });
});
