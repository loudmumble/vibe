/**
 * api-server-security.test.ts — Positive AND Negative/Security tests for
 * Vibe's LAN / Mobile API server (auth, DNS rebinding & Origin guards,
 * blocked desktop-only RPC channels, file-path traversal/sensitive-path blocks,
 * /api/rpc, /api/send, and /api/events SSE).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';

// Mock electron + electron-log + node-pty before importing api-server & ipc-bridge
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
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('node-pty', () => ({
  spawn: vi.fn(),
}));

import { ipcMain } from 'electron';
import { installIpcCapture, emitToClients } from './ipc-bridge';
import {
  startApiServer,
  stopApiServer,
  tokenlessRejection,
  isBlockedRpcChannel,
  validateRpcFilePath,
} from './api-server';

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

describe('API Server Static Security Validators (positive & negative)', () => {
  it('POSITIVE: tokenlessRejection accepts loopback, IP literals, and machine hostname without foreign origin', () => {
    expect(tokenlessRejection({ host: '127.0.0.1:3101' })).toBeNull();
    expect(tokenlessRejection({ host: 'localhost:3101', origin: 'http://localhost:5173' })).toBeNull();
    expect(tokenlessRejection({ host: '192.168.1.25:3101' })).toBeNull();
  });

  it('NEGATIVE: tokenlessRejection blocks DNS-rebinding Host headers and foreign/null Origins', () => {
    expect(tokenlessRejection({ host: 'evil.attacker.example:3101' })).toMatch(/not this machine/i);
    expect(tokenlessRejection({ host: '127.0.0.1:3101', origin: 'https://evil.attacker.example' })).toMatch(/not allowed/i);
    expect(tokenlessRejection({ host: '127.0.0.1:3101', origin: 'null' })).toMatch(/not allowed/i);
    expect(tokenlessRejection({ host: '127.0.0.1:3101', origin: 'file:///tmp/evil.html' })).toMatch(/not allowed/i);
  });

  it('NEGATIVE: isBlockedRpcChannel restricts credential/publish/library channels to desktop', () => {
    for (const blocked of [
      'ai:get-provider-key',
      'config:export',
      'config:import',
      'publish:create-repo',
      'git:publish-push',
      'library:list',
      'remote:get-state',
      'audit:set-hardened-mode',
      'audit:set-config',
    ]) {
      expect(isBlockedRpcChannel(blocked)).toBe(true);
    }
    expect(isBlockedRpcChannel('orchestrator:state')).toBe(false);
    expect(isBlockedRpcChannel('file:read')).toBe(false);
  });

  it('POSITIVE & NEGATIVE: validateRpcFilePath permits ordinary files under $HOME and blocks sensitive/outside/symlink targets', () => {
    const home = os.homedir();
    const safeFile = path.join(home, 'vibe-safe-project', 'main.ts');
    expect(validateRpcFilePath(safeFile)).toBeNull();

    // Outside home
    expect(validateRpcFilePath('/etc/passwd')).toMatch(/home directory|sensitive/i);
    expect(validateRpcFilePath('/tmp/outside.txt')).toMatch(/home directory/i);

    // Hard-blocked sensitive subpaths inside $HOME
    for (const sensitive of [
      path.join(home, '.ssh', 'id_rsa'),
      path.join(home, '.aws', 'credentials'),
      path.join(home, '.gnupg', 'secring.gpg'),
      path.join(home, '.vibe', 'settings.json'),
      path.join(home, '.vibe_config.json'),
      '~/.ssh/authorized_keys',
    ]) {
      expect(validateRpcFilePath(sensitive)).toMatch(/blocked|sensitive/i);
    }

    // Symlink inside $HOME pointing outside to /etc/passwd MUST be blocked
    const linkDir = fs.mkdtempSync(path.join(home, '.vibe-test-link-'));
    try {
      const evilLink = path.join(linkDir, 'escape.txt');
      fs.symlinkSync('/etc/passwd', evilLink);
      expect(validateRpcFilePath(evilLink)).toMatch(/home directory|sensitive|blocked/i);
    } finally {
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  });
});

describe('Live API Server HTTP / RPC / Send / SSE Security (positive & negative)', () => {
  const TEST_TOKEN = 'test-mobile-secret-token-9f8e7d6c';
  let apiPort: number;
  let wsPort: number;
  let baseUrl: string;
  const receivedApprovals: unknown[][] = [];

  beforeAll(async () => {
    installIpcCapture();

    ipcMain.handle('test:echo', async (_e, value: string) => ({ echoed: value }));
    ipcMain.handle('ai:get-provider-key', async () => ({ key: 'TOP_SECRET_KEY' }));
    ipcMain.handle('file:read', async (_e, filePath: string) => ({ success: true, filePath }));
    ipcMain.handle('file:rename', async (_e, oldP: string, newP: string) => ({ success: true, oldP, newP }));
    ipcMain.handle('file:delete', async (_e, target: string) => ({ success: true, target }));
    ipcMain.on('orchestrator:approval_response', (_e, ...args: unknown[]) => {
      receivedApprovals.push(args);
    });

    apiPort = await getFreePort();
    wsPort = await getFreePort();
    baseUrl = `http://127.0.0.1:${apiPort}`;

    startApiServer({
      host: '127.0.0.1',
      apiPort,
      wsPort,
      token: TEST_TOKEN,
    });
    // Wait briefly for server listen bind
    await new Promise((r) => setTimeout(r, 80));
  });

  afterAll(async () => {
    await stopApiServer();
  });

  const authHeaders = {
    Authorization: `Bearer ${TEST_TOKEN}`,
    'Content-Type': 'application/json',
  };

  it('POSITIVE: HEAD /api/health works unauthenticated, and authenticated GET /api/channels excludes blocked channels', async () => {
    const head = await fetch(`${baseUrl}/api/health`, { method: 'HEAD' });
    expect(head.status).toBe(200);

    const chRes = await fetch(`${baseUrl}/api/channels`, { headers: { Authorization: `Bearer ${TEST_TOKEN}` } });
    expect(chRes.status).toBe(200);
    const data = await chRes.json() as { success: boolean; channels: string[] };
    expect(data.success).toBe(true);
    expect(data.channels).toContain('test:echo');
    expect(data.channels).not.toContain('ai:get-provider-key');
  });

  it('NEGATIVE: rejects missing or invalid Bearer tokens across /api/channels, /api/rpc, /api/send, and /api/events', async () => {
    const endpoints: Array<[string, RequestInit]> = [
      ['/api/channels', { method: 'GET' }],
      ['/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'test:echo', args: ['hi'] }) }],
      ['/api/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'orchestrator:approval_response', args: ['id', 'allow'] }) }],
      ['/api/events', { method: 'GET' }],
    ];
    for (const [url, init] of endpoints) {
      const noAuth = await fetch(`${baseUrl}${url}`, init);
      expect(noAuth.status).toBe(401);

      const wrongAuth = await fetch(`${baseUrl}${url}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: 'Bearer wrong-token' },
      });
      expect(wrongAuth.status).toBe(401);
    }
  });

  it('POSITIVE: /api/rpc invokes allowed handlers and /api/send delivers approval responses', async () => {
    const rpc = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'test:echo', args: ['hello-mobile'] }),
    });
    expect(rpc.status).toBe(200);
    expect(await rpc.json()).toEqual({ success: true, result: { echoed: 'hello-mobile' } });

    const sendRes = await fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'orchestrator:approval_response', args: ['req-42', 'allow_once'] }),
    });
    expect(sendRes.status).toBe(200);
    expect(receivedApprovals).toContainEqual(['req-42', 'allow_once']);
  });

  it('NEGATIVE: /api/rpc blocks restricted channels, sensitive file paths (incl. file:rename dst and file:delete), unknown channels, and missing channel', async () => {
    const blocked = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'ai:get-provider-key', args: [] }),
    });
    expect(blocked.status).toBe(403);

    const sensitiveRead = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'file:read', args: [path.join(os.homedir(), '.ssh', 'id_rsa')] }),
    });
    expect(sensitiveRead.status).toBe(403);

    const sensitiveRenameDst = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        channel: 'file:rename',
        args: [path.join(os.homedir(), 'safe.txt'), path.join(os.homedir(), '.ssh', 'authorized_keys')],
      }),
    });
    expect(sensitiveRenameDst.status).toBe(403);

    const sensitiveDelete = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'file:delete', args: [path.join(os.homedir(), '.vibe', 'settings.json')] }),
    });
    expect(sensitiveDelete.status).toBe(403);

    const missingChannel = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ args: [] }),
    });
    expect(missingChannel.status).toBe(400);

    const unknownChannel = await fetch(`${baseUrl}/api/rpc`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ channel: 'does:not:exist', args: [] }),
    });
    expect(unknownChannel.status).toBe(404);
  });

  it('POSITIVE: /api/events SSE delivers pushed events emitted via emitToClients', async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial connected event
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain('"connected"');

    // Emit a mock approval request push event and confirm SSE delivery
    emitToClients('orchestrator:approval_request', [{ id: 'ap-1', tool: 'bash' }]);
    const second = await reader.read();
    const text = decoder.decode(second.value);
    expect(text).toContain('orchestrator:approval_request');
    expect(text).toContain('ap-1');

    controller.abort();
  });
});
