const { spawn } = require('node:child_process');
const path = require('node:path');

function command(platform, args) {
  switch (platform) {
    case 'linux':
    case 'darwin':
      return ['bash', ['./install.sh', ...args]];
    case 'win32':
      return ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', './install.ps1', ...args]];
    default:
      throw new Error('Unsupported Vibe setup platform: ' + platform);
  }
}

if (require.main === module) {
  try {
    const [file, args] = command(process.platform, process.argv.slice(2));
    const child = spawn(file, args, { cwd: path.resolve(__dirname, '..'), stdio: 'inherit' });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => child.kill(signal));
    }
    child.on('error', error => {
      console.error('Cannot run ' + file + ': ' + error.message);
      process.exitCode = 1;
    });
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = command;
