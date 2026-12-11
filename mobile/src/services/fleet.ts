/**
 * fleet — read client for the structured-anarchy State API (command-center, which serves the
 * loopd seeds: directives / projects / session inbox). Phase C1 is READ-ONLY; control (C2) and
 * the darkwarden kill-switch (C3) build on top. Authenticated with the keystore token (mTLS in
 * the secure layer). Shapes are defensive — the State API is an external service, so we parse
 * loosely and surface whatever it returns.
 */
import { useFleetStore } from '../stores/fleetStore';
import { useConnectionStore } from '../stores/connectionStore';
import { getToken } from './identity';

export interface FleetProject {
  name?: string;
  current_state?: string;
  next_action?: string;
  [k: string]: unknown;
}
export interface FleetDirective {
  id?: string;
  title?: string;
  severity?: string;
  category?: string;
  [k: string]: unknown;
}
export interface FleetSessionItem {
  id?: string;
  agentId?: string;
  status?: string;
  summary?: string;
  [k: string]: unknown;
}
export interface FleetSnapshot {
  projects: FleetProject[];
  directives: FleetDirective[];
  sessions: FleetSessionItem[];
}

function base(): string {
  return useFleetStore.getState().stateApiUrl.replace(/\/+$/, '');
}
function authHeaders(): Record<string, string> {
  const t = getToken() ?? useConnectionStore.getState().connection.token;
  return t ? { Authorization: `Bearer ${t}` } : {};
}
function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Read the full fleet snapshot (directives / projects / sessions) from the State API. */
export async function getFleetSnapshot(signal?: AbortSignal): Promise<{ success: boolean; snapshot?: FleetSnapshot; error?: string }> {
  if (!base()) return { success: false, error: 'State API URL not configured (Settings → Fleet)' };
  try {
    const res = await fetch(`${base()}/api/state`, { headers: authHeaders(), signal });
    if (!res.ok) return { success: false, error: `State API HTTP ${res.status}` };
    const data = (await res.json()) as { projects?: unknown; directives?: unknown; sessions?: unknown };
    return {
      success: true,
      snapshot: {
        projects: asArray<FleetProject>(data.projects),
        directives: asArray<FleetDirective>(data.directives),
        sessions: asArray<FleetSessionItem>(data.sessions),
      },
    };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Phase C2 — control (write) ─────────────────────────────────────────────
// Writes go through the State API consumer path (mirroring command-center's portal),
// token-authenticated. Defensive — the State API is external; we POST and surface the result.

/** Issue a new directive to the fleet. */
export async function createDirective(directive: { title: string; severity?: string; category?: string }): Promise<{ success: boolean; error?: string }> {
  if (!base()) return { success: false, error: 'State API URL not configured (Settings → Fleet)' };
  if (!directive.title.trim()) return { success: false, error: 'Directive title is required' };
  try {
    const res = await fetch(`${base()}/api/state/directives`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(directive),
    });
    if (!res.ok) return { success: false, error: `create directive HTTP ${res.status}` };
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Update a master-task's status (e.g. mark complete). */
export async function setTaskStatus(taskId: string, status: string): Promise<{ success: boolean; error?: string }> {
  if (!base()) return { success: false, error: 'State API URL not configured (Settings → Fleet)' };
  try {
    const res = await fetch(`${base()}/api/state/master-tasks/${encodeURIComponent(taskId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) return { success: false, error: `update task HTTP ${res.status}` };
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Read the agent/session inbox (the EXPORT-FOR-AGENT feed). */
export async function getSessionInbox(signal?: AbortSignal): Promise<{ success: boolean; items?: FleetSessionItem[]; error?: string }> {
  if (!base()) return { success: false, error: 'State API URL not configured (Settings → Fleet)' };
  try {
    const res = await fetch(`${base()}/api/state/session-inbox`, { headers: authHeaders(), signal });
    if (!res.ok) return { success: false, error: `session-inbox HTTP ${res.status}` };
    const data = (await res.json()) as unknown;
    const items = Array.isArray(data)
      ? (data as FleetSessionItem[])
      : asArray<FleetSessionItem>((data as { items?: unknown }).items);
    return { success: true, items };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
