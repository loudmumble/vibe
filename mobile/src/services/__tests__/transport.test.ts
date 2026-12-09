/**
 * Transport contract tests — lock the request/response contract the whole app relies on to
 * reach the desktop bridge (src/main/ipc-bridge.ts + api-server.ts):
 *   - URL construction (apiBase/wsBase/wsUrl/eventsUrl) from the connection store
 *   - auth header precedence (keystore identity token → connection token)
 *   - rpc() envelope ({channel,args}) + HTTP-error mapping
 *   - subscribeEvents() SSE frame parsing into {channel,args}
 *   - health() HEAD mapping
 *
 * No device and no live server: react-native-sse, fetch and the secure-keystore identity are
 * mocked, so this verifies the transport's side of the contract in plain Node.
 */
/* eslint-disable import/first -- jest.mock() must precede the SUT imports (ts-jest does not hoist). */

// ── Mock the SSE client (RN has no native EventSource) ──────────────────────
type SseListener = (e: { type: string; data?: string | null }) => void;
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  options: { headers?: Record<string, string>; pollingInterval?: number };
  listeners: Record<string, SseListener[]> = {};
  closed = false;
  constructor(url: string, options: FakeEventSource['options']) {
    this.url = url;
    this.options = options;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: SseListener): void {
    (this.listeners[type] ||= []).push(fn);
  }
  removeAllEventListeners(): void {
    this.listeners = {};
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data?: string | null): void {
    for (const fn of this.listeners[type] ?? []) fn({ type, data });
  }
}
jest.mock('react-native-sse', () => ({ __esModule: true, default: FakeEventSource }));

// ── Mock the keystore identity so token precedence is deterministic ─────────
const identityMock = { getToken: jest.fn<string | null, []>(), hasMtlsIdentity: jest.fn<boolean, []>() };
jest.mock('../identity', () => ({
  getToken: () => identityMock.getToken(),
  hasMtlsIdentity: () => identityMock.hasMtlsIdentity(),
}));

import {
  apiBase,
  wsBase,
  wsUrl,
  wsDisplayUrl,
  eventsUrl,
  rpc,
  health,
  subscribeEvents,
  usingMtls,
} from '../transport';
import { useConnectionStore } from '../../stores/connectionStore';

const setConn = (over: Partial<ReturnType<typeof useConnectionStore.getState>['connection']>) =>
  useConnectionStore.getState().setConnection({ ...useConnectionStore.getState().connection, ...over });

beforeEach(() => {
  FakeEventSource.instances = [];
  identityMock.getToken.mockReturnValue(null);
  identityMock.hasMtlsIdentity.mockReturnValue(false);
  setConn({ host: '127.0.0.1', apiPort: 3101, wsPort: 3100, useSSL: false, token: undefined });
  (global as unknown as { fetch: jest.Mock }).fetch = jest.fn();
});

describe('URL construction', () => {
  it('builds http/ws bases from the connection store', () => {
    expect(apiBase()).toBe('http://127.0.0.1:3101');
    expect(wsBase()).toBe('ws://127.0.0.1:3100');
    expect(wsUrl('/pty')).toBe('ws://127.0.0.1:3100/pty');
    expect(wsUrl('pty')).toBe('ws://127.0.0.1:3100/pty');
    expect(eventsUrl()).toBe('http://127.0.0.1:3101/api/events');
  });

  it('switches to https/wss on apiPort when TLS is enabled (matches api-server.ts upgrade)', () => {
    setConn({ host: 'desktop.lan', apiPort: 8443, wsPort: 8444, useSSL: true });
    expect(apiBase()).toBe('https://desktop.lan:8443');
    expect(wsBase()).toBe('wss://desktop.lan:8443');
    expect(wsUrl()).toBe('wss://desktop.lan:8443/');
  });

  it('appends ?token= query param on wsUrl while keeping wsDisplayUrl redacted', () => {
    setConn({ host: 'desktop.lan', apiPort: 3101, wsPort: 3100, useSSL: false, token: 'secret+tok/1' });
    expect(wsUrl()).toBe('ws://desktop.lan:3100/?token=secret%2Btok%2F1');
    expect(wsUrl('/pty?foo=1')).toBe('ws://desktop.lan:3100/pty?foo=1&token=secret%2Btok%2F1');
    expect(wsDisplayUrl()).toBe('ws://desktop.lan:3100');
    expect(wsDisplayUrl('/pty')).toBe('ws://desktop.lan:3100/pty');
  });
});

describe('auth header precedence', () => {
  it('rpc sends no Authorization when there is neither identity nor connection token', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    await rpc('ping');
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('prefers the keystore identity token over the connection token', async () => {
    identityMock.getToken.mockReturnValue('keystore-token');
    setConn({ token: 'conn-token' });
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    await rpc('ping');
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(init.headers.Authorization).toBe('Bearer keystore-token');
  });

  it('falls back to the connection token when no identity token is present', async () => {
    setConn({ token: 'conn-token' });
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
    await rpc('ping');
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(init.headers.Authorization).toBe('Bearer conn-token');
  });

  it('usingMtls reflects the keystore identity', () => {
    identityMock.hasMtlsIdentity.mockReturnValue(true);
    expect(usingMtls()).toBe(true);
  });
});

describe('rpc envelope + error mapping', () => {
  it('POSTs {channel,args} to /api/rpc and returns the bridge body', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true, result: 42 }) });
    const r = await rpc<number>('math:add', [1, 2]);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3101/api/rpc');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ channel: 'math:add', args: [1, 2] });
    expect(r).toEqual({ success: true, result: 42 });
  });

  it('maps a non-OK HTTP response to {success:false,error}', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    const r = await rpc('whatever');
    expect(r.success).toBe(false);
    expect(r.error).toBe('HTTP 503');
  });

  it('maps a thrown fetch (offline) to {success:false,error}', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('Network request failed'));
    const r = await rpc('whatever');
    expect(r).toEqual({ success: false, error: 'Network request failed' });
  });
});

describe('subscribeEvents SSE parsing', () => {
  it('opens /api/events and parses channel frames into {channel,args}', () => {
    const received: { channel: string; args: unknown[] }[] = [];
    const unsub = subscribeEvents((e) => received.push(e));
    const es = FakeEventSource.instances[0];
    expect(es.url).toBe('http://127.0.0.1:3101/api/events');

    es.emit('message', JSON.stringify({ channel: 'orchestrator:stream', args: [{ accumulated: 'hi' }] }));
    es.emit('message', JSON.stringify({ args: [1] })); // no channel → ignored
    es.emit('message', 'not-json'); // keepalive/garbage → ignored
    es.emit('message', null); // empty → ignored

    expect(received).toEqual([{ channel: 'orchestrator:stream', args: [{ accumulated: 'hi' }] }]);

    unsub();
    expect(es.closed).toBe(true);
  });

  it('requests auto-reconnect (pollingInterval > 0) for background resilience', () => {
    const unsub = subscribeEvents(() => {});
    expect(FakeEventSource.instances[0].options.pollingInterval).toBeGreaterThan(0);
    unsub();
  });
});

describe('health', () => {
  it('maps a HEAD /api/health ok to true', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true });
    await expect(health()).resolves.toBe(true);
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3101/api/health');
    expect(init.method).toBe('HEAD');
  });

  it('maps a thrown fetch to false', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('down'));
    await expect(health()).resolves.toBe(false);
  });
});
