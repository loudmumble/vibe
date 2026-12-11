import { create } from 'zustand';
import { logger } from '../utils/logger';

export interface EmailAccountInfo {
  id: string;
  name: string;
  fromAddress: string;
  isPrimary: boolean;
}

export interface EmailFolderInfo {
  path: string;
  name: string;
  delimiter: string;
  totalCount: number;
  unreadCount: number;
  specialUse?: string;
}

export interface EmailSummaryInfo {
  uid: string;
  subject: string;
  from: { name: string; address: string };
  to: Array<{ name: string; address: string }>;
  date: string;
  flags: string[];
  size: number;
  preview: string;
  hasAttachments: boolean;
  triage?: {
    category: string;
    confidence: number;
    suggestedActions: string[];
    summary: string;
    tags: string[];
  };
}

export interface EmailFullInfo {
  uid: string;
  subject: string;
  from: { name: string; address: string };
  to: Array<{ name: string; address: string }>;
  cc: Array<{ name: string; address: string }>;
  bcc: Array<{ name: string; address: string }>;
  date: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  textBody: string;
  htmlBody?: string;
  attachments: Array<{ filename: string; contentType: string; size: number }>;
}

export interface EmailState {
  accounts: EmailAccountInfo[];
  selectedAccountId: string | null;
  selectedFolder: string;
  emails: EmailSummaryInfo[];
  selectedEmail: EmailFullInfo | null;
  folders: EmailFolderInfo[];
  isLoading: boolean;
  isSending: boolean;
  isTriaging: boolean;
  error: string | null;

  loadAccounts: () => Promise<void>;
  addAccount: (config: Record<string, unknown>) => Promise<boolean>;
  removeAccount: (accountId: string) => Promise<boolean>;
  testConnection: (accountId: string) => Promise<{ imap: boolean; smtp: boolean; error?: string }>;
  loadFolders: (accountId: string) => Promise<void>;
  loadEmails: (accountId: string, folder?: string, options?: Record<string, unknown>) => Promise<void>;
  loadEmail: (accountId: string, folder: string, uid: string) => Promise<void>;
  sendEmail: (accountId: string, message: Record<string, unknown>) => Promise<boolean>;
  triageEmails: (accountId: string, folder: string, uids: string[]) => Promise<void>;
  markRead: (accountId: string, folder: string, uids: string[]) => Promise<void>;
  markUnread: (accountId: string, folder: string, uids: string[]) => Promise<void>;
  moveEmail: (accountId: string, folder: string, uid: string, target: string) => Promise<void>;
  deleteEmails: (accountId: string, folder: string, uids: string[]) => Promise<void>;
  selectAccount: (accountId: string) => void;
  selectFolder: (folder: string) => void;
  clearError: () => void;
}

