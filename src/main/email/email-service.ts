import { ImapFlow, type FetchMessageObject, type FetchQueryObject } from 'imapflow';
import { createTransport } from 'nodemailer';
import { simpleParser } from 'mailparser';
import log from 'electron-log';
import { encrypt, decrypt, getMachineId } from '../crypto-utils';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type {
  EmailAccountConfig,
  EmailFolder,
  EmailSummary,
  EmailFull,
  ComposedEmail,
  ListOptions,
  TriageResult,
} from './email-types';
import {
  ENCRYPTED_ACCOUNTS_PATH,
  IMAP_TIMEOUT_SECONDS,
  MAX_PREVIEW_LENGTH,
} from './email-types';
import { parseThread, extractLatestReply } from './email-thread-parser';
import { triageEmails, summarizeEmail, generateReplyDraft } from './email-triage';

// Local annotation types for nodemailer/mailparser shapes used below.
// The runtime functions are imported above; module types live in vendor-shims.d.ts.
type NodemailerTransportOptions = {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
};

type NodemailerSendMailOptions = {
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: Array<{ filename: string; content: string | Buffer; contentType?: string }>;
};

type NodemailerSentMessageInfo = {
  messageId: string;
  response: string;
};

type NodemailerTransporter = {
  sendMail(options: NodemailerSendMailOptions): Promise<NodemailerSentMessageInfo>;
  verify(): Promise<boolean>;
  close(): void;
};

type MailparserAddress = { name: string; address: string };

type MailparserParsedMail = {
  subject?: string;
  from?: { text: string; html?: string; value: MailparserAddress[] };
  to?: { text: string; html?: string; value: MailparserAddress[] };
  cc?: { text: string; html?: string; value: MailparserAddress[] };
  bcc?: { text: string; html?: string; value: MailparserAddress[] };
  date?: Date;
  messageId?: string;
  inReplyTo?: string;
  references?: string | string[];
  text?: string;
  html?: string;
  attachments?: Array<{ filename?: string; contentType: string; content: Buffer; size: number }>;
};


const VIBE_DIR = join(homedir(), '.vibe');

function formatAddress(addr: { name?: string; address?: string }): { name: string; address: string } {
  return { name: addr.name || '', address: addr.address || '' };
}

export class EmailService {
  private connections: Map<string, ImapFlow> = new Map();
  private accounts: Map<string, EmailAccountConfig> = new Map();
  private pollingTimers: Map<string, ReturnType<typeof setInterval>> = new Map();
  private seenPollingUids: Map<string, Set<string>> = new Map();
  private smtpTransports: Map<string, NodemailerTransporter> = new Map();
  private providers: unknown = null;

  setProviders(providers: unknown): void {
    this.providers = providers;
  }

  getProviders(): unknown {
    return this.providers;
  }

  getAccount(accountId: string): EmailAccountConfig | undefined {
    return this.accounts.get(accountId);
  }

  listAccounts(): EmailAccountConfig[] {
    return Array.from(this.accounts.values());
  }

  getPrimaryAccount(): EmailAccountConfig | undefined {
    return this.listAccounts().find(a => a.isPrimary) || this.listAccounts()[0];
  }

  async addAccount(config: EmailAccountConfig): Promise<void> {
    this.accounts.set(config.id, config);
    const existingConn = this.connections.get(config.id);
    if (existingConn) {
      await existingConn.logout().catch(() => {});
      this.connections.delete(config.id);
    }
    const existingTransport = this.smtpTransports.get(config.id);
    if (existingTransport) {
      try { existingTransport.close(); } catch { /* ignore */ }
      this.smtpTransports.delete(config.id);
    }
    await this.saveAccounts();
    log.info(`[EmailService] Account added: ${config.id} (${config.fromAddress})`);
  }

  async removeAccount(accountId: string): Promise<void> {
    const conn = this.connections.get(accountId);
    if (conn) {
      await conn.logout().catch(() => {});
      this.connections.delete(accountId);
    }
    const transport = this.smtpTransports.get(accountId);
    if (transport) {
      try { transport.close(); } catch { /* ignore */ }
      this.smtpTransports.delete(accountId);
    }
    this.accounts.delete(accountId);
    this.stopPolling(accountId);
    this.seenPollingUids.delete(accountId);
    await this.saveAccounts();
    log.info(`[EmailService] Account removed: ${accountId}`);
  }

