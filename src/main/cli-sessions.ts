/**
 * Finding the past sessions the command-line coding tools keep on disk, so Vibe can offer
 * to resume one. Each session is a .jsonl file: one JSON object per line.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface CliSession {
  id: string;
  name: string;
  preview: string;
  modifiedAt: number;
  sizeBytes: number;
}

/**
 * The folder Claude Code keeps a project's sessions in: the working folder's path with
 * every character that is not a letter or a digit turned into a dash, the leading one
 * included (/home/me/my_app becomes -home-me-my-app).
 */
export function claudeProjectDir(cwd: string, home: string = os.homedir()): string {
  return path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

/**
 * The folders Qwen Code may keep a project's sessions in. Versions differ in how they
 * name the folder and in whether sessions sit in a `chats` folder inside it, so every
 * known form is given, most recent first.
 */
export function qwenProjectDirs(cwd: string, home: string = os.homedir()): string[] {
  const root = path.join(home, '.qwen', 'projects');
  const names = [...new Set([
    cwd.replace(/[^a-zA-Z0-9]/g, '-'),
    cwd.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-/, ''),
    cwd.replace(/\//g, '-'),
    cwd.replace(/\//g, '-').replace(/^-/, ''),
  ])];
  return names.flatMap((n) => [path.join(root, n, 'chats'), path.join(root, n)]);
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') return (block as { text: string }).text;
    }
  }
  return '';
}

/** The start of a session file: its name, if it has one, and the first thing the person said. */
export function describeSession(head: string): { name: string; preview: string } {
  let name = '';
  let preview = '';
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; } // the last line may be cut short
    if (!name) {
      for (const key of ['customTitle', 'aiTitle', 'name', 'title']) {
        if (typeof entry[key] === 'string' && entry[key]) { name = entry[key] as string; break; }
      }
    }
    if (!preview && entry.type === 'summary' && typeof entry.summary === 'string') preview = entry.summary;
    if (!preview && entry.type === 'user') {
      const message = entry.message as { content?: unknown } | string | undefined;
      const said = typeof message === 'string' ? message : textOf(message?.content);
      // What a tool or the app put in the person's mouth is not what they said.
      if (said && !said.startsWith('<')) preview = said;
    }
    if (name && preview) break;
  }
  return { name, preview: preview.replace(/\s+/g, ' ').trim().slice(0, 100) };
}

/** The newest sessions found in the first of `dirs` that has any. */
export function listCliSessions(dirs: string[], limit = 25): CliSession[] {
  for (const dir of dirs) {
    let files: string[];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    if (files.length === 0) continue;
    const found = files.map((f) => {
      const file = path.join(dir, f);
      const stat = fs.statSync(file);
      return { file, id: f.slice(0, -'.jsonl'.length), modifiedAt: stat.mtimeMs, sizeBytes: stat.size };
    }).sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit);
    return found.map(({ file, ...rest }) => {
      // Only the start is read: a long session's file can be many megabytes.
      let head = '';
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(Math.min(rest.sizeBytes, 256 * 1024));
          head = buf.toString('utf-8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
        } finally { fs.closeSync(fd); }
      } catch { /* listed without a preview */ }
      return { ...rest, ...describeSession(head) };
    });
  }
  return [];
}
