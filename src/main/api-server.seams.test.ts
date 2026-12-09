/**
 * api-server.seams.test — verifies the generic optional-module seams that the
 * fleet adapter (and any future internal module) plugs into:
 *   - registerRouteExtension(): extra routes are dispatched over real HTTP
 *   - built-in routes still work alongside extensions
 *   - refreshTlsContext(): safe no-op on plain HTTP
 *
 * This is the automated half of verifying the fleet extraction — it exercises
 * the exact mechanism the fleet adapter uses, without needing live infrastructure.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('node-pty', () => ({
  spawn: () => { throw new Error('node-pty mocked in HTTP seam tests'); },
}));

// Ports must be set before importing api-server (read into module consts at load).
const API_PORT = 39187;
process.env.VIBE_API_PORT = String(API_PORT);
process.env.VIBE_WS_PORT = '39188';
process.env.VIBE_API_HOST = '127.0.0.1';
process.env.VIBE_API_TOKEN = '';

type ApiServer = typeof import('./api-server');
let api: ApiServer;
let token = '';
const base = `http://127.0.0.1:${API_PORT}`;

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

beforeAll(async () => {
  api = await import('./api-server');
  // Register a route extension exactly the way fleet-api does.
  api.registerRouteExtension(({ pathname, method, res }) => {
    if (pathname === '/test/ping' && method === 'GET') {
      api.jsonResponse(res, 200, { pong: true });
      return true;
    }
    return false;
  });
  api.startApiServer();
  token = api.getApiToken();
  // Give the listener a moment to bind.
  await new Promise((r) => setTimeout(r, 200));
});

afterAll(async () => {
  await api.stopApiServer();
});

describe('api-server optional-module seams', () => {
  it('dispatches a registered route extension', async () => {
    const res = await fetch(`${base}/test/ping`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pong: true });
  });

  it('still serves built-in routes alongside extensions', async () => {
    const res = await fetch(`${base}/api/health`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = await res.json() as { status?: string };
    expect(body.status).toBe('ok');
  });

  it('returns 404 for unmatched routes (extension declined)', async () => {
    const res = await fetch(`${base}/test/nope`, { headers: authHeaders() });
    expect(res.status).toBe(404);
  });

  it('refreshTlsContext() is a safe no-op on plain HTTP', () => {
    expect(() => api.refreshTlsContext()).not.toThrow();
  });

  it('setTlsMaterialProvider accepts and clears a provider', () => {
    expect(() => api.setTlsMaterialProvider(() => null)).not.toThrow();
    expect(() => api.setTlsMaterialProvider(null)).not.toThrow();
  });
});

describe('api-server security hardening', () => {
  it('auto-generates a bearer token when started without one and requires it on HTTP endpoints', async () => {
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // HEAD /api/health is allowed unauthenticated
    const headRes = await fetch(`${base}/api/health`, { method: 'HEAD' });
    expect(headRes.status).toBe(200);

    // GET /api/health and other endpoints require a valid bearer token
    const unauthHealth = await fetch(`${base}/api/health`);
    expect(unauthHealth.status).toBe(401);

    const unauthExt = await fetch(`${base}/test/ping`);
    expect(unauthExt.status).toBe(401);

    const badTokenRes = await fetch(`${base}/api/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(badTokenRes.status).toBe(401);
  });

  it('blocks desktop-only sensitive channels including git:publish-* on POST /api/rpc (D-06)', async () => {
    const blockedChannels = [
      'library:list',
      'library:fetch',
      'publish:run',
      'git:publish-run',
      'git:publish-load-config',
      'git:publish-preview',
      'ai:get-provider-key',
      'config:export',
      'config:import',
    ];
    for (const channel of blockedChannels) {
      const res = await fetch(`${base}/api/rpc`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ channel, args: [] }),
      });
      expect(res.status).toBe(403);
      const body = await res.json() as { success?: boolean; error?: string };
      expect(body.success).toBe(false);
    }
  });

  it('blocks sensitive and out-of-home paths on file:* RPC channels (D-06)', async () => {
    const os = await import('os');
    const path = await import('path');
    const home = os.homedir();
    const blockedPaths = [
      path.join(home, '.ssh', 'id_rsa'),
      path.join(home, '.vibe_config.json'),
      path.join(home, '.vibe', 'provider_settings.json'),
      path.join(home, '.gnupg', 'secring.gpg'),
      path.join(home, '.aws', 'credentials'),
      '/etc/passwd',
    ];
    for (const target of blockedPaths) {
      for (const channel of ['file:read', 'file:write', 'file:stat', 'file:list-dir']) {
        const res = await fetch(`${base}/api/rpc`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ channel, args: [target] }),
        });
        expect(res.status).toBe(403);
      }
    }
  });

  it('dispatches ipcMain.on approval responses over /api/send and /api/rpc (D-37)', async () => {
    const bridge = await import('./ipc-bridge');
    const { ipcMain } = await import('electron');
    bridge.__resetIpcBridgeForTests();
    bridge.installIpcCapture();

    const received: unknown[] = [];
    ipcMain.on('orchestrator:approval_response', (_e: unknown, payload: unknown) => {
      received.push(payload);
    });

    const resSend = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        channel: 'orchestrator:approval_response',
        args: [{ approvalId: 'abc123', approved: true }],
      }),
    });
    expect(resSend.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ approvalId: 'abc123', approved: true });

    const resRpc = await fetch(`${base}/api/rpc`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        channel: 'orchestrator:approval_response',
        args: [{ approvalId: 'def456', approved: false }],
      }),
    });
    expect(resRpc.status).toBe(200);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ approvalId: 'def456', approved: false });
  });

  it('restarts cleanly on the same port without EADDRINUSE and tracks running status (D-37)', async () => {
    expect(api.apiServerStatus().running).toBe(true);
    await api.restartApiServer({ host: '127.0.0.1', apiPort: API_PORT, wsPort: 39188, token });
    expect(api.apiServerStatus().running).toBe(true);
    // Allow undici to notice closed keep-alive sockets from the previous listener, and force a fresh socket
    await new Promise((r) => setTimeout(r, 20));
    const res = await fetch(`${base}/api/health`, {
      headers: authHeaders({ Connection: 'close' }),
    });
    expect(res.status).toBe(200);
  });

  it('preserves custom VIBE_API_HOST bind IP in mobile-server-config (D-37)', async () => {
    const prevHost = process.env.VIBE_API_HOST;
    try {
      process.env.VIBE_API_HOST = '192.168.1.42';
      const mod = await import('./mobile-server-config');
      const loaded = mod.loadMobileServerConfig();
      expect(loaded.exposeLan).toBe(true);
      expect(mod.resolveBindHost(loaded)).toBe('192.168.1.42');
    } finally {
      if (prevHost === undefined) delete process.env.VIBE_API_HOST;
      else process.env.VIBE_API_HOST = prevHost;
    }
  });

  it('enforces strict CORS against VIBE_API_ALLOWED_ORIGINS', async () => {
    const prev = process.env.VIBE_API_ALLOWED_ORIGINS;
    try {
      process.env.VIBE_API_ALLOWED_ORIGINS = 'https://allowed.example';

      const disallowed = await fetch(`${base}/api/health`, {
        headers: authHeaders({ Origin: 'https://evil.example' }),
      });
      expect(disallowed.status).toBe(200);
      expect(disallowed.headers.get('access-control-allow-origin')).toBeNull();

      const allowed = await fetch(`${base}/api/health`, {
        headers: authHeaders({ Origin: 'https://allowed.example' }),
      });
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://allowed.example');
    } finally {
      if (prev === undefined) delete process.env.VIBE_API_ALLOWED_ORIGINS;
      else process.env.VIBE_API_ALLOWED_ORIGINS = prev;
    }
  });
});