  async loadAccounts(): Promise<void> {
    const encPath = join(VIBE_DIR, ENCRYPTED_ACCOUNTS_PATH);
    if (!existsSync(encPath)) return;
    try {
      const encrypted = readFileSync(encPath, 'utf8');
      const machineId = getMachineId('vibe-email-encryption-key-fallback');
      const decrypted = decrypt(encrypted, machineId);
      const configs = JSON.parse(decrypted) as EmailAccountConfig[];
      for (const config of configs) {
        this.accounts.set(config.id, config);
      }
      log.info(`[EmailService] Loaded ${configs.length} email account(s)`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmailService] Failed to load accounts: ${msg}`);
    }
  }

  async saveAccounts(): Promise<void> {
    const encPath = join(VIBE_DIR, ENCRYPTED_ACCOUNTS_PATH);
    if (!existsSync(VIBE_DIR)) mkdirSync(VIBE_DIR, { recursive: true });
    const machineId = getMachineId('vibe-email-encryption-key-fallback');
    const data = JSON.stringify(this.listAccounts());
    const encrypted = encrypt(data, machineId);
    writeFileSync(encPath, encrypted, { encoding: 'utf8', mode: 0o600 });
  }

  private async getImapConnection(accountId: string): Promise<ImapFlow> {
    let conn = this.connections.get(accountId);
    if (conn && !conn.usable) {
      await conn.logout().catch(() => {});
      this.connections.delete(accountId);
      conn = undefined as unknown as ImapFlow;
    }

    if (conn) return conn;

    const config = this.accounts.get(accountId);
    if (!config) throw new Error(`Email account not found: ${accountId}`);

    conn = new ImapFlow({
      host: config.imap.host,
      port: config.imap.port,
      secure: config.imap.tls,
      auth: {
        user: config.imap.user,
        pass: config.imap.password,
      },
      logger: false,
      emitLogs: false,
    });

    await conn.connect();
    this.connections.set(accountId, conn);
    log.info(`[EmailService] IMAP connected: ${accountId}`);
    return conn;
  }

  private getSmtpTransport(accountId: string): NodemailerTransporter {
    let transport = this.smtpTransports.get(accountId);
    if (transport) return transport;

    const config = this.accounts.get(accountId);
    if (!config) throw new Error(`Email account not found: ${accountId}`);

    transport = createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.tls,
      auth: {
        user: config.smtp.user,
        pass: config.smtp.password,
      },
    });

    this.smtpTransports.set(accountId, transport);
    return transport;
  }

  async testConnection(accountId: string): Promise<{ imap: boolean; smtp: boolean; error?: string }> {
    const config = this.accounts.get(accountId);
    if (!config) return { imap: false, smtp: false, error: 'Account not found' };

    let imapOk = false;
    let smtpOk = false;

    try {
      const conn = new ImapFlow({
        host: config.imap.host,
        port: config.imap.port,
        secure: config.imap.tls,
        auth: { user: config.imap.user, pass: config.imap.password },
logger: false as const,
      emitLogs: false,
    });
    await conn.connect();
    await conn.logout();
      imapOk = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[EmailService] IMAP test failed for ${accountId}: ${msg}`);
    }

