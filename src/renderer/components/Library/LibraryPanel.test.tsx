// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import LibraryPanel from './LibraryPanel';

const emptyOverview = {
  entries: [],
  drafts: [],
  sources: [],
  historyBrokenAt: null,
};

describe('LibraryPanel (D-49 corrupted history lines & error surfacing)', () => {
  const originalElectronAPI = window.electronAPI;
  let libraryOverview: ReturnType<typeof vi.fn>;
  let libraryHistory: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sessionStorage.clear();
    libraryOverview = vi.fn().mockResolvedValue({
      ok: true,
      overview: emptyOverview,
      keyProtected: true,
    });
    libraryHistory = vi.fn().mockResolvedValue({
      ok: true,
      brokenAt: 2,
      lines: [
        { n: 1, action: 'entry.add', title: 'Valid line', at: '2026-01-01T10:00:00Z' },
        { n: -1, action: 'corrupted', title: 'Unparseable record A', at: '' },
        { n: -1, action: 'corrupted', title: 'Unparseable record B', at: '' },
      ],
    });

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        libraryOverview,
        libraryHistory,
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

  it('visibly flags multiple n === -1 corrupted history lines without React duplicate-key warnings', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<LibraryPanel />);

    const historyTab = await screen.findByRole('tab', { name: /History/i });
    fireEvent.click(historyTab);

    await waitFor(() => {
      expect(screen.getAllByText('Corrupted line')).toHaveLength(2);
    });

    expect(screen.getByText(/Unparseable record A/)).toBeTruthy();
    expect(screen.getByText(/Unparseable record B/)).toBeTruthy();

    const duplicateKeyCalls = errorSpy.mock.calls.filter(args =>
      args.some(arg => typeof arg === 'string' && arg.includes('same key')),
    );
    expect(duplicateKeyCalls).toHaveLength(0);
  });

  it('surfaces errors visibly when libraryOverview rejects instead of swallowing silently', async () => {
    libraryOverview.mockRejectedValueOnce(new Error('Disk read failure'));

    render(<LibraryPanel />);

    await waitFor(() => {
      expect(screen.getByText('Disk read failure')).toBeTruthy();
    });
  });
});
