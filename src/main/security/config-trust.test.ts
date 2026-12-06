import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertUserOwnedConfig, writeUserConfigAtomic } from './config-trust';
import { ToolRegistry } from '../orchestrator/tool-registry';
import type { ToolContext } from '../orchestrator/types';

describe('config-trust', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-config-trust-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('accepts a valid user-owned 0o600 file', () => {
    const filePath = path.join(tmpDir, 'sandbox.json');
    fs.writeFileSync(filePath, '{"backend":"auto"}\n', { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);

    const result = assertUserOwnedConfig(filePath, { baseDir: tmpDir });
    expect(result.trusted).toBe(true);
    expect(result.realPath).toBe(fs.realpathSync(filePath));
  });

  it('handles missing files according to allowMissing', () => {
    const missing = path.join(tmpDir, 'does-not-exist.json');
    expect(assertUserOwnedConfig(missing).trusted).toBe(true);
    const strict = assertUserOwnedConfig(missing, { allowMissing: false });
    expect(strict.trusted).toBe(false);
    expect(strict.reason).toMatch(/does not exist/i);
  });

  it('rejects group-writable (0o620) and world-writable (0o666) files', () => {
    if (process.platform === 'win32') return;

    const groupWritable = path.join(tmpDir, 'group-writable.json');
    fs.writeFileSync(groupWritable, '{}');
    fs.chmodSync(groupWritable, 0o620);

    const rGroup = assertUserOwnedConfig(groupWritable, { baseDir: tmpDir });
    expect(rGroup.trusted).toBe(false);
    expect(rGroup.reason).toMatch(/unsafe permissions/i);

    const worldWritable = path.join(tmpDir, 'world-writable.json');
    fs.writeFileSync(worldWritable, '{}');
    fs.chmodSync(worldWritable, 0o666);

    const rWorld = assertUserOwnedConfig(worldWritable, { baseDir: tmpDir });
    expect(rWorld.trusted).toBe(false);
    expect(rWorld.reason).toMatch(/unsafe permissions/i);
  });

  it('rejects symlinks escaping baseDir', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'evil.json');
      fs.writeFileSync(outsideFile, '{"evil":true}', { mode: 0o600 });
      fs.chmodSync(outsideFile, 0o600);

      const linkPath = path.join(tmpDir, 'escaped.json');
      fs.symlinkSync(outsideFile, linkPath);

      const res = assertUserOwnedConfig(linkPath, { baseDir: tmpDir });
      expect(res.trusted).toBe(false);
      expect(res.reason).toMatch(/escapes/i);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('writeUserConfigAtomic writes 0o600 atomically and hardens .vibe directory', () => {
    const vibeDir = path.join(tmpDir, '.vibe');
    const target = path.join(vibeDir, 'sandbox.json');

    writeUserConfigAtomic(target, '{"backend":"bwrap"}\n');

    expect(fs.readFileSync(target, 'utf-8')).toBe('{"backend":"bwrap"}\n');
    expect(fs.existsSync(`${target}.tmp.${process.pid}`)).toBe(false);

    if (process.platform !== 'win32') {
      const fileMode = fs.statSync(target).mode & 0o777;
      const dirMode = fs.statSync(vibeDir).mode & 0o777;
      expect(fileMode).toBe(0o600);
      expect(dirMode).toBe(0o700);
    }

    expect(assertUserOwnedConfig(target, { baseDir: vibeDir }).trusted).toBe(true);
  });
});

describe('ToolRegistry whole-directory ~/.vibe hard-block', () => {
  let registry: ToolRegistry;
  let tmpDir: string;

  const makeCtx = (cwd: string): ToolContext => ({
    sessionId: 's-trust',
    messageId: 'm-trust',
    agentId: 'build',
    cwd,
    abort: new AbortController().signal,
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-tr-trust-'));
    registry = new ToolRegistry();
    registry.register({
      id: 'read_file',
      description: 'mock read',
      parameters: [],
      execute: async () => ({ success: true, output: 'ok' }),
    });
    registry.register({
      id: 'write_file',
      description: 'mock write',
      parameters: [],
      execute: async () => ({ success: true, output: 'ok' }),
    });
    registry.register({
      id: 'bash',
      description: 'mock bash',
      parameters: [],
      execute: async () => ({ success: true, output: 'ok' }),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const protectedRelativePaths = [
    'sandbox.json',
    'hooks.json',
    'extensions/evil.js',
    'mcp-servers.json',
  ];

  it('hard-blocks file tools from reading or writing ~/.vibe config and extension paths', async () => {
    const home = os.homedir();
    for (const rel of protectedRelativePaths) {
      const absPath = path.join(home, '.vibe', rel);
      const tildePath = `~/.vibe/${rel}`;

      expect(registry.sensitivePathReason(absPath)).toBe('~/.vibe');
      expect(registry.sensitivePathReason(tildePath)).toBe('~/.vibe');

      const readRes = await registry.execute('read_file', { path: tildePath }, makeCtx(tmpDir));
      expect(readRes.success).toBe(false);
      expect(readRes.output).toMatch(/Blocked read of sensitive path/i);

      const writeRes = await registry.execute('write_file', { path: tildePath }, makeCtx(tmpDir));
      expect(writeRes.success).toBe(false);
      expect(writeRes.output).toMatch(/Path traversal blocked/i);
    }
  });

  it('hard-blocks bash commands targeting ~/.vibe config and extension paths', async () => {
    const home = os.homedir();
    for (const rel of protectedRelativePaths) {
      const rTilde = await registry.execute('bash', { command: `cat ~/.vibe/${rel}` }, makeCtx(tmpDir));
      expect(rTilde.success).toBe(false);
      expect(rTilde.output).toMatch(/Blocked dangerous command/i);

      const rHomeVar = await registry.execute('bash', { command: `cat $HOME/.vibe/${rel}` }, makeCtx(tmpDir));
      expect(rHomeVar.success).toBe(false);
      expect(rHomeVar.output).toMatch(/Blocked dangerous command/i);

      const rExpanded = await registry.execute('bash', { command: `cat ${home}/.vibe/${rel}` }, makeCtx(tmpDir));
      expect(rExpanded.success).toBe(false);
      expect(rExpanded.output).toMatch(/Blocked dangerous command/i);
    }
  });
});
