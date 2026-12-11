import { logger } from '../../utils/logger';
const log = logger;
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import NumberInput from '../common/NumberInput';
import type { Ticket, TicketSubtask, SessionRecord, TrackedTask } from '../../types/electron';

type TicketFilter = 'all' | 'open' | 'in_progress' | 'review' | 'done' | 'orphan';
type TicketSort = 'priority' | 'created' | 'updated' | 'number';
type ViewMode = 'tickets' | 'sessions';
type TicketTypeFilter = 'all' | 'bug' | 'feature' | 'task' | 'research' | 'security';

const priorityColors: Record<string, string> = {
  critical: 'text-red bg-red/20',
  high: 'text-peach bg-peach/20',
  medium: 'text-yellow bg-yellow/20',
  low: 'text-green bg-green/20',
};

const statusIcons: Record<string, string> = {
  open: '○',
  in_progress: '🚧',
  review: '👀',
  done: '✅',
  closed: '●',
  wont_fix: '✗',
};

const getSessionTaskStats = (session: SessionRecord): string => {
  const total = session.tasks.length;
  if (total === 0) return '0 tasks';
  const completed = session.tasks.filter(t => t.status === 'completed').length;
  const inProgress = session.tasks.filter(t => t.status === 'in_progress').length;
  const failed = session.tasks.filter(t => t.status === 'failed').length;
  const parts = [`${completed}/${total}`];
  if (inProgress > 0) parts.push(`${inProgress} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.join(' • ');
};

type GroupMode = 'orchestrator' | 'research';

const TicketPanel: React.FC = () => {
  const [rawTickets, setRawTickets] = useState<Ticket[]>([]);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [filter, setFilter] = useState<TicketFilter>('all');
  const [typeFilter, setTypeFilter] = useState<TicketTypeFilter>('all');
  const [sortBy, setSortBy] = useState<TicketSort>('priority');
  const [viewMode, setViewMode] = useState<ViewMode>('tickets');
  const [selectedTicket, setSelectedTicket] = useState<Ticket | null>(null);
  const [selectedSession, setSelectedSession] = useState<SessionRecord | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [showVariantPrompt, setShowVariantPrompt] = useState(false);
  const [variantPrompt, setVariantPrompt] = useState('');
  const [showGroupRun, setShowGroupRun] = useState(false);
  const [groupMode, setGroupMode] = useState<GroupMode>('orchestrator');
  const [groupTicketIds, setGroupTicketIds] = useState<string[]>([]);
  const [groupPrompt, setGroupPrompt] = useState('');
  const [forwardToOrchestrator, setForwardToOrchestrator] = useState(false);
  const [forwardPrompt, setForwardPrompt] = useState('');
  const [forwardDelay, setForwardDelay] = useState(0);
  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newPriority, setNewPriority] = useState<string>('medium');
  const [newType, setNewType] = useState<string>('task');
  const [stats, setStats] = useState<{ total: number; completionRate: number } | null>(null);
  const [executing, setExecuting] = useState<Record<string, boolean>>({});

  const loadTickets = useCallback(async () => {
    try {
      const filterObj: Record<string, string> = {};
      if (filter !== 'all' && filter !== 'orphan') filterObj.status = filter;
      if (typeFilter !== 'all') filterObj.type = typeFilter;
      const result = await window.electronAPI.ticketList(Object.keys(filterObj).length > 0 ? filterObj : undefined);
      if (result.success && result.tickets) {
        setRawTickets([...result.tickets]);
        const runningTickets: Record<string, boolean> = {};
        for (const ticket of result.tickets) {
          const isActive = ticket.runAttempts?.some(a => a.status === 'running' || a.status === 'preparing');
          if (isActive) runningTickets[ticket.id] = true;
        }
        setExecuting(runningTickets);
      }
    } catch (err) {
      log.error('Failed to load tickets:', err);
    }
  }, [filter, typeFilter]);

  const tickets = useMemo(() => {
    let filtered = [...rawTickets];
    // Orphan filter: tickets with no linked sessions
    if (filter === 'orphan') {
      const linkedIds = new Set(sessions.map(s => s.parentTicketId).filter(Boolean));
      filtered = filtered.filter(t => !linkedIds.has(t.id));
    }
    return filtered.sort((a, b) => {
      if (sortBy === 'priority') {
        const pOrder = { critical: 0, high: 1, medium: 2, low: 3 };
        return (pOrder[a.priority] ?? 99) - (pOrder[b.priority] ?? 99);
      }
      if (sortBy === 'created') return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (sortBy === 'updated') return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
      return b.number - a.number;
    });
  }, [rawTickets, filter, sortBy, sessions]);

  const loadStats = useCallback(async () => {
    try {
      const result = await window.electronAPI.ticketStats();
      if (result.success && result.stats) {
        setStats({ total: ((result.stats as unknown) as Record<string, number>).total ?? 0, completionRate: ((result.stats as unknown) as Record<string, number>).completionRate ?? 0 });
      }
    } catch (err) {
      log.error('Failed to load stats:', err);
    }
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const result = await window.electronAPI.ticketSessionList();
      if (result.success && result.sessions) {
        setSessions(result.sessions as unknown as SessionRecord[]);
      }
    } catch (err) {
      log.error('Failed to load sessions:', err);
    }
  }, []);

  useEffect(() => {
    void loadStats();
    void loadSessions();
  }, [loadStats, loadSessions]);

  useEffect(() => {
    void loadTickets();
  }, [loadTickets]);

  const createTicket = async () => {
    if (!newTitle.trim()) return;
    try {
      const result = await window.electronAPI.ticketCreate({
        title: newTitle,
        description: newDescription,
        priority: newPriority,
        type: newType,
      });
      if (result.success) {
        setNewTitle('');
        setNewDescription('');
        setShowCreateForm(false);
        loadTickets();
        loadStats();
      }
    } catch (err) {
      log.error('Failed to create ticket:', err);
    }
  };

  const updateTicketStatus = async (id: string, status: string) => {
    try {
      await window.electronAPI.ticketUpdate(id, { status });
      loadTickets();
      loadStats();
    } catch (err) {
      log.error('Failed to update ticket:', err);
    }
  };

  const addSubtask = async (ticketId: string, content: string) => {
    if (!content.trim()) return;
    try {
      await window.electronAPI.ticketAddSubtask(ticketId, content);
      loadTickets();
      if (selectedTicket?.id === ticketId) {
        const result = await window.electronAPI.ticketList();
        const updated = result.tickets?.find(t => t.id === ticketId);
        if (updated) setSelectedTicket(updated);
      }
    } catch (err) {
      log.error('Failed to add subtask:', err);
    }
  };

  const toggleSubtask = async (ticketId: string, subtaskId: string) => {
    try {
      await window.electronAPI.ticketToggleSubtask(ticketId, subtaskId);
      loadTickets();
      if (selectedTicket?.id === ticketId) {
        const result = await window.electronAPI.ticketList();
        const updated = result.tickets?.find(t => t.id === ticketId);
        if (updated) setSelectedTicket(updated);
      }
    } catch (err) {
      log.error('Failed to toggle subtask:', err);
    }
  };

  const addNote = async (ticketId: string, note: string) => {
    if (!note.trim()) return;
    try {
      await window.electronAPI.ticketAddNote(ticketId, note);
      const result = await window.electronAPI.ticketList();
      const updated = result.tickets?.find(t => t.id === ticketId);
      if (updated) setSelectedTicket(updated);
    } catch (err) {
      log.error('Failed to add note:', err);
    }
  };

  const importTasks = async () => {
    try {
      const result = await window.electronAPI.ticketImportTasks([]);
      if (result.success) {
        loadTickets();
        loadStats();
      }
    } catch (err) {
      log.error('Failed to import tasks:', err);
    }
  };

  const pruneImported = async () => {
    if (!confirm('Clean up corrupted "imported" tickets?\n\nThis removes XML-debris titles and streaming-snapshot fragments (partial duplicates), keeping the longest/complete version of each. Other tickets are untouched.')) return;
    try {
      const result = await window.electronAPI.ticketPruneImported();
      if (result.success) {
        alert(`Removed ${result.removed ?? 0} corrupted imported ticket(s).`);
        loadTickets();
        loadStats();
      } else {
        alert('Prune failed.');
      }
    } catch (err) {
      log.error('Failed to prune imported tickets:', err);
    }
  };

  const executeTicket = async (ticketId: string) => {
    if (executing[ticketId]) return;
    
    try {
      setExecuting(prev => ({ ...prev, [ticketId]: true }));
      const result = await window.electronAPI.ticketExecute(ticketId, { agentId: 'sisyphus' });
      
      if (result.success) {
        loadTickets();
      } else {
        alert(`Failed to execute ticket: ${result.error}`);
        setExecuting(prev => ({ ...prev, [ticketId]: false }));
      }
    } catch (err) {
      log.error('Failed to execute ticket:', err);
      setExecuting(prev => ({ ...prev, [ticketId]: false }));
    }
  };

  const resumeTicket = async (ticketId: string) => {
    try {
      const result = await window.electronAPI.ticketResume(ticketId);
      
      if (result.success && result.canResume && result.lastSessionId) {
        await window.electronAPI.orchestratorLoadSession(result.lastSessionId);
      }
      executeTicket(ticketId);
    } catch (err) {
      log.error('Failed to resume ticket:', err);
    }
  };

  const completeTicket = async (ticketId: string) => {
    try {
      const result = await window.electronAPI.ticketComplete(ticketId, {
        notes: 'Manually marked complete'
      });
      
      if (result.success) {
        loadTickets();
        loadStats();
        if (selectedTicket?.id === ticketId) {
          setSelectedTicket(result.ticket || null);
        }
      }
    } catch (err) {
      log.error('Failed to complete ticket:', err);
    }
  };

  const runVariant = async (ticketId: string, prompt: string) => {
    if (!prompt.trim()) return;
    try {
      await window.electronAPI.ticketRunWithContext(ticketId, { prompt });
      setShowVariantPrompt(false);
      setVariantPrompt('');
      loadSessions();
    } catch (err) {
      log.error('Failed to run variant:', err);
    }
  };

  const runGroup = async () => {
    if (groupTicketIds.length === 0 || !groupPrompt.trim()) return;
    try {
      if (groupMode === 'orchestrator') {
        await window.electronAPI.ticketRunGroup({
          ticketIds: groupTicketIds,
          prompt: groupPrompt
        });
      } else {
        await window.electronAPI.ticketResearchGroup({
          ticketIds: groupTicketIds,
          prompt: groupPrompt,
          forwardToOrchestrator,
          forwardPrompt: forwardToOrchestrator ? forwardPrompt : undefined,
          forwardDelayMs: forwardToOrchestrator ? forwardDelay * 1000 : undefined
        });
      }
      setShowGroupRun(false);
      setGroupTicketIds([]);
      setGroupPrompt('');
      setForwardToOrchestrator(false);
      setForwardPrompt('');
      loadSessions();
      loadTickets();
    } catch (err) {
      log.error('Failed to run group:', err);
    }
  };

  const toggleGroupTicket = (ticketId: string) => {
    setGroupTicketIds(prev =>
      prev.includes(ticketId)
        ? prev.filter(id => id !== ticketId)
        : [...prev, ticketId]
    );
  };

  const hasRunningAttempt = (ticket: Ticket): boolean => {
    return ticket.runAttempts?.some(a => a.status === 'running' || a.status === 'preparing') ?? false;
  };

  const getLastRunStatus = (ticket: Ticket): string | null => {
    if (!ticket.runAttempts || ticket.runAttempts.length === 0) return null;
    const last = ticket.runAttempts[ticket.runAttempts.length - 1];
    return last.status;
  };

  return (
    <div className="h-full flex flex-col bg-base text-text text-xs">
      <div className="flex items-center justify-between px-2 py-1 border-b border-surface0 bg-mantle">
        <div className="flex items-center gap-2">
          <span className="font-semibold">TaskTracker</span>
          <div className="flex bg-surface0 rounded p-0.5">
            <button onClick={() => setViewMode('tickets')}
              className={`px-2 py-0.5 rounded text-[10px] ${viewMode === 'tickets' ? 'bg-mauve/20 text-mauve' : 'text-subtext0 hover:text-text'}`}>
              Tasks
            </button>
            <button onClick={() => setViewMode('sessions')}
              className={`px-2 py-0.5 rounded text-[10px] ${viewMode === 'sessions' ? 'bg-mauve/20 text-mauve' : 'text-subtext0 hover:text-text'}`}>
              Sessions ({sessions.length})
            </button>
          </div>
          {stats && viewMode === 'tickets' && (
            <span className="text-subtext0">
              {stats.total} total • {Math.round(stats.completionRate * 100)}% done{filter === 'orphan' ? ` • ${tickets.length} orphaned` : ''}
            </span>
          )}
        </div>
        <div className="flex gap-1">
          {viewMode === 'tickets' && (
            <>
              <button onClick={() => { setShowGroupRun(true); setGroupMode('orchestrator'); }}
                className={`text-[10px] px-2 py-0.5 rounded ${showGroupRun && groupMode === 'orchestrator' ? 'bg-yellow/30 text-yellow' : 'bg-surface1 text-subtext0 hover:text-text'}`}>
                ▶ Run Group
              </button>
              <button onClick={() => { setShowGroupRun(true); setGroupMode('research'); }}
                className={`text-[10px] px-2 py-0.5 rounded ${showGroupRun && groupMode === 'research' ? 'bg-peach/30 text-peach' : 'bg-surface1 text-subtext0 hover:text-text'}`}>
                🔍 Research Group
              </button>
              <button onClick={importTasks} className="btn-secondary text-[10px] px-2 py-0.5" title="Import from tasks">
                ⬇ Import
              </button>
              <button onClick={() => setShowCreateForm(true)} className="btn-secondary text-[10px] px-2 py-0.5">
                + New
              </button>
              <button onClick={pruneImported} className="text-[10px] px-2 py-0.5 rounded bg-yellow/20 text-yellow hover:bg-yellow/30" title="Remove corrupted imported tickets (XML debris + streaming-snapshot fragments)">
                🧹 Prune
              </button>
<button onClick={async () => {
                    const categories = [...new Set(tickets.map(t => t.type))];
                    const category = window.prompt(`Clear tasks by category.\nAvailable: ${categories.join(', ')}\n\nType a category name or "done" to clear completed:`);
                    if (!category) return;
                    if (category.toLowerCase() === 'done' || category.toLowerCase() === 'completed') {
                      if (confirm('Clear all completed/closed tasks?')) {
                        await window.electronAPI.ticketClearCompleted();
                        loadTickets();
                        loadStats();
                      }
                    } else {
                      const matching = tickets.filter(t => t.type?.toLowerCase() === category.toLowerCase());
                      if (matching.length === 0) {
                        alert(`No tasks found with category "${category}"`);
                        return;
                      }
                      if (confirm(`Clear ${matching.length} "${category}" tasks?`)) {
                        await window.electronAPI.ticketDeleteBulk(matching.map(t => t.id));
                        loadTickets();
                        loadStats();
                      }
                    }
                  }} className="text-[10px] px-2 py-0.5 rounded bg-red/20 text-red hover:bg-red/30">
                    🗑 Clear
                  </button>
            </>
          )}
{viewMode === 'sessions' && (
                <>
                  <button onClick={() => { setShowGroupRun(true); setGroupMode('orchestrator'); }}
                    className={`text-[10px] px-2 py-0.5 rounded ${showGroupRun && groupMode === 'orchestrator' ? 'bg-yellow/30 text-yellow' : 'bg-surface1 text-subtext0 hover:text-text'}`}>
                    ▶ Run Group
                  </button>
                  <button onClick={() => { setShowGroupRun(true); setGroupMode('research'); }}
                    className={`text-[10px] px-2 py-0.5 rounded ${showGroupRun && groupMode === 'research' ? 'bg-peach/30 text-peach' : 'bg-surface1 text-subtext0 hover:text-text'}`}>
                    🔍 Research
                  </button>
                  <button onClick={importTasks} className="btn-secondary text-[10px] px-2 py-0.5" title="Import from tasks">
                    ⬇ Import
                  </button>
                  <button onClick={() => setShowCreateForm(true)} className="btn-secondary text-[10px] px-2 py-0.5">
                    + New
                  </button>
                  <button onClick={pruneImported} className="text-[10px] px-2 py-0.5 rounded bg-yellow/20 text-yellow hover:bg-yellow/30" title="Remove corrupted imported tickets (XML debris + streaming-snapshot fragments)">
                    🧹 Prune
                  </button>
                  <button onClick={async () => {
                    const categories = [...new Set(tickets.map(t => t.type))];
                    const category = window.prompt(`Clear tasks by category.\nAvailable: ${categories.join(', ')}\n\nType a category name or "done" to clear completed:`);
                    if (!category) return;
                    if (category.toLowerCase() === 'done' || category.toLowerCase() === 'completed') {
                      if (confirm('Clear all completed/closed tasks?')) {
                        await window.electronAPI.ticketClearCompleted();
                        loadTickets();
                        loadStats();
                      }
                    } else {
                      const matching = tickets.filter(t => t.type?.toLowerCase() === category.toLowerCase());
                      if (matching.length === 0) {
                        alert(`No tasks found with category "${category}"`);
                        return;
                      }
                      if (confirm(`Clear ${matching.length} "${category}" tasks?`)) {
                        await window.electronAPI.ticketDeleteBulk(matching.map(t => t.id));
                        loadTickets();
                        loadStats();
                      }
                    }
                  }} className="text-[10px] px-2 py-0.5 rounded bg-red/20 text-red hover:bg-red/30">
                    🗑 Clear
                  </button>
                  <button onClick={loadSessions} className="btn-secondary text-[10px] px-2 py-0.5">
                    ↻ Refresh
                  </button>
                </>
              )}
          {viewMode === 'tickets' && groupTicketIds.length > 0 && (
            <button onClick={async () => {
              if (confirm(`Delete ${groupTicketIds.length} selected tasks?`)) {
                await window.electronAPI.ticketDeleteBulk(groupTicketIds);
                setGroupTicketIds([]);
                setShowGroupRun(false);
                loadTickets();
              }
            }} className="text-[10px] px-2 py-0.5 rounded bg-red/20 text-red hover:bg-red/30">
              🗑 Delete ({groupTicketIds.length})
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 px-2 py-1 border-b border-surface0 bg-crust">
        <select value={filter} onChange={e => setFilter(e.target.value as TicketFilter)}
          className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
          <option value="all">All</option>
          <option value="open">Open</option>
          <option value="in_progress">In Progress</option>
          <option value="review">Review</option>
          <option value="done">Done</option>
          <option value="orphan">Orphaned</option>
        </select>
        {viewMode === 'tickets' && (
          <select value={typeFilter} onChange={e => setTypeFilter(e.target.value as TicketTypeFilter)}
            className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
            <option value="all">All Types</option>
            <option value="bug">Bug</option>
            <option value="feature">Feature</option>
            <option value="task">Task</option>
            <option value="research">Research</option>
            <option value="security">Security</option>
          </select>
        )}
        <select value={sortBy} onChange={e => setSortBy(e.target.value as TicketSort)}
          className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
          <option value="priority">Priority</option>
          <option value="created">Created</option>
          <option value="updated">Updated</option>
          <option value="number">Number</option>
        </select>
      </div>

      {showCreateForm && (
        <div className="p-2 border-b border-surface0 bg-mantle">
          <input value={newTitle} onChange={e => setNewTitle(e.target.value)}
            placeholder="Ticket title" className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 mb-1" />
          <textarea value={newDescription} onChange={e => setNewDescription(e.target.value)}
            placeholder="Description (optional)" className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 mb-1 h-16 resize-none" />
          <div className="flex gap-2 mb-2">
            <select value={newPriority} onChange={e => setNewPriority(e.target.value)}
              className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </select>
            <select value={newType} onChange={e => setNewType(e.target.value)}
              className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
              <option value="task">Task</option>
              <option value="bug">Bug</option>
              <option value="feature">Feature</option>
              <option value="research">Research</option>
              <option value="security">Security</option>
            </select>
          </div>
          <div className="flex gap-1">
            <button onClick={createTicket} className="btn-primary text-[10px] px-2 py-0.5">Create</button>
            <button onClick={() => setShowCreateForm(false)} className="btn-secondary text-[10px] px-2 py-0.5">Cancel</button>
          </div>
        </div>
      )}

      {showGroupRun && (
        <div className="p-2 border-b border-surface0 bg-mantle">
          <div className={`text-[10px] font-semibold mb-1 ${groupMode === 'orchestrator' ? 'text-yellow' : 'text-peach'}`}>
            {groupMode === 'orchestrator' ? '▶ Run Task Group (Orchestrator)' : '🔍 Research Task Group (Autoresearch)'}
          </div>
          <div className="text-[9px] text-subtext0 mb-2">
            {groupMode === 'orchestrator'
              ? 'Select tasks + your prompt → orchestrator executes'
              : 'Select tasks + your prompt → autoresearch gathers findings'}
          </div>
          <div className="max-h-28 overflow-y-auto mb-2 space-y-0.5 border border-surface1 rounded p-1">
            {tickets.map(ticket => (
              <label key={ticket.id} className="flex items-center gap-2 cursor-pointer hover:bg-surface0 px-1 py-0.5 rounded">
                <input type="checkbox"
                  checked={groupTicketIds.includes(ticket.id)}
                  onChange={() => toggleGroupTicket(ticket.id)}
                  className={groupMode === 'orchestrator' ? 'accent-yellow' : 'accent-peach'} />
                <span className="text-subtext0 text-[9px]">#{ticket.number}</span>
                <span className={`px-1 rounded text-[8px] ${priorityColors[ticket.priority]}`}>{ticket.priority}</span>
                <span className="truncate text-[10px]">{ticket.title}</span>
              </label>
            ))}
          </div>
          <textarea value={groupPrompt} onChange={e => setGroupPrompt(e.target.value)}
            placeholder={groupMode === 'orchestrator'
              ? "Your instruction (e.g., 'Add error handling', 'Refactor to use shared types')"
              : "What to research (e.g., 'Find best practices for X', 'Research libraries for Y')"}
            className="w-full bg-surface0 border border-surface1 rounded px-2 py-1 mb-2 h-10 resize-none text-[10px]" />
          <div className="flex items-center justify-between mb-2">
            <span className="text-[9px] text-subtext0">{groupTicketIds.length} tasks selected</span>
          </div>
          
          {groupMode === 'research' && (
            <div className="mb-2 p-2 bg-surface0 rounded border border-surface1">
              <label className="flex items-center gap-2 cursor-pointer mb-2">
                <input type="checkbox" checked={forwardToOrchestrator}
                  onChange={e => setForwardToOrchestrator(e.target.checked)}
                  className="accent-peach" />
                <span className="text-[10px] text-peach">↪ Auto-forward to Orchestrator</span>
              </label>
              {forwardToOrchestrator && (
                <div className="space-y-2">
                  <textarea value={forwardPrompt} onChange={e => setForwardPrompt(e.target.value)}
                    placeholder="Orchestrator prompt after research completes (e.g., 'Implement based on findings')"
                    className="w-full bg-base border border-surface1 rounded px-2 py-1 h-8 resize-none text-[9px]" />
                  <div className="flex items-center gap-2">
                    <span className="text-[9px] text-subtext0">Delay:</span>
                    <NumberInput value={forwardDelay} onChange={setForwardDelay}
                      className="w-12 bg-base border border-surface1 rounded px-1 py-0.5 text-[9px]" min={0} />
                    <span className="text-[9px] text-subtext0">seconds (0 = immediate)</span>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex gap-1">
            <button onClick={runGroup}
              disabled={groupTicketIds.length === 0 || !groupPrompt.trim() || (groupMode === 'research' && forwardToOrchestrator && !forwardPrompt.trim())}
              className={`text-[10px] px-2 py-0.5 rounded disabled:opacity-40 ${
                groupMode === 'orchestrator'
                  ? 'bg-yellow/20 text-yellow hover:bg-yellow/30'
                  : 'bg-peach/20 text-peach hover:bg-peach/30'
              }`}>
              {groupMode === 'orchestrator' ? '▶ Run' : '🔍 Research'}
            </button>
            <button onClick={() => { setShowGroupRun(false); setGroupTicketIds([]); setGroupPrompt(''); setForwardToOrchestrator(false); setForwardPrompt(''); }}
              className="text-[10px] px-2 py-0.5 bg-surface1 text-subtext0 rounded hover:text-text">
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {viewMode === 'sessions' ? (
          sessions.length === 0 ? (
            <div className="text-subtext0 italic p-2">No sessions recorded yet. Sessions are created when running orchestrator tasks.</div>
          ) : (
            <div className="divide-y divide-surface0">
              {sessions.map(session => (
                <div key={session.id}
                  className={`p-2 hover:bg-surface0 cursor-pointer ${selectedSession?.id === session.id ? 'bg-surface0' : ''}`}
                  onClick={() => setSelectedSession(session)}>
                  <div className="flex items-start gap-2">
                    <span className={`px-1 rounded text-[10px] ${
                      session.status === 'active' ? 'bg-green/20 text-green' :
                      session.status === 'completed' ? 'bg-blue/20 text-blue' :
                      session.status === 'failed' ? 'bg-red/20 text-red' : 'bg-surface1 text-subtext0'
                    }`}>
                      {session.status}
                    </span>
                    <div className="flex-1 min-w-0">
                      <div className="truncate text-[10px]">{session.agentId} • {session.engine}</div>
                      <div className="text-[9px] text-subtext0">{new Date(session.startedAt).toLocaleString()}</div>
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-subtext0 text-[10px]">{getSessionTaskStats(session)}</span>
                      {(session.status === 'completed' || session.status === 'failed') && session.parentTicketId && (
                        <button onClick={async (e) => {
                          e.stopPropagation();
                          await resumeTicket(session.parentTicketId!);
                        }} className="text-[9px] px-1.5 py-0.5 bg-mauve/20 text-mauve rounded hover:bg-mauve/30" title="Resume this session">
                          ↻
                        </button>
                      )}
                    </div>
                  </div>
                  {session.parentTicketId && (
                    <div className="text-[9px] text-mauve mt-1 ml-6">Linked to ticket</div>
                  )}
                  {selectedSession?.id === session.id && session.tasks.length > 0 && (
                    <div className="mt-2 ml-6 space-y-1 border-l-2 border-surface1 pl-2">
                      {session.summary && (
                        <div className="text-[9px] text-subtext0 mb-1">{session.summary}</div>
                      )}
                      {session.tasks.map(task => (
                        <div key={task.id} className="flex items-center gap-2 text-[10px]">
                          <span className={`w-3 h-3 flex-shrink-0 rounded-sm border ${
                            task.status === 'completed' ? 'bg-green border-green text-base' :
                            task.status === 'in_progress' ? 'bg-yellow border-yellow text-base' :
                            task.status === 'failed' ? 'bg-red border-red text-base' :
                            'border-surface1'
                          }`}>
                            {task.status === 'completed' ? '✓' : task.status === 'in_progress' ? '...' : ''}
                          </span>
                          <span className={`truncate ${task.status === 'completed' ? 'text-subtext0 line-through' : ''}`}>
                            {task.content}
                          </span>
                          {task.ticketId && (
                            <span className="text-[8px] text-mauve">#{task.ticketId.slice(0, 6)}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )
        ) : (
          tickets.length === 0 ? (
            <div className="text-subtext0 italic p-2">No tickets yet. Create one or import from tasks.</div>
          ) : (
            <div className="divide-y divide-surface0">
              {tickets.map(ticket => (
                <div key={ticket.id} className={`p-2 hover:bg-surface0 cursor-pointer ${selectedTicket?.id === ticket.id ? 'bg-surface0' : ''}`}
                  onClick={() => setSelectedTicket(ticket)}>
                  <div className="flex items-start gap-2">
                    <span className="text-subtext0">#{ticket.number}</span>
                    <span className={`px-1 rounded text-[10px] ${priorityColors[ticket.priority]}`}>
                      {ticket.priority}
                    </span>
                    <span className="flex-1 truncate">{ticket.title}</span>
                    <div className="flex items-center gap-1">
                      {hasRunningAttempt(ticket) && (
                        <span className="text-yellow animate-pulse" title="Running">▶</span>
                      )}
                      <span className="text-subtext0">{statusIcons[ticket.status]}</span>
                    </div>
                  </div>
                  {ticket.labels.length > 0 && (
                    <div className="flex gap-1 mt-1 ml-8">
                      {ticket.labels.slice(0, 3).map(l => (
                        <span key={l} className="bg-surface1 rounded px-1 text-[9px] text-subtext0">{l}</span>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )
        )}
      </div>

      {selectedTicket && (
        <div className="border-t border-surface0 bg-mantle p-2 max-h-80 overflow-y-auto">
          <div className="flex items-center justify-between mb-2">
            <span className="font-semibold">#{selectedTicket.number} {selectedTicket.title}</span>
            <button onClick={() => setSelectedTicket(null)} className="text-subtext0 hover:text-text">×</button>
          </div>

          <div className="flex flex-wrap gap-2 mb-2">
            <select value={selectedTicket.status}
              onChange={e => updateTicketStatus(selectedTicket.id, e.target.value)}
              className="bg-surface0 border border-surface1 rounded px-1 py-0.5 text-[10px]">
              <option value="open">Open</option>
              <option value="in_progress">In Progress</option>
              <option value="review">Review</option>
              <option value="done">Done</option>
              <option value="closed">Closed</option>
            </select>
            <span className={`px-1 rounded text-[10px] ${priorityColors[selectedTicket.priority]}`}>
              {selectedTicket.priority}
            </span>
            <span className="text-subtext0">{selectedTicket.type}</span>
          </div>

          <div className="flex flex-wrap gap-1 mb-2">
            {selectedTicket.status !== 'done' && selectedTicket.status !== 'closed' && (
              <>
                <button
                  onClick={() => executeTicket(selectedTicket.id)}
                  disabled={executing[selectedTicket.id] || hasRunningAttempt(selectedTicket)}
                  className={`text-[10px] px-2 py-0.5 rounded flex items-center gap-1 ${
                    executing[selectedTicket.id] || hasRunningAttempt(selectedTicket)
                      ? 'bg-surface1 text-subtext0 cursor-not-allowed'
                      : 'bg-green/20 text-green hover:bg-green/30'
                  }`}
                >
                  {executing[selectedTicket.id] || hasRunningAttempt(selectedTicket) ? (
                    <>⏸ Running...</>
                  ) : (
                    <>▶ Execute</>
                  )}
                </button>
                
                {selectedTicket.runAttempts && selectedTicket.runAttempts.length > 0 && (
                  <button
                    onClick={() => resumeTicket(selectedTicket.id)}
                    disabled={executing[selectedTicket.id] || hasRunningAttempt(selectedTicket)}
                    className={`text-[10px] px-2 py-0.5 rounded flex items-center gap-1 ${
                      executing[selectedTicket.id] || hasRunningAttempt(selectedTicket)
                        ? 'bg-surface1 text-subtext0 cursor-not-allowed'
                        : 'bg-mauve/20 text-mauve hover:bg-mauve/30'
                    }`}
                  >
                    ↻ Resume
                  </button>
                )}
                
                <button
                  onClick={() => completeTicket(selectedTicket.id)}
                  className="text-[10px] px-2 py-0.5 rounded bg-blue/20 text-blue hover:bg-blue/30"
                >
                  ✓ Complete
                </button>

                <button
                  onClick={async () => {
                    try {
                      await window.electronAPI.ticketResearch(selectedTicket.id);
                    } catch (err) {
                      log.error('Failed to research ticket:', err);
                    }
                  }}
                  className="text-[10px] px-2 py-0.5 rounded bg-peach/20 text-peach hover:bg-peach/30"
                >
                  🔍 Research
                </button>

                <div className="relative group">
                  <button
                    className="text-[10px] px-2 py-0.5 rounded bg-teal/20 text-teal hover:bg-teal/30"
                  >
                    ⚡ Breakdown ▾
                  </button>
                  <div className="absolute left-0 top-full mt-1 hidden group-hover:block z-10 bg-surface0 border border-surface1 rounded shadow-lg min-w-[160px]">
                    <button
                      onClick={async () => {
                        try {
                          await window.electronAPI.ticketBreakdown(selectedTicket.id);
                        } catch (err) {
                          log.error('Failed to breakdown ticket:', err);
                        }
                      }}
                      className="w-full text-left text-[10px] px-2 py-1.5 hover:bg-surface1 text-text"
                    >
                      📋 Add subtasks only
                    </button>
                    <button
                      onClick={async () => {
                        try {
                          await window.electronAPI.ticketBreakdown(selectedTicket.id, { addToTracker: true });
                          loadTickets();
                        } catch (err) {
                          log.error('Failed to breakdown ticket:', err);
                        }
                      }}
                      className="w-full text-left text-[10px] px-2 py-1.5 hover:bg-surface1 text-text"
                    >
                      📌 Add to tracker as tickets
                    </button>
                    <button
                      onClick={async () => {
                        try {
                          await window.electronAPI.ticketBreakdown(selectedTicket.id, { execute: true });
                        } catch (err) {
                          log.error('Failed to breakdown ticket:', err);
                        }
                      }}
                      className="w-full text-left text-[10px] px-2 py-1.5 hover:bg-surface1 text-text"
                    >
                      ▶ Breakdown & execute
                    </button>
                  </div>
                </div>

                <button
                  onClick={() => setShowVariantPrompt(!showVariantPrompt)}
                  className="text-[10px] px-2 py-0.5 rounded bg-yellow/20 text-yellow hover:bg-yellow/30"
                >
                  🔀 Run Variant
                </button>
              </>
            )}

            {showVariantPrompt && (
              <div className="w-full mt-2 p-2 bg-surface0 rounded border border-surface1">
                <div className="text-[9px] text-subtext0 mb-1">
                  Run alternative implementation with this ticket as context:
                </div>
                <textarea
                  value={variantPrompt}
                  onChange={e => setVariantPrompt(e.target.value)}
                  placeholder="E.g., 'Try implementing with X library instead' or 'Add error handling for Y case' or 'Optimize for performance'"
                  className="w-full bg-base border border-surface1 rounded px-2 py-1 text-[10px] h-16 resize-none mb-1"
                />
                <div className="flex gap-1">
                  <button
                    onClick={() => runVariant(selectedTicket!.id, variantPrompt)}
                    disabled={!variantPrompt.trim()}
                    className="text-[9px] px-2 py-0.5 bg-yellow/20 text-yellow rounded hover:bg-yellow/30 disabled:opacity-40"
                  >
                    ▶ Run with context
                  </button>
                  <button
                    onClick={() => { setShowVariantPrompt(false); setVariantPrompt(''); }}
                    className="text-[9px] px-2 py-0.5 bg-surface1 text-subtext0 rounded hover:text-text"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
            
            {getLastRunStatus(selectedTicket) && (
              <span className={`text-[9px] px-1 rounded ${
                getLastRunStatus(selectedTicket) === 'succeeded' ? 'bg-green/20 text-green' :
                getLastRunStatus(selectedTicket) === 'failed' ? 'bg-red/20 text-red' :
                getLastRunStatus(selectedTicket) === 'running' ? 'bg-yellow/20 text-yellow' :
                'bg-surface1 text-subtext0'
              }`}>
                Last: {getLastRunStatus(selectedTicket)}
              </span>
            )}
          </div>

          {selectedTicket.workspacePath && (
            <div className="text-[9px] text-subtext0 mb-2 font-mono bg-surface0/50 p-1 rounded">
              📁 {selectedTicket.workspacePath}
            </div>
          )}

          {selectedTicket.description && (
            <p className="text-subtext0 mb-2">{selectedTicket.description}</p>
          )}

          {selectedTicket.subtasks.length > 0 && (
            <div className="mb-2">
              <div className="text-subtext0 font-semibold mb-1">
                Subtasks ({selectedTicket.subtasks.filter(s => s.completed).length}/{selectedTicket.subtasks.length})
              </div>
              {selectedTicket.subtasks.map(st => (
                <label key={st.id} className="flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={st.completed}
                    onChange={() => toggleSubtask(selectedTicket.id, st.id)} />
                  <span className={st.completed ? 'line-through text-subtext0' : ''}>{st.content}</span>
                </label>
              ))}
            </div>
          )}

          {selectedTicket.notes.length > 0 && (
            <div className="mb-2">
              <div className="text-subtext0 font-semibold mb-1">Notes</div>
              <div className="max-h-20 overflow-y-auto">
                {selectedTicket.notes.slice(-3).map((note, i) => (
                  <div key={i} className="text-[9px] text-subtext0 bg-surface0/30 p-1 rounded mb-1">
                    {note}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex gap-1">
            <input id="newSubtask" placeholder="Add subtask..." className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-0.5 text-[10px]"
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  addSubtask(selectedTicket.id, (e.target as HTMLInputElement).value);
                  (e.target as HTMLInputElement).value = '';
                }
              }} />
            <input id="newNote" placeholder="Add note..." className="flex-1 bg-surface0 border border-surface1 rounded px-2 py-0.5 text-[10px]"
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  addNote(selectedTicket.id, (e.target as HTMLInputElement).value);
                  (e.target as HTMLInputElement).value = '';
                }
              }} />
          </div>
        </div>
      )}
    </div>
  );
};

export default TicketPanel;
