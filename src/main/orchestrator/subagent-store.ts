/**
 * subagent-store.ts — Persistent JSONL/JSON storage for delegated sub-agent runs
 * under `~/.vibe/sessions/subagents/` so interrupted sub-agents can be listed and
 * resumed cleanly across app restarts or cancellations.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';

export type SubagentRunStatus = 'running' | 'completed' | 'interrupted' | 'failed';

export interface SubagentTranscriptMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  timestamp: number;
}

export interface SubagentRunRecord {
  id: string;
  parentSessionId: string;
  agentId: string;
  task: string;
  cwd: string;
  worktreePath?: string;
  status: SubagentRunStatus;
  createdAt: number;
  updatedAt: number;
  messages: SubagentTranscriptMessage[];
  summary?: string;
  error?: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

class SubagentStore {
  private baseDirOverride: string | null = null;

  setBaseDirForTests(dir: string | null): void {
    this.baseDirOverride = dir;
  }

  getBaseDir(): string {
    return this.baseDirOverride ?? path.join(os.homedir(), '.vibe', 'sessions', 'subagents');
  }

  private ensureDir(): string {
    const dir = this.getBaseDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private recordPath(id: string): string {
    if (!SAFE_ID_RE.test(id)) {
      throw new Error(`Invalid subagent run ID: "${id}"`);
    }
    return path.join(this.ensureDir(), `${id}.json`);
  }

  private writeRecord(rec: SubagentRunRecord): void {
    const filePath = this.recordPath(rec.id);
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }

  createRun(params: {
    id?: string;
    parentSessionId: string;
    agentId: string;
    task: string;
    cwd: string;
    worktreePath?: string;
  }): SubagentRunRecord {
    const now = Date.now();
    const id = params.id && SAFE_ID_RE.test(params.id)
      ? params.id
      : `sub_${crypto.randomBytes(5).toString('hex')}`;
    const rec: SubagentRunRecord = {
      id,
      parentSessionId: params.parentSessionId,
      agentId: params.agentId,
      task: params.task,
      cwd: params.cwd,
      ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      messages: [
        { role: 'user', content: params.task, timestamp: now },
      ],
    };
    try {
      this.writeRecord(rec);
    } catch (err) {
      log.warn('[SubagentStore] Failed to persist new subagent run:', err);
    }
    return rec;
  }

  appendMessage(id: string, msg: SubagentTranscriptMessage): SubagentRunRecord | null {
    const rec = this.getRun(id);
    if (!rec) return null;
    rec.messages.push(msg);
    rec.updatedAt = Date.now();
    try {
      this.writeRecord(rec);
    } catch (err) {
      log.warn(`[SubagentStore] Failed to append message to ${id}:`, err);
    }
    return rec;
  }

  updateMessages(
    id: string,
    messages: SubagentTranscriptMessage[],
    patch?: Partial<Pick<SubagentRunRecord, 'status' | 'summary' | 'error'>>,
  ): SubagentRunRecord | null {
    const rec = this.getRun(id);
    if (!rec) return null;
    rec.messages = messages;
    if (patch?.status) rec.status = patch.status;
    if (patch?.summary !== undefined) rec.summary = patch.summary;
    if (patch?.error !== undefined) rec.error = patch.error;
    rec.updatedAt = Date.now();
    try {
      this.writeRecord(rec);
    } catch (err) {
      log.warn(`[SubagentStore] Failed to update subagent run ${id}:`, err);
    }
    return rec;
  }

  completeRun(id: string, summary: string, messages?: SubagentTranscriptMessage[]): SubagentRunRecord | null {
    const rec = this.getRun(id);
    if (!rec) return null;
    rec.status = 'completed';
    rec.summary = summary;
    if (messages) rec.messages = messages;
    rec.updatedAt = Date.now();
    try {
      this.writeRecord(rec);
    } catch (err) {
      log.warn(`[SubagentStore] Failed to mark ${id} completed:`, err);
    }
    return rec;
  }

  failRun(
    id: string,
    error: string,
    interrupted = false,
    messages?: SubagentTranscriptMessage[],
  ): SubagentRunRecord | null {
    const rec = this.getRun(id);
    if (!rec) return null;
    rec.status = interrupted ? 'interrupted' : 'failed';
    rec.error = error;
    if (messages) rec.messages = messages;
    rec.updatedAt = Date.now();
    try {
      this.writeRecord(rec);
    } catch (err) {
      log.warn(`[SubagentStore] Failed to mark ${id} failed/interrupted:`, err);
    }
    return rec;
  }

  getRun(id: string): SubagentRunRecord | null {
    if (!SAFE_ID_RE.test(id)) return null;
    const filePath = path.join(this.getBaseDir(), `${id}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as SubagentRunRecord;
    } catch (err) {
      log.warn(`[SubagentStore] Failed to read ${filePath}:`, err);
      return null;
    }
  }

  listRuns(parentSessionId?: string): SubagentRunRecord[] {
    const dir = this.getBaseDir();
    if (!fs.existsSync(dir)) return [];
    const out: SubagentRunRecord[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as SubagentRunRecord;
        if (!parentSessionId || parsed.parentSessionId === parentSessionId) {
          out.push(parsed);
        }
      } catch {
        // skip corrupted entries
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  /**
   * Sweep any stale `'running'` sub-agent runs left behind by a previous
   * process crash/exit and mark them `'interrupted'` so they can be resumed.
   */
  sweepStaleRunning(): number {
    const runs = this.listRuns();
    let swept = 0;
    for (const rec of runs) {
      if (rec.status === 'running') {
        rec.status = 'interrupted';
        rec.error = rec.error || 'Interrupted by application restart or cancellation';
        rec.updatedAt = Date.now();
        try {
          this.writeRecord(rec);
          swept++;
        } catch {
          // ignore
        }
      }
    }
    return swept;
  }

  deleteRun(id: string): boolean {
    if (!SAFE_ID_RE.test(id)) return false;
    const filePath = path.join(this.getBaseDir(), `${id}.json`);
    if (!fs.existsSync(filePath)) return false;
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }
}

export const subagentStore = new SubagentStore();
