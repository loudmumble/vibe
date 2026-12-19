import { randomUUID } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import { join } from 'node:path';

const generated = /^recording-([1-9]\d{0,9})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.wav$/;

function privateEntry(stat: Stats) {
  return process.platform === 'win32' || (stat.uid === process.getuid?.() && !(stat.mode & 0o077));
}

function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // A permission failure or PID reuse is not proof of exit.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function checkRoot(root: string) {
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || !privateEntry(stat)) throw new Error('Invalid recording directory');
}

async function remove(root: string, name: string, original: Stats) {
  for (const delay of [0, 50, 200, 500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      await checkRoot(root);
      const path = join(root, name);
      const current = await fs.lstat(path);
      if (!current.isFile() || current.dev !== original.dev || current.ino !== original.ino ||
          current.birthtimeMs !== original.birthtimeMs || !privateEntry(current)) return;
      await fs.unlink(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    }
  }
  console.warn('Could not remove a temporary dictation file. Cleanup will retry on next start.');
}

export function recordingFiles(profile: string) {
  const root = join(profile, 'dictation-tmp');
  return {
    async recover() {
      try {
        await checkRoot(root);
        for (const name of await fs.readdir(root)) {
          const match = generated.exec(name);
          if (!match || !exited(Number(match[1]))) continue;
          const stat = await fs.lstat(join(root, name)).catch(() => null);
          if (stat?.isFile() && privateEntry(stat)) await remove(root, name, stat);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Dictation cleanup unavailable');
      }
    },

    async withAudio<T>(wav: Uint8Array, use: (file: string) => Promise<T>): Promise<T> {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      await checkRoot(root);
      const name = `recording-${process.pid}-${randomUUID()}.wav`;
      const path = join(root, name);
      const file = await fs.open(path, 'wx', 0o600);
      let stat: Stats | undefined;
      try {
        try {
          stat = await file.stat();
          await file.writeFile(wav);
        } finally {
          await file.close();
        }
        return await use(path);
      } finally {
        if (stat) await remove(root, name, stat);
      }
    },
  };
}