export const useEmailStore = create<EmailState>((set, get) => ({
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

  loadAccounts: async () => {
    try {
      const result = await window.electronAPI.emailListAccounts();
      if (result.success && result.accounts) {
        set({ accounts: (result.accounts as unknown) as EmailAccountInfo[] });
        const { selectedAccountId, accounts, selectedFolder } = get();
        if (!selectedAccountId && accounts.length > 0) {
          const primary = accounts.find(a => a.isPrimary) || accounts[0];
          set({ selectedAccountId: primary.id });
          void get().loadFolders(primary.id);
          void get().loadEmails(primary.id, selectedFolder);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('[EmailStore] loadAccounts failed:', msg);
    }
  },

  addAccount: async (config) => {
    try {
      const result = await window.electronAPI.emailAddAccount(config);
      if (result.success) {
        await get().loadAccounts();
        return true;
      }
      set({ error: result.error || 'Failed to add account' });
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
      return false;
    }
  },

  removeAccount: async (accountId) => {
    try {
      const result = await window.electronAPI.emailRemoveAccount(accountId);
      if (result.success) {
        const wasSelected = get().selectedAccountId === accountId;
        if (wasSelected) {
          set({ selectedAccountId: null, emails: [], folders: [], selectedEmail: null });
        }
        await get().loadAccounts();
        // If loadAccounts didn't already select a fallback (e.g. if selectedAccountId was stale), select one
        if (wasSelected && !get().selectedAccountId) {
          const remaining = get().accounts;
          if (remaining.length > 0) {
            const fallback = remaining.find(a => a.isPrimary) || remaining[0];
            get().selectAccount(fallback.id);
          }
        }
        return true;
      }
      set({ error: result.error || 'Failed to remove account' });
      return false;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
      return false;
    }
  },

  testConnection: async (accountId) => {
    try {
      const result = await window.electronAPI.emailTestConnection(accountId) as {
        success?: boolean;
        imap?: boolean;
        smtp?: boolean;
        error?: string;
      };
      return {
        imap: Boolean(result?.imap),
        smtp: Boolean(result?.smtp),
        error: result?.error,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { imap: false, smtp: false, error: msg };
    }
  },

  loadFolders: async (accountId) => {
    try {
      const result = await window.electronAPI.emailListFolders(accountId);
      if (result.success && result.folders) {
        set({ folders: result.folders as EmailFolderInfo[] });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('[EmailStore] loadFolders failed:', msg);
    }
  },

  loadEmails: async (accountId, folder, options) => {
    set({ isLoading: true, error: null });
    try {
      const result = await window.electronAPI.emailListEmails(accountId, folder || 'INBOX', options);
      if (result.success && result.emails) {
        set({ emails: result.emails as EmailSummaryInfo[], selectedEmail: null });
      } else {
        set({ error: result.error || 'Failed to load emails' });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    } finally {
      set({ isLoading: false });
    }
  },

  loadEmail: async (accountId, folder, uid) => {
    set({ isLoading: true, error: null });
    try {
      const result = await window.electronAPI.emailGetEmail(accountId, folder, uid);
      if (result.success && result.email) {
        set({ selectedEmail: result.email as EmailFullInfo });
      } else {
        set({ error: result.error || 'Failed to load email' });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    } finally {
      set({ isLoading: false });
    }
  },

  sendEmail: async (accountId, message) => {
    set({ isSending: true, error: null });
    try {
      const result = await window.electronAPI.emailSend(accountId, message);
      if (!result.success) {
        set({ error: (result as { error?: string }).error || 'Failed to send email' });
      }
      return result.success;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
      return false;
    } finally {
      set({ isSending: false });
    }
  },

  triageEmails: async (accountId, folder, uids) => {
    set({ isTriaging: true });
    try {
      const result = await window.electronAPI.emailTriage(accountId, folder, uids);
      if (result.success && result.results) {
        const triageMap = new Map((result.results as Array<{ uid: string; category: string; confidence: number; suggestedActions: string[]; summary: string; tags: string[] }>).map(r => [r.uid, { category: r.category, confidence: r.confidence, suggestedActions: r.suggestedActions, summary: r.summary, tags: r.tags }]));
        set(state => ({
          emails: state.emails.map(e => {
            const triage = triageMap.get(e.uid);
            return triage ? { ...e, triage } : e;
          }),
        }));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('[EmailStore] triage failed:', msg);
    } finally {
      set({ isTriaging: false });
    }
  },

  markRead: async (accountId, folder, uids) => {
    try {
      const result = await window.electronAPI.emailMarkRead(accountId, folder, uids);
      if (!result?.success) {
        set({ error: result?.error || 'Failed to mark emails as read' });
        return;
      }
      set(state => ({
        emails: state.emails.map(e =>
          uids.includes(e.uid) ? { ...e, flags: [...e.flags.filter(f => f !== '\\Seen'), '\\Seen'] } : e
        ),
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('[EmailStore] markRead failed:', msg);
      set({ error: msg });
    }
  },

  markUnread: async (accountId, folder, uids) => {
    try {
      const result = await window.electronAPI.emailMarkUnread(accountId, folder, uids);
      if (!result?.success) {
        set({ error: result?.error || 'Failed to mark emails as unread' });
        return;
      }
      set(state => ({
        emails: state.emails.map(e =>
          uids.includes(e.uid) ? { ...e, flags: e.flags.filter(f => f !== '\\Seen') } : e
        ),
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('[EmailStore] markUnread failed:', msg);
      set({ error: msg });
    }
  },

  moveEmail: async (accountId, folder, uid, target) => {
    try {
      const result = await window.electronAPI.emailMove(accountId, folder, uid, target);
      if (!result?.success) {
        set({ error: result?.error || 'Failed to move email' });
        return;
      }
      set(state => ({
        emails: state.emails.filter(e => e.uid !== uid),
        selectedEmail: state.selectedEmail?.uid === uid ? null : state.selectedEmail,
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    }
  },

  deleteEmails: async (accountId, folder, uids) => {
    try {
      const result = await window.electronAPI.emailDelete(accountId, folder, uids);
      if (!result?.success) {
        set({ error: result?.error || 'Failed to delete emails' });
        return;
      }
      set(state => ({
        emails: state.emails.filter(e => !uids.includes(e.uid)),
        selectedEmail: state.selectedEmail && uids.includes(state.selectedEmail.uid) ? null : state.selectedEmail,
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ error: msg });
    }
  },

  selectAccount: (accountId) => {
    set({ selectedAccountId: accountId, emails: [], selectedEmail: null, folders: [] });
    get().loadFolders(accountId);
    get().loadEmails(accountId, get().selectedFolder);
  },

  selectFolder: (folder) => {
    set({ selectedFolder: folder, emails: [], selectedEmail: null });
    const { selectedAccountId } = get();
    if (selectedAccountId) {
      get().loadEmails(selectedAccountId, folder);
    }
  },

  clearError: () => set({ error: null }),
}));