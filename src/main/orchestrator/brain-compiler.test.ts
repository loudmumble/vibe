import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { BrainCompiler } from './brain-compiler';
import { MemoryStore } from './memory-store';

describe('BrainCompiler (D-56)', () => {
  let cwd: string;
  let memoryStore: MemoryStore;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'vibe-brain-'));
    // Force JSON fallback to keep test fast and self-contained
    mkdirSync(join(cwd, '.vibe', 'memory.db'), { recursive: true });
    memoryStore = new MemoryStore(cwd);
  });

  afterEach(() => {
    memoryStore.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('re-reads modified task JSON files fresh without require() caching', () => {
    const taskDir = join(cwd, '.vibe', 'tasks');
    mkdirSync(taskDir, { recursive: true });
    const taskFile = join(taskDir, 'sess-1.json');

    writeFileSync(taskFile, JSON.stringify({
      sessionId: 'sess-1',
      tasks: [{ id: 't1', content: 'Initial task', status: 'pending' }],
    }), 'utf-8');

    const compiler = new BrainCompiler(cwd, {} as any, memoryStore);
    compiler.compile();
    const outPath = join(cwd, 'brain', 'Tasks', 'sess-1.md');
    expect(readFileSync(outPath, 'utf-8')).toContain('Initial task');

    // Update JSON on disk and recompile — must reflect updated content!
    writeFileSync(taskFile, JSON.stringify({
      sessionId: 'sess-1',
      tasks: [{ id: 't1', content: 'Updated task after edit', status: 'completed' }],
    }), 'utf-8');

    compiler.compile();
    const updated = readFileSync(outPath, 'utf-8');
    expect(updated).toContain('Updated task after edit');
    expect(updated).not.toContain('Initial task');
  });

  it('sanitizes sessionId to prevent path traversal outside brain/Tasks', () => {
    const taskDir = join(cwd, '.vibe', 'tasks');
    mkdirSync(taskDir, { recursive: true });

    writeFileSync(join(taskDir, 'evil.json'), JSON.stringify({
      sessionId: '../../escaped',
      tasks: [{ id: 't2', content: 'Should stay in Tasks dir', status: 'pending' }],
    }), 'utf-8');

    const compiler = new BrainCompiler(cwd, {} as any, memoryStore);
    compiler.compile();

    // Must NOT write escaped.md outside brain/Tasks
    expect(existsSync(join(cwd, 'escaped.md'))).toBe(false);
    expect(existsSync(join(cwd, 'brain', 'escaped.md'))).toBe(false);
    // Must sanitize and keep inside brain/Tasks
    const taskIndex = readFileSync(join(cwd, 'brain', 'Tasks', '000_Task_Index.md'), 'utf-8');
    expect(taskIndex).toContain('Should stay in Tasks dir');
  });
});
