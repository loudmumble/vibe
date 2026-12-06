import type { ToolDefinition, ToolContext, ToolResult } from '../tool-registry';
import { getCalendarService } from '../../calendar/calendar-service';
import log from 'electron-log';

const CALENDAR_NOT_CONFIGURED = 'Calendar not configured. Add a CalDAV account in Settings → Calendar to use calendar tools.';

export const calendarListTool: ToolDefinition = {
  id: 'calendar_list',
  description:
    'List upcoming calendar events within a date range. Returns event titles, times, and locations. ' +
    'Use this to check schedule conflicts, find free time slots, or review upcoming commitments.',
  parameters: [
    {
      name: 'from',
      type: 'string',
      description: 'Start date in ISO 8601 format (e.g. "2025-01-15")',
      required: true,
    },
    {
      name: 'to',
      type: 'string',
      description: 'End date in ISO 8601 format (e.g. "2025-01-22")',
      required: true,
    },
    {
      name: 'account_id',
      type: 'string',
      description: 'Calendar account ID (optional, defaults to primary)',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const service = getCalendarService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: CALENDAR_NOT_CONFIGURED };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    if (!accountId) {
      return { success: false, output: 'No primary calendar account configured.' };
    }

    const from = args.from as string;
    const to = args.to as string;
    if (!from || !to) {
      return { success: false, output: 'Missing required parameters: from, to' };
    }

    try {
      const fromDate = new Date(from);
      const toDate = new Date(to);
      if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
        return { success: false, output: 'Invalid date format. Use ISO 8601 (e.g. "2025-01-15").' };
      }

      const events = await service.listEvents(accountId, fromDate, toDate);
      if (events.length === 0) {
        return { success: true, output: 'No events found in the specified date range.' };
      }

      const lines = events.map((e: { title: string; start: string; allDay?: boolean; status?: string; location?: string }) => {
        const date = new Date(e.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        const time = e.allDay ? 'All day' : new Date(e.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        const statusIcon = e.status === 'tentative' ? '?' : e.status === 'cancelled' ? 'X' : '';
        return `[${date} ${time}] ${statusIcon} ${e.title}${e.location ? ` @ ${e.location}` : ''}`;
      });

      return {
        success: true,
        output: `Calendar events (${events.length}):\n${lines.join('\n')}`,
        metadata: { count: events.length, from, to },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[CalendarList] Failed: ${msg}`);
      return { success: false, output: `Failed to list calendar events: ${msg}` };
    }
  },
};

export const calendarCreateTool: ToolDefinition = {
  id: 'calendar_create',
  description:
    'Create a calendar event. REQUIRES USER APPROVAL before creating. ' +
    'Use this to schedule meetings, set reminders, or block time on the calendar.',
  parameters: [
    {
      name: 'title',
      type: 'string',
      description: 'Event title',
      required: true,
    },
    {
      name: 'start',
      type: 'string',
      description: 'Start datetime in ISO 8601 format (e.g. "2025-01-15T10:00:00")',
      required: true,
    },
    {
      name: 'end',
      type: 'string',
      description: 'End datetime in ISO 8601 format (e.g. "2025-01-15T11:00:00")',
      required: true,
    },
    {
      name: 'description',
      type: 'string',
      description: 'Event description (optional)',
      required: false,
    },
    {
      name: 'location',
      type: 'string',
      description: 'Event location (optional)',
      required: false,
    },
    {
      name: 'account_id',
      type: 'string',
      description: 'Calendar account ID (optional, defaults to primary)',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const title = args.title as string;
    const start = args.start as string;
    const end = args.end as string;

    if (!title || !start || !end) {
      return { success: false, output: 'Missing required parameters: title, start, end' };
    }

    const service = getCalendarService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: CALENDAR_NOT_CONFIGURED };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    if (!accountId) {
      return { success: false, output: 'No primary calendar account configured.' };
    }

    try {
      const event = await service.createEvent(accountId, {
        title,
        start,
        end,
        allDay: start.length === 10,
        description: args.description as string | undefined,
        location: args.location as string | undefined,
      });

      if (event) {
        return {
          success: true,
          output: `Event created: "${event.title}" on ${new Date(event.start).toLocaleString()}`,
          metadata: { eventId: event.id },
        };
      } else {
        return { success: false, output: 'Failed to create event. Check calendar account configuration.' };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[CalendarCreate] Failed: ${msg}`);
      return { success: false, output: `Failed to create calendar event: ${msg}` };
    }
  },
};

export const calendarDeleteTool: ToolDefinition = {
  id: 'calendar_delete',
  description:
    'Delete a calendar event by ID. REQUIRES USER APPROVAL before deleting. ' +
    'Use this to remove events that are no longer needed.',
  parameters: [
    {
      name: 'event_id',
      type: 'string',
      description: 'Event ID to delete (from calendar_list results)',
      required: true,
    },
    {
      name: 'account_id',
      type: 'string',
      description: 'Calendar account ID (optional, defaults to primary)',
      required: false,
    },
  ],
  execute: async (args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
    const eventId = args.event_id as string;
    if (!eventId) {
      return { success: false, output: 'Missing required parameter: event_id' };
    }

    const service = getCalendarService();
    const accounts = service.listAccounts();
    if (accounts.length === 0) {
      return { success: false, output: CALENDAR_NOT_CONFIGURED };
    }

    const accountId = (args.account_id as string) || service.getPrimaryAccount()?.id;
    if (!accountId) {
      return { success: false, output: 'No primary calendar account configured.' };
    }

    try {
      // List all calendars and try to delete from each
      const calendars = await service.listCalendars(accountId);
      if (calendars.length === 0) {
        return { success: false, output: 'No calendars found for this account.' };
      }

      for (const cal of calendars) {
        const ok = await service.deleteEvent(accountId, cal.url, eventId);
        if (ok) {
          return { success: true, output: `Event "${eventId}" deleted successfully.` };
        }
      }
      return { success: false, output: `Event "${eventId}" not found in any calendar.` };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[CalendarDelete] Failed: ${msg}`);
      return { success: false, output: `Failed to delete calendar event: ${msg}` };
    }
  },
};

export const calendarTools: ToolDefinition[] = [
  calendarListTool,
  calendarCreateTool,
  calendarDeleteTool,
];