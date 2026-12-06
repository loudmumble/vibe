/**
 * fleet-manager.ts — vibe's fleet identity + lifecycle owner.
 *
 * Brings vibe into the fleet as a darkwarden-enrolled, channel-bound agent:
 *   - enroll (first boot) or load a persisted SVID, then auto-renew it
 *   - register with marshald under the protocol "vibe-loop" (channel-bound: marshald
 *     binds the name to the peer certificate, never the self-asserted body)
 *   - run the in-app reaper: poll darkwarden's denylist and terminate any loop
 *     (or all loops, if vibe itself is revoked) whose identity was revoked
 *
 * dw-supervisor remains the host-level backstop governing the vibe process itself;
 * this manager governs the loop children inside it.
 */

import * as https from 'https';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import * as dw from './darkwarden-client';
import { LoopManager } from './loop-manager';
import type { FleetConfig } from './types';

export class FleetManager {
  private svid: dw.SVID | null = null;
  private stopRenew: (() => void) | null = null;
  private denylistTimer: NodeJS.Timeout | null = null;
  private readonly _loops: LoopManager;
  private _enrolled = false;
  private readonly renewListeners = new Set<(s: dw.SVID) => void>();

  constructor(private readonly cfg: FleetConfig) {
    this._loops = new LoopManager(cfg, () => this.svid);
  }

  get loops(): LoopManager {
    return this._loops;
  }

  get enrolled(): boolean {
    return this._enrolled;
  }

  /** The current SVID (rotates on renewal); null until enrolled. */
  getSVID(): dw.SVID | null {
    return this.svid;
  }

  identityName(): string | null {
    return this.svid?.name ?? null;
  }

  /** Subscribe to SVID rotation (e.g. so the TLS server can refresh its context). */
  onRenew(cb: (s: dw.SVID) => void): void {
    this.renewListeners.add(cb);
  }

  /**
   * Bootstrap identity. Returns true when vibe holds a fleet SVID (mTLS-ready);
   * false leaves vibe in plain-HTTP dev mode (safe fallback, no fleet features).
   */
  async bootstrap(): Promise<boolean> {
    let svid = dw.loadSVID(this.cfg.svidDir);
    if (!svid && this.cfg.joinToken && this.cfg.trustCA) {
      try {
        log.info('[fleet] no SVID found — enrolling with darkwarden');
        svid = await dw.enroll(this.cfg.darkwardenURL, this.cfg.joinToken, this.cfg.trustCA);
        dw.saveSVID(this.cfg.svidDir, svid);
        log.info(`[fleet] enrolled as ${svid.name} caps=[${svid.capabilities.join(',')}]`);
      } catch (e: unknown) {
        log.error('[fleet] enrollment failed:', e instanceof Error ? e.message : String(e));
        return false;
      }
    }
    if (!svid) {
      log.warn('[fleet] no SVID and no join token — fleet features disabled (plain-HTTP dev mode)');
      return false;
    }

    this.svid = svid;
    this._enrolled = true;

    // Auto-renew keeps both the SVID and its capability token fresh.
    this.stopRenew = dw.autoRenew(this.cfg.darkwardenURL, this.cfg.svidDir, svid, (fresh) => {
      this.svid = fresh;
      for (const cb of this.renewListeners) {
        try {
          cb(fresh);
        } catch (e: unknown) {
          log.debug('[fleet] renew listener error:', e instanceof Error ? e.message : String(e));
        }
      }
    });

    this.startDenylistPoller();
    void this.registerWithMarshald();
    return true;
  }

  /** Periodically poll darkwarden's denylist and reap revoked loops (kill path). */
  private startDenylistPoller(): void {
    const poll = async () => {
      const cur = this.svid;
      if (!cur) return;
      try {
        const denied = new Set(await dw.denylist(this.cfg.darkwardenURL, cur));
        if (denied.has(cur.name)) {
          log.error(`[fleet] this identity (${cur.name}) is REVOKED — reaping all loops`);
        }
        this._loops.reap(denied);
      } catch (e: unknown) {
        log.debug('[fleet] denylist poll failed:', e instanceof Error ? e.message : String(e));
      }
    };
    this.denylistTimer = setInterval(() => void poll(), this.cfg.denylistPollMs);
    void poll();
  }

