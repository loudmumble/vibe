import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const script = require.resolve('../../scripts/prepare-mac-pty.cjs');
const preparePackage = require(script) as (context: {
  electronPlatformName: string;
  appOutDir: string;
  packager: { appInfo: { productFilename: string } };
}) => void;
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'vibe-pty-install-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function addHelper(nodePty: string, location: string): string {
  const helper = join(nodePty, location, 'spawn-helper');
  mkdirSync(dirname(helper), { recursive: true });
  writeFileSync(helper, '', { mode: 0o644 });
  return helper;
}

function postinstall(platform: string, nodePty: string): void {
  const module = { exports: {} };
  runInNewContext(readFileSync(script, 'utf8'), {
    module,
    process: { platform },
    require: Object.assign(require.bind(null), {
      main: module,
      resolve: () => join(nodePty, 'package.json'),
    }),
  });
}

describe('node-pty installation and packaging', () => {
  it.skipIf(process.platform === 'win32')('repairs source-built and both prebuilt macOS helpers during postinstall', () => {
    const nodePty = join(root, 'node_modules', 'node-pty');
    const helpers = ['build/Release', 'prebuilds/darwin-arm64', 'prebuilds/darwin-x64']
      .map(directory => addHelper(nodePty, directory));

    const expected = helpers.map(helper => (statSync(helper).mode & 0o777) | 0o111);
    postinstall('darwin', nodePty);
    expect(helpers.map(helper => statSync(helper).mode & 0o777)).toEqual(expected);
  });

  it.skipIf(process.platform === 'win32')('repairs the unpacked helper before signing a macOS bundle', () => {
    const nodePty = join(root, 'Vibe.app', 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
    const helper = addHelper(nodePty, 'prebuilds/darwin-arm64');
    preparePackage({ electronPlatformName: 'darwin', appOutDir: root, packager: { appInfo: { productFilename: 'Vibe' } } });
    expect(statSync(helper).mode & 0o111).toBe(0o111);
  });

  it.each(['linux', 'win32'])('skips both macOS-specific steps on %s', platform => {
    const nodePty = join(root, 'Vibe.app', 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty');
    const helper = addHelper(nodePty, 'prebuilds/darwin-arm64');
    const originalMode = statSync(helper).mode;
    postinstall(platform, nodePty);
    preparePackage({ electronPlatformName: platform, appOutDir: root, packager: { appInfo: { productFilename: 'Vibe' } } });
    expect(statSync(helper).mode).toBe(originalMode);
  });
});
