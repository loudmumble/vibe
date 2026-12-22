import { expect, it } from 'vitest';
import { terminalLaunch } from './terminal-launch';

const file = "C:\\User Files\\O'Brien\\hello world";
it.each([
  ['js', 'node.exe', []], ['cjs', 'node.exe', []], ['mjs', 'node.exe', []], ['py', 'python.exe', []], ['go', 'go.exe', ['run']],
  ['ps1', 'powershell.exe', ['-NoProfile', '-File']], ['sh', 'bash.exe', []], ['rb', 'ruby.exe', []],
] as const)('passes the selected .%s file in a single argument', (ext, executable, prefix) => {
  const filePath = file + '.' + ext;
  expect(terminalLaunch('win32', undefined, { filePath })).toEqual({ executable, args: [...prefix, filePath] });
});

it('keeps TypeScript paths out of PowerShell command source', () => {
  const filePath = file + '.tsx';
  const launch = terminalLaunch('win32', 'pwsh.exe', { filePath });
  expect(launch.tsFile).toBe(filePath);
  expect(launch.args.join(' ')).not.toContain(filePath);
});

it('respects a native Bash preference and uses shell-specific flags for commands', () => {
  const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
  expect(terminalLaunch('win32', bash, 'cargo run')).toEqual({ executable: bash, args: ['-l', '-c', 'cargo run'] });
  expect(terminalLaunch('win32', 'pwsh.exe', 'cargo run').args).toEqual(['-NoProfile', '-Command', 'cargo run']);
  expect(terminalLaunch('win32', undefined).executable).toBe('powershell.exe');
  expect(terminalLaunch('linux', '/bin/bash', { filePath: "/tmp/O'Brien notes.js" }).args).toEqual(["/tmp/O'Brien notes.js"]);
});
