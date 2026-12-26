import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { commitProviderImport, recoverProviderImport } from './settings-import';

let home: string;
let stage: string;
let providers: string;
let legacy: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'vibe-import-'));
  stage = join(home, '.vibe', '.provider-import');
  providers = join(home, '.vibe', 'provider_settings.json');
  legacy = join(home, '.vibe_config.json');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('commits both files and leaves no backup or temporary credential', () => {
  commitProviderImport('old', 'first', home);
  commitProviderImport('new', 'second', home);
  expect(readFileSync(providers, 'utf8')).toBe('new');
  expect(readFileSync(legacy, 'utf8')).toBe('second');
  expect(existsSync(stage)).toBe(false);
});

it.each([false, true])('rolls back a failed second rename (existing settings=%s)', existing => {
  mkdirSync(join(home, '.vibe'));
  if (existing) writeFileSync(providers, 'original');
  mkdirSync(legacy); // A file cannot replace a directory.
  expect(() => commitProviderImport('new', 'second', home)).toThrow();
  expect(existsSync(providers)).toBe(existing);
  if (existing) expect(readFileSync(providers, 'utf8')).toBe('original');
  expect(existsSync(stage)).toBe(false);
});

it.each([false, true])('recovers an interrupted import at startup (last rename complete=%s)', committed => {
  mkdirSync(stage, { recursive: true });
  writeFileSync(providers, 'new');
  writeFileSync(legacy, 'first');
  writeFileSync(join(stage, 'previous'), 'original');
  writeFileSync(join(stage, 'ready'), 'replace');
  writeFileSync(join(stage, 'legacy'), 'second');
  if (committed) renameSync(join(stage, 'legacy'), legacy);
  recoverProviderImport(home);
  recoverProviderImport(home);
  expect(readFileSync(providers, 'utf8')).toBe(committed ? 'new' : 'original');
  expect(readFileSync(legacy, 'utf8')).toBe(committed ? 'second' : 'first');
  expect(existsSync(stage)).toBe(false);
});
