import { describe, it, expect, afterEach } from 'vitest';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MuxManager,
  MuxSocketClient,
  resolveMuxSocketPath,
  normalizeMuxParams,
  normalizeMuxEventName,
  splitCommandArgv,
  unwrapMuxOrchestrator,
  unwrapMuxOrchestratorList,
} from './mux-manager';

interface RecordedRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

async function createMockMuxServer(
  handler: (req: RecordedRequest, sock: net.Socket) => void,
): Promise<{
  socketPath: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-mux-test-'));
  const socketPath = path.join(dir, 'vibe-mux.sock');
  const requests: RecordedRequest[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) return;
      const req = JSON.parse(line) as RecordedRequest;
      requests.push(req);
      handler(req, sock);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    requests,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('MuxManager & MuxSocketClient (D-16, D-67)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('resolves socket path honoring XDG_CONFIG_HOME and session name', () => {
    const prevXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      expect(resolveMuxSocketPath('vibe', '/custom/xdg', '/home/alice')).toBe(
        path.join('/custom/xdg', 'vibe-mux', 'sessions', 'vibe', 'vibe-mux.sock'),
      );
      expect(resolveMuxSocketPath('default', '/custom/xdg', '/home/alice')).toBe(
        path.join('/custom/xdg', 'vibe-mux', 'vibe-mux.sock'),
      );
      expect(resolveMuxSocketPath('vibe', undefined, '/home/alice')).toBe(
        path.join('/home/alice', '.config', 'vibe-mux', 'sessions', 'vibe', 'vibe-mux.sock'),
      );
      expect(resolveMuxSocketPath('default', '', '/home/alice')).toBe(
        path.join('/home/alice', '.config', 'vibe-mux', 'vibe-mux.sock'),
      );
    } finally {
      if (prevXdg !== undefined) {
        process.env.XDG_CONFIG_HOME = prevXdg;
      } else {
        delete process.env.XDG_CONFIG_HOME;
      }
    }
  });

  it('normalizes RPC params for pane.split, agent.start, agent.send, and orchestrator.create', () => {
    expect(normalizeMuxParams('pane.split', { pane_id: 'p1', direction: 'down' })).toEqual({
      target_pane_id: 'p1',
      direction: 'down',
    });

    expect(normalizeMuxParams('agent.start', {
      name: 'claude',
      command: 'claude --model "claude-sonnet-4" --print',
      workspace_id: 'ws_1',
    })).toEqual({
      name: 'claude',
      argv: ['claude', '--model', 'claude-sonnet-4', '--print'],
      workspace_id: 'ws_1',
    });

    expect(normalizeMuxParams('agent.send', { name: 'claude', text: 'hi' })).toEqual({
      target: 'claude',
      text: 'hi',
    });
    expect(normalizeMuxParams('agent.send', { agent_name: 'qwen', text: 'yo' })).toEqual({
      target: 'qwen',
      text: 'yo',
    });

    expect(normalizeMuxParams('orchestrator.create', {
      workspaceId: 'ws_1',
      tabId: 'tab_1',
      splitPaneId: 'p_1',
      splitDirection: 'right',
      agentId: 'sisyphus',
      cwd: '/tmp/proj',
    })).toEqual({
      workspace_id: 'ws_1',
      tab_id: 'tab_1',
      split_pane_id: 'p_1',
      split_direction: 'right',
      focus: true,
      agent_id: 'sisyphus',
      cwd: '/tmp/proj',
    });

    expect(normalizeMuxParams('orchestrator.create', {
      workspace_id: 'ws_2',
      agent_id: 'build',
      focus: false,
    })).toEqual({
      workspace_id: 'ws_2',
      agent_id: 'build',
      focus: false,
    });
  });

  it('splits shell command strings into argv safely', () => {
    expect(splitCommandArgv("python3 -c 'print(1 + 2)'")).toEqual(['python3', '-c', 'print(1 + 2)']);
  });

  it('normalizes snake_case Rust EventKind names to dotted names', () => {
    expect(normalizeMuxEventName('orchestrator_status_changed')).toBe('orchestrator.status_changed');
    expect(normalizeMuxEventName('orchestrator_message')).toBe('orchestrator.message');
    expect(normalizeMuxEventName('workspace_created')).toBe('workspace.created');
    expect(normalizeMuxEventName('pane.output_matched')).toBe('pane.output_matched');
  });

  it('unwraps Rust ResponseResult envelopes and defaults missing messages to []', () => {
    const rawOrch = {
      orchestrator_id: 'orch_1',
      workspace_id: 'ws_1',
      tab_id: 'tab_1',
      pane_id: 'p_1',
      focused: true,
      status: 'idle',
    };
    expect(unwrapMuxOrchestrator({ type: 'orchestrator_created', orchestrator: rawOrch })).toEqual({
      ...rawOrch,
      messages: [],
    });
    expect(unwrapMuxOrchestratorList({ type: 'orchestrator_list', orchestrators: [rawOrch] })).toEqual([
      { ...rawOrch, messages: [] },
    ]);
  });

  it('handles Rust one-request-per-connection lifecycle across sequential & concurrent RPCs', async () => {
    const srv = await createMockMuxServer((req, sock) => {
      if (req.method === 'orchestrator.list') {
        sock.end(JSON.stringify({
          id: req.id,
          result: {
            type: 'orchestrator_list',
            orchestrators: [
              { orchestrator_id: 'orch_1', workspace_id: 'ws_1', tab_id: 'tab_1', pane_id: 'p_1', focused: true, status: 'idle' },
            ],
          },
        }) + '\n');
      } else if (req.method === 'orchestrator.create') {
        sock.end(JSON.stringify({
          id: req.id,
          result: {
            type: 'orchestrator_created',
            orchestrator: {
              orchestrator_id: 'orch_2',
              workspace_id: req.params.workspace_id,
              tab_id: 'tab_1',
              pane_id: 'p_2',
              focused: Boolean(req.params.focus),
              agent_id: req.params.agent_id,
              status: 'idle',
            },
          },
        }) + '\n');
      } else if (req.method === 'pane.split') {
        sock.end(JSON.stringify({
          id: req.id,
          result: { type: 'pane_info', pane: { pane_id: 'p_new', target: req.params.target_pane_id } },
        }) + '\n');
      } else {
        sock.end(JSON.stringify({ id: req.id, result: { type: 'ok' } }) + '\n');
      }
    });
    cleanups.push(() => srv.close());

    const mgr = new MuxManager('test', srv.socketPath);
    cleanups.push(() => mgr.socketClient.disconnect());

    const [list, created, split] = await Promise.all([
      mgr.orchestratorList(),
      mgr.createOrchestrator({ workspace_id: 'ws_9', agent_id: 'sisyphus' }),
      mgr.socketClient.request('pane.split', { pane_id: 'p_1', direction: 'down' }),
    ]);

    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(1);
    expect((list[0] as { orchestrator_id: string; messages: unknown[] }).orchestrator_id).toBe('orch_1');
    expect((list[0] as { messages: unknown[] }).messages).toEqual([]);

    expect(created).toMatchObject({
      orchestrator_id: 'orch_2',
      workspace_id: 'ws_9',
      agent_id: 'sisyphus',
      messages: [],
    });

    expect(split).toMatchObject({
      type: 'pane_info',
      pane: { pane_id: 'p_new', target: 'p_1' },
    });
  });

  it('rejects pending request cleanly when server closes without replying', async () => {
    const srv = await createMockMuxServer((_req, sock) => {
      sock.destroy();
    });
    cleanups.push(() => srv.close());

    const client = new MuxSocketClient('test', srv.socketPath);
    cleanups.push(() => client.disconnect());

    await expect(client.request('workspace.list', {})).rejects.toThrow(/closed before responding/i);
  });

  it('subscribes via events.subscribe and dispatches { event, data } envelopes', async () => {
    let subSock: net.Socket | null = null;
    const srv = await createMockMuxServer((req, sock) => {
      if (req.method === 'events.subscribe') {
        subSock = sock;
        sock.write(JSON.stringify({ id: req.id, result: { type: 'subscription_started' } }) + '\n');
      }
    });
    cleanups.push(() => srv.close());

    const client = new MuxSocketClient('test', srv.socketPath);
    cleanups.push(() => client.disconnect());

    const statusEvents: unknown[] = [];
    const messageEvents: unknown[] = [];
    client.on('orchestrator.status_changed', (d) => statusEvents.push(d));
    client.on('orchestrator.message', (d) => messageEvents.push(d));

    await client.connect();
    expect(client.isConnected()).toBe(true);
    expect(srv.requests[0].method).toBe('events.subscribe');

    subSock!.write(
      JSON.stringify({
        event: 'orchestrator_status_changed',
        data: { orchestrator_id: 'orch_1', workspace_id: 'ws_1', status: 'working' },
      }) + '\n',
    );
    subSock!.write(
      JSON.stringify({
        event: 'orchestrator_message',
        data: { orchestrator_id: 'orch_1', role: 'assistant', text: 'hello', timestamp: 123 },
      }) + '\n',
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(statusEvents).toEqual([{ orchestrator_id: 'orch_1', workspace_id: 'ws_1', status: 'working' }]);
    expect(messageEvents).toEqual([{ orchestrator_id: 'orch_1', role: 'assistant', text: 'hello', timestamp: 123 }]);
  });

  it('resolves waitForPaneApproval via pane.wait_for_output', async () => {
    const srv = await createMockMuxServer((req, sock) => {
      if (req.method === 'pane.send_text') {
        sock.end(JSON.stringify({ id: req.id, result: { type: 'ok' } }) + '\n');
      } else if (req.method === 'pane.wait_for_output') {
        sock.end(JSON.stringify({
          id: req.id,
          result: {
            type: 'output_matched',
            pane_id: req.params.pane_id,
            matched_line: 'Run bash? [y/N]: y',
          },
        }) + '\n');
      }
    });
    cleanups.push(() => srv.close());

    const mgr = new MuxManager('test', srv.socketPath);
    cleanups.push(() => mgr.socketClient.disconnect());

    const approved = await mgr.waitForPaneApproval('p_1', 'Run bash?', 2000);
    expect(approved).toBe(true);
  });
});
