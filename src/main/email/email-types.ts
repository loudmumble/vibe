export interface EmailAccountConfig {
  id: string;
  name: string;
  imap: {
    host: string;
    port: number;
    user: string;
    password: string;
    tls: boolean;
  };
  smtp: {
    host: string;
    port: number;
    user: string;
    password: string;
    tls: boolean;
  };
  fromAddress: string;
  fromName?: string;
  isPrimary?: boolean;
}

export interface EmailFolder {
  path: string;
  name: string;
  delimiter: string;
  totalCount: number;
  unreadCount: number;
  specialUse?: string;
}

export interface EmailSummary {
  uid: string;
  subject: string;
  from: { name: string; address: string };
  to: Array<{ name: string; address: string }>;
  date: string;
  flags: string[];
  size: number;
  preview: string;
  hasAttachments: boolean;
  triage?: TriageResult;
}

export interface EmailFull {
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
  attachments: Array<{
    filename: string;
    contentType: string;
    size: number;
  }>;
  thread?: ParsedThread;
  triage?: TriageResult;
}

export interface ComposedEmail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  htmlBody?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: Array<{
    filename: string;
    content: Buffer | string;
    contentType: string;
  }>;
}

export interface ListOptions {
  limit?: number;
  offset?: number;
  unreadOnly?: boolean;
  since?: Date;
  from?: string;
  subject?: string;
}

export type TriageCategory = 'urgent' | 'important' | 'normal' | 'newsletter' | 'spam';
export type TriageAction = 'flag_urgent' | 'auto_reply_draft' | 'auto_tag' | 'auto_archive' | 'mark_read' | 'flag_spam';

export interface TriageResult {
  uid: string;
  category: TriageCategory;
  confidence: number;
  suggestedActions: TriageAction[];
  summary: string;
  replyDraft?: string;
  tags: string[];
}

export interface ThreadMessage {
  level: number;
  bodyHtml: string;
  meta: string | null;
  author?: string;
  date?: string;
}

export interface ParsedThread {
  messages: ThreadMessage[];
  subject: string;
  participants: string[];
}

export const ENCRYPTED_ACCOUNTS_PATH = 'email_accounts.enc';
export const IMAP_TIMEOUT_SECONDS = 30;
export const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const MAX_PREVIEW_LENGTH = 200;
export const MAX_TRIAGE_BATCH_SIZE = 50;