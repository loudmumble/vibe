import log from 'electron-log';
import type { CaldavConfig, CalendarInfo, CalendarEvent } from './calendar-types';

export class CaldavClient {
  // Timeout and retry constants
  private readonly FETCH_TIMEOUT_MS = 15000;
  private readonly MAX_RETRIES = 2;
  private readonly RETRY_DELAY_MS = 2000;
  private config: CaldavConfig;

  constructor(config: CaldavConfig) {
    this.config = config;
  }

  /** Ensure a target URL shares the configured CalDAV server origin before sending credentials. */
  private assertSameOrigin(targetUrl: string): string {
    const baseOrigin = new URL(this.config.url).origin;
    const resolved = new URL(targetUrl, this.config.url);
    if (resolved.origin !== baseOrigin) {
      throw new Error(`Refused cross-origin CalDAV request to ${resolved.origin} (expected ${baseOrigin})`);
    }
    return resolved.toString();
  }

  /** Fetch with timeout and retry logic */
  private async fetchWithRetry(url: string, options: RequestInit, retries = this.MAX_RETRIES): Promise<Response> {
    const safeUrl = this.assertSameOrigin(url);
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        // Exponential backoff: 2s, 4s, 8s...
        const delay = this.RETRY_DELAY_MS * Math.pow(2, attempt - 1);
        log.debug(`[CaldavClient] Retry ${attempt}/${retries} for ${safeUrl} (waiting ${delay}ms)`);
        await new Promise(r => setTimeout(r, delay));
      }

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.FETCH_TIMEOUT_MS);
        const response = await fetch(safeUrl, { ...options, signal: controller.signal });
        clearTimeout(timeoutId);

        // Don't retry on non-retryable status codes (4xx client errors)
        if (!response.ok && response.status < 500 && response.status !== 207) {
          return response; // Return immediately — won't succeed on retry
        }

        return response;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err : new Error(String(err));
        log.debug(`[CaldavClient] Attempt ${attempt + 1} failed: ${lastError.message}`);
      }
    }

    throw lastError || new Error('Fetch failed after retries');
  }

  async testConnection(): Promise<boolean> {
    try {
      const response = await this.fetchWithRetry(this.config.url, {
        method: 'PROPFIND',
        headers: {
          'Content-Type': 'application/xml; charset=utf-8',
          'Depth': '0',
          'Authorization': 'Basic ' + Buffer.from(`${this.config.user}:${this.config.password}`).toString('base64'),
        },
        body: `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
  </d:prop>
</d:propfind>`,
      });
      return response.ok || response.status === 207;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[CaldavClient] Connection test failed: ${msg}`);
      return false;
    }
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    const principalUrl = await this.getPrincipalUrl();
    if (!principalUrl) {
      // A failed principal discovery is a real connection/auth error, not "no calendars".
      throw new Error('Could not resolve the CalDAV principal URL — check the server URL and credentials.');
    }

    try {
      const response = await this.fetchWithRetry(principalUrl, {
        method: 'PROPFIND',
        headers: this.getHeaders('1'),
        body: this.calendarHomeSetBody(),
      });

      if (!response.ok && response.status !== 207) {
        throw new Error(`CalDAV server returned ${response.status} ${response.statusText} when listing calendars.`);
      }
      const text = await response.text();
      return this.parseCalendarList(text);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[CaldavClient] listCalendars failed: ${msg}`);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  async listEvents(calendarUrl: string, from: Date, to: Date): Promise<CalendarEvent[]> {
    try {
      const response = await this.fetchWithRetry(calendarUrl, {
        method: 'REPORT',
        headers: this.getHeaders('1'),
        body: this.calendarQueryBody(from, to),
      });

      // An empty-but-OK calendar returns 207 with no events — that is a valid
      // empty result, not an error. Only a non-OK status is a real failure.
      if (!response.ok && response.status !== 207) {
        throw new Error(`CalDAV server returned ${response.status} ${response.statusText} when listing events.`);
      }
      const text = await response.text();
      return this.parseEvents(text, calendarUrl);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[CaldavClient] listEvents failed: ${msg}`);
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  async createEvent(calendarUrl: string, event: CalendarEvent): Promise<CalendarEvent | null> {
    const uid = this.generateUid();
    const ics = this.generateICS(event, uid);

    try {
      const eventUrl = `${calendarUrl.replace(/\/$/, '')}/${uid}.ics`;
      const response = await this.fetchWithRetry(eventUrl, {
        method: 'PUT',
        headers: {
          ...this.getHeaders('0'),
          'Content-Type': 'text/calendar; charset=utf-8',
          'If-None-Match': '*',
        },
        body: ics,
      });

      if (response.ok || response.status === 201 || response.status === 204) {
        return { ...event, id: uid, calendarUrl, accountId: this.config.id };
      }
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[CaldavClient] createEvent failed: ${msg}`);
      return null;
    }
  }

  async deleteEvent(calendarUrl: string, eventId: string): Promise<boolean> {
    try {
      const eventUrl = `${calendarUrl.replace(/\/$/, '')}/${eventId}.ics`;
      const response = await this.fetchWithRetry(eventUrl, {
        method: 'DELETE',
        headers: this.getHeaders('0'),
      });
      return response.ok || response.status === 204 || response.status === 404;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[CaldavClient] deleteEvent failed: ${msg}`);
      return false;
    }
  }

  private getHeaders(depth: string): Record<string, string> {
    return {
      'Content-Type': 'application/xml; charset=utf-8',
      'Depth': depth,
      'Authorization': 'Basic ' + Buffer.from(`${this.config.user}:${this.config.password}`).toString('base64'),
    };
  }

  private async getPrincipalUrl(): Promise<string | null> {
    try {
      const url = new URL(this.config.url);
      const wellKnown = `${url.protocol}//${url.host}/.well-known/caldav`;

      const response = await fetch(wellKnown, {
        method: 'GET',
        headers: this.getHeaders('0'),
        redirect: 'manual',
      });

      const location = response.headers.get('location');
      if (location) {
        const resolved = new URL(location, url);
        if (resolved.origin === url.origin) {
          return resolved.toString();
        }
        log.warn(`[CaldavClient] Ignored cross-origin .well-known redirect to ${resolved.origin}`);
        return this.config.url;
      }

      if (response.url) {
        const resolved = new URL(response.url, url);
        if (resolved.origin === url.origin) return resolved.toString();
      }
      return this.config.url;
    } catch {
      return this.config.url;
    }
  }

  private calendarHomeSetBody(): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <c:calendar-home-set/>
  </d:prop>
