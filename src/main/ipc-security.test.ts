import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { isValidHermesSessionId } from './hermesagent-ipc';
import { checkAgentSensitivePath } from './ipc/files';

describe('Main-process IPC security guards (D-07, D-35)', () => {
  it('rejects path traversal in hermesagent sessionId validation (D-35)', () => {
    expect(isValidHermesSessionId('session-123_abc.v1')).toBe(true);
    expect(isValidHermesSessionId('../etc/passwd')).toBe(false);
    expect(isValidHermesSessionId('foo/bar')).toBe(false);
    expect(isValidHermesSessionId('foo\\bar')).toBe(false);
    expect(isValidHermesSessionId('..')).toBe(false);
    expect(isValidHermesSessionId('.')).toBe(false);
    expect(isValidHermesSessionId('a..b')).toBe(false);
    expect(isValidHermesSessionId('')).toBe(false);
    expect(isValidHermesSessionId(null)).toBe(false);
  });

  it('blocks sensitive paths in ClassicAgent file/command helpers (D-07)', () => {
    const home = os.homedir();
    expect(checkAgentSensitivePath('~/.ssh/id_rsa')).toBe('~/.ssh');
    expect(checkAgentSensitivePath(path.join(home, '.vibe', 'provider_settings.json'))).toBe('~/.vibe');
    expect(checkAgentSensitivePath(path.join(home, '.vibe_config.json'))).toBe('~/.vibe_config.json');
    expect(checkAgentSensitivePath(path.join(home, '.aws', 'credentials'))).toBe('~/.aws');
    expect(checkAgentSensitivePath('/etc/shadow')).toBe('/etc/shadow');
    expect(checkAgentSensitivePath('/tmp/safe-test-file.txt')).toBeNull();
  });
});
