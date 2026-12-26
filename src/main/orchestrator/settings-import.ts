import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

function paths(home: string) {
  const root = join(home, '.vibe');
  const stage = join(root, '.provider-import');
  return {
    root, stage, providers: join(root, 'provider_settings.json'), legacy: join(home, '.vibe_config.json'),
    previous: join(stage, 'previous'), next: join(stage, 'providers'), config: join(stage, 'legacy'),
    ready: join(stage, 'ready'),
  };
}

function remove(file: string): void {
  if (existsSync(file)) unlinkSync(file);
}

/** The last rename (legacy) commits both settings. Before then, undo the
 * provider rename, including a first import with no previous settings. */
export function recoverProviderImport(home = homedir()): void {
  const files = paths(home);
  if (!existsSync(files.stage)) return;
  if (!lstatSync(files.stage).isDirectory()) throw new Error('Invalid settings import directory.');
  if (existsSync(files.ready) && existsSync(files.config) && !existsSync(files.next)) {
    if (existsSync(files.previous)) renameSync(files.previous, files.providers);
    else if (readFileSync(files.ready, 'utf8') === 'first') remove(files.providers);
  }
  // Remove the marker first so cleanup itself can be interrupted safely.
  for (const file of [files.ready, files.previous, files.config, files.next]) remove(file);
  rmdirSync(files.stage);
}

export function commitProviderImport(providers: string, legacy: string, home = homedir()): void {
  const files = paths(home);
  recoverProviderImport(home);
  mkdirSync(files.root, { recursive: true, mode: 0o700 });
  mkdirSync(files.stage, { mode: 0o700 });
  const options = { mode: 0o600, flag: 'wx' };
  try {
    writeFileSync(files.next, providers, options);
    writeFileSync(files.config, legacy, options);
    const previous = existsSync(files.providers);
    if (previous) writeFileSync(files.previous, readFileSync(files.providers), options);
    writeFileSync(files.ready, previous ? 'replace' : 'first', options);
    renameSync(files.next, files.providers);
    renameSync(files.config, files.legacy);
  } catch (err) {
    recoverProviderImport(home);
    throw err;
  }
  // Both files are committed. A cleanup failure must not prevent live adoption.
  try { recoverProviderImport(home); } catch { /* retried at startup */ }
}
