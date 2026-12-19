import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordingFiles } from './recording-files';

let profile: string;
let root: string;
const sample = Uint8Array.of(1, 2, 3);
beforeEach(async () => {
  profile = await fs.mkdtemp(join(tmpdir(), 'voice-test-'));
  root = join(profile, 'dictation-tmp');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(profile, { recursive: true, force: true });
});

it('writes private audio, skips live requests and retries a transient unlink failure', async () => {
  const store = recordingFiles(profile);
  const unlink = vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('busy'));
  await store.withAudio(sample, async file => {
    await store.recover();
    expect(await fs.readFile(file)).toEqual(Buffer.from(sample));
    if (process.platform !== 'win32') {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
    }
  });
  expect(unlink).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(root)).toEqual([]);
});

it('cleans up when transcription throws', async () => {
  await expect(recordingFiles(profile).withAudio(sample, async () => { throw new Error('failed'); }))
    .rejects.toThrow('failed');
  expect(await fs.readdir(root)).toEqual([]);
});

it('recovers only files of exited processes, preserving directories and unrelated files', async () => {
  await fs.mkdir(root, { mode: 0o700 });
  const orphan = `recording-123-${randomUUID()}.wav`;
  const other = `recording-456-${randomUUID()}.wav`;
  const directory = `recording-123-${randomUUID()}.wav`;
  for (const name of [orphan, other, 'notes.wav']) await fs.writeFile(join(root, name), sample, { mode: 0o600 });
  await fs.mkdir(join(root, directory));
  vi.spyOn(process, 'kill').mockImplementation(pid => {
    throw Object.assign(new Error(), { code: pid === 123 ? 'ESRCH' : 'EPERM' });
  });
  await recordingFiles(profile).recover();
  expect((await fs.readdir(root)).sort()).toEqual([directory, other, 'notes.wav'].sort());
});

it.skipIf(process.platform === 'win32')('refuses a linked recording directory', async () => {
  const foreign = join(profile, 'other');
  await fs.mkdir(foreign, { mode: 0o700 });
  await fs.symlink(foreign, root);
  await expect(recordingFiles(profile).withAudio(sample, async () => {})).rejects.toThrow();
  expect(await fs.readdir(foreign)).toEqual([]);
});
