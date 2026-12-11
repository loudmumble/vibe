import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SshWorkspaceManager,
  type SshWorkspaceProfile,
  buildSshArgs,
  validateSshProfile,
} from './ssh-workspace';

describe('ssh-workspace', () => {
  let tempDir: string;
  let configPath: string;
  let controlDir: string;
  let manager: SshWorkspaceManager;

  const baseProfile: SshWorkspaceProfile = {
    id: 'dev-box',
    name: 'Dev Box',
    host: 'dev.example.com',
    user: 'alice',
    port: 2222,
    remotePath: '/home/alice/project',
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'vibe-ssh-test-'));
    configPath = join(tempDir, '.vibe', 'ssh-workspaces.json');
    controlDir = join(tempDir, '.vibe', 'ssh-control');
    manager = new SshWorkspaceManager({ configPath, controlDir });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('profile CRUD and persistence', () => {
    it('lists empty initially, upserts, updates, gets, and removes profiles with 0o600 mode', () => {
      expect(manager.listProfiles()).toEqual([]);
      expect(manager.getProfile('dev-box')).toBeUndefined();

      const created = manager.upsertProfile(baseProfile);
      expect(created).toEqual(baseProfile);
      expect(manager.listProfiles()).toEqual([baseProfile]);
      expect(manager.getProfile('dev-box')).toEqual(baseProfile);

      if (process.platform !== 'win32') {
        const mode = statSync(configPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      const updated = manager.upsertProfile({ ...baseProfile, name: 'Dev Box 2', port: 22 });
      expect(updated.name).toBe('Dev Box 2');
      expect(updated.port).toBe(22);
      expect(manager.listProfiles()).toHaveLength(1);
      expect(manager.getProfile('dev-box')?.port).toBe(22);

      expect(manager.removeProfile('non-existent')).toBe(false);
      expect(manager.removeProfile('dev-box')).toBe(true);
      expect(manager.listProfiles()).toEqual([]);
    });
  });

  describe('validateSshProfile', () => {
    it('accepts valid profiles with and without optional user/port', () => {
      expect(() => validateSshProfile(baseProfile)).not.toThrow();
      expect(() =>
        validateSshProfile({
          id: 'minimal_1',
          name: 'Minimal',
          host: '192.168.1.50',
          remotePath: '/srv/app',
        }),
      ).not.toThrow();
    });

    it('rejects host option injection like -oProxyCommand=id', () => {
      expect(() =>
        validateSshProfile({ ...baseProfile, host: '-oProxyCommand=id' }),
      ).toThrow(/host/i);
      expect(() =>
        validateSshProfile({ ...baseProfile, host: '-Jevil' }),
      ).toThrow(/host/i);
      expect(() =>
        validateSshProfile({ ...baseProfile, host: 'host name' }),
      ).toThrow(/host/i);
    });

    it('rejects invalid id and user values', () => {
      expect(() => validateSshProfile({ ...baseProfile, id: '../evil' })).toThrow(/id/i);
      expect(() => validateSshProfile({ ...baseProfile, id: '' })).toThrow(/id/i);
      expect(() => validateSshProfile({ ...baseProfile, user: '-evil' })).toThrow(/user/i);
      expect(() => validateSshProfile({ ...baseProfile, user: 'a;id' })).toThrow(/user/i);
    });

    it('rejects invalid ports (out of range or non-integer)', () => {
      expect(() => validateSshProfile({ ...baseProfile, port: 0 })).toThrow(/port/i);
      expect(() => validateSshProfile({ ...baseProfile, port: 65536 })).toThrow(/port/i);
      expect(() => validateSshProfile({ ...baseProfile, port: -22 })).toThrow(/port/i);
      expect(() => validateSshProfile({ ...baseProfile, port: 22.5 })).toThrow(/port/i);
      expect(() => validateSshProfile({ ...baseProfile, port: Number.NaN })).toThrow(/port/i);
    });

    it('rejects empty remotePath or remotePath containing CR/LF/NUL', () => {
      expect(() => validateSshProfile({ ...baseProfile, remotePath: '' })).toThrow(/remotePath/i);
      expect(() =>
        validateSshProfile({ ...baseProfile, remotePath: '/home/alice\nid' }),
      ).toThrow(/remotePath/i);
      expect(() =>
        validateSshProfile({ ...baseProfile, remotePath: '/home/alice\rid' }),
      ).toThrow(/remotePath/i);
      expect(() =>
        validateSshProfile({ ...baseProfile, remotePath: '/home/alice\0id' }),
      ).toThrow(/remotePath/i);
    });
  });

  describe('buildSshArgs', () => {
    it('builds hardened args with BatchMode=yes, ControlMaster=auto, -- separator, and 0o700 control dir', () => {
      const args = buildSshArgs(baseProfile, 'echo VIBE_SSH_OK && pwd', controlDir);

      expect(args).toContain('BatchMode=yes');
      expect(args).toContain('StrictHostKeyChecking=accept-new');
      expect(args).toContain('ConnectTimeout=10');
      expect(args).toContain('ControlMaster=auto');
      expect(args).toContain('ControlPersist=10m');
      expect(args).toContain(`ControlPath=${join(controlDir, '%C')}`);

      const portIdx = args.indexOf('-p');
      expect(portIdx).toBeGreaterThan(-1);
      expect(args[portIdx + 1]).toBe('2222');

      const sepIdx = args.indexOf('--');
      expect(sepIdx).toBeGreaterThan(-1);
      expect(args[sepIdx + 1]).toBe('alice@dev.example.com');
      expect(args[sepIdx + 2]).toBe('echo VIBE_SSH_OK && pwd');

      if (process.platform !== 'win32') {
        const dirMode = statSync(controlDir).mode & 0o777;
        expect(dirMode).toBe(0o700);
      }
    });

    it('accepts IPv6 hosts in validateSshProfile and buildSshArgs', () => {
      const ipv6Profile: SshWorkspaceProfile = {
        id: 'ipv6-box',
        name: 'IPv6 Box',
        host: '[2001:db8::1]',
        user: 'alice',
        remotePath: '/srv/app',
      };
      expect(() => validateSshProfile(ipv6Profile)).not.toThrow();
      const args = buildSshArgs(ipv6Profile, 'ls', controlDir);
      const sepIdx = args.indexOf('--');
      expect(args[sepIdx + 1]).toBe('alice@2001:db8::1');
    });

    it('omits -p and user@ when optional fields are absent', () => {
      const args = buildSshArgs(
        { id: 'bare', name: 'Bare', host: 'build.internal', remotePath: '/work' },
        undefined,
        controlDir,
      );
      expect(args).not.toContain('-p');
      const sepIdx = args.indexOf('--');
      expect(args.slice(sepIdx)).toEqual(['--', 'build.internal']);
    });

    it('refuses to build args for a profile with injected host option', () => {
      expect(() =>
        buildSshArgs({ ...baseProfile, host: '-oProxyCommand=id' }, 'ls', controlDir),
      ).toThrow(/host/i);
    });
  });
});
