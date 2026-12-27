import { writeFileSync, mkdirSync, existsSync, renameSync, readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { homedir } from 'os';
import * as crypto from 'crypto';
import log from 'electron-log';

export type TicketPriority = 'critical' | 'high' | 'medium' | 'low';
export type TicketStatus = 'open' | 'in_progress' | 'review' | 'done' | 'closed' | 'wont_fix';
export type TicketType = 'bug' | 'feature' | 'task' | 'research' | 'security';

export interface TicketSubtask {
  id: string;
  content: string;
  completed: boolean;
}

export interface Ticket {
  id: string;
  number: number;
  title: string;
  description: string;
  status: TicketStatus;
  priority: TicketPriority;
  type: TicketType;
  labels: string[];
  assignee?: string;
  parent?: string;
  subtasks: TicketSubtask[];
  dependencies: string[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  estimatedSessions?: number;
  actualSessions?: number;
  notes: string[];
  // Symphony-style orchestration fields
  workspacePath?: string;        // Isolated workspace for this ticket
  runAttempts?: RunAttempt[];    // Execution history
  lastRunAt?: string;            // Timestamp of last execution
  blockedBy?: string[];          // Ticket IDs blocking this one
}

export interface RunAttempt {
  id: string;
  ticketId: string;
  attempt: number;               // 1-based attempt number
  status: 'preparing' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  agentSessionId?: string;       // Links to orchestrator session
  error?: string;
  tokensUsed?: number;
}

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked';

export interface TrackedTask {
  id: string;
  sessionId: string;
  ticketId?: string;
  content: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  result?: string;
  error?: string;
}

export interface SessionRecord {
  id: string;
  projectPath: string;
  agentId: string;
  engine: string;
  requestId: string;
  parentTicketId?: string;
  status: 'active' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt?: string;
  tasks: TrackedTask[];
  summary?: string;
}

export interface ProjectSessions {
  projectPath: string;
  sessions: Record<string, SessionRecord>;
}

export interface TicketStore {
  version: number;
  projectPath: string;
  nextNumber: number;
  tickets: Record<string, Ticket>;
  labels: string[];
  sessions: Record<string, SessionRecord>;
  savedAt: string;
}

const TICKET_VERSION = 1;
const TICKET_DIR_NAME = '.vibe/tickets';

export class TicketSystem {
  private store: TicketStore;
  private storePath: string;

  constructor(private cwd: string) {
    this.storePath = this.resolveStorePath();
    this.store = this.loadStore();
  }

  private resolveStorePath(): string {
    const projectDir = join(this.cwd, TICKET_DIR_NAME);
    try {
      mkdirSync(projectDir, { recursive: true });
      return join(projectDir, 'tickets.json');
    } catch {
      const homeDir = join(homedir(), '.vibe', 'tickets');
      mkdirSync(homeDir, { recursive: true });
      return join(homeDir, 'tickets.json');
    }
  }

  private loadStore(): TicketStore {
    try {
      if (existsSync(this.storePath)) {
        const raw = readFileSync(this.storePath, 'utf-8');
        const parsed = JSON.parse(raw) as TicketStore;
        if (parsed.version === TICKET_VERSION) {
          // Normalize: ensure all required keys exist even if JSON is stale
          parsed.tickets = parsed.tickets ?? {};
          parsed.sessions = parsed.sessions ?? {};
          parsed.labels = parsed.labels ?? [];
          log.info(`[TicketSystem] Loaded ${Object.keys(parsed.tickets).length} tickets`);
          return parsed;
        }
      }
    } catch (err) {
      log.warn('[TicketSystem] Failed to load store:', err);
    }
    return this.createEmptyStore();
  }

  private createEmptyStore(): TicketStore {
    return {
      version: TICKET_VERSION,
      projectPath: this.cwd,
      nextNumber: 1,
      tickets: {},
      sessions: {},
      labels: ['bug', 'feature', 'enhancement', 'security', 'documentation', 'performance', 'refactor'],
      savedAt: new Date().toISOString(),
    };
  }

  private batchDepth = 0;
  private batchDirty = false;

  /**
   * Coalesce multiple TicketSystem mutations into a single atomic disk write.
   */
  runBatch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.save();
      }
    }
  }

  private save(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    try {
      this.store.savedAt = new Date().toISOString();
      const tmpPath = `${this.storePath}.tmp.${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(this.store, null, 2), 'utf-8');
      renameSync(tmpPath, this.storePath);
    } catch (err) {
      log.error('[TicketSystem] Failed to save:', err);
    }
  }

  private generateId(): string {
    return crypto.randomBytes(4).toString('hex');
  }

  createTicket(options: {
    title: string;
    description?: string;
    priority?: TicketPriority;
    type?: TicketType;
    labels?: string[];
    assignee?: string;
    parent?: string;
  }): Ticket {
    const id = this.generateId();
    const number = this.store.nextNumber++;
    const now = new Date().toISOString();

    const ticket: Ticket = {
      id,
      number,
      title: options.title,
      description: options.description || '',
      status: 'open',
      priority: options.priority || 'medium',
      type: options.type || 'task',
      labels: options.labels || [],
      assignee: options.assignee,
      parent: options.parent,
      subtasks: [],
      dependencies: [],
      createdAt: now,
      updatedAt: now,
      notes: [],
    };

    this.store.tickets[id] = ticket;
    this.save();
    log.info(`[TicketSystem] Created ticket #${number}: ${ticket.title}`);
    return ticket;
  }

  getTicket(id: string): Ticket | undefined {
    return this.store.tickets[id];
  }

  getTicketByNumber(number: number): Ticket | undefined {
    return Object.values(this.store.tickets).find(t => t.number === number);
  }

  updateTicket(id: string, updates: Partial<Ticket>): Ticket | null {
    const ticket = this.store.tickets[id];
    if (!ticket) return null;

    const oldStatus = ticket.status;
    Object.assign(ticket, updates, { updatedAt: new Date().toISOString() });

    if (updates.status === 'done' && oldStatus !== 'done') {
      ticket.completedAt = new Date().toISOString();
    }

    this.save();
    return ticket;
  }

  deleteTicket(id: string): boolean {
    if (this.store.tickets[id]) {
      delete this.store.tickets[id];
      this.save();
      return true;
    }
    return false;
  }

  addSubtask(ticketId: string, content: string): TicketSubtask | null {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) return null;

    const subtask: TicketSubtask = {
      id: this.generateId(),
      content,
      completed: false,
    };
    ticket.subtasks.push(subtask);
    ticket.updatedAt = new Date().toISOString();
    this.save();
    return subtask;
  }

  toggleSubtask(ticketId: string, subtaskId: string): boolean {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) return false;

    const subtask = ticket.subtasks.find(s => s.id === subtaskId);
    if (!subtask) return false;

    subtask.completed = !subtask.completed;
    ticket.updatedAt = new Date().toISOString();
    this.save();
    return true;
  }

  addNote(ticketId: string, note: string): boolean {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) return false;

    ticket.notes.push(`[${new Date().toISOString()}] ${note}`);
    ticket.updatedAt = new Date().toISOString();
    this.save();
    return true;
  }

  addDependency(ticketId: string, dependsOnId: string): boolean {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) return false;
    if (!this.store.tickets[dependsOnId]) return false;
    if (!ticket.dependencies.includes(dependsOnId)) {
      ticket.dependencies.push(dependsOnId);
      ticket.updatedAt = new Date().toISOString();
      this.save();
    }
    return true;
  }

  // ─── Symphony-style Orchestration Methods ───────────────────────────

  /**
   * Get or create isolated workspace for a ticket (Symphony-style isolation).
   * Each ticket gets its own workspace directory for safe agent execution.
   */
  getWorkspacePath(ticketId: string): string {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) throw new Error(`Ticket ${ticketId} not found`);

    if (!ticket.workspacePath) {
      const workspaceRoot = process.env.VIBE_WORKSPACE_ROOT ||
        join(this.cwd, '.vibe', 'workspaces');
      mkdirSync(workspaceRoot, { recursive: true });

      // Sanitize ticket identifier for filesystem
      const safeName = `ticket-${ticket.number}-${ticket.id}`.replace(/[^A-Za-z0-9._-]/g, '_');
      ticket.workspacePath = join(workspaceRoot, safeName);
      mkdirSync(ticket.workspacePath, { recursive: true });
      ticket.updatedAt = new Date().toISOString();
      this.save();
    }

    return ticket.workspacePath;
  }

  /**
   * Start a new run attempt for a ticket (Symphony lifecycle tracking).
   */
  startRunAttempt(ticketId: string, agentSessionId?: string): RunAttempt | null {
    const ticket = this.store.tickets[ticketId];
    if (!ticket) return null;

    if (!ticket.runAttempts) ticket.runAttempts = [];

    const attempt: RunAttempt = {
      id: this.generateId(),
      ticketId,
      attempt: ticket.runAttempts.length + 1,
      status: 'running',
      startedAt: new Date().toISOString(),
      agentSessionId,
    };

    ticket.runAttempts.push(attempt);
    ticket.lastRunAt = attempt.startedAt;
    ticket.status = 'in_progress';
    ticket.updatedAt = new Date().toISOString();
    this.save();

    log.info(`[TicketSystem] Started run attempt #${attempt.attempt} for ticket #${ticket.number}`);
    return attempt;
  }

  /**
   * End a run attempt with status (Symphony lifecycle tracking).
   */
  endRunAttempt(ticketId: string, attemptId: string, status: RunAttempt['status'], error?: string): boolean {
    const ticket = this.store.tickets[ticketId];
    if (!ticket?.runAttempts) return false;

    const attempt = ticket.runAttempts.find(a => a.id === attemptId);
    if (!attempt) return false;

    attempt.status = status;
    attempt.endedAt = new Date().toISOString();
    attempt.error = error;

    if (status === 'succeeded') {
      ticket.status = 'review';
    } else if (status === 'failed' || status === 'timed_out' || status === 'cancelled') {
      ticket.status = 'open';
    }

    ticket.updatedAt = new Date().toISOString();
    this.save();

    log.info(`[TicketSystem] Ended run attempt #${attempt.attempt} for ticket #${ticket.number}: ${status}`);
    return true;
  }

  /**
   * Get tickets eligible for auto-dispatch (Symphony-style poll results).
   * Returns tickets that are:
   * - In active states (open, in_progress)
   * - Not blocked by other tickets
   * - Not already running
   */
  getDispatchableTickets(): Ticket[] {
    const activeStates: TicketStatus[] = ['open', 'in_progress'];
    const now = new Date().toISOString();

    return Object.values(this.store.tickets)
      .filter(t => {
        if (!activeStates.includes(t.status)) return false;

        const hasRunningAttempt = t.runAttempts?.some(a =>
          a.status === 'preparing' || a.status === 'running'
        );
        if (hasRunningAttempt) return false;

        const blockedByOpen = t.dependencies.some(depId => {
          const dep = this.store.tickets[depId];
          return dep && dep.status !== 'done' && dep.status !== 'closed';
        });
        if (blockedByOpen) return false;

        if (t.blockedBy?.length) {
          const hasActiveBlocker = t.blockedBy.some(blockId => {
            const blocker = this.store.tickets[blockId];
            return blocker && blocker.status !== 'done' && blocker.status !== 'closed';
          });
          if (hasActiveBlocker) return false;
        }

        return true;
      })
      .sort((a, b) => {
        const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
        const pDiff = (priorityOrder[a.priority] ?? 99) - (priorityOrder[b.priority] ?? 99);
        if (pDiff !== 0) return pDiff;

        if (!a.lastRunAt) return -1;
        if (!b.lastRunAt) return 1;
        return a.lastRunAt.localeCompare(b.lastRunAt);
      });
  }

  /**
   * Check for stalled run attempts (Symphony-style stall detection).
   * Returns tickets with runs that have exceeded timeout.
   */
  checkStalledRuns(timeoutMs: number = 300000): Ticket[] {
    const now = Date.now();
    const stalled: Ticket[] = [];

    for (const ticket of Object.values(this.store.tickets)) {
      if (!ticket.runAttempts) continue;

      const runningAttempt = ticket.runAttempts.find(a => a.status === 'running');
      if (!runningAttempt) continue;

      const startedAt = new Date(runningAttempt.startedAt).getTime();
      if (now - startedAt > timeoutMs) {
        stalled.push(ticket);
        runningAttempt.status = 'timed_out';
        runningAttempt.endedAt = new Date().toISOString();
        runningAttempt.error = `Stalled: exceeded ${timeoutMs}ms timeout`;
        ticket.status = 'open';
        ticket.updatedAt = new Date().toISOString();
        log.warn(`[TicketSystem] Detected stalled run for ticket #${ticket.number}`);
      }
    }

    if (stalled.length > 0) this.save();
    return stalled;
  }

  listTickets(filter?: {
    status?: TicketStatus;
    priority?: TicketPriority;
    type?: TicketType;
    assignee?: string;
    label?: string;
  }): Ticket[] {
    let tickets = Object.values(this.store.tickets);

    if (filter) {
      if (filter.status) tickets = tickets.filter(t => t.status === filter.status);
      if (filter.priority) tickets = tickets.filter(t => t.priority === filter.priority);
      if (filter.type) tickets = tickets.filter(t => t.type === filter.type);
      if (filter.assignee) tickets = tickets.filter(t => t.assignee === filter.assignee);
      if (filter.label) tickets = tickets.filter(t => t.labels.includes(filter.label!));
    }

    return tickets.sort((a, b) => {
      const priorityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
      const statusOrder = { open: 0, in_progress: 1, review: 2, done: 3, closed: 4, wont_fix: 5 };
      const pDiff = (priorityOrder[a.priority] ?? 99) - (priorityOrder[b.priority] ?? 99);
      if (pDiff !== 0) return pDiff;
      return (statusOrder[a.status] ?? 99) - (statusOrder[b.status] ?? 99);
    });
  }

  createSession(options: {
    agentId: string;
    engine: string;
    requestId: string;
    parentTicketId?: string;
  }): SessionRecord {
    const id = this.generateId();
    const session: SessionRecord = {
      id,
      projectPath: this.cwd,
      agentId: options.agentId,
      engine: options.engine,
      requestId: options.requestId,
      parentTicketId: options.parentTicketId,
      status: 'active',
      startedAt: new Date().toISOString(),
      tasks: [],
    };
    this.store.sessions[id] = session;
    this.save();
    log.info(`[TicketSystem] Created session ${id} with agent ${options.agentId}`);
    return session;
  }

  updateSessionStatus(sessionId: string, status: SessionRecord['status'], summary?: string): boolean {
    const session = this.store.sessions[sessionId];
    if (!session) return false;
    session.status = status;
    session.endedAt = new Date().toISOString();
    if (summary) session.summary = summary;
    this.save();
    return true;
  }

  addTaskToSession(sessionId: string, content: string, taskId?: string): TrackedTask | null {
    const session = this.store.sessions[sessionId];
    if (!session) return null;

    const task: TrackedTask = {
      id: taskId || this.generateId(),
      sessionId,
      content,
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    session.tasks.push(task);
    this.save();
    return task;
  }

  updateTaskStatus(sessionId: string, taskId: string, status: TaskStatus, result?: string, error?: string): boolean {
    const session = this.store.sessions[sessionId];
    if (!session) return false;

    const task = session.tasks.find(t => t.id === taskId);
    if (!task) return false;

    task.status = status;
    task.updatedAt = new Date().toISOString();
    if (status === 'completed') task.completedAt = new Date().toISOString();
    if (result) task.result = result;
    if (error) task.error = error;
    this.save();
    return true;
  }

  getSessionsByProject(projectPath?: string): SessionRecord[] {
    const path = projectPath || this.cwd;
    return Object.values(this.store.sessions)
      .filter(s => s.projectPath === path)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.store.sessions[sessionId];
  }

  getTasksByTicket(ticketId: string): TrackedTask[] {
    const tasks: TrackedTask[] = [];
    for (const session of Object.values(this.store.sessions)) {
      for (const task of session.tasks) {
        if (task.ticketId === ticketId) {
          tasks.push(task);
        }
      }
    }
    return tasks;
  }

  linkTaskToTicket(sessionId: string, taskId: string, ticketId: string): boolean {
    const session = this.store.sessions[sessionId];
    if (!session) return false;
    const task = session.tasks.find(t => t.id === taskId);
    if (!task) return false;
    task.ticketId = ticketId;
    this.save();
    return true;
  }

  getStats(): {
    total: number;
    byStatus: Record<TicketStatus, number>;
    byPriority: Record<TicketPriority, number>;
    completionRate: number;
  } {
    const tickets = Object.values(this.store.tickets);
    const byStatus: Record<string, number> = {};
    const byPriority: Record<string, number> = {};

    for (const t of tickets) {
      byStatus[t.status] = (byStatus[t.status] || 0) + 1;
      byPriority[t.priority] = (byPriority[t.priority] || 0) + 1;
    }

    const done = (byStatus['done'] || 0) + (byStatus['closed'] || 0);
    return {
      total: tickets.length,
      byStatus: byStatus as Record<TicketStatus, number>,
      byPriority: byPriority as Record<TicketPriority, number>,
      completionRate: tickets.length > 0 ? done / tickets.length : 0,
    };
  }

  addLabel(label: string): void {
    if (!this.store.labels.includes(label)) {
      this.store.labels.push(label);
      this.save();
    }
  }

  getLabels(): string[] {
    return [...this.store.labels];
  }

  exportToMarkdown(): string {
    const tickets = this.listTickets();
    let md = `# Tickets Export\n\n`;
    md += `Generated: ${new Date().toISOString()}\n\n`;
    md += `## Stats\n\n`;
    const stats = this.getStats();
    md += `- Total: ${stats.total}\n`;
    md += `- Completion Rate: ${(stats.completionRate * 100).toFixed(1)}%\n\n`;

    for (const t of tickets) {
      const statusIcon = t.status === 'done' || t.status === 'closed' ? '✅' :
                         t.status === 'in_progress' ? '🚧' :
                         t.status === 'review' ? '👀' : '○';
      const priorityIcon = t.priority === 'critical' ? '🔴' :
                           t.priority === 'high' ? '🟠' :
                           t.priority === 'medium' ? '🟡' : '🟢';

      md += `## #${t.number} ${t.title}\n\n`;
      md += `- **Status**: ${t.status} ${statusIcon}\n`;
      md += `- **Priority**: ${t.priority} ${priorityIcon}\n`;
      md += `- **Type**: ${t.type}\n`;
      if (t.labels.length) md += `- **Labels**: ${t.labels.join(', ')}\n`;
      if (t.assignee) md += `- **Assignee**: ${t.assignee}\n`;
      md += `- **Created**: ${t.createdAt}\n`;
      if (t.completedAt) md += `- **Completed**: ${t.completedAt}\n`;
      md += `\n${t.description}\n`;

      if (t.subtasks.length) {
        md += `\n### Subtasks\n\n`;
        for (const s of t.subtasks) {
          md += `- [${s.completed ? 'x' : ' '}] ${s.content}\n`;
        }
      }

      if (t.notes.length) {
        md += `\n### Notes\n\n`;
        for (const n of t.notes) {
          md += `> ${n}\n\n`;
        }
      }

      md += `\n---\n\n`;
    }

    return md;
  }

  // Strip tool-call XML debris that leaks into streamed task content
  // (e.g. "...CSV)</task", "<task status=\"pending\">Add ...</parameter>").
  private sanitizeTaskContent(raw: string): string {
    return raw
      .split(/<\/?(?:task|parameter|function_calls|invoke|script)\b/i)[0]
      .replace(/<[^>]*>/g, '')        // complete tags
      .replace(/<\/?[a-z]*\s*$/i, '') // trailing dangling/partial tag (e.g. "...CSV)</")
      .trim();
  }

  // Collapse streaming-snapshot fragments: when the importer is fed successive
  // partial titles of the same task ("Implement CLI", "Implement CLI interface",
  // ...), drop every entry that is a strict prefix of a longer one in the batch.
  private dedupeFragments(
    tasks: Array<{ id: string; content: string; status: string; priority?: string }>,
  ): Array<{ id: string; content: string; status: string; priority?: string }> {
    const cleaned = tasks
      .map(t => ({ ...t, content: this.sanitizeTaskContent(t.content) }))
      .filter(t => t.content.length >= 3); // drop empty / single-token debris
    // Longest-first so a kept entry can absorb its shorter prefixes.
    const sorted = [...cleaned].sort((a, b) => b.content.length - a.content.length);
    const kept: typeof sorted = [];
    for (const t of sorted) {
      const isPrefixOfKept = kept.some(k => k.content.startsWith(t.content));
      if (!isPrefixOfKept) kept.push(t);
    }
    return kept;
  }

  importFromTaskList(tasks: Array<{ id: string; content: string; status: string; priority?: string }>): number {
    let imported = 0;
    for (const task of this.dedupeFragments(tasks)) {
      const status: TicketStatus = task.status === 'completed' ? 'done' :
                                   task.status === 'in_progress' ? 'in_progress' : 'open';
      const priority: TicketPriority = task.priority === 'high' ? 'high' :
                                       task.priority === 'low' ? 'low' : 'medium';

      const existingTicket = Object.values(this.store.tickets).find(
        t => t.description === `Imported from task: ${task.id}` || t.title === task.content
      );

      if (existingTicket) {
        this.updateTicket(existingTicket.id, { status, priority });
      } else {
        this.createTicket({
          title: task.content,
          description: `Imported from task: ${task.id}`,
          priority,
          type: 'task',
          labels: ['imported'],
        });
      }
      imported++;
    }
    log.info(`[TicketSystem] Synced ${imported} tickets from task list`);
    return imported;
  }

  // One-shot cleanup of historical import corruption: among 'imported' tickets,
  // delete XML-debris titles and streaming-snapshot prefix-fragments (titles that
  // are a strict prefix of another imported ticket's title). Returns count removed.
  pruneImportedFragments(): number {
    const imported = Object.values(this.store.tickets).filter(t => t.labels?.includes('imported'));
    const toDelete = new Set<string>();
    const debris = /<\/?(?:task|parameter|function_calls|invoke|script)\b/i;

    // Debris / too-short titles.
    for (const t of imported) {
      const clean = this.sanitizeTaskContent(t.title);
      if (debris.test(t.title) || clean.length < 3) toDelete.add(t.id);
    }
    // Prefix-fragments: title is a strict prefix of a longer imported title.
    const survivors = imported.filter(t => !toDelete.has(t.id));
    const byLenDesc = [...survivors].sort((a, b) => b.title.length - a.title.length);
    for (let i = 0; i < byLenDesc.length; i++) {
      const t = byLenDesc[i];
      const isPrefix = byLenDesc.some(o => o.id !== t.id && o.title.length > t.title.length && o.title.startsWith(t.title));
      if (isPrefix) toDelete.add(t.id);
    }

    let removed = 0;
    for (const id of toDelete) {
      if (this.store.tickets[id]) { delete this.store.tickets[id]; removed++; }
    }
    if (removed > 0) this.save();
    log.info(`[TicketSystem] Pruned ${removed} corrupted imported tickets`);
    return removed;
  }
}

let _instance: TicketSystem | null = null;
let _instanceCwd: string | null = null;

export function getTicketSystem(cwd: string): TicketSystem {
  const resolved = resolve(cwd);
  if (!_instance || _instanceCwd !== resolved) {
    _instance = new TicketSystem(resolved);
    _instanceCwd = resolved;
  }
  return _instance;
}

export function resetTicketSystem(cwd?: string): TicketSystem | null {
  if (cwd) {
    const resolved = resolve(cwd);
    _instance = new TicketSystem(resolved);
    _instanceCwd = resolved;
    return _instance;
  }
  _instance = null;
  _instanceCwd = null;
  return null;
}
