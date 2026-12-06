/**
 * bash.wall.test — locks the GitHub public-push containment wall in the bash tool.
 *
 * Agents must never reach GitHub directly; the sanitized publish pipeline (main
 * process, human-supplied transient token) is the only path. Covers all vectors:
 *   - git push / gh / remote-wiring (string + resolve-aware)
 *   - raw HTTP to the GitHub API
 *   - GitHub credential scrub from the child env, by value-shape (any var name)
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bashTool } from './bash';
import type { ToolContext } from '../types';

const ctxFor = (cwd: string): ToolContext => ({
  sessionId: 'test' as unknown as ToolContext['sessionId'],
  messageId: 'm',
  agentId: 'build' as unknown as ToolContext['agentId'],
  abort: new AbortController().signal,
  cwd,
});

const run = async (command: string, cwd = '/tmp') => {
  const r = await bashTool.execute({ command }, ctxFor(cwd));
  return r.output ?? '';
};
const isBlocked = async (command: string, cwd = '/tmp') => /blocked/i.test(await run(command, cwd));

describe('bash wall — git/gh push vectors', () => {
  it('blocks git push to a github remote (string match)', async () => {
    expect(await isBlocked('git push github main')).toBe(true);
    expect(await isBlocked('git push https://github.com/o/r.git main')).toBe(true);
  });
  it('blocks the gh CLI', async () => {
    expect(await isBlocked('gh release create v1')).toBe(true);
    expect(await isBlocked('/usr/bin/gh repo create')).toBe(true);
  });
  it('blocks wiring a pushable github remote', async () => {
    expect(await isBlocked('git remote add gh https://x@github.com/o/r.git')).toBe(true);
  });
  it('does NOT over-block benign commands', async () => {
    expect(await isBlocked('echo highlights for the weigh-in')).toBe(false);
  });
});

describe('bash wall — raw GitHub API (#2)', () => {
  it('blocks curl/raw HTTP to the GitHub API', async () => {
    expect(await isBlocked('curl -H "Authorization: token x" https://api.github.com/repos/o/r/releases')).toBe(true);
    expect(await isBlocked('curl -X POST https://uploads.github.com/...')).toBe(true);
    expect(await isBlocked('node -e "fetch(\'https://api.github.com/x\')"')).toBe(true);
  });
});

describe('bash wall — resolve-aware push (#3)', () => {
  const tmps: string[] = [];
  afterEach(() => { for (const d of tmps.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

  it('blocks `git push origin` when origin actually resolves to github.com', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibe-wall-'));
    tmps.push(dir);
    execFileSync('git', ['-C', dir, 'init', '-q']);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
    expect(await isBlocked('git push origin main', dir)).toBe(true);
  });
});

describe('bash wall — credential env scrub by value-shape (#1)', () => {
  afterEach(() => { delete process.env.VIBE_WALL_TEST_TOKEN; });

  it('scrubs a token-shaped value even under a non-standard var name', async () => {
    process.env.VIBE_WALL_TEST_TOKEN = 'ghp_' + 'a'.repeat(36);
    const out = await run('echo TK=$VIBE_WALL_TEST_TOKEN');
    expect(out).toContain('TK=');
    expect(out).not.toContain('ghp_aaaa');
  });
});
