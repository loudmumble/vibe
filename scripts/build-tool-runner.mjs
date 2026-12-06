#!/usr/bin/env node
/**
 * Bundle the vibe-agent tool runner (src/main/tool-runner/runner.ts) into one
 * self-contained file: dist/tool-runner/vibe-tool-runner.js.
 *
 * One file, so the setup script can install it outside the app (the service
 * account cannot read inside app.asar or a user's home folder), and so it runs
 * on plain Node. electron-log is swapped for a small stderr logger — the runner
 * is a systemd service, journald keeps its log. The setup script
 * (scripts/setup-tool-runner.sh) is copied next to it.
 *
 * esbuild comes with Vite (already a dev dependency).
 */
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, chmodSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'dist', 'tool-runner');
mkdirSync(outDir, { recursive: true });

const shimLog = `
const write = (level) => (...a) => process.stderr.write('[' + level + '] ' + a.map(String).join(' ') + '\\n');
const log = { info: write('info'), warn: write('warn'), error: write('error'), debug: () => {}, verbose: () => {}, silly: () => {}, log: write('info') };
module.exports = log; module.exports.default = log;
`;

const shims = {
  name: 'vibe-runner-shims',
  setup(b) {
    b.onResolve({ filter: /^electron-log(\/.*)?$/ }, () => ({ path: 'electron-log', namespace: 'vibe-shim' }));
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'vibe-shim' }));
    b.onLoad({ filter: /^electron-log$/, namespace: 'vibe-shim' }, () => ({ contents: shimLog, loader: 'js' }));
    // Nothing the runner bundles should need Electron; fail loudly if it does.
    b.onLoad({ filter: /^electron$/, namespace: 'vibe-shim' }, () => ({
      contents: "throw new Error('vibe-tool-runner: a bundled module required electron');",
      loader: 'js',
    }));
  },
};

await build({
  entryPoints: [join(root, 'src', 'main', 'tool-runner', 'runner.ts')],
  outfile: join(outDir, 'vibe-tool-runner.js'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: false,
  legalComments: 'none',
  banner: { js: '#!/usr/bin/env node' },
  plugins: [shims],
  logLevel: 'warning',
});

copyFileSync(join(root, 'scripts', 'setup-tool-runner.sh'), join(outDir, 'setup-tool-runner.sh'));
chmodSync(join(outDir, 'setup-tool-runner.sh'), 0o755);
console.log('Built dist/tool-runner/vibe-tool-runner.js');
