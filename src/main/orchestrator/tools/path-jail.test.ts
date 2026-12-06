import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPathAllowed, realpathOfTarget } from './path-jail';

describe('path-jail', () => {
  let tmpBase: string;
  let projectDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-path-jail-test-'));
    projectDir = path.join(tmpBase, 'project');
    outsideDir = path.join(tmpBase, 'outside');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'allowed.txt'), 'ok');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('allows normal files inside cwd', () => {
    expect(isPathAllowed('allowed.txt', { cwd: projectDir })).toBe(true);
    expect(isPathAllowed(path.join(projectDir, 'sub', 'new.txt'), { cwd: projectDir }, 'write')).toBe(true);
  });

  it('blocks symlinks inside cwd that point outside cwd', () => {
    // Use a target outside os.tmpdir() (e.g. /etc/hosts) so it is not covered by scratchRoots()
    const escapeLink = path.join(projectDir, 'escape-hosts');
    fs.symlinkSync('/etc/hosts', escapeLink);

    expect(isPathAllowed(escapeLink, { cwd: projectDir }, 'read')).toBe(false);
    expect(isPathAllowed('escape-hosts', { cwd: projectDir }, 'read')).toBe(false);
    expect(isPathAllowed('escape-hosts', { cwd: projectDir }, 'write')).toBe(false);
  });

  it('blocks non-existent files created through a symlinked directory pointing outside cwd', () => {
    const dirLink = path.join(projectDir, 'etc-link');
    fs.symlinkSync('/etc', dirLink);

    expect(isPathAllowed(path.join(dirLink, 'new-file.conf'), { cwd: projectDir }, 'write')).toBe(false);
  });

  it('allows symlinks inside cwd that stay within cwd', () => {
    const internalLink = path.join(projectDir, 'internal-link.txt');
    fs.symlinkSync(path.join(projectDir, 'allowed.txt'), internalLink);

    expect(isPathAllowed(internalLink, { cwd: projectDir }, 'read')).toBe(true);
  });

  it('allows paths when pathJailOverride is true', () => {
    expect(isPathAllowed('/etc/hosts', { cwd: projectDir, pathJailOverride: true }, 'read')).toBe(true);
  });

  it('realpathOfTarget resolves nearest existing ancestor for non-existent paths', () => {
    const dirLink = path.join(projectDir, 'link-to-outside');
    fs.symlinkSync(outsideDir, dirLink);

    const target = path.join(dirLink, 'future', 'file.txt');
    const resolved = realpathOfTarget(target);
    expect(resolved).toBe(path.join(fs.realpathSync(outsideDir), 'future', 'file.txt'));
  });
});
