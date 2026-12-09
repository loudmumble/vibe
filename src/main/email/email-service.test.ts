import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EmailService } from './email-service';
import type { EmailAccountConfig } from './email-types';

const mockSimpleParser = vi.fn();
vi.mock('mailparser', () => ({
  simpleParser: (...args: unknown[]) => mockSimpleParser(...args),
}));

const mockCloseFns: Array<ReturnType<typeof vi.fn>> = [];
vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => {
    const close = vi.fn();
    mockCloseFns.push(close);
    return {
      sendMail: vi.fn(async () => ({ messageId: 'msg-1', response: 'OK' })),
      verify: vi.fn(async () => true),
      close,
    };
  }),
}));

function makeAccount(id = 'acc-1'): EmailAccountConfig {
  return {
    id,
    name: 'Test',
    imap: { host: 'imap.example.com', port: 993, user: 'u', password: 'p', tls: true },
    smtp: { host: 'smtp.example.com', port: 465, user: 'u', password: 'p', tls: true },
    fromAddress: 'u@example.com',
  };
}

function makeFakeImapConn(overrides: Record<string, unknown> = {}) {
  return {
    usable: true,
    mailbox: { exists: 50 },
    logout: vi.fn(async () => {}),
    list: vi.fn(async () => [
      { path: 'INBOX', name: 'INBOX', delimiter: '/', specialUse: '\\Inbox', status: { messages: 42, unseen: 7 } },
    ]),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    fetch: vi.fn(),
    fetchOne: vi.fn(),
    ...overrides,
  };
}

