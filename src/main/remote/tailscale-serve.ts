/**
 * tailscale-serve.ts — Zero-friction automated Tailscale HTTPS discovery & Serve setup.
 *
 * Mirrors t3code's automatic Tailscale Serve integration:
 *   - Detects `tailscale status --json` without shell execution (execFile only).
 *   - Discovers MagicDNS HTTPS URL (`https://<host>.<tailnet>.ts.net`) & Tailscale IP.
 *   - Automatically configures `tailscale serve --bg http://127.0.0.1:<port>` when the user
 *     enables Remote Access so they get trusted HTTPS without manual CLI steps.
 *   - Tracks whether Vibe itself enabled Tailscale Serve so disabling Remote Access cleans up
 *     only what Vibe started.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface TailscaleStatusInfo {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  httpsUrl: string | null;
  tailscaleIp: string | null;
  serveActive: boolean;
  /** Optional hint (e.g. tailnet admin Serve enable URL if Tailscale requires 1-click consent). */
  setupHint?: string;
}

export type ExecTailscaleFn = (
  args: string[],
  timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecTailscale: ExecTailscaleFn = async (args, timeoutMs = 5_000) => {
  const { stdout, stderr } = await execFileAsync('tailscale', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout: stdout ?? '', stderr: stderr ?? '' };
};

/** Parse `tailscale status --json` output cleanly without assuming optional fields. */
export function parseTailscaleStatusJson(raw: string): {
  running: boolean;
  dnsName: string | null;
  httpsUrl: string | null;
  tailscaleIp: string | null;
} {
  try {
    const data = JSON.parse(raw) as {
      BackendState?: string;
      Self?: { DNSName?: string; TailscaleIPs?: string[] };
    };
    const running = data?.BackendState === 'Running';
    const rawDns = typeof data?.Self?.DNSName === 'string' ? data.Self.DNSName.trim().replace(/\.+$/, '') : '';
    const dnsName = rawDns.length > 0 ? rawDns : null;
    const httpsUrl = dnsName ? `https://${dnsName}` : null;
    const ips = Array.isArray(data?.Self?.TailscaleIPs) ? data.Self!.TailscaleIPs : [];
    const tailscaleIp = ips.find((ip) => typeof ip === 'string' && /^100\./.test(ip)) ?? null;
    return { running, dnsName, httpsUrl, tailscaleIp };
  } catch {
    return { running: false, dnsName: null, httpsUrl: null, tailscaleIp: null };
  }
}

/** Check if `tailscale serve status --json` already proxies to `127.0.0.1:<port>` or `localhost:<port>`. */
export function isPortServedInTailscaleJson(raw: string, port: number): boolean {
  if (!raw || !Number.isInteger(port) || port <= 0) return false;
  return (
    raw.includes(`127.0.0.1:${port}`) ||
    raw.includes(`localhost:${port}`)
  );
}

let serveStartedByVibePort: number | null = null;

export async function detectTailscaleStatus(
  apiPort: number,
  execFn: ExecTailscaleFn = defaultExecTailscale,
): Promise<TailscaleStatusInfo> {
  try {
    const { stdout } = await execFn(['status', '--json'], 4_000);
    const parsed = parseTailscaleStatusJson(stdout);
    if (!parsed.running) {
      return {
        installed: true,
        running: false,
        dnsName: parsed.dnsName,
        httpsUrl: parsed.httpsUrl,
        tailscaleIp: parsed.tailscaleIp,
        serveActive: false,
      };
    }

    let serveActive = false;
    try {
      const serveOut = await execFn(['serve', 'status', '--json'], 3_000);
      serveActive = isPortServedInTailscaleJson(serveOut.stdout, apiPort);
    } catch {
      serveActive = false;
    }

    return {
      installed: true,
      running: true,
      dnsName: parsed.dnsName,
      httpsUrl: parsed.httpsUrl,
      tailscaleIp: parsed.tailscaleIp,
      serveActive,
    };
  } catch {
    return {
      installed: false,
      running: false,
      dnsName: null,
      httpsUrl: null,
      tailscaleIp: null,
      serveActive: false,
    };
  }
}

/**
 * Automatically configure `tailscale serve --bg http://127.0.0.1:<apiPort>` when Tailscale
 * is running so the user gets a verified HTTPS MagicDNS URL with zero manual steps.
 */
export async function ensureTailscaleServe(
  apiPort: number,
  execFn: ExecTailscaleFn = defaultExecTailscale,
): Promise<TailscaleStatusInfo> {
  const status = await detectTailscaleStatus(apiPort, execFn);
  if (!status.installed || !status.running || !status.httpsUrl) {
    return status;
  }
  if (status.serveActive) {
    return status;
  }

  try {
    await execFn(['serve', '--bg', `http://127.0.0.1:${apiPort}`], 8_000);
    serveStartedByVibePort = apiPort;
    return { ...status, serveActive: true };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const urlMatch = rawMsg.match(/https:\/\/login\.tailscale\.com\/\S+/);
    return {
      ...status,
      serveActive: false,
      setupHint: urlMatch
        ? `Enable Tailscale Serve once in your tailnet admin console: ${urlMatch[0]}`
        : 'Tailscale Serve could not auto-start (falling back to direct Tailscale/LAN IP).',
    };
  }
}

/** Turn off Tailscale Serve if Vibe enabled it. */
export async function disableTailscaleServe(
  apiPort?: number,
  execFn: ExecTailscaleFn = defaultExecTailscale,
): Promise<void> {
  const targetPort = apiPort ?? serveStartedByVibePort;
  if (!targetPort || serveStartedByVibePort !== targetPort) return;
  try {
    await execFn(['serve', `--https=443`, 'off'], 5_000);
  } catch {
    try {
      await execFn(['serve', 'reset'], 5_000);
    } catch {
      // Non-fatal cleanup
    }
  } finally {
    serveStartedByVibePort = null;
  }
}
