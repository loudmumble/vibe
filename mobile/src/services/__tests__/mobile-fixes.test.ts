/**
 * Unit tests covering Phase 7 mobile remediation fixes (D-17, D-58, D-66):
 * - ProcessManagerPanel: response unwrapping & inner success === false handling
 * - RemoteTerminal: safe JS escaping, token redaction, error/exit/4001 frames
 * - AgentPanel: valid orchestrator agent IDs
 * - GitPanel: porcelain status parsing including renames
 * - Identity & Darkwarden: X.509 PEM notAfter parsing, enrollment persistence, mTLS gating
 * - AIStore: desktop RPC routing (Ollama + cloud) & flushQueue deduplication
 * - TabBar: remote file detection & rpc('file:write') saving
 */
/* eslint-disable import/first -- jest.mock() must precede SUT imports. */

const secureStoreData = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (k: string) => secureStoreData.get(k) ?? null),
  setItemAsync: jest.fn(async (k: string, v: string) => { secureStoreData.set(k, v); }),
  deleteItemAsync: jest.fn(async (k: string) => { secureStoreData.delete(k); }),
}));

jest.mock('expo-file-system', () => ({
  Paths: { document: { uri: '/mock-docs' } },
  File: class MockFile {
    exists = false;
    async text() { return '[]'; }
    write() {}
  },
  Directory: class MockDirectory {
    exists = false;
    list() { return []; }
  },
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => false),
  shareAsync: jest.fn(async () => {}),
}));

jest.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  FlatList: 'FlatList',
  ScrollView: 'ScrollView',
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: <T>(s: T) => s, hairlineWidth: 1 },
  Platform: { OS: 'android' },
}));

jest.mock('react-native-webview', () => ({
  WebView: 'WebView',
}));

jest.mock('react-native-sse', () => ({
  __esModule: true,
  default: class MockEventSource {
    addEventListener() {}
    removeAllEventListeners() {}
    close() {}
  },
}));

import {
  parseCertNotAfter,
  saveToken,
  getToken,
  hydrateIdentity,
  getIdentity,
  isIdentityExpired,
  clearIdentity,
} from '../identity';
import { enroll, denylist } from '../darkwarden';
import { useConnectionStore } from '../../stores/connectionStore';
import { useFleetStore } from '../../stores/fleetStore';
import { useAIStore } from '../../stores/aiStore';
import { remoteProcessAPI } from '../../components/Panels/ProcessManagerPanel';
import { buildTerminalHTML } from '../../components/Terminal/RemoteTerminal';
import { AGENTS } from '../../components/Agent/AgentPanel';
import { parsePorcelainStatus } from '../../components/Git/GitPanel';
import { isRemoteFile, saveActiveTabFile } from '../../components/TabBar/TabBar';

/** Build a minimal valid DER-encoded X.509 certificate PEM with a specific UTCTime notAfter. */
function makeSyntheticCertPem(notBeforeUtc: string, notAfterUtc: string): string {
  const encodeLen = (len: number): number[] => {
    if (len < 0x80) return [len];
    if (len < 0x100) return [0x81, len];
    return [0x82, (len >> 8) & 0xff, len & 0xff];
  };
  const wrap = (tag: number, content: number[]): number[] => [tag, ...encodeLen(content.length), ...content];
  const ascii = (s: string): number[] => Array.from(s).map((c) => c.charCodeAt(0));

  const version = wrap(0xa0, wrap(0x02, [0x02])); // v3
  const serial = wrap(0x02, [0x01]);
  const sigAlg = wrap(0x30, [0x06, 0x03, 0x2a, 0x03, 0x04]);
  const issuer = wrap(0x30, []);
  const validity = wrap(0x30, [
    ...wrap(0x17, ascii(notBeforeUtc)),
    ...wrap(0x17, ascii(notAfterUtc)),
  ]);
  const tbs = wrap(0x30, [...version, ...serial, ...sigAlg, ...issuer, ...validity]);
  const cert = wrap(0x30, [...tbs]);

  const b64 = Buffer.from(cert).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

beforeEach(async () => {
  secureStoreData.clear();
  await clearIdentity();
  await saveToken(null);
  useConnectionStore.getState().setConnection({
    host: '127.0.0.1',
    apiPort: 3101,
    wsPort: 3100,
    useSSL: false,
    token: undefined,
  });
  useFleetStore.getState().setFleet({ darkwardenUrl: '' });
  useAIStore.setState({ messages: [], offlineQueue: [], isStreaming: false, provider: 'ollama', model: 'llama3:8b' });
  (global as unknown as { fetch: jest.Mock }).fetch = jest.fn();
});

describe('ProcessManagerPanel remoteProcessAPI (D-17)', () => {
  it('unwraps { success: true, data: [...] } from /api/processes/list', async () => {
    const procs = [{ pid: 1234, name: 'node', cpu: 2.5, mem: 1.2, user: 'dev', command: 'node app.js' }];
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: procs }),
    });

    const result = await remoteProcessAPI('list');
    expect(result).toEqual({ success: true, data: procs });
  });

  it('propagates inner { success: false, error } on HTTP 200 kill failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: false, error: 'EPERM' }),
    });

    const result = await remoteProcessAPI('kill', 9999);
    expect(result).toEqual({ success: false, error: 'EPERM' });
  });
});

describe('RemoteTerminal HTML generation (D-17)', () => {
  it('safely escapes wsUrl, redacts token in display banner, and handles error/exit/4001 frames', () => {
    const html = buildTerminalHTML(
      "ws://host:3100/?token=s'ec</script>ret",
      'ws://host:3100',
    );
    expect(html).not.toContain('</script>ret');
    expect(html).toContain('Connecting to \' + DISPLAY_URL');
    expect(html).toContain('DISPLAY_URL = "ws://host:3100"');
    expect(html).toContain("msg.type === 'error'");
    expect(html).toContain("msg.type === 'exit'");
    expect(html).toContain('evt.code === 4001');
  });
});

