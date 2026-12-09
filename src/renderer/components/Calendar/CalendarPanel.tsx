import React, { useEffect, useState } from 'react';

interface CalendarAccount {
  id: string;
  name: string;
  url: string;
  user: string;
  isPrimary: boolean;
}

interface CalendarInfo {
  url: string;
  name: string;
  color?: string;
}

interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  status?: string;
}

// `new URL()` throws on empty/scheme-less values and crashes the whole panel render
// (notably mid-removal when an account's url is briefly absent). Degrade gracefully.
const safeHostname = (url: string | undefined): string => {
  if (!url) return '—';
  try { return new URL(url).hostname; }
  catch {
    try { return new URL(`https://${url}`).hostname; }
    catch { return url; }
  }
};

export const CalendarPanel: React.FC = () => {
  const [accounts, setAccounts] = useState<CalendarAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [calendars, setCalendars] = useState<CalendarInfo[]>([]);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [viewDate, setViewDate] = useState(new Date());

  const [newAccount, setNewAccount] = useState({ name: '', url: '', user: '', password: '' });
  const [newEvent, setNewEvent] = useState({ title: '', start: '', end: '', location: '', description: '' });

  useEffect(() => {
    loadAccounts();
  }, []);

  const loadAccounts = async (removedAccountId?: string) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.calendarListAccounts();
      if (result.success && result.accounts) {
        const typed = (result.accounts as unknown) as CalendarAccount[];
        setAccounts(typed);
        const currentStillPresent =
          !!selectedAccountId &&
          selectedAccountId !== removedAccountId &&
          typed.some(a => a.id === selectedAccountId);
        if (typed.length > 0 && !currentStillPresent) {
          const primary = typed.find(a => a.isPrimary) || typed[0];
          setSelectedAccountId(primary.id);
        } else if (typed.length === 0) {
          setSelectedAccountId('');
          setCalendars([]);
          setEvents([]);
        }
      } else {
        setError(result.error || 'Failed to load accounts');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load accounts');
    } finally {
      setIsLoading(false);
    }
  };

  const loadCalendars = async (accountId: string) => {
    try {
      const result = await window.electronAPI.calendarListCalendars(accountId);
      if (result.success && result.calendars) {
        setCalendars(result.calendars as CalendarInfo[]);
      } else if (!result.success) {
        setError(result.error || 'Failed to load calendars');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load calendars');
    }
  };

  const loadEvents = async () => {
    if (!selectedAccountId) return;
    setIsLoading(true);
    setError(null);
    try {
      const now = viewDate;
      const from = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
      const to = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59).toISOString();
      const result = await window.electronAPI.calendarListEvents(selectedAccountId, from, to);
      if (result.success && result.events) {
        setEvents(result.events as CalendarEvent[]);
      } else {
        setError(result.error || 'Failed to load events');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load events');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (selectedAccountId) {
      void loadCalendars(selectedAccountId);
      void loadEvents();
    }
  }, [selectedAccountId, viewDate.getMonth(), viewDate.getFullYear()]);

  const handleAddAccount = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.calendarAddAccount({
        id: `cal-${Date.now()}`,
        ...newAccount,
        isPrimary: accounts.length === 0,
      });
      if (result.success) {
        setNewAccount({ name: '', url: '', user: '', password: '' });
        setShowSettings(false);
        await loadAccounts();
      } else {
        setError(result.error || 'Failed to add account');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to add account');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveAccount = async (accountId: string) => {
    setIsLoading(true);
    try {
      const result = await window.electronAPI.calendarRemoveAccount(accountId);
      if (result.success) {
        await loadAccounts(accountId);
      } else {
        setError(result.error || 'Failed to remove account');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to remove account');
    } finally {
      setIsLoading(false);
    }
  };

  const handleTestConnection = async (accountId: string) => {
    try {
      const result = await window.electronAPI.calendarTestConnection(accountId);
      if (result.success && 'connected' in result && (result as { connected?: boolean }).connected) {
        setError(null);
        alert('Connection successful!');
      } else {
        setError(result.error || 'Connection failed');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Connection test failed');
    }
  };

  const handleCreateEvent = async () => {
    if (!selectedAccountId || !newEvent.title || !newEvent.start || !newEvent.end) return;
    setIsLoading(true);
    setError(null);
    try {
      const result = await window.electronAPI.calendarCreateEvent(selectedAccountId, {
        title: newEvent.title,
        start: newEvent.start,
        end: newEvent.end,
        location: newEvent.location,
        description: newEvent.description,
      });
      if (result.success) {
        setShowCreate(false);
        setNewEvent({ title: '', start: '', end: '', location: '', description: '' });
        await loadEvents();
      } else {
        setError(result.error || 'Failed to create event');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create event');
    } finally {
      setIsLoading(false);
    }
  };

  const prevMonth = () => setViewDate(new Date(viewDate.getFullYear(), viewDate.getMonth() - 1, 1));
  const nextMonth = () => setViewDate(new Date(viewDate.getFullYear(), viewDate.getMonth() + 1, 1));
  const monthName = viewDate.toLocaleString('default', { month: 'long', year: 'numeric' });

  const eventsByDay = new Map<string, CalendarEvent[]>();
  events.forEach(ev => {
    const d = new Date(ev.start);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!eventsByDay.has(key)) eventsByDay.set(key, []);
    eventsByDay.get(key)!.push(ev);
  });

  const daysInMonth = new Date(viewDate.getFullYear(), viewDate.getMonth() + 1, 0).getDate();
  const firstDay = new Date(viewDate.getFullYear(), viewDate.getMonth(), 1).getDay();

  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  return (
    <div className="flex flex-col h-full bg-surface0 text-text">
      <div className="flex items-center justify-between px-3 py-2 border-b border-surface1">
        <div className="flex items-center gap-2">
          <select
            value={selectedAccountId}
            onChange={e => setSelectedAccountId(e.target.value)}
            className="bg-surface1 text-text text-xs px-2 py-1 rounded border border-surface2"
          >
            {accounts.map(a => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
          {calendars.length > 0 && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded bg-surface1 text-subtext0 border border-surface2"
              title={calendars.map(c => c.name).join(', ')}
            >
              {calendars.length} cal{calendars.length === 1 ? '' : 's'}
            </span>
          )}
          <button onClick={prevMonth} className="text-subtext0 hover:text-text text-xs px-1">&#9664;</button>
          <span className="text-sm font-medium">{monthName}</span>
          <button onClick={nextMonth} className="text-subtext0 hover:text-text text-xs px-1">&#9654;</button>
        </div>
        <div className="flex gap-1.5">
          <button
            onClick={() => setShowCreate(true)}
            className="text-[10px] px-2 py-1 bg-green/20 text-green border border-green/40 rounded hover:bg-green/30"
          >
            + Event
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="text-[10px] px-2 py-1 bg-surface1 text-subtext0 border border-surface2 rounded hover:text-text"
          >
            Settings
          </button>
        </div>
      </div>

      {error && (
        <div className="px-3 py-1.5 bg-red/10 text-red text-[10px] flex justify-between">
          <span>{error}</span>
          <button onClick={() => setError(null)} className="text-red/60 hover:text-red">✕</button>
        </div>
      )}

      <div className="flex-1 overflow-auto p-2">
        <div className="grid grid-cols-7 gap-px text-[9px] text-center text-subtext0 mb-1">
          {dayNames.map(d => <div key={d}>{d}</div>)}
        </div>
        <div className="grid grid-cols-7 gap-px">
          {Array.from({ length: firstDay }, (_, i) => (
            <div key={`empty-${i}`} className="h-16 bg-surface0/50" />
          ))}
          {Array.from({ length: daysInMonth }, (_, i) => {
            const day = i + 1;
            const key = `${viewDate.getFullYear()}-${String(viewDate.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const dayEvents = eventsByDay.get(key) || [];
            const isToday = new Date().toDateString() === new Date(viewDate.getFullYear(), viewDate.getMonth(), day).toDateString();
            return (
              <div key={day} className={`h-16 p-0.5 border border-surface1/50 rounded ${isToday ? 'bg-blue/10' : 'bg-surface0/30'}`}>
                <div className={`text-[9px] ${isToday ? 'text-blue font-bold' : 'text-subtext0'}`}>{day}</div>
                {dayEvents.slice(0, 2).map(ev => (
                  <div key={ev.id} className="text-[8px] text-text truncate leading-tight" title={`${ev.title}${ev.location ? ` @ ${ev.location}` : ''}`}>
                    {ev.allDay ? '\u25CF' : new Date(ev.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    {' '}{ev.title}
                  </div>
                ))}
                {dayEvents.length > 2 && (
                  <div className="text-[7px] text-subtext0">+{dayEvents.length - 2} more</div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {showCreate && (
        <div className="absolute inset-0 bg-overlay/60 flex items-center justify-center z-50" onClick={() => setShowCreate(false)}>
          <div className="bg-surface0 border border-surface2 rounded-lg p-4 w-80" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-text mb-3">Create Event</h3>
            <input
              type="text"
              placeholder="Title"
              value={newEvent.title}
              onChange={e => setNewEvent(p => ({ ...p, title: e.target.value }))}
              className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-2"
            />
            <div className="grid grid-cols-2 gap-2 mb-2">
              <input
                type="datetime-local"
                value={newEvent.start}
                onChange={e => setNewEvent(p => ({ ...p, start: e.target.value }))}
                className="bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
              />
              <input
                type="datetime-local"
                value={newEvent.end}
                onChange={e => setNewEvent(p => ({ ...p, end: e.target.value }))}
                className="bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2"
              />
            </div>
            <input
              type="text"
              placeholder="Location (optional)"
              value={newEvent.location}
              onChange={e => setNewEvent(p => ({ ...p, location: e.target.value }))}
              className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-2"
            />
            <textarea
              placeholder="Description (optional)"
              value={newEvent.description}
              onChange={e => setNewEvent(p => ({ ...p, description: e.target.value }))}
              className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-3 h-16 resize-none"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowCreate(false)} className="text-xs px-3 py-1 bg-surface1 text-subtext0 rounded">Cancel</button>
              <button onClick={handleCreateEvent} className="text-xs px-3 py-1 bg-blue/20 text-blue border border-blue/40 rounded hover:bg-blue/30">Create</button>
            </div>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="absolute inset-0 bg-overlay/60 flex items-center justify-center z-50" onClick={() => setShowSettings(false)}>
          <div className="bg-surface0 border border-surface2 rounded-lg p-4 w-96" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-text mb-3">Calendar Settings</h3>
            {accounts.map(a => (
              <div key={a.id} className="flex items-center justify-between py-1.5 border-b border-surface1/50">
                <div>
                  <div className="text-xs text-text">{a.name}</div>
                  <div className="text-[9px] text-subtext0">{a.user} @ {safeHostname(a.url)}</div>
                </div>
                <div className="flex gap-1">
                  <button onClick={() => handleTestConnection(a.id)} className="text-[9px] px-1.5 py-0.5 bg-blue/10 text-blue border border-blue/30 rounded">Test</button>
                  <button onClick={() => handleRemoveAccount(a.id)} className="text-[9px] px-1.5 py-0.5 bg-red/10 text-red border border-red/30 rounded">Remove</button>
                </div>
              </div>
            ))}
            <div className="mt-3 pt-3 border-t border-surface1">
              <div className="text-[10px] text-subtext0 mb-2">Add CalDAV Account</div>
              <input
                type="text"
                placeholder="Name"
                value={newAccount.name}
                onChange={e => setNewAccount(p => ({ ...p, name: e.target.value }))}
                className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-1.5"
              />
              <input
                type="text"
                placeholder="CalDAV URL (e.g. https://caldav.example.com/)"
                value={newAccount.url}
                onChange={e => setNewAccount(p => ({ ...p, url: e.target.value }))}
                className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-1.5"
              />
              <input
                type="text"
                placeholder="Username"
                value={newAccount.user}
                onChange={e => setNewAccount(p => ({ ...p, user: e.target.value }))}
                className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-1.5"
              />
              <input
                type="password"
                placeholder="Password / App Password"
                value={newAccount.password}
                onChange={e => setNewAccount(p => ({ ...p, password: e.target.value }))}
                className="w-full bg-surface1 text-text text-xs px-2 py-1.5 rounded border border-surface2 mb-2"
              />
              <button
                onClick={handleAddAccount}
                disabled={!newAccount.name || !newAccount.url || !newAccount.user || !newAccount.password}
                className="w-full text-xs px-3 py-1.5 bg-blue/20 text-blue border border-blue/40 rounded hover:bg-blue/30 disabled:opacity-40"
              >
                Add Account
              </button>
            </div>
            <div className="flex justify-end mt-3">
              <button onClick={() => setShowSettings(false)} className="text-xs px-3 py-1 bg-surface1 text-subtext0 rounded">Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default CalendarPanel;