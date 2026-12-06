export interface CaldavConfig {
  id: string;
  name: string;
  url: string;
  user: string;
  password: string;
  isPrimary?: boolean;
}

export interface CalendarInfo {
  url: string;
  name: string;
  color?: string;
  ctag?: string;
  syncToken?: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  description?: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  url?: string;
  calendarUrl: string;
  accountId: string;
  organizer?: string;
  attendees?: CalendarAttendee[];
  recurrenceRule?: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
}

export interface CalendarAttendee {
  email: string;
  name?: string;
  role?: 'required' | 'optional' | 'non-participant';
  status?: 'needs-action' | 'accepted' | 'declined' | 'tentative';
}

export interface CalendarEventCreate {
  title: string;
  start: string;
  end: string;
  allDay?: boolean;
  description?: string;
  location?: string;
  organizer?: string;
  attendees?: CalendarAttendee[];
  recurrenceRule?: string;
}

export interface SyncResult {
  pulled: number;
  pushed: number;
  conflicts: number;
  errors: string[];
}

export const CALENDAR_ACCOUNTS_PATH = 'calendar_accounts.enc';
export const DEFAULT_SYNC_INTERVAL_MS = 15 * 60 * 1000;