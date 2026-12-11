import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildHarnessToolCallbacks,
  buildHarnessPromptContext,
  PLAN_MODE_PROMPT_BLOCK,
} from './harness-middleware';
import { hooksEngine } from './hooks-engine';
import { UNTRUSTED_WORKSPACE_RULES_BANNER } from './project-rules';
import {
  clearHydratedToolsForSession,
  DEFERRED_TOOL_THRESHOLD,
} from './tools/tool-search';

describe('harness-middleware', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-harness-mw-test-'));
    // Mark tmpDir as a git root so loadProjectRules does not walk above tmpDir
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearHydratedToolsForSession('sess-mw-1');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('buildHarnessToolCallbacks', () => {
    it('passes planMode boolean and invokes PreToolUse and PostToolUse hooks', async () => {
      const runHooksSpy = vi
        .spyOn(hooksEngine, 'runHooks')
        .mockResolvedValue({ allow: true });

      const callbacksDefault = buildHarnessToolCallbacks({
        sessionId: 'sess-1',
        cwd: tmpDir,
      });
      expect(callbacksDefault.planMode).toBe(false);

      const callbacksPlan = buildHarnessToolCallbacks({
        sessionId: 'sess-1',
        cwd: tmpDir,
        planMode: true,
      });
      expect(callbacksPlan.planMode).toBe(true);

      await callbacksPlan.onPreToolUse('edit_file', { path: 'a.ts' });
      expect(runHooksSpy).toHaveBeenCalledWith('PreToolUse', {
        sessionId: 'sess-1',
        cwd: tmpDir,
        toolName: 'edit_file',
        toolArgs: { path: 'a.ts' },
      });

      await callbacksPlan.onPostToolUse(
        'read_file',
        { path: 'a.ts' },
        { success: true, output: 'file contents' },
      );
      expect(runHooksSpy).toHaveBeenCalledWith('PostToolUse', {
        sessionId: 'sess-1',
        cwd: tmpDir,
        toolName: 'read_file',
        toolArgs: { path: 'a.ts' },
        toolOutput: 'file contents',
      });
    });
  });

  describe('buildHarnessPromptContext', () => {
    it('returns partitioned tools, deferred catalog, project rules with advisory banner, and <plan_mode> block when planMode is true', () => {
      fs.writeFileSync(
        path.join(tmpDir, 'AGENTS.md'),
        'Always run tests before finishing.\n',
        'utf-8',
      );
      const rulesDir = path.join(tmpDir, '.vibe', 'rules');
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.writeFileSync(
        path.join(rulesDir, '01-style.md'),
        'Prefer pure functions.\n',
        'utf-8',
      );

      // Build more than DEFERRED_TOOL_THRESHOLD tools so partitioning activates
      const allTools = [
        { id: 'read_file', description: 'Read a file from disk' },
        { id: 'edit_file', description: 'Edit a file on disk' },
        { id: 'bash', description: 'Execute a shell command' },
        { id: 'tool_search', description: 'Search deferred tools' },
      ];
      for (let i = 0; i < DEFERRED_TOOL_THRESHOLD; i++) {
        allTools.push({
          id: `custom_mcp_tool_${i}`,
          description: `Custom MCP tool number ${i}`,
        });
      }

      const normalResult = buildHarnessPromptContext({
        cwd: tmpDir,
        sessionId: 'sess-mw-1',
        allTools,
        planMode: false,
      });

      expect(normalResult.activeTools.map((t) => t.id)).toEqual([
        'read_file',
        'edit_file',
        'bash',
        'tool_search',
      ]);
      expect(normalResult.deferredTools.length).toBe(DEFERRED_TOOL_THRESHOLD);

      const combinedNormal = normalResult.supplementaryBlocks.join('\n\n');
      expect(combinedNormal).toContain(UNTRUSTED_WORKSPACE_RULES_BANNER);
      expect(combinedNormal).toContain('Always run tests before finishing.');
      expect(combinedNormal).toContain('Prefer pure functions.');
      expect(combinedNormal).toContain('## Deferred Tools (Load on Demand)');
      expect(combinedNormal).toContain('custom_mcp_tool_0');

      // In Plan Mode (D-27), mutating/unknown tools must be filtered out of the tool catalog
      const planResult = buildHarnessPromptContext({
        cwd: tmpDir,
        sessionId: 'sess-mw-1',
        allTools,
        planMode: true,
      });
      expect(planResult.activeTools.map((t) => t.id)).toEqual([
        'read_file',
        'tool_search',
      ]);
      const combinedPlan = planResult.supplementaryBlocks.join('\n\n');
      expect(combinedPlan).toContain(PLAN_MODE_PROMPT_BLOCK);
      expect(combinedPlan).toContain('<plan_mode>');
    });

    it('omits <plan_mode> block when planMode is false or omitted', () => {
      const result = buildHarnessPromptContext({
        cwd: tmpDir,
        sessionId: 'sess-mw-1',
        allTools: [{ id: 'read_file', description: 'Read a file' }],
        planMode: false,
      });

      expect(result.activeTools).toHaveLength(1);
      expect(result.deferredTools).toHaveLength(0);
      expect(result.supplementaryBlocks.join('\n')).not.toContain('<plan_mode>');
      expect(result.supplementaryBlocks.join('\n')).toContain('<workspace_context>');
      expect(result.supplementaryBlocks.join('\n')).toContain(`Working Directory: ${tmpDir}`);
    });

    it('injects connected project name, git branch, and top-level layout into <workspace_context>', () => {
      const courierDir = path.join(tmpDir, 'courier');
      fs.mkdirSync(path.join(courierDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(courierDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(courierDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');
      fs.writeFileSync(path.join(courierDir, 'package.json'), '{}', 'utf-8');

      const result = buildHarnessPromptContext({
        cwd: courierDir,
        sessionId: 'sess-ws-ctx',
        allTools: [{ id: 'read_file', description: 'Read a file' }],
      });

      const joined = result.supplementaryBlocks.join('\n');
      expect(joined).toContain('Connected Project: courier');
      expect(joined).toContain(`Working Directory: ${courierDir}`);
      expect(joined).toContain('Git Branch: main');
      expect(joined).toContain('Top-Level Layout: src/, package.json');
    });
  });

  describe('cross-engine parity wiring', () => {
    const orchestratorDir = __dirname;

    it('harness-middleware.ts has zero Electron imports', () => {
      const src = fs.readFileSync(
        path.join(orchestratorDir, 'harness-middleware.ts'),
        'utf-8',
      );
      expect(src).not.toMatch(/from\s+['"]electron['"]/);
      expect(src).not.toMatch(/from\s+['"]electron-log['"]/);
    });

    it.each([
      ['PiAgentLoop', path.join(orchestratorDir, 'pi', 'pi-agent-loop.ts')],
      ['MythosAgentLoop', path.join(orchestratorDir, 'mythos', 'mythos-agent-loop.ts')],
      ['LegacyAgentLoop', path.join(orchestratorDir, 'pi', 'legacy-agent-loop.ts')],
    ])('%s imports and uses harness-middleware helpers', (_name, filePath) => {
      const src = fs.readFileSync(filePath, 'utf-8');
      expect(src).toMatch(/from\s+['"]\.\.\/harness-middleware['"]/);
      expect(src).toContain('buildHarnessToolCallbacks(');
      expect(src).toContain('buildHarnessPromptContext(');
      expect(src).toContain('runSharedPostTurnAudit(');
    });
  });
});