  /**
   * Register with marshald as a "vibe-loop" agent so workflow steps route to vibe's
   * async loop adapter. Channel-bound: marshald derives the authoritative name from
   * our client certificate and rejects a mismatched self-asserted name.
   */
  private async registerWithMarshald(): Promise<void> {
    const cur = this.svid;
    if (!this.cfg.marshaldURL || !cur) return;
    let target: URL;
    try {
      target = new URL(this.cfg.marshaldURL + '/agents');
    } catch {
      return;
    }
    const body = JSON.stringify({
      name: cur.name,
      description: 'Vibe — claude-code loop executor',
      endpoint: this.cfg.apiEndpoint,
      protocols: ['vibe-loop'],
      skills: ['claude-code-loop'],
      owner: 'system',
    });
    await new Promise<void>((resolve) => {
      const req = https.request(
        {
          method: 'POST',
          hostname: target.hostname,
          port: target.port,
          path: target.pathname,
          minVersion: 'TLSv1.3',
          cert: cur.certPEM,
          key: cur.keyPEM,
          ca: [cur.caPEM],
          headers: { 'Content-Type': 'application/json' },
          timeout: 10_000,
        },
        (res) => {
          if ((res.statusCode ?? 0) >= 300) {
            log.warn(`[fleet] marshald registration returned HTTP ${res.statusCode}`);
          } else {
            log.info(`[fleet] registered with marshald as ${cur.name} (protocol vibe-loop)`);
          }
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', (e) => {
        log.warn('[fleet] marshald registration failed:', e.message);
        resolve();
      });
      req.on('timeout', () => {
        req.destroy();
        resolve();
      });
      req.write(body);
      req.end();
    });
  }

  shutdown(): void {
    if (this.stopRenew) this.stopRenew();
    if (this.denylistTimer) clearInterval(this.denylistTimer);
    this._loops.abortAll();
  }
}

/**
 * Build a FleetManager from environment, or null when no darkwarden URL is set
 * (plain-HTTP dev mode — the safe fleet-mtls fallback). Env:
 *   VIBE_DW_URL          darkwarden authority base URL          (required)
 *   VIBE_DW_JOIN_TOKEN   single-use enrollment token (first boot only)
 *   VIBE_DW_TRUST_CA     path to darkwarden's server CA (PEM)
 *   VIBE_FLEET_NAME      identity name to enroll/register as    (default "vibe")
 *   VIBE_FLEET_ENDPOINT  this agent's https URL advertised to marshald
 *   VIBE_MARSHALD_URL       marshald base URL (self-register + ingest)
 *   VIBE_DENYLIST_POLL_MS  reaper poll interval (default 5000)
 */
export function fleetFromEnv(): FleetManager | null {
  const darkwardenURL = process.env.VIBE_DW_URL;
  if (!darkwardenURL) return null;

  const agentName = process.env.VIBE_FLEET_NAME || 'vibe';
  const apiPort = process.env.VIBE_API_PORT || '3101';
  const apiEndpoint = process.env.VIBE_FLEET_ENDPOINT || `https://${os.hostname()}:${apiPort}`;
  const svidDir = path.join(os.homedir(), '.vibe', 'fleet');

  let trustCA: string | undefined;
  const trustCAPath = process.env.VIBE_DW_TRUST_CA;
  if (trustCAPath) {
    try {
      trustCA = fs.readFileSync(trustCAPath, 'utf8');
    } catch (e: unknown) {
      log.error('[fleet] failed to read VIBE_DW_TRUST_CA:', e instanceof Error ? e.message : String(e));
    }
  }

  const cfg: FleetConfig = {
    darkwardenURL,
    joinToken: process.env.VIBE_DW_JOIN_TOKEN || undefined,
    trustCA,
    svidDir,
    marshaldURL: process.env.VIBE_MARSHALD_URL || undefined,
    agentName,
    apiEndpoint,
    denylistPollMs: parseInt(process.env.VIBE_DENYLIST_POLL_MS || '5000', 10),
  };
  return new FleetManager(cfg);
}
