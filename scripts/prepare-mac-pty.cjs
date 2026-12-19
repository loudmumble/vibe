const fs = require('node:fs');
const path = require('node:path');

function makeHelpersExecutable(nodePtyDir) {
  // node-pty checks native builds before the architecture-specific prebuild.
  const directories = ['build/Release', 'build/Debug', 'prebuilds/darwin-arm64', 'prebuilds/darwin-x64'];
  for (const directory of directories) {
    const helper = path.join(nodePtyDir, directory, 'spawn-helper');
    const stat = fs.lstatSync(helper, { throwIfNoEntry: false });
    if (stat?.isFile() && (stat.mode & 0o111) !== 0o111) {
      fs.chmodSync(helper, (stat.mode & 0o777) | 0o111);
    }
  }
}

if (require.main === module && process.platform === 'darwin') {
  makeHelpersExecutable(path.dirname(require.resolve('node-pty/package.json')));
}

module.exports = function prepareMacPty({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== 'darwin') return;
  // Fix the packaged copy after dependency rebuilds and before code signing.
  makeHelpersExecutable(path.join(
    appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources',
    'app.asar.unpacked', 'node_modules', 'node-pty',
  ));
};
