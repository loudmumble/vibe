import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TicketSystem, type Ticket, type TicketStore } from './ticket-system';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';

vi.mock('electron-log', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('TicketSystem', () => {
  let system: TicketSystem;
  const testCwd = '/tmp/vibe-test-tickets-' + Date.now();

  beforeEach(() => {
    if (existsSync(testCwd)) {
      rmSync(testCwd, { recursive: true });
    }
    mkdirSync(testCwd, { recursive: true });
    system = new TicketSystem(testCwd);
  });

  describe('createTicket', () => {
    it('should create a ticket with default values', () => {
      const ticket = system.createTicket({ title: 'Test ticket' });

      expect(ticket).toBeDefined();
      expect(ticket.id).toBeDefined();
      expect(ticket.number).toBe(1);
      expect(ticket.title).toBe('Test ticket');
      expect(ticket.status).toBe('open');
      expect(ticket.priority).toBe('medium');
      expect(ticket.type).toBe('task');
      expect(ticket.subtasks).toEqual([]);
      expect(ticket.dependencies).toEqual([]);
      expect(ticket.notes).toEqual([]);
    });

    it('should create a ticket with custom values', () => {
      const ticket = system.createTicket({
        title: 'Critical bug',
        description: 'A critical bug',
        priority: 'critical',
        type: 'bug',
        labels: ['urgent', 'backend'],
        assignee: 'developer1',
      });

      expect(ticket.title).toBe('Critical bug');
      expect(ticket.description).toBe('A critical bug');
      expect(ticket.priority).toBe('critical');
      expect(ticket.type).toBe('bug');
      expect(ticket.labels).toEqual(['urgent', 'backend']);
      expect(ticket.assignee).toBe('developer1');
    });

    it('should increment ticket numbers', () => {
      const ticket1 = system.createTicket({ title: 'First' });
      const ticket2 = system.createTicket({ title: 'Second' });

      expect(ticket1.number).toBe(1);
      expect(ticket2.number).toBe(2);
    });
  });

  describe('getTicket', () => {
    it('should retrieve a ticket by id', () => {
      const created = system.createTicket({ title: 'Test' });
      const retrieved = system.getTicket(created.id);

      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe(created.id);
      expect(retrieved?.title).toBe('Test');
    });

    it('should return undefined for non-existent ticket', () => {
      const retrieved = system.getTicket('non-existent-id');
      expect(retrieved).toBeUndefined();
    });
  });

  describe('getTicketByNumber', () => {
    it('should retrieve a ticket by number', () => {
      const created = system.createTicket({ title: 'Test' });
      const retrieved = system.getTicketByNumber(created.number);

      expect(retrieved).toBeDefined();
      expect(retrieved?.number).toBe(created.number);
    });
  });

  describe('updateTicket', () => {
    it('should update ticket fields', () => {
      const ticket = system.createTicket({ title: 'Original' });
      const updated = system.updateTicket(ticket.id, {
        title: 'Updated',
        status: 'in_progress',
        priority: 'high',
      });

      expect(updated).toBeDefined();
      expect(updated?.title).toBe('Updated');
      expect(updated?.status).toBe('in_progress');
      expect(updated?.priority).toBe('high');
    });

    it('should set completedAt when status changes to done', () => {
      const ticket = system.createTicket({ title: 'Test' });
      const updated = system.updateTicket(ticket.id, { status: 'done' });

      expect(updated?.completedAt).toBeDefined();
      expect(updated?.status).toBe('done');
    });

    it('should return null for non-existent ticket', () => {
      const result = system.updateTicket('non-existent', { title: 'Updated' });
      expect(result).toBeNull();
    });
  });

  describe('deleteTicket', () => {
    it('should delete a ticket', () => {
      const ticket = system.createTicket({ title: 'To delete' });
      const result = system.deleteTicket(ticket.id);

      expect(result).toBe(true);
      expect(system.getTicket(ticket.id)).toBeUndefined();
    });

    it('should return false for non-existent ticket', () => {
      const result = system.deleteTicket('non-existent');
      expect(result).toBe(false);
    });
  });

  describe('subtasks', () => {
    it('should add a subtask', () => {
      const ticket = system.createTicket({ title: 'Parent' });
      const subtask = system.addSubtask(ticket.id, 'Subtask 1');

      expect(subtask).toBeDefined();
      expect(subtask?.content).toBe('Subtask 1');
      expect(subtask?.completed).toBe(false);

      const updated = system.getTicket(ticket.id);
      expect(updated?.subtasks.length).toBe(1);
    });

    it('should toggle subtask completion', () => {
      const ticket = system.createTicket({ title: 'Parent' });
      const subtask = system.addSubtask(ticket.id, 'Subtask 1');

      const result = system.toggleSubtask(ticket.id, subtask!.id);
      expect(result).toBe(true);

      const updated = system.getTicket(ticket.id);
      expect(updated?.subtasks[0].completed).toBe(true);
    });

    it('should return null when adding subtask to non-existent ticket', () => {
      const result = system.addSubtask('non-existent', 'Subtask');
      expect(result).toBeNull();
    });
  });

  describe('notes', () => {
    it('should add a note', () => {
      const ticket = system.createTicket({ title: 'Test' });
      const result = system.addNote(ticket.id, 'Important note');

      expect(result).toBe(true);

      const updated = system.getTicket(ticket.id);
      expect(updated?.notes.length).toBe(1);
      expect(updated?.notes[0]).toContain('Important note');
    });

    it('should return false when adding note to non-existent ticket', () => {
      const result = system.addNote('non-existent', 'Note');
      expect(result).toBe(false);
    });
  });

  describe('dependencies', () => {
    it('should add a dependency', () => {
      const ticket1 = system.createTicket({ title: 'First' });
      const ticket2 = system.createTicket({ title: 'Second' });

      const result = system.addDependency(ticket2.id, ticket1.id);
      expect(result).toBe(true);

      const updated = system.getTicket(ticket2.id);
      expect(updated?.dependencies).toContain(ticket1.id);
    });

    it('should not add duplicate dependencies', () => {
      const ticket1 = system.createTicket({ title: 'First' });
      const ticket2 = system.createTicket({ title: 'Second' });

      system.addDependency(ticket2.id, ticket1.id);
      system.addDependency(ticket2.id, ticket1.id);

      const updated = system.getTicket(ticket2.id);
      expect(updated?.dependencies.filter(d => d === ticket1.id).length).toBe(1);
    });
  });

  describe('listTickets', () => {
    it('should list all tickets', () => {
      system.createTicket({ title: 'Ticket 1' });
      system.createTicket({ title: 'Ticket 2' });
      system.createTicket({ title: 'Ticket 3' });

      const tickets = system.listTickets();
      expect(tickets.length).toBe(3);
    });

    it('should filter by status', () => {
      const ticket1 = system.createTicket({ title: 'Open' });
      const ticket2 = system.createTicket({ title: 'Done' });
      system.updateTicket(ticket2.id, { status: 'done' });

      const openTickets = system.listTickets({ status: 'open' });
      expect(openTickets.length).toBe(1);
      expect(openTickets[0].title).toBe('Open');

      const doneTickets = system.listTickets({ status: 'done' });
      expect(doneTickets.length).toBe(1);
      expect(doneTickets[0].title).toBe('Done');
    });

    it('should filter by priority', () => {
      system.createTicket({ title: 'Low', priority: 'low' });
      system.createTicket({ title: 'High', priority: 'high' });
      system.createTicket({ title: 'Critical', priority: 'critical' });

      const highPriority = system.listTickets({ priority: 'high' });
      expect(highPriority.length).toBe(1);
      expect(highPriority[0].priority).toBe('high');
    });
  });

  describe('sessions', () => {
    it('should create a session', () => {
      const session = system.createSession({
        agentId: 'sisyphus',
        engine: 'core',
        requestId: 'req-123',
      });

      expect(session).toBeDefined();
      expect(session.agentId).toBe('sisyphus');
      expect(session.engine).toBe('core');
      expect(session.status).toBe('active');
    });

    it('should add task to session', () => {
      const session = system.createSession({
        agentId: 'sisyphus',
        engine: 'core',
        requestId: 'req-123',
      });

      const task = system.addTaskToSession(session.id, 'Implement feature');
      expect(task).toBeDefined();
      expect(task?.content).toBe('Implement feature');
      expect(task?.status).toBe('pending');
    });

    it('should update task status', () => {
      const session = system.createSession({
        agentId: 'sisyphus',
        engine: 'core',
        requestId: 'req-123',
      });

      const task = system.addTaskToSession(session.id, 'Implement feature');
      const result = system.updateTaskStatus(session.id, task!.id, 'completed', 'Done!');

      expect(result).toBe(true);

      const updatedSession = system.getSession(session.id);
      expect(updatedSession?.tasks[0].status).toBe('completed');
      expect(updatedSession?.tasks[0].result).toBe('Done!');
    });
  });

  describe('getStats', () => {
    it('should return correct statistics', () => {
      system.createTicket({ title: 'Open 1', priority: 'high' });
      system.createTicket({ title: 'Open 2', priority: 'low' });
      const ticket3 = system.createTicket({ title: 'Done' });
      system.updateTicket(ticket3.id, { status: 'done' });

      const stats = system.getStats();
      expect(stats.total).toBe(3);
      expect(stats.byStatus.open).toBe(2);
      expect(stats.byStatus.done).toBe(1);
      expect(stats.byPriority.high).toBe(1);
      expect(stats.byPriority.low).toBe(1);
      expect(stats.completionRate).toBeCloseTo(1 / 3);
    });
  });

  describe('exportToMarkdown', () => {
    it('should export tickets to markdown', () => {
      system.createTicket({ title: 'Test ticket', priority: 'high' });
      const md = system.exportToMarkdown();

      expect(md).toContain('# Tickets Export');
      expect(md).toContain('Test ticket');
      expect(md).toContain('high');
    });
  });

  describe('dispatchable tickets', () => {
    it('should return tickets eligible for dispatch', () => {
      const ticket1 = system.createTicket({ title: 'Open', priority: 'high' });
      const ticket2 = system.createTicket({ title: 'Done', priority: 'critical' });
      system.updateTicket(ticket2.id, { status: 'done' });

      const dispatchable = system.getDispatchableTickets();
      expect(dispatchable.length).toBe(1);
      expect(dispatchable[0].title).toBe('Open');
    });
  });

  describe('runAttempts', () => {
    it('resets ticket status to open when a run attempt is cancelled', () => {
      const ticket = system.createTicket({ title: 'Cancelable task' });
      const attempt = system.startRunAttempt(ticket.id);
      expect(attempt).toBeDefined();
      expect(system.getTicket(ticket.id)?.status).toBe('in_progress');

      const ended = system.endRunAttempt(ticket.id, attempt!.id, 'cancelled', 'Stopped by user');
      expect(ended).toBe(true);
      expect(system.getTicket(ticket.id)?.status).toBe('open');
    });
  });
});
