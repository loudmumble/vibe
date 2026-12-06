import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { getEmailService } from '../../email/email-service';
import log from 'electron-log';

const EMAIL_NOT_CONFIGURED = 'Email not configured. Add an email account in Settings → Email to use email tools.';

export const emailListTool: ToolDefinition = {
  id: 'email_list',
  description:
    'List recent emails from configured IMAP accounts. Returns subject, sender, date, and preview for each email. ' +
    'Use this to check for new messages, urgent items, or triage an inbox.',
  parameters: [
    {
      name: 'account_id',
      type: 'string',
      description: 'Email account ID (optional, defaults to primary)',
      required: false,
    },
    {
      name: 'folder',
      type: 'string',
      description: 'IMAP folder to list (default: INBOX)',
      required: false,
      default: 'INBOX',
    },
    {
      name: 'limit',
      type: 'number',
      description: 'Max emails to return (default: 10)',
      required: false,
      default: 10,
    },
    {
      name: 'unreadOnly',
      type: 'boolean',
      description: 'Only return unread emails (default: true)',
      required: false,
      default: true,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const service = getEmailService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: EMAIL_NOT_CONFIGURED };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    if (!accountId) {
      return { success: false, output: 'No primary email account configured.' };
    }

    const folder = (args.folder as string) || 'INBOX';
    const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 10;
    const unreadOnly = typeof args.unreadOnly === 'boolean' ? args.unreadOnly : true;

    try {
      const emails = await service.listEmails(accountId, folder, { limit, unreadOnly });
      if (emails.length === 0) {
        return { success: true, output: unreadOnly ? 'No unread emails.' : 'No emails found.' };
      }

      const lines = emails.map(e =>
        `[${e.uid}] ${e.flags.includes('\\Flagged') ? '🔴' : e.flags.includes('\\Seen') ? '  ' : '🔵'} ` +
        `${e.date ? new Date(e.date).toLocaleDateString() : ''} ${e.from.address}: ${e.subject} ` +
        (e.preview ? `— ${e.preview.slice(0, 80)}` : ''),
      );

      return {
        success: true,
        output: `Emails in ${folder} (${emails.length}):\n${lines.join('\n')}`,
        metadata: { count: emails.length, folder },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmailList] Failed: ${msg}`);
      return { success: false, output: `Failed to list emails: ${msg}` };
    }
  },
};

export const emailReadTool: ToolDefinition = {
  id: 'email_read',
  description:
    'Read a specific email by UID. Returns full content including body, headers, attachments, and AI-generated summary if available. ' +
    'Use after email_list to read individual messages.',
  parameters: [
    {
      name: 'uid',
      type: 'string',
      description: 'Email UID to read (from email_list results)',
      required: true,
    },
    {
      name: 'account_id',
      type: 'string',
      description: 'Email account ID (optional, defaults to primary)',
      required: false,
    },
    {
      name: 'folder',
      type: 'string',
      description: 'IMAP folder (default: INBOX)',
      required: false,
      default: 'INBOX',
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const service = getEmailService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: EMAIL_NOT_CONFIGURED };
    }

    const uid = args.uid as string;
    if (!uid) {
      return { success: false, output: 'Missing required parameter: uid' };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    const folder = (args.folder as string) || 'INBOX';

    try {
      const email = await service.getEmail(accountId!, folder, uid);

      const parts: string[] = [
        `## ${email.subject}`,
        `From: ${email.from.name ? email.from.name + ' ' : ''}<${email.from.address}>`,
        `Date: ${email.date}`,
      ];

      if (email.to.length > 0) {
        parts.push(`To: ${email.to.map(t => t.address).join(', ')}`);
      }

      if (email.cc?.length) {
        parts.push(`CC: ${email.cc.map(c => c.address).join(', ')}`);
      }

      if (email.attachments.length > 0) {
        parts.push(`Attachments: ${email.attachments.map(a => a.filename).join(', ')}`);
      }

      parts.push('', '---', '', email.textBody || '(no plain text body)');

      if (email.thread && email.thread.messages.length > 1) {
        parts.push('', '--- Thread ---');
        for (const msg of email.thread.messages) {
          const prefix = msg.level === 0 ? '>' : '>'.repeat(msg.level + 1);
          parts.push(`${prefix} ${msg.meta || ''}${msg.bodyHtml ? '' : ''}`);
        }
      }

      return {
        success: true,
        output: parts.join('\n'),
        metadata: { uid, folder, hasAttachments: email.attachments.length > 0 },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[EmailRead] Failed: ${msg}`);
      return { success: false, output: `Failed to read email: ${msg}` };
    }
  },
};

export const emailSendTool: ToolDefinition = {
  id: 'email_send',
  description:
    'Send an email. REQUIRES USER APPROVAL before sending. Use this to reply to emails or compose new messages. ' +
    'For replies, include the inReplyTo UID from the original email.',
  parameters: [
    {
      name: 'to',
      type: 'string',
      description: 'Comma-separated recipient email addresses',
      required: true,
    },
    {
      name: 'subject',
      type: 'string',
      description: 'Email subject line',
      required: true,
    },
    {
      name: 'body',
      type: 'string',
      description: 'Email body text',
      required: true,
    },
    {
      name: 'account_id',
      type: 'string',
      description: 'Email account ID (optional, defaults to primary)',
      required: false,
    },
    {
      name: 'cc',
      type: 'string',
      description: 'Comma-separated CC addresses (optional)',
      required: false,
    },
    {
      name: 'inReplyTo',
      type: 'string',
      description: 'UID of email being replied to (optional)',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const to = args.to as string;
    const subject = args.subject as string;
    const body = args.body as string;

    if (!to || !subject || !body) {
      return { success: false, output: 'Missing required parameters: to, subject, body' };
    }

    const recipients = to.split(',').map(s => s.trim()).filter(Boolean);
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const invalidRecipients = recipients.filter(r => !emailRegex.test(r));
    if (invalidRecipients.length > 0) {
      return { success: false, output: `Invalid email addresses: ${invalidRecipients.join(', ')}` };
    }

    const service = getEmailService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: EMAIL_NOT_CONFIGURED };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    if (!accountId) {
      return { success: false, output: 'No primary email account configured.' };
    }

    const ccList = args.cc ? (args.cc as string).split(',').map(s => s.trim()).filter(Boolean) : undefined;

    const result = await service.sendEmail(accountId, {
      to: recipients,
      cc: ccList,
      subject,
      body,
      inReplyTo: args.inReplyTo as string | undefined,
    });

    if (result.success) {
      return {
        success: true,
        output: `Email sent successfully to ${recipients.join(', ')}${result.messageId ? ` (Message-ID: ${result.messageId})` : ''}`,
      };
    } else {
      return { success: false, output: `Failed to send email: ${result.error}` };
    }
  },
};

export const emailTools: ToolDefinition[] = [
  emailListTool,
  emailReadTool,
  emailSendTool,
];