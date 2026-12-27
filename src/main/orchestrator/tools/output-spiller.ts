/**
 * output-spiller.ts — spills oversized tool outputs (>30 KB) to an ephemeral
 * temp file under `/tmp/vibe-outputs/<sessionId>/` and returns a compact
 * head + tail preview with the spill file path.
 *
 * Security boundary note:
 *   Spilled files live strictly inside `os.tmpdir()` (a scratch root allowed by
 *   `path-jail.ts` and readable by `vibe-agent` via `read_file`), NEVER inside
 *   `~/.vibe/` (which is user-owned and hard-blocked from agent tools).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redactSecrets } from '../secret-redactor';

export const DEFAULT_SPILL_THRESHOLD_CHARS = 30_000;
const HEAD_PREVIEW_CHARS = 4_000;
const TAIL_PREVIEW_CHARS = 2_000;

export interface SpillOptions {
  sessionId?: string;
  callId?: string;
  toolName?: string;
  thresholdChars?: number;
  baseDir?: string;
  /** Skip redactSecrets() when caller already redacted the output. */
  alreadyRedacted?: boolean;
}

export interface SpillResult {
  spilled: boolean;
  output: string;
  spillPath?: string;
  originalChars: number;
}

function sanitizeSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

export function getSpillBaseDir(override?: string): string {
  if (override) return override;
  const tmp = process.platform !== 'win32' ? '/tmp' : os.tmpdir();
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(tmp, `vibe-outputs-${uid}`);
}

export function maybeSpillToolOutput(output: string, options: SpillOptions = {}): SpillResult {
  const sanitized = options.alreadyRedacted ? output : redactSecrets(output);
  const threshold = options.thresholdChars ?? DEFAULT_SPILL_THRESHOLD_CHARS;
  const originalChars = sanitized.length;
  if (originalChars <= threshold) {
    return { spilled: false, output: sanitized, originalChars };
  }

  const sessionSeg = sanitizeSegment(options.sessionId, 'default');
  const callSeg = sanitizeSegment(options.callId, `call_${Date.now()}`);
  const baseDir = getSpillBaseDir(options.baseDir);
  const sessionDir = path.join(baseDir, sessionSeg);
  const spillPath = path.join(sessionDir, `${callSeg}.txt`);

  try {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const baseStat = fs.lstatSync(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return { spilled: false, output: sanitized, originalChars };
    }
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const sessionStat = fs.lstatSync(sessionDir);
    if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) {
      return { spilled: false, output: sanitized, originalChars };
    }
    if (fs.existsSync(spillPath) && fs.lstatSync(spillPath).isSymbolicLink()) {
      return { spilled: false, output: sanitized, originalChars };
    }
    fs.writeFileSync(spillPath, sanitized, { encoding: 'utf-8', mode: 0o600 });
  } catch {
    // If temp disk write fails, fall back gracefully without crashing the tool call.
    return { spilled: false, output: sanitized, originalChars };
  }

  const totalLines = sanitized.split('\n').length;
  const head = sanitized.slice(0, HEAD_PREVIEW_CHARS);
  const tail = sanitized.slice(-TAIL_PREVIEW_CHARS);
  const omittedChars = Math.max(0, originalChars - HEAD_PREVIEW_CHARS - TAIL_PREVIEW_CHARS);
  const toolLabel = options.toolName ? `\`${options.toolName}\` ` : '';

  const preview =
    `${head}\n\n` +
    `... [${toolLabel}output spilled: ${originalChars.toLocaleString()} chars / ${totalLines.toLocaleString()} lines; ` +
    `${omittedChars.toLocaleString()} middle chars omitted.\n` +
    `Full output saved to: ${spillPath}\n` +
    `Use \`read_file\` with line offsets to inspect specific sections.] ...\n\n` +
    `${tail}`;

  return {
    spilled: true,
    output: preview,
    spillPath,
    originalChars,
  };
}

/** Clean up spilled output files for a completed session. */
export function cleanupSessionSpills(sessionId: string, baseDir?: string): void {
  const sessionSeg = sanitizeSegment(sessionId, '');
  if (!sessionSeg) return;
  const sessionDir = path.join(getSpillBaseDir(baseDir), sessionSeg);
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}
