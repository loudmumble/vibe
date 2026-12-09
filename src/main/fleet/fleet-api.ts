/**
 * fleet-api — fleet HTTP surface + mTLS material, registered onto the generic
 * api-server seams. INTERNAL: this module references the private fleet
 * (darkwarden identity + marshald loop dispatch) and is EXCLUDED from public
 * builds. index.ts loads it via an absent-safe require; when missing, the
 * api-server simply has no fleet routes and falls back to env/plain TLS.
 */

import type * as http from 'http';
import log from 'electron-log';
import {
  jsonResponse,
  parseJsonBody,
  registerRouteExtension,
  setTlsMaterialProvider,
  refreshTlsContext,
  type RouteHandlerCtx,
} from '../api-server';
import { fleetFromEnv, type FleetManager } from './fleet-manager';
import type { LoopParams } from './types';

/** Fleet manager (darkwarden identity + loop registry); set by startFleet(). */
let fleet: FleetManager | null = null;

/** Optional allowlist of dispatcher identities permitted to launch loops. */
const LOOP_DISPATCHERS = (process.env.VIBE_LOOP_DISPATCHERS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/** Caller is authorized to launch loops if channel-bound and (if an allowlist is
 *  configured) on it. The capability gate at darkwarden mint-child is the deeper
 *  boundary; this is the dispatch-surface admission check. */
function loopDispatchAuthorized(caller: string | null): boolean {
  if (!caller) return false;
  if (LOOP_DISPATCHERS.length === 0) return true;
  return LOOP_DISPATCHERS.includes(caller);
}

async function handleLoopLaunch(req: http.IncomingMessage, res: http.ServerResponse, caller: string | null): Promise<void> {
  if (!loopDispatchAuthorized(caller)) {
    jsonResponse(res, 403, { success: false, error: 'channel-bound identity required to launch a loop' });
    return;
  }
  if (!fleet || !fleet.enrolled) {
    jsonResponse(res, 503, { success: false, error: 'fleet not enrolled with darkwarden' });
    return;
  }

  const body = await parseJsonBody(req);
  const params = (body.params as Record<string, unknown> | undefined) || {};
  // capabilities may arrive as an array (direct JSON) or a comma-separated string
  // (marshald dispatch, where params is map[string]string).
  let capabilities: string[] | undefined;
  if (Array.isArray(params.capabilities)) {
    capabilities = (params.capabilities as unknown[]).map(String);
  } else if (typeof params.capabilities === 'string' && params.capabilities) {
    capabilities = params.capabilities.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const loopParams: LoopParams = {
    workspace: String(params.workspace ?? body.workspace ?? ''),
    prompt: String(params.prompt ?? body.input ?? body.description ?? ''),
    model: params.model ? String(params.model) : undefined,
    taskId: body.task_id ? String(body.task_id) : undefined,
    capabilities,
  };

  try {
    const { loopId, childName } = await fleet.loops.launch(loopParams);
    log.info(`[fleet-api] loop ${loopId} launched by ${caller}`);
    jsonResponse(res, 202, { success: true, status: 'running', loop_id: loopId, child_name: childName });
  } catch (err: unknown) {
    jsonResponse(res, 400, { success: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function handleLoopStatus(res: http.ServerResponse, loopId: string, caller: string | null): void {
  if (!loopDispatchAuthorized(caller)) {
    jsonResponse(res, 403, { success: false, error: 'channel-bound identity required to query loop status' });
    return;
  }
  if (!fleet) {
    jsonResponse(res, 503, { success: false, error: 'fleet not initialized' });
    return;
  }
  const snap = fleet.loops.status(loopId);
  if (!snap) {
    jsonResponse(res, 404, { success: false, error: `loop not found: ${loopId}` });
    return;
  }
  jsonResponse(res, 200, {
    success: true,
    task_id: snap.taskId,
    status: snap.status,
    output: snap.output,
    error: snap.error,
    metadata: {
      loop_id: snap.loopId,
      child_name: snap.childName,
      workspace: snap.workspace,
      capabilities: snap.capabilities.join(','),
      allowed_tools: snap.allowedTools.join(','),
      num_turns: snap.numTurns != null ? String(snap.numTurns) : '',
      exit_code: snap.exitCode != null ? String(snap.exitCode) : '',
    },
  });
}

function handleLoopAbort(res: http.ServerResponse, loopId: string, caller: string | null): void {
  if (!loopDispatchAuthorized(caller)) {
    jsonResponse(res, 403, { success: false, error: 'channel-bound identity required to abort a loop' });
    return;
  }
  if (!fleet) {
    jsonResponse(res, 503, { success: false, error: 'fleet not initialized' });
    return;
  }
  const ok = fleet.loops.abort(loopId);
  jsonResponse(res, ok ? 200 : 404, { success: ok, error: ok ? undefined : 'loop not found or not running' });
}

/**
 * Route extension for the fleet loop dispatch surface (marshald → vibe).
 * Returns true if it handled the request.
 */
async function handleFleetRoutes({ req, res, pathname, method, caller }: RouteHandlerCtx): Promise<boolean> {
  if (pathname === '/marshal/task' && method === 'POST') {
    await handleLoopLaunch(req, res, caller);
    return true;
  }
  const statusMatch = /^\/marshal\/task\/([^/]+)$/.exec(pathname);
  if (statusMatch && method === 'GET') {
    handleLoopStatus(res, decodeURIComponent(statusMatch[1]), caller);
    return true;
  }
  const abortMatch = /^\/marshal\/task\/([^/]+)\/abort$/.exec(pathname);
  if (abortMatch && method === 'POST') {
    handleLoopAbort(res, decodeURIComponent(abortMatch[1]), caller);
    return true;
  }
  return false;
}

/**
 * Bring vibe into the fleet and register its HTTP/TLS surface on the api-server
 * seams. MUST be called BEFORE startApiServer() so the HTTPS server can be
 * created with mutual TLS from the enrolled identity. Returns the FleetManager
 * (for shutdown) or null when fleet is not configured (no VIBE_DW_URL).
 */
export async function startFleet(): Promise<FleetManager | null> {
  const fm = fleetFromEnv();
  if (!fm) return null;
  fleet = fm;
  try {
    await fm.bootstrap();
  } catch (err) {
    log.error('[fleet-api] Fleet bootstrap failed:', err);
  }
  // Serve the HTTP API's mTLS from the SVID, and hot-rotate it on renewal.
  setTlsMaterialProvider(() => {
    if (!fleet?.enrolled) return null;
    const s = fleet.getSVID();
    return s ? { cert: s.certPEM, key: s.keyPEM, ca: s.caPEM } : null;
  });
  fm.onRenew(() => refreshTlsContext());
  registerRouteExtension(handleFleetRoutes);
  log.info('[fleet-api] Fleet wired' + (fm.enrolled ? ` as ${fm.identityName()}` : ' (not enrolled)'));
  return fm;
}
