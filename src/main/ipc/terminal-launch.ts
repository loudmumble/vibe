import { win32 } from 'node:path';

export type TerminalRequest = string | { filePath: string };

function windowsShell(preference?: string) {
  const shell = preference?.trim();
  if (shell && /^(powershell|pwsh|cmd|bash|zsh|sh|fish)(\.exe)?$/i.test(win32.basename(shell)) &&
      (!/[\\/]/.test(shell) || /^[a-z]:[\\/]/i.test(shell))) return shell;
  return 'powershell.exe';
}

export function terminalLaunch(platform: string, preference?: string, request?: TerminalRequest) {
  const windows = platform === 'win32';
  const shell = windows ? windowsShell(preference) : preference || 'bash';
  const kind = win32.basename(shell).toLowerCase().replace(/\.exe$/, '');

  if (!request) return { executable: shell, args: [] as string[] };
  if (typeof request === 'string') {
    if (windows && kind === 'cmd') return { executable: shell, args: ['/d', '/c', request] };
    const flags = windows && (kind === 'powershell' || kind === 'pwsh')
      ? ['-NoProfile', '-Command'] : ['-l', '-c'];
    return { executable: shell, args: [...flags, request] };
  }

  // Keep file names out of shell source, including paths containing apostrophes.
  const file = request.filePath;
  if (typeof file !== 'string' || !file || file.includes('\0')) throw new Error('Invalid terminal file');
  const extension = file.split('.').pop()?.toLowerCase();
  // ConPTY searches PATH for the literal file name without expanding PATHEXT.
  switch (extension) {
    case 'py': return { executable: windows ? 'python.exe' : 'python3', args: [file] };
    case 'js': case 'mjs': case 'cjs': return { executable: windows ? 'node.exe' : 'node', args: [file] };
    case 'tsx': case 'ts':
      // npx is a .cmd shim on Windows. Pass the path as data rather than quoting it into a command.
      if (windows) return {
        executable: kind === 'pwsh' ? shell : 'powershell.exe',
        args: ['-NoProfile', '-Command', 'npx.cmd tsx $env:VIBE_TS_FILE'],
        tsFile: file,
      };
      return { executable: 'npx', args: ['tsx', file] };
    case 'sh': case 'bash': return { executable: windows ? 'bash.exe' : 'bash', args: [file] };
    case 'rb': return { executable: windows ? 'ruby.exe' : 'ruby', args: [file] };
    case 'go': return { executable: windows ? 'go.exe' : 'go', args: ['run', file] };
    case 'ps1':
      if (windows) return { executable: kind === 'pwsh' ? shell : 'powershell.exe', args: ['-NoProfile', '-File', file] };
  }
  return { executable: file, args: [] };
}
