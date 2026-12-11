import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  isValidGitHubRepo,
  resolveSafeRepoFile,
  preview,
  createGitHubRelease,
} from './publish-engine';

describe('publish-engine hardening (D-52)', () => {
  const tempDirs: string[] = [];
  const originalFetch = globalThis.fetch;

  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('strictly validates githubRepo as owner/name', () => {
    expect(isValidGitHubRepo('loudmumble/vibe')).toBe(true);
    expect(isValidGitHubRepo('org_1.name/repo-2.js')).toBe(true);

    for (const bad of [
      '',
      'justowner',
      'a/b/c',
      'evil.com/owner/repo',
      'owner/repo@evil.com',
      'owner/repo?foo=bar',
      'owner/repo#frag',
      '../secret',
      'owner/..',
      'owner/.',
      'owner/repo with space',
    ]) {
      expect(isValidGitHubRepo(bad)).toBe(false);
    }
  });

  it('rejects tracked symlinks escaping repo root in resolveSafeRepoFile and preview()', async () => {
    const outside = makeTempDir('vibe-pub-outside-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'TOP SECRET DATA');

    const repo = makeTempDir('vibe-pub-repo-');
    execFileSync('git', ['-C', repo, 'init', '-q']);
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    symlinkSync(secretFile, join(repo, 'leaked.txt'));
    execFileSync('git', ['-C', repo, 'add', 'README.md', 'leaked.txt']);

    expect(resolveSafeRepoFile(repo, 'README.md')).not.toBeNull();
    expect(resolveSafeRepoFile(repo, 'leaked.txt')).toBeNull();

    const pv = await preview(repo, {
      githubRepo: 'loudmumble/vibe',
      include: ['README.md', 'leaked.txt'],
      exclude: [],
      forbiddenMarkers: [],
    });
    expect(pv.gatePassed).toBe(false);
    expect(pv.violations).toContainEqual({ file: 'leaked.txt', marker: 'symlink-escape' });
  });

  it('createGitHubRelease checks HTTP res.ok on both lookup and creation', async () => {
    await expect(createGitHubRelease('bad/repo/inject', 'tok', 'v1.0.0')).rejects.toThrow(/Invalid GitHub repository/);

    // 404 lookup followed by 403 creation failure must throw
    let step = 0;
    globalThis.fetch = vi.fn(async () => {
      step++;
      if (step === 1) return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      return new Response('Resource not accessible by integration', { status: 403, statusText: 'Forbidden' });
    }) as unknown as typeof fetch;

    await expect(createGitHubRelease('loudmumble/vibe', 'tok', 'v1.0.0')).rejects.toThrow(/GitHub release creation failed \(403 Forbidden\)/);

    // 500 lookup failure must throw instead of blindly POSTing
    globalThis.fetch = vi.fn(async () => new Response('Boom', { status: 500, statusText: 'Internal Server Error' })) as unknown as typeof fetch;
    await expect(createGitHubRelease('loudmumble/vibe', 'tok', 'v1.0.0')).rejects.toThrow(/GitHub release lookup failed \(500 Internal Server Error\)/);
  });
});
