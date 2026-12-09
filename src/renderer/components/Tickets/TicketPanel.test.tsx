// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import TicketPanel from './TicketPanel';

const makeTickets = () => [
  {
    id: 'ticket-1',
    number: 1,
    title: 'Linked ticket',
    description: 'Has an active session',
    status: 'open' as const,
    priority: 'high' as const,
    type: 'bug' as const,
    labels: [] as string[],
    subtasks: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  },
  {
    id: 'ticket-2',
    number: 2,
    title: 'Orphan ticket',
    description: 'No linked session',
    status: 'open' as const,
    priority: 'medium' as const,
    type: 'task' as const,
    labels: [] as string[],
    subtasks: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  },
];

const makeSessions = () => [
  {
    id: 'sess-1',
    name: 'Session 1',
    parentTicketId: 'ticket-1',
    status: 'active',
    tasks: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  },
];

describe('TicketPanel (D-14 no infinite IPC loop)', () => {
  const originalElectronAPI = window.electronAPI;
  let ticketList: ReturnType<typeof vi.fn>;
  let ticketStats: ReturnType<typeof vi.fn>;
  let ticketSessionList: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Return fresh array references on every IPC call to reproduce the original
    // sessions -> loadTickets -> useEffect -> loadSessions infinite loop.
    ticketList = vi.fn().mockImplementation(async () => ({
      success: true,
      tickets: makeTickets(),
    }));
    ticketStats = vi.fn().mockImplementation(async () => ({
      success: true,
      stats: { total: 2, completionRate: 0 },
    }));
    ticketSessionList = vi.fn().mockImplementation(async () => ({
      success: true,
      sessions: makeSessions(),
    }));

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        ticketList,
        ticketStats,
        ticketSessionList,
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
    vi.restoreAllMocks();
  });

  it('fetches tickets, stats, and sessions once on mount without looping', async () => {
    render(<TicketPanel />);

    await waitFor(() => {
      expect(screen.getByText('Linked ticket')).toBeTruthy();
      expect(screen.getByText('Orphan ticket')).toBeTruthy();
    });

    // Let several microtask / timer turns settle to ensure no re-trigger loop.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
    });

    expect(ticketList).toHaveBeenCalledTimes(1);
    expect(ticketStats).toHaveBeenCalledTimes(1);
    expect(ticketSessionList).toHaveBeenCalledTimes(1);
  });

  it('filters orphan tickets using derived useMemo without re-fetching sessions in a loop', async () => {
    render(<TicketPanel />);

    await waitFor(() => {
      expect(screen.getByText('Linked ticket')).toBeTruthy();
      expect(screen.getByText('Orphan ticket')).toBeTruthy();
    });

    const statusSelect = screen.getAllByRole('combobox')[0];
    fireEvent.change(statusSelect, { target: { value: 'orphan' } });

    await waitFor(() => {
      expect(screen.queryByText('Linked ticket')).toBeNull();
      expect(screen.getByText('Orphan ticket')).toBeTruthy();
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
    });

    // Filter change triggers one ticketList refresh, never re-fetches sessions/stats in a loop.
    expect(ticketList).toHaveBeenCalledTimes(2);
    expect(ticketSessionList).toHaveBeenCalledTimes(1);
    expect(ticketStats).toHaveBeenCalledTimes(1);
  });
});
