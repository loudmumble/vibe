/**
 * remote-api.test.ts — End-to-end positive & negative tests for t3code-style
 * Remote Access transport over HTTP + multiplexed /ws/rpc WebSocket.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import WebSocket from 'ws';

const invokeHandlers = new Map<string, (...args: unknown[]) => unknown>();
const sendListeners = new Map<string, Set<(...args: unknown[]) => void>>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (...args: unknown[]) => unknown) => {
      invokeHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      invokeHandlers.delete(ch);
    },
    on: (ch: string, fn: (...args: unknown[]) => void) => {
      let set = sendListeners.get(ch);
      if (!set) {
        set = new Set();
        sendListeners.set(ch, set);
      }
      set.add(fn);
    },
    removeListener: (ch: string, fn: (...args: unknown[]) => void) => {
      sendListeners.get(ch)?.delete(fn);
    },
    off: (ch: string, fn: (...args: unknown[]) => void) => {
      sendListeners.get(ch)?.delete(fn);
    },
    listenerCount: (ch: string) => sendListeners.get(ch)?.size ?? 0,
  },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

import { ipcMain } from 'electron';
import { installIpcCapture, emitToClients } from '../ipc-bridge';
import {
  startApiServer,
  stopApiServer,
  setRemoteAuthManager,
  disconnectRemoteSession,
} from '../api-server';
import { RemoteAuthManager, remoteAuthManager } from './remote-auth';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('t3code-style Remote Access HTTP + /ws/rpc Transport', () => {
  let tmpDir: string;
  let authMgr: RemoteAuthManager;
  let apiPort: number;
  let wsPort: number;
  let baseUrl: string;
  let wsRpcUrl: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-remote-api-'));
    authMgr = new RemoteAuthManager(tmpDir);
    setRemoteAuthManager(authMgr);

    installIpcCapture();
    ipcMain.handle('orchestrator:state', async () => ({ running: false, activeSession: 'sess-1' }));
    ipcMain.handle('file:write', async (_e, filePath: string) => ({ written: filePath }));
    ipcMain.handle('remote:get-state', async () => ({ secret: 'desktop-only' }));

    apiPort = await getFreePort();
    wsPort = await getFreePort();
    baseUrl = `http://127.0.0.1:${apiPort}`;
    wsRpcUrl = `ws://127.0.0.1:${apiPort}/ws/rpc`;

    startApiServer({ host: '127.0.0.1', apiPort, wsPort, token: 'legacy-static-token' });
    await new Promise((r) => setTimeout(r, 80));
  });

  afterAll(async () => {
    await stopApiServer();
    setRemoteAuthManager(remoteAuthManager);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE & NEGATIVE: POST /api/remote/pair redeems one-time code, rejects replay, and returns scoped session token', async () => {
    const pairing = authMgr.createPairingLink({
      scope: 'read_only',
      baseUrl,
    });

    // First redemption succeeds
    const pairResp = await fetch(`${baseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'iPad Pro', clientType: 'mobile' }),
    });
    expect(pairResp.status).toBe(200);
    const pairData = await pairResp.json() as {
      success: boolean;
      environmentId: string;
      machineName: string;
      token: string;
      session: { id: string; scope: string; deviceName: string };
    };
    expect(pairData.success).toBe(true);
    expect(pairData.token.startsWith('vibe_sess_')).toBe(true);
    expect(pairData.session.scope).toBe('read_only');
    expect(pairData.session.deviceName).toBe('iPad Pro');

    // Replay of same one-time code MUST fail with 401
    const replay = await fetch(`${baseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'Attacker' }),
    });
    expect(replay.status).toBe(401);

    // Authenticated GET /api/remote/info succeeds with scoped session token
    const infoResp = await fetch(`${baseUrl}/api/remote/info`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    expect(infoResp.status).toBe(200);
    const info = await infoResp.json() as { success: boolean; scope: string; capabilities: string[] };
    expect(info.success).toBe(true);
    expect(info.scope).toBe('read_only');
    expect(info.capabilities).toContain('ws-rpc');

    // read_only session CAN invoke read-only orchestrator:state
    const readRpc = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'orchestrator:state', args: [] }),
    });
    expect(readRpc.status).toBe(200);
    expect(await readRpc.json()).toEqual({ success: true, result: { running: false, activeSession: 'sess-1' } });

    // read_only session is DENIED mutation RPC (file:write) and desktop-only remote:* channels
    const writeRpc = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'file:write', args: [path.join(os.homedir(), 'ok.txt')] }),
    });
    expect(writeRpc.status).toBe(403);

    const remoteAdminRpc = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pairData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'remote:get-state', args: [] }),
    });
    expect(remoteAdminRpc.status).toBe(403);
  });

  it('POSITIVE & NEGATIVE: /ws/rpc authenticates via first frame, replays missed push events, executes multiplexed RPC, and disconnects on revoke', async () => {
    const pairing = authMgr.createPairingLink({ scope: 'standard', baseUrl });
    const pairResp = await fetch(`${baseUrl}/api/remote/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing.code, deviceName: 'MacBook Air', clientType: 'desktop' }),
    });
    const pairData = await pairResp.json() as { token: string; session: { id: string } };

    // Emit an event BEFORE the client connects so we can verify reconnect replay via lastSeq: 0
    emitToClients('orchestrator:stream', { kind: 'delta', text: 'replayed-hello' });

    const frames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsRpcUrl);

    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: pairData.token, lastSeq: 0 }));
      });
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
        frames.push(parsed);
        if (parsed.type === 'auth_ok') {
          // Immediately issue a multiplexed RPC over the same socket
          ws.send(JSON.stringify({ type: 'rpc', id: 'req-1', channel: 'orchestrator:state', args: [] }));
        }
        if (parsed.type === 'rpc_result' && parsed.id === 'req-1') {
          resolve();
        }
      });
    });

    const authOk = frames.find((f) => f.type === 'auth_ok');
    expect(authOk).toBeTruthy();
    expect(authOk?.scope).toBe('standard');

    const replayed = frames.find((f) => f.type === 'event' && f.channel === 'orchestrator:stream');
    expect(replayed).toBeTruthy();

    const rpcRes = frames.find((f) => f.type === 'rpc_result' && f.id === 'req-1');
    expect(rpcRes).toMatchObject({ ok: true, result: { running: false, activeSession: 'sess-1' } });

    // Revoking the session immediately closes the live /ws/rpc socket AND rejects subsequent HTTP calls
    const closedPromise = new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
    });
    expect(authMgr.revokeSession(pairData.session.id)).toBe(true);
    disconnectRemoteSession(pairData.session.id);
    const closeCode = await closedPromise;
    expect(closeCode).toBe(4401);

    const postRevoke = await fetch(`${baseUrl}/api/remote/info`, {
      headers: { Authorization: `Bearer ${pairData.token}` },
    });
    expect(postRevoke.status).toBe(401);
  });

  it('NEGATIVE: /ws/rpc rejects invalid bearer tokens with auth_error and close code 4401', async () => {
    const ws = new WebSocket(wsRpcUrl);
    const result = await new Promise<{ frames: Array<Record<string, unknown>>; closeCode: number }>((resolve) => {
      const received: Array<Record<string, unknown>> = [];
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: 'vibe_sess_invalid_token' }));
      });
      ws.on('message', (data) => {
        received.push(JSON.parse(data.toString()) as Record<string, unknown>);
      });
      ws.on('close', (code) => resolve({ frames: received, closeCode: code }));
    });
    expect(result.closeCode).toBe(4401);
    expect(result.frames.some((f) => f.type === 'auth_error')).toBe(true);
  });
});