</d:propfind>`;
  }

  private calendarQueryBody(from: Date, to: Date): string {
    const fromStr = from.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const toStr = to.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${fromStr}" end="${toStr}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
  }

  private parseCalendarList(xml: string): CalendarInfo[] {
    const calendars: CalendarInfo[] = [];
    const baseOrigin = new URL(this.config.url).origin;
    const hrefRegex = /<d:href>([^<]+)<\/d:href>/gi;
    const nameRegex = /<d:displayname>([^<]+)<\/d:displayname>/gi;
    const colorRegex = /<x1:calendar-color>([^<]+)<\/x1:calendar-color>/gi;

    const hrefs = [...xml.matchAll(hrefRegex)].map(m => m[1]);
    const names = [...xml.matchAll(nameRegex)].map(m => m[1]);
    const colors = [...xml.matchAll(colorRegex)].map(m => m[1]);

    for (let i = 0; i < hrefs.length; i++) {
      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(hrefs[i], this.config.url);
      } catch {
        log.warn(`[CaldavClient] Skipping malformed calendar href: ${hrefs[i]}`);
        continue;
      }
      if (resolvedUrl.origin !== baseOrigin) {
        log.warn(`[CaldavClient] Skipping cross-origin calendar href: ${resolvedUrl.origin} (expected ${baseOrigin})`);
        continue;
      }
      calendars.push({
        url: resolvedUrl.toString(),
        name: names[i] || `Calendar ${i + 1}`,
        color: colors[i] || undefined,
      });
    }

    return calendars;
  }

  private parseEvents(xml: string, calendarUrl: string): CalendarEvent[] {
    const events: CalendarEvent[] = [];
    const veventRegex = /BEGIN:VEVENT\r?\n([\s\S]*?)END:VEVENT/gi;
    const matches = [...xml.matchAll(veventRegex)];

    for (const match of matches) {
      const block = match[1];
      const event = this.parseVeventBlock(block, calendarUrl);
      if (event) events.push(event);
    }

    return events;
  }

  private parseVeventBlock(block: string, calendarUrl: string): CalendarEvent | null {
    const summary = this.extractIcsProp(block, 'SUMMARY');
    const uid = this.extractIcsProp(block, 'UID');
    const dtstart = this.extractIcsProp(block, 'DTSTART');
    const dtend = this.extractIcsProp(block, 'DTEND');
    const description = this.extractIcsProp(block, 'DESCRIPTION');
    const location = this.extractIcsProp(block, 'LOCATION');
    const organizer = this.extractIcsProp(block, 'ORGANIZER');
    const rrule = this.extractIcsProp(block, 'RRULE');
    const status = this.extractIcsProp(block, 'STATUS')?.toUpperCase();

    if (!uid || !dtstart) return null;

    const allDay = dtstart.length === 8;

    return {
      id: uid,
      title: summary || '(no title)',
      start: this.parseIcsDate(dtstart),
      end: dtend ? this.parseIcsDate(dtend) : this.parseIcsDate(dtstart),
      allDay,
      description: description || undefined,
      location: location || undefined,
      calendarUrl,
      accountId: this.config.id,
      organizer: organizer || undefined,
      recurrenceRule: rrule || undefined,
      status: status === 'TENTATIVE' ? 'tentative' : status === 'CANCELLED' ? 'cancelled' : 'confirmed',
    };
  }

  private extractIcsProp(block: string, prop: string): string | null {
    const regex = new RegExp(`^${prop}[^:]*:(.+)$`, 'mi');
    const match = regex.exec(block);
    return match ? match[1].trim() : null;
  }

  private parseIcsDate(value: string): string {
    if (!value) return new Date().toISOString();
    if (value.length === 8) {
      return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T00:00:00.000Z`;
    }
    const cleaned = value.replace(/[TZ]/g, '');
    if (cleaned.length >= 14) {
      return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}T${cleaned.slice(8, 10)}:${cleaned.slice(10, 12)}:${cleaned.slice(12, 14)}.000Z`;
    }
    return value;
  }

  private generateUid(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@vibe`;
  }

  private generateICS(event: CalendarEvent, uid: string): string {
    const dtStart = event.allDay
      ? `DTSTART;VALUE=DATE:${event.start.slice(0, 10).replace(/-/g, '')}`
      : `DTSTART:${event.start.replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`;
    const dtEnd = event.allDay
      ? `DTEND;VALUE=DATE:${event.end.slice(0, 10).replace(/-/g, '')}`
      : `DTEND:${event.end.replace(/[-:]/g, '').replace(/\.\d{3}/, '')}`;

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Vibe//Calendar//EN',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      dtStart,
      dtEnd,
      `SUMMARY:${event.title || '(no title)'}`,
    ];

    if (event.description) lines.push(`DESCRIPTION:${event.description}`);
    if (event.location) lines.push(`LOCATION:${event.location}`);
    if (event.organizer) lines.push(`ORGANIZER:${event.organizer}`);
    if (event.recurrenceRule) lines.push(`RRULE:${event.recurrenceRule}`);

    lines.push('END:VEVENT', 'END:VCALENDAR');
    return lines.join('\r\n');
  }
}