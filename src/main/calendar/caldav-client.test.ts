import { describe, it, expect, vi, afterEach } from 'vitest';
import { CaldavClient } from './caldav-client';
import type { CaldavConfig } from './calendar-types';

const CONFIG: CaldavConfig = {
  id: 'cal-1',
  name: 'Test CalDAV',
  url: 'https://cal.example.com/dav/',
  user: 'alice',
  password: 'secret',
};

describe('CaldavClient (D-51)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('retries on 5xx server errors and succeeds when a retry recovers', async () => {
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('Temporary Error', { status: 503, statusText: 'Service Unavailable' });
      }
      return new Response('<d:multistatus/>', { status: 207, statusText: 'Multi-Status' });
    }) as unknown as typeof fetch;

    const client = new CaldavClient(CONFIG);
    // Speed up retry backoff for unit test
    (client as unknown as { RETRY_DELAY_MS: number }).RETRY_DELAY_MS = 1;

    const ok = await client.testConnection();
    expect(ok).toBe(true);
    expect(calls).toBe(2);
  });

  it('parses per-<response> blocks namespace-agnostically and filters out non-calendar collections', async () => {
    const multistatus = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
  <D:response>
    <D:href>/dav/principals/alice/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><D:principal/></D:resourcetype>
        <D:displayname>Alice Principal</D:displayname>
      </D:prop>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/calendars/alice/work/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>
        <D:displayname>Work &amp; Projects</D:displayname>
        <A:calendar-color>#0055FF</A:calendar-color>
      </D:prop>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/calendars/alice/inbox/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><C:schedule-inbox/></D:resourcetype>
        <D:displayname>Inbox</D:displayname>
      </D:prop>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/dav/calendars/alice/personal/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></D:resourcetype>
        <D:displayname>Personal</D:displayname>
      </D:prop>
    </D:propstat>
  </D:response>
</D:multistatus>`;

    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/.well-known/caldav')) {
        return new Response('', { status: 404 });
      }
      return new Response(multistatus, { status: 207 });
    }) as unknown as typeof fetch;

    const client = new CaldavClient(CONFIG);
    const calendars = await client.listCalendars();
    expect(calendars).toEqual([
      { url: 'https://cal.example.com/dav/calendars/alice/work/', name: 'Work & Projects', color: '#0055FF' },
      { url: 'https://cal.example.com/dav/calendars/alice/personal/', name: 'Personal', color: undefined },
    ]);
  });

  it('escapes CRLF and ICS special characters in generateICS to prevent property injection', async () => {
    let capturedBody = '';
    globalThis.fetch = vi.fn(async (_input, init) => {
      capturedBody = String(init?.body ?? '');
      return new Response('', { status: 201 });
    }) as unknown as typeof fetch;

    const client = new CaldavClient(CONFIG);
    await client.createEvent('https://cal.example.com/dav/calendars/alice/work/', {
      id: '',
      title: 'Sync\r\nATTENDEE:mailto:attacker@evil.com',
      start: '2026-07-01T10:00:00.000Z',
      end: '2026-07-01T11:00:00.000Z',
      allDay: false,
      description: 'Line 1\nLine 2; semi, comma',
      location: 'Room A\r\nSTATUS:CANCELLED',
      calendarUrl: 'https://cal.example.com/dav/calendars/alice/work/',
      accountId: CONFIG.id,
      organizer: 'mailto:alice@example.com\r\nSUMMARY:Injected',
      status: 'confirmed',
    });

    const lines = capturedBody.split('\r\n');
    expect(lines.some(l => l.startsWith('ATTENDEE:'))).toBe(false);
    expect(lines.some(l => l.startsWith('STATUS:CANCELLED'))).toBe(false);
    expect(lines.filter(l => l.startsWith('SUMMARY:')).length).toBe(1);
    expect(capturedBody).toContain('SUMMARY:Sync\\nATTENDEE:mailto:attacker@evil.com');
    expect(capturedBody).toContain('DESCRIPTION:Line 1\\nLine 2\\; semi\\, comma');
  });

  it('rejects path-traversal eventIds in deleteEvent without issuing a request', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const client = new CaldavClient(CONFIG);
    for (const badId of ['../other', 'a/b', 'id?foo=1', 'id#frag', '..', '']) {
      expect(await client.deleteEvent('https://cal.example.com/dav/calendars/alice/work/', badId)).toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('XML-unescapes and unfolds RFC 5545 folded lines in parseEvents', async () => {
    const reportXml = `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <response>
    <href>/dav/calendars/alice/work/ev1.ics</href>
    <propstat>
      <prop>
        <C:calendar-data>BEGIN:VCALENDAR&#13;
VERSION:2.0&#13;
BEGIN:VEVENT&#13;
UID:ev-1@example.com&#13;
DTSTART:20260701T100000Z&#13;
DTEND:20260701T110000Z&#13;
SUMMARY:Q3 Planning &amp; Architecture&#13;
  Review Session&#13;
DESCRIPTION:Discuss &lt;auth&gt; flow\\nwith team\\, bring notes&#13;
END:VEVENT&#13;
END:VCALENDAR</C:calendar-data>
      </prop>
    </propstat>
  </response>
</multistatus>`;

    globalThis.fetch = vi.fn(async () => new Response(reportXml, { status: 207 })) as unknown as typeof fetch;

    const client = new CaldavClient(CONFIG);
    const events = await client.listEvents(
      'https://cal.example.com/dav/calendars/alice/work/',
      new Date('2026-07-01T00:00:00Z'),
      new Date('2026-07-02T00:00:00Z'),
    );
    expect(events.length).toBe(1);
    expect(events[0].id).toBe('ev-1@example.com');
    expect(events[0].title).toBe('Q3 Planning & Architecture Review Session');
    expect(events[0].description).toBe('Discuss <auth> flow\nwith team, bring notes');
  });
});
