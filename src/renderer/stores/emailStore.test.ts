// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useEmailStore } from './emailStore';

describe('emailStore — testConnection, auto-load emails, removeAccount fallback (D-46)', () => {
  const mockAPI = {
    emailListAccounts: vi.fn(),
    emailRemoveAccount: vi.fn(),
    emailTestConnection: vi.fn(),
    emailListFolders: vi.fn(),
    emailListEmails: vi.fn(),
    emailMarkRead: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: mockAPI,
    });
    useEmailStore.setState({
      accounts: [],
      selectedAccountId: null,
      selectedFolder: 'INBOX',
      emails: [],
      selectedEmail: null,
      folders: [],
      isLoading: false,
      isSending: false,
      isTriaging: false,
      error: null,
    });
  });

  it('testConnection returns actual imap/smtp flags from IPC response', async () => {
    mockAPI.emailTestConnection.mockResolvedValue({ success: true, imap: true, smtp: true });
    const res = await useEmailStore.getState().testConnection('acc-1');
    expect(res).toEqual({ imap: true, smtp: true, error: undefined });
  });

  it('loadAccounts auto-selects primary account and loads both folders and emails', async () => {
    mockAPI.emailListAccounts.mockResolvedValue({
      success: true,
      accounts: [{ id: 'acc-1', name: 'Work', fromAddress: 'a@b.com', isPrimary: true }],
    });
    mockAPI.emailListFolders.mockResolvedValue({ success: true, folders: [] });
    mockAPI.emailListEmails.mockResolvedValue({ success: true, emails: [] });

    await useEmailStore.getState().loadAccounts();

    expect(useEmailStore.getState().selectedAccountId).toBe('acc-1');
    expect(mockAPI.emailListFolders).toHaveBeenCalledWith('acc-1');
    expect(mockAPI.emailListEmails).toHaveBeenCalledWith('acc-1', 'INBOX', undefined);
  });

  it('removeAccount falls back to remaining account when active account is removed', async () => {
    useEmailStore.setState({
      accounts: [
        { id: 'acc-1', name: 'Primary', fromAddress: 'a@b.com', isPrimary: true },
        { id: 'acc-2', name: 'Backup', fromAddress: 'c@d.com', isPrimary: false },
      ],
      selectedAccountId: 'acc-1',
    });
    mockAPI.emailRemoveAccount.mockResolvedValue({ success: true });
    mockAPI.emailListAccounts.mockResolvedValue({
      success: true,
      accounts: [{ id: 'acc-2', name: 'Backup', fromAddress: 'c@d.com', isPrimary: false }],
    });
    mockAPI.emailListFolders.mockResolvedValue({ success: true, folders: [] });
    mockAPI.emailListEmails.mockResolvedValue({ success: true, emails: [] });

    const ok = await useEmailStore.getState().removeAccount('acc-1');
    expect(ok).toBe(true);
    expect(useEmailStore.getState().selectedAccountId).toBe('acc-2');
  });

  it('markRead sets error and does not mutate state when IPC returns success: false', async () => {
    useEmailStore.setState({
      emails: [{
        uid: '42', subject: 'Hi', from: { name: 'A', address: 'a@b.com' }, to: [],
        date: '2026-01-01', flags: [], size: 100, preview: '', hasAttachments: false,
      }],
    });
    mockAPI.emailMarkRead.mockResolvedValue({ success: false, error: 'IMAP offline' });

    await useEmailStore.getState().markRead('acc-1', 'INBOX', ['42']);
    expect(useEmailStore.getState().error).toBe('IMAP offline');
    expect(useEmailStore.getState().emails[0].flags).toEqual([]);
  });
});