describe('AgentPanel valid agent IDs (D-17)', () => {
  it('exposes only valid desktop orchestrator agent IDs (no review/exploit)', () => {
    const ids = AGENTS.map((a) => a.id);
    expect(ids).not.toContain('review');
    expect(ids).not.toContain('exploit');
    expect(ids).toEqual(expect.arrayContaining(['sisyphus', 'build', 'atlas', 'junior', 'security', 'oracle']));
  });
});

describe('GitPanel porcelain parser (D-58)', () => {
  it('parses staged, unstaged, untracked, and renamed files', () => {
    const output = [
      '## main...origin/main',
      'M  src/staged.ts',
      ' M src/unstaged.ts',
      'MM src/both.ts',
      'R  old/name.ts -> new/name.ts',
      '?? untracked.txt',
    ].join('\n');

    expect(parsePorcelainStatus(output)).toEqual([
      { status: 'M', path: 'src/staged.ts', staged: true },
      { status: 'M', path: 'src/unstaged.ts', staged: false },
      { status: 'M', path: 'src/both.ts', staged: true },
      { status: 'M', path: 'src/both.ts', staged: false },
      { status: 'R', path: 'new/name.ts', staged: true },
      { status: '?', path: 'untracked.txt', staged: false },
    ]);
  });
});

describe('Identity & Darkwarden persistence and expiry (D-58)', () => {
  it('parses X.509 PEM notAfter timestamps accurately', () => {
    const pem = makeSyntheticCertPem('250101000000Z', '300615123045Z');
    expect(parseCertNotAfter(pem)).toBe(Date.UTC(2030, 5, 15, 12, 30, 45));
  });

  it('persists API token via saveToken and hydrates it back', async () => {
    await saveToken('my-persisted-token');
    expect(getToken()).toBe('my-persisted-token');
    expect(secureStoreData.get('vibe.api.token')).toBe('my-persisted-token');

    await hydrateIdentity();
    expect(getToken()).toBe('my-persisted-token');
  });

  it('extracts and persists notAfter on darkwarden enroll so isIdentityExpired works', async () => {
    const expiredPem = makeSyntheticCertPem('200101000000Z', '220101000000Z');
    (global.fetch as jest.Mock).mockResolvedValue({
      status: 200,
      text: async () => JSON.stringify({
        name: 'pixel-phone',
        uri: 'spiffe://fleet/pixel-phone',
        cert: expiredPem,
        key: 'KEY',
        ca: 'CA',
        capability_token: 'cap',
        capabilities: ['read'],
      }),
    });

    const r = await enroll('https://dw.local', 'join-123');
    expect(r.success).toBe(true);
    expect(r.notAfter).toBe(Date.UTC(2022, 0, 1, 0, 0, 0));
    expect(getIdentity()?.notAfter).toBe(Date.UTC(2022, 0, 1, 0, 0, 0));
    expect(isIdentityExpired()).toBe(true);
  });

  it('gates darkwarden denylist cleanly when no bearer token is configured under RN fetch', async () => {
    useFleetStore.getState().setFleet({ darkwardenUrl: 'https://dw.local' });
    const r = await denylist();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/API token required/i);
  });
});

describe('AIStore desktop RPC routing & queue deduplication (D-66)', () => {
  it('routes Ollama chat through desktop rpc("ai:chat-ollama") instead of phone localhost:11434', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true, response: 'Hello from desktop Ollama' } }),
    });

    await useAIStore.getState().sendMessage('ping');
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3101/api/rpc');
    const body = JSON.parse(init.body);
    expect(body.channel).toBe('ai:chat-ollama');
    expect(body.args[1]).toBe('llama3:8b');

    const msgs = useAIStore.getState().messages;
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ['user', 'ping'],
      ['assistant', 'Hello from desktop Ollama'],
    ]);
  });

  it('routes cloud provider chat through desktop rpc("ai:chat-cloud-stream")', async () => {
    useAIStore.getState().setProvider('anthropic');
    useAIStore.getState().setModel('claude-sonnet-4-5');
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true, text: 'Hello from Claude' } }),
    });

    await useAIStore.getState().sendMessage('hi claude');
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body.channel).toBe('ai:chat-cloud-stream');
    expect(body.args[0]).toBe('anthropic');
    expect(body.args[2]).toBe('claude-sonnet-4-5');
    expect(useAIStore.getState().messages.at(-1)?.content).toBe('Hello from Claude');
  });

  it('does not duplicate user message when flushing offlineQueue', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true, response: 'Delivered' } }),
    });

    useAIStore.getState().queueMessage('queued prompt');
    expect(useAIStore.getState().messages.filter((m) => m.role === 'user')).toHaveLength(1);

    await useAIStore.getState().flushQueue();
    const userMsgs = useAIStore.getState().messages.filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0].content).toBe('queued prompt');
    expect(useAIStore.getState().messages.at(-1)?.content).toBe('Delivered');
  });
});

describe('TabBar remote file save (D-66)', () => {
  it('saves remote files via rpc("file:write")', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true } }),
    });

    const remoteTab = {
      id: 'f1',
      name: 'index.ts',
      path: '/home/dev/proj/index.ts',
      content: 'export const x = 1;',
      isRemote: true,
    };
    expect(isRemoteFile(remoteTab)).toBe(true);
    const res = await saveActiveTabFile(remoteTab);
    expect(res).toEqual({ success: true });

    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body).toEqual({
      channel: 'file:write',
      args: ['/home/dev/proj/index.ts', 'export const x = 1;'],
    });
  });
});