    try {
      const transport = createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.tls,
        auth: { user: config.smtp.user, pass: config.smtp.password },
      });
      await transport.verify();
      transport.close();
      smtpOk = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[EmailService] SMTP test failed for ${accountId}: ${msg}`);
    }

    return { imap: imapOk, smtp: smtpOk };
  }

  async listFolders(accountId: string): Promise<EmailFolder[]> {
    const conn = await this.getImapConnection(accountId);
    const mailboxes = await conn.list({ statusQuery: { messages: true, unseen: true } });
    return mailboxes.map((m) => ({
      path: m.path,
      name: m.name,
      delimiter: m.delimiter,
      totalCount: m.status?.messages ?? 0,
      unreadCount: m.status?.unseen ?? 0,
      specialUse: m.specialUse || undefined,
    }));
  }

  async listEmails(accountId: string, folder: string = 'INBOX', options?: ListOptions): Promise<EmailSummary[]> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      const limit = Math.max(1, options?.limit ?? 20);
      const offset = Math.max(0, options?.offset ?? 0);

      const mbox = conn.mailbox;
      const total = (mbox && typeof mbox === 'object' && typeof mbox.exists === 'number') ? mbox.exists : 0;
      if (total <= 0) {
        return [];
      }

      const fetchQuery: FetchQueryObject = { uid: true, envelope: true, flags: true, size: true, bodyStructure: true };
      if (options?.since) {
        fetchQuery.internalDate = true;
      }

      const messages: EmailSummary[] = [];
      const hasSearchFilter = Boolean(options?.unreadOnly || options?.since || options?.from || options?.subject);

      let range: string | Record<string, unknown>;
      let useUidMode: boolean;

      if (hasSearchFilter) {
        const criteria: Record<string, unknown> = {};
        if (options?.unreadOnly) criteria.seen = false;
        if (options?.since) criteria.since = options.since;
        if (options?.from) criteria.from = options.from;
        if (options?.subject) criteria.subject = options.subject;
        range = criteria;
        useUidMode = true;
      } else {
        // IMAP sequence numbers run 1..exists (oldest→newest). Fetch the newest slice
        // using sequence numbers (`{ uid: false }`) and sort date-descending afterwards.
        const end = total - offset;
        if (end < 1) {
          return [];
        }
        const start = Math.max(1, end - limit + 1);
        range = `${start}:${end}`;
        useUidMode = false;
      }

      const sinceMs = options?.since ? options.since.getTime() : null;

      for await (const msg of conn.fetch(range, fetchQuery, { uid: useUidMode })) {
        const envelope = msg.envelope;
        if (!envelope) continue;

        if (sinceMs !== null) {
          const msgTime = envelope.date instanceof Date
            ? envelope.date.getTime()
            : (msg.internalDate instanceof Date ? msg.internalDate.getTime() : null);
          if (msgTime !== null && msgTime < sinceMs) continue;
        }

        const fromAddr = envelope.from?.[0]
          ? formatAddress(envelope.from[0])
          : { name: '', address: '' };

        messages.push({
          uid: String(msg.uid),
          subject: envelope.subject || '(no subject)',
          from: fromAddr,
          to: (envelope.to || []).map(formatAddress),
          date: envelope.date?.toISOString() || '',
          flags: msg.flags ? Array.from(msg.flags as Set<string>) : [],
          size: msg.size || 0,
          preview: '',
          hasAttachments: !!(msg.bodyStructure && (msg.bodyStructure as unknown as { childNodes?: unknown[] }).childNodes),
        });
      }

      // Newest first (ISO date strings compare chronologically; blanks fall to the end).
      messages.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

      // Search queries return all matches; apply the requested window after sorting.
      return hasSearchFilter ? messages.slice(offset, offset + limit) : messages;
    } finally {
      lock.release();
    }
  }

  async getEmail(accountId: string, folder: string, uid: string): Promise<EmailFull> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      // Fetch message source using fetchOne with { source: true } query
      const msg = await conn.fetchOne(String(uid), { source: true, envelope: true, flags: true }, { uid: true });
      if (!msg) throw new Error(`Email not found: UID ${uid}`);

      const sourceBuffer = msg.source;
      if (!sourceBuffer) throw new Error(`Email source not available: UID ${uid}`);

      const parsed = await simpleParser(sourceBuffer, {
        keepCidLinks: true,
      });

      const fromAddr = parsed.from?.value?.[0]
        ? formatAddress(parsed.from.value[0])
        : { name: '', address: '' };

      const textBody = parsed.text || '';
      const htmlBody = parsed.html || undefined;

      let thread: TriageResult | undefined;
      const parsedThread = htmlBody ? parseThread(htmlBody) : (textBody ? parseThread(textBody) : undefined);

      return {
        uid: String(uid),
        subject: parsed.subject || '(no subject)',
        from: fromAddr,
        to: (parsed.to?.value || []).map(formatAddress),
        cc: (parsed.cc?.value || []).map(formatAddress),
        bcc: (parsed.bcc?.value || []).map(formatAddress),
        date: parsed.date?.toISOString() || '',
        messageId: parsed.messageId || '',
        inReplyTo: parsed.inReplyTo || undefined,
        references: parsed.references ? (Array.isArray(parsed.references) ? parsed.references : [parsed.references]) : undefined,
        textBody,
        htmlBody,
        attachments: (parsed.attachments || []).map((a: { filename?: string; contentType: string; size: number }) => ({
          filename: a.filename || 'unnamed',
          contentType: a.contentType,
          size: a.size,
        })),
        thread: parsedThread ?? undefined,
      };
    } finally {
      lock.release();
    }
  }

  async moveEmail(accountId: string, folder: string, uid: string, target: string): Promise<void> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      await conn.messageMove(String(uid), target, { uid: true });
    } finally {
      lock.release();
    }
  }

  async deleteEmail(accountId: string, folder: string, uids: string[]): Promise<void> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      await conn.messageDelete(uids.join(','), { uid: true });
    } finally {
      lock.release();
    }
  }

  async markRead(accountId: string, folder: string, uids: string[]): Promise<void> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      await conn.messageFlagsAdd(uids.join(','), ['\\Seen'], { uid: true });
    } finally {
      lock.release();
    }
  }

  async markUnread(accountId: string, folder: string, uids: string[]): Promise<void> {
    const conn = await this.getImapConnection(accountId);
    const lock = await conn.getMailboxLock(folder);
    try {
      await conn.messageFlagsRemove(uids.join(','), ['\\Seen'], { uid: true });
    } finally {
      lock.release();
    }
  }

  async sendEmail(accountId: string, message: ComposedEmail): Promise<{ success: boolean; messageId?: string; error?: string }> {
    const config = this.accounts.get(accountId);
    if (!config) return { success: false, error: 'Account not found' };

    try {
      const transport = this.getSmtpTransport(accountId);

      const mailOptions: NodemailerSendMailOptions = {
        from: config.fromName ? `"${config.fromName}" <${config.fromAddress}>` : config.fromAddress,
        to: message.to.join(', '),
        cc: message.cc?.join(', '),
        bcc: message.bcc?.join(', '),
        subject: message.subject,
        text: message.body,
        html: message.htmlBody,
        inReplyTo: message.inReplyTo,
        references: message.references?.join(' '),
      };

      if (message.attachments?.length) {
        mailOptions.attachments = message.attachments.map(a => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType,
        }));
      }

      const result = await transport.sendMail(mailOptions);
      log.info(`[EmailService] Sent email: ${result.messageId}`);
      return { success: true, messageId: result.messageId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmailService] Send failed: ${msg}`);
      return { success: false, error: msg };
    }
  }

  async triageEmails(accountId: string, folder: string, uids: string[]): Promise<TriageResult[]> {
    return triageEmails(this, accountId, folder, uids, this.providers);
  }

  async summarizeEmail(accountId: string, folder: string, uid: string): Promise<string> {
    return summarizeEmail(this, accountId, folder, uid, this.providers);
  }

  async generateReplyDraft(accountId: string, folder: string, uid: string): Promise<string> {
    return generateReplyDraft(this, accountId, folder, uid, this.providers);
  }

  startPolling(accountId: string, intervalMs: number = 300000, onNewMail?: (accountId: string, newUids: string[]) => void): void {
    this.stopPolling(accountId);
    if (!this.seenPollingUids.has(accountId)) {
      this.seenPollingUids.set(accountId, new Set<string>());
    }

    const timer = setInterval(async () => {
      try {
        const emails = await this.listEmails(accountId, 'INBOX', { unreadOnly: true, limit: 10 });
        if (emails.length > 0) {
          let seen = this.seenPollingUids.get(accountId);
          if (!seen) {
            seen = new Set<string>();
            this.seenPollingUids.set(accountId, seen);
          }
          const newUids: string[] = [];
          for (const email of emails) {
            if (!seen.has(email.uid)) {
              seen.add(email.uid);
              newUids.push(email.uid);
            }
          }
          // Cap tracked set size to avoid unbounded memory growth over long sessions.
          if (seen.size > 5000) {
            const recent = Array.from(seen).slice(-2500);
            this.seenPollingUids.set(accountId, new Set(recent));
          }
          if (newUids.length > 0) {
            onNewMail?.(accountId, newUids);
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[EmailService] Polling error for ${accountId}: ${msg}`);
      }
    }, intervalMs);

    this.pollingTimers.set(accountId, timer);
    log.info(`[EmailService] Started polling for ${accountId} every ${intervalMs}ms`);
  }

  stopPolling(accountId?: string): void {
    if (accountId) {
      const timer = this.pollingTimers.get(accountId);
      if (timer) {
        clearInterval(timer);
        this.pollingTimers.delete(accountId);
      }
    } else {
      for (const timer of this.pollingTimers.values()) {
        clearInterval(timer);
      }
      this.pollingTimers.clear();
    }
  }

  async dispose(): Promise<void> {
    this.stopPolling();
    this.seenPollingUids.clear();
    for (const [accountId, conn] of this.connections.entries()) {
      await conn.logout().catch(() => {});
    }
    this.connections.clear();
    for (const transport of this.smtpTransports.values()) {
      transport.close();
    }
    this.smtpTransports.clear();
    log.info('[EmailService] Disposed');
  }
}

let emailServiceInstance: EmailService | null = null;

export function getEmailService(): EmailService {
  if (!emailServiceInstance) {
    emailServiceInstance = new EmailService();
  }
  return emailServiceInstance;
}

export function resetEmailService(): EmailService {
  if (emailServiceInstance) {
    emailServiceInstance.dispose().catch((err) => { log.warn(`[EmailService] Dispose error: ${err}`); });
  }
  emailServiceInstance = new EmailService();
  return emailServiceInstance;
}