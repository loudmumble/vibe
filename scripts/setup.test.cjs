const assert = require('node:assert/strict');
const test = require('node:test');
const command = require('./setup.cjs');

for (const platform of ['linux', 'darwin']) {
  test(platform + ' keeps installer arguments separate', () => {
    assert.deepEqual(command(platform, ['--minimal', 'two words']),
      ['bash', ['./install.sh', '--minimal', 'two words']]);
  });
}

test('native Windows uses a single PowerShell process with no profile', () => {
  assert.deepEqual(command('win32', ['--minimal']),
    ['powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', './install.ps1', '--minimal']]);
});

test('unknown systems fail before starting an installer', () => {
  assert.throws(() => command('freebsd', []), /Unsupported.*freebsd/);
});