describe('EmailService (D-50)', () => {
  let service: EmailService;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloseFns.length = 0;
    service = new EmailService();
    // Avoid writing encrypted accounts file to real ~/.vibe during unit tests
    vi.spyOn(service, 'saveAccounts').mockResolvedValue();
  });

  afterEach(async () => {
    await service.dispose();
  });

  it('listFolders populates totalCount and unreadCount via statusQuery', async () => {
    const conn = makeFakeImapConn();
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', conn);
    await service.addAccount(makeAccount('acc-1'));
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', conn);

    const folders = await service.listFolders('acc-1');
    expect(conn.list).toHaveBeenCalledWith({ statusQuery: { messages: true, unseen: true } });
    expect(folders).toEqual([
      { path: 'INBOX', name: 'INBOX', delimiter: '/', totalCount: 42, unreadCount: 7, specialUse: '\\Inbox' },
    ]);
  });

  it('listEmails uses sequence numbers with { uid: false } and guards empty mailbox', async () => {
    await service.addAccount(makeAccount('acc-1'));

    // Empty mailbox must return [] without calling conn.fetch
    const emptyConn = makeFakeImapConn({ mailbox: { exists: 0 } });
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', emptyConn);
    expect(await service.listEmails('acc-1', 'INBOX', { limit: 10 })).toEqual([]);
    expect(emptyConn.fetch).not.toHaveBeenCalled();

    // Non-empty mailbox uses sequence range with { uid: false }
    const fetchedMessages = [
      { uid: 5001, envelope: { subject: 'Older', from: [{ name: 'A', address: 'a@x.com' }], to: [], date: new Date('2026-01-01T00:00:00Z') }, flags: new Set<string>(), size: 100 },
      { uid: 5002, envelope: { subject: 'Newer', from: [{ name: 'B', address: 'b@x.com' }], to: [], date: new Date('2026-01-02T00:00:00Z') }, flags: new Set<string>(), size: 200 },
    ];
    const conn = makeFakeImapConn({
      mailbox: { exists: 50 },
      fetch: vi.fn(async function* () {
        for (const m of fetchedMessages) yield m;
      }),
    });
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', conn);

    const emails = await service.listEmails('acc-1', 'INBOX', { limit: 10, offset: 5 });
    expect(conn.fetch).toHaveBeenCalledWith(
      '36:45',
      expect.objectContaining({ uid: true, envelope: true }),
      { uid: false },
    );
    expect(emails.map(e => e.uid)).toEqual(['5002', '5001']);
  });

  it('listEmails applies since filter via search criteria and filters older messages', async () => {
    await service.addAccount(makeAccount('acc-1'));
    const since = new Date('2026-06-10T12:00:00Z');
    const conn = makeFakeImapConn({
      mailbox: { exists: 10 },
      fetch: vi.fn(async function* () {
        yield { uid: 100, envelope: { subject: 'Too old', from: [], to: [], date: new Date('2026-06-10T01:00:00Z') }, flags: new Set(), size: 10 };
        yield { uid: 101, envelope: { subject: 'Recent', from: [], to: [], date: new Date('2026-06-11T00:00:00Z') }, flags: new Set(), size: 10 };
      }),
    });
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', conn);

    const emails = await service.listEmails('acc-1', 'INBOX', { since });
    expect(conn.fetch).toHaveBeenCalledWith({ since }, expect.objectContaining({ internalDate: true }), { uid: true });
    expect(emails.map(e => e.uid)).toEqual(['101']);
  });

  it('getEmail passes keepCidLinks: true (not keepCcidLinks) to simpleParser', async () => {
    await service.addAccount(makeAccount('acc-1'));
    mockSimpleParser.mockResolvedValue({
      subject: 'Hi',
      from: { text: 'a@b.com', value: [{ name: 'A', address: 'a@b.com' }] },
      to: { text: 'c@d.com', value: [] },
      text: 'hello',
    });
    const conn = makeFakeImapConn({
      fetchOne: vi.fn(async () => ({ source: Buffer.from('raw mime') })),
    });
    (service as unknown as { connections: Map<string, unknown> }).connections.set('acc-1', conn);

    await service.getEmail('acc-1', 'INBOX', '99');
    expect(mockSimpleParser).toHaveBeenCalledWith(expect.any(Buffer), { keepCidLinks: true });
  });

  it('closes SMTP transport on account update and removal', async () => {
    await service.addAccount(makeAccount('acc-1'));
    await service.sendEmail('acc-1', { to: ['b@example.com'], subject: 'S', body: 'B' });
    expect(mockCloseFns.length).toBe(1);
    expect(mockCloseFns[0]).not.toHaveBeenCalled();

    // Updating account closes old transport
    await service.addAccount(makeAccount('acc-1'));
    expect(mockCloseFns[0]).toHaveBeenCalledTimes(1);

    // Send again creates a second transport; removeAccount closes it
    await service.sendEmail('acc-1', { to: ['b@example.com'], subject: 'S2', body: 'B2' });
    expect(mockCloseFns.length).toBe(2);
    await service.removeAccount('acc-1');
    expect(mockCloseFns[1]).toHaveBeenCalledTimes(1);
  });

  it('polling tracks seen UIDs and only notifies genuinely new unread emails', async () => {
    vi.useFakeTimers();
    try {
      await service.addAccount(makeAccount('acc-1'));
      const unreadBatches = [
        [{ uid: '10', subject: 'A', from: { name: '', address: '' }, to: [], date: '', flags: [], size: 0, preview: '', hasAttachments: false }],
        [
          { uid: '10', subject: 'A', from: { name: '', address: '' }, to: [], date: '', flags: [], size: 0, preview: '', hasAttachments: false },
          { uid: '11', subject: 'B', from: { name: '', address: '' }, to: [], date: '', flags: [], size: 0, preview: '', hasAttachments: false },
        ],
        [
          { uid: '10', subject: 'A', from: { name: '', address: '' }, to: [], date: '', flags: [], size: 0, preview: '', hasAttachments: false },
          { uid: '11', subject: 'B', from: { name: '', address: '' }, to: [], date: '', flags: [], size: 0, preview: '', hasAttachments: false },
        ],
      ];
      let call = 0;
      vi.spyOn(service, 'listEmails').mockImplementation(async () => unreadBatches[Math.min(call++, unreadBatches.length - 1)]);

      const onNewMail = vi.fn();
      service.startPolling('acc-1', 1000, onNewMail);

      await vi.advanceTimersByTimeAsync(1000);
      expect(onNewMail).toHaveBeenNthCalledWith(1, 'acc-1', ['10']);

      await vi.advanceTimersByTimeAsync(1000);
      expect(onNewMail).toHaveBeenNthCalledWith(2, 'acc-1', ['11']);

      await vi.advanceTimersByTimeAsync(1000);
      expect(onNewMail).toHaveBeenCalledTimes(2); // No duplicate notification on tick 3
    } finally {
      service.stopPolling('acc-1');
      vi.useRealTimers();
    }
  });

  it('triage/summarize works with ProviderRegistry-style providers via setProviders()', async () => {
    await service.addAccount(makeAccount('acc-1'));
    vi.spyOn(service, 'getEmail').mockResolvedValue({
      uid: '42',
      subject: 'Prod outage',
      from: { name: 'Ops', address: 'ops@example.com' },
      to: [],
      cc: [],
      bcc: [],
      date: '2026-06-01T00:00:00Z',
      messageId: '<42@example.com>',
      textBody: 'API is returning 500s immediately.',
      attachments: [],
    });

    const fakeRegistry = {
      getSettings: () => ({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet' }),
      getEnabledProviderIds: () => ['anthropic'],
      getProvider: () => ({
        chat: async function* () {
          yield { type: 'text', text: 'Immediate action needed: API returning 500s.' };
        },
      }),
    };
    service.setProviders(fakeRegistry);
    const summary = await service.summarizeEmail('acc-1', 'INBOX', '42');
    expect(summary).toBe('Immediate action needed: API returning 500s.');
  });
});
