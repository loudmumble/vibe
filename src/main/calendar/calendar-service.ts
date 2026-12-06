import log from 'electron-log';
import { encrypt, decrypt, getMachineId } from '../crypto-utils';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { CaldavClient } from './caldav-client';
import type { CaldavConfig, CalendarInfo, CalendarEvent, CalendarEventCreate, SyncResult } from './calendar-types';
import { CALENDAR_ACCOUNTS_PATH, DEFAULT_SYNC_INTERVAL_MS } from './calendar-types';

const VIBE_DIR = join(homedir(), '.vibe');

export class CalendarService {
  private accounts: Map<string, CaldavConfig> = new Map();
  private clients: Map<string, CaldavClient> = new Map();
  private eventsCache: Map<string, CalendarEvent[]> = new Map();
  private syncTimers: Map<string, ReturnType<typeof setInterval>> = new Map();

  listAccounts(): CaldavConfig[] {
    return Array.from(this.accounts.values());
  }

  getPrimaryAccount(): CaldavConfig | undefined {
    return this.listAccounts().find(a => a.isPrimary) || this.listAccounts()[0];
  }

  getAccount(accountId: string): CaldavConfig | undefined {
    return this.accounts.get(accountId);
  }

  async addAccount(config: CaldavConfig): Promise<void> {
    this.accounts.set(config.id, config);
    this.clients.set(config.id, new CaldavClient(config));
    await this.saveAccounts();
    log.info(`[CalendarService] Account added: ${config.id} (${config.url})`);
  }

  async removeAccount(accountId: string): Promise<void> {
    this.accounts.delete(accountId);
    this.clients.delete(accountId);
    this.eventsCache.delete(accountId);
    this.stopAutoSync(accountId);
    await this.saveAccounts();
    log.info(`[CalendarService] Account removed: ${accountId}`);
  }

  async testConnection(accountId: string): Promise<boolean> {
    const client = this.clients.get(accountId);
    if (!client) return false;
    return client.testConnection();
  }

  async listCalendars(accountId: string): Promise<CalendarInfo[]> {
    const client = this.clients.get(accountId);
    if (!client) return [];
    return client.listCalendars();
  }

  async listEvents(accountId: string, from: Date, to: Date): Promise<CalendarEvent[]> {
    const client = this.clients.get(accountId);
    if (!client) return [];

    const calendars = await client.listCalendars();
    const allEvents: CalendarEvent[] = [];

    for (const cal of calendars) {
      const events = await client.listEvents(cal.url, from, to);
      allEvents.push(...events);
    }

    this.eventsCache.set(accountId, allEvents);
    return allEvents;
  }

  async createEvent(accountId: string, event: CalendarEventCreate): Promise<CalendarEvent | null> {
    const client = this.clients.get(accountId);
    if (!client) return null;

    const calendars = await client.listCalendars();
    if (calendars.length === 0) return null;

    const calendarUrl = calendars[0].url;
    const fullEvent: CalendarEvent = {
      id: '',
      title: event.title,
      start: event.start,
      end: event.end,
      allDay: event.allDay || false,
      description: event.description,
      location: event.location,
      calendarUrl,
      accountId,
      organizer: event.organizer,
      attendees: event.attendees,
      recurrenceRule: event.recurrenceRule,
      status: 'confirmed',
    };

    const result = await client.createEvent(calendarUrl, fullEvent);
    if (result) {
      const cached = this.eventsCache.get(accountId) || [];
      cached.push(result);
      this.eventsCache.set(accountId, cached);
    }
    return result;
  }

  async deleteEvent(accountId: string, calendarUrl: string, eventId: string): Promise<boolean> {
    const client = this.clients.get(accountId);
    if (!client) return false;

    const success = await client.deleteEvent(calendarUrl, eventId);
    if (success) {
      const cached = this.eventsCache.get(accountId) || [];
      this.eventsCache.set(accountId, cached.filter(e => e.id !== eventId));
    }
    return success;
  }

  async syncAccount(accountId: string): Promise<SyncResult> {
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const to = new Date(now.getFullYear(), now.getMonth() + 2, 0);

    try {
      const events = await this.listEvents(accountId, from, to);
      return { pulled: events.length, pushed: 0, conflicts: 0, errors: [] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { pulled: 0, pushed: 0, conflicts: 0, errors: [msg] };
    }
  }

  startAutoSync(accountId: string, intervalMs: number = DEFAULT_SYNC_INTERVAL_MS, onSyncComplete?: (result: SyncResult) => void): void {
    this.stopAutoSync(accountId);

    const timer = setInterval(async () => {
      const result = await this.syncAccount(accountId);
      onSyncComplete?.(result);
    }, intervalMs);

    this.syncTimers.set(accountId, timer);
    log.info(`[CalendarService] Auto-sync started for ${accountId} every ${intervalMs}ms`);
  }

  stopAutoSync(accountId?: string): void {
    if (accountId) {
      const timer = this.syncTimers.get(accountId);
      if (timer) {
        clearInterval(timer);
        this.syncTimers.delete(accountId);
      }
    } else {
      for (const timer of this.syncTimers.values()) clearInterval(timer);
      this.syncTimers.clear();
    }
  }

  async loadAccounts(): Promise<void> {
    const encPath = join(VIBE_DIR, CALENDAR_ACCOUNTS_PATH);
    if (!existsSync(encPath)) return;

    try {
      const encrypted = readFileSync(encPath, 'utf8');
      const machineId = getMachineId('vibe-calendar-encryption-key-fallback');
      const decrypted = decrypt(encrypted, machineId);
      const configs = JSON.parse(decrypted) as CaldavConfig[];

      for (const config of configs) {
        this.accounts.set(config.id, config);
        this.clients.set(config.id, new CaldavClient(config));
      }

      log.info(`[CalendarService] Loaded ${configs.length} calendar account(s)`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[CalendarService] Failed to load accounts: ${msg}`);
    }
  }

  async saveAccounts(): Promise<void> {
    const encPath = join(VIBE_DIR, CALENDAR_ACCOUNTS_PATH);
    if (!existsSync(VIBE_DIR)) mkdirSync(VIBE_DIR, { recursive: true });

    const machineId = getMachineId('vibe-calendar-encryption-key-fallback');
    const data = JSON.stringify(this.listAccounts());
    const encrypted = encrypt(data, machineId);
    writeFileSync(encPath, encrypted, { encoding: 'utf8', mode: 0o600 });
  }

  async dispose(): Promise<void> {
    this.stopAutoSync();
    this.accounts.clear();
    this.clients.clear();
    this.eventsCache.clear();
    log.info('[CalendarService] Disposed');
  }
}

let calendarServiceInstance: CalendarService | null = null;

export function getCalendarService(): CalendarService {
  if (!calendarServiceInstance) {
    calendarServiceInstance = new CalendarService();
  }
  return calendarServiceInstance;
}

export function resetCalendarService(): CalendarService {
  if (calendarServiceInstance) {
    calendarServiceInstance.dispose().catch((err) => { log.warn(`[CalendarService] Dispose error: ${err}`); });
  }
  calendarServiceInstance = new CalendarService();
  return calendarServiceInstance;
}