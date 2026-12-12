/**
 * crash-reporter.ts — Bounded, secret-redacted crash logger writing strictly to
 * `<baseDir>/crash.log` (default `~/.vibe/crash.log`) with 0600 permissions and
 * automatic log rotation at 256 KiB.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redactSecrets } from '../orchestrator/secret-redactor';

export interface CrashReportInput {
  code?: string;
  component?: string;
  message: string;
  stack?: string;
}

const MAX_ENTRY_BYTES = 8 * 1024;
const MAX_LOG_BYTES = 256 * 1024;

export function writeCrashReport(
  input: CrashReportInput,
  baseDir: string = path.join(os.homedir(), '.vibe'),
): { success: boolean; logPath: string; error?: string } {
  const logPath = path.join(baseDir, 'crash.log');
  try {
    if (!input || typeof input.message !== 'string' || !input.message.trim()) {
      return { success: false, logPath, error: 'Crash report requires a non-empty message' };
    }

    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });

    // Refuse writing through a symlink at crash.log
    try {
      const lst = fs.lstatSync(logPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { success: false, logPath, error: 'Refused to write crash log to non-regular file or symlink' };
      }
      if (lst.size >= MAX_LOG_BYTES) {
        const rotated = path.join(baseDir, 'crash.log.1');
        try { fs.rmSync(rotated, { force: true }); } catch { /* ignore */ }
        fs.renameSync(logPath, rotated);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    const safeCode = typeof input.code === 'string' ? input.code.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : 'VIBE-ERR';
    const safeComponent = typeof input.component === 'string' ? input.component.replace(/[\r\n]/g, ' ').slice(0, 80) : 'unknown';
    const safeMessage = redactSecrets(input.message.replace(/\r/g, ''), { force: true }).slice(0, 2000);
    const safeStack = typeof input.stack === 'string'
      ? redactSecrets(input.stack.replace(/\r/g, ''), { force: true }).slice(0, 4000)
      : '';

    let entry = `[${new Date().toISOString()}] [${safeCode}] [${safeComponent}] ${safeMessage}\n`;
    if (safeStack) entry += `${safeStack}\n`;
    entry += '---\n';

    if (Buffer.byteLength(entry, 'utf8') > MAX_ENTRY_BYTES) {
      entry = entry.slice(0, MAX_ENTRY_BYTES - 16) + '\n[truncated]\n---\n';
    }

    fs.appendFileSync(logPath, entry, { encoding: 'utf8', mode: 0o600 });
    return { success: true, logPath };
  } catch (err: unknown) {
    return { success: false, logPath, error: err instanceof Error ? err.message : String(err) };
  }
}
