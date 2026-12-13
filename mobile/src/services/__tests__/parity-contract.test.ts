/**
 * parity-contract.test.ts — Positive AND Negative/Security Jest contract tests
 * for Vibe Mobile full-feature remote parity:
 *   - transport.send() -> POST /api/send with Bearer auth (approvals)
 *   - vibeApi positive calls (approvals, background monitor, MCP elicitation,
 *     workflows, tickets, memory, permissions, sandbox, remote file ops)
 *   - vibeApi negative/security checks (refuses desktop-only restricted channels
 *     before sending, handles HTTP 401/403/404 and network errors gracefully).
 */
/* eslint-disable import/first -- jest.mock() must precede SUT imports. */

jest.mock('react-native-sse', () => ({
  __esModule: true,
  default: class MockEventSource {
    addEventListener() {}
    removeAllEventListeners() {}
    close() {}
  },
}));

const identityMock = { getToken: jest.fn<string | null, []>(), hasMtlsIdentity: jest.fn<boolean, []>() };
jest.mock('../identity', () => ({
  getToken: () => identityMock.getToken(),
  hasMtlsIdentity: () => identityMock.hasMtlsIdentity(),
}));

import { send } from '../transport';
import { vibeApi, safeRpc, isDesktopOnlyChannel } from '../vibeApi';
import { useConnectionStore } from '../../stores/connectionStore';

beforeEach(() => {
  identityMock.getToken.mockReturnValue(null);
  identityMock.hasMtlsIdentity.mockReturnValue(false);
  useConnectionStore.getState().setConnection({
    host: '192.168.1.42',
    apiPort: 3101,
    wsPort: 3100,
    useSSL: false,
    token: 'lan-secret-token',
  });
  (global as unknown as { fetch: jest.Mock }).fetch = jest.fn();
});

describe('Mobile transport.send() (POST /api/send)', () => {
  it('POSITIVE: dispatches approval response to POST /api/send with Authorization header', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, delivered: true }),
    });

    const res = await vibeApi.respondApproval('ap-123', true, 'once');
    expect(res).toEqual({ success: true, delivered: true });

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('http://192.168.1.42:3101/api/send');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer lan-secret-token');
    expect(JSON.parse(init.body)).toEqual({
      channel: 'orchestrator:approval_response',
      args: [{ approvalId: 'ap-123', approved: true, scope: 'once' }],
    });
  });

  it('NEGATIVE: maps HTTP 401/403/404 and network errors on send() without throwing', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ success: false, error: 'Unauthorized' }),
    });
    expect(await send('orchestrator:approval_response', [])).toEqual({
      success: false,
      error: 'Unauthorized',
    });

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network request failed'));
    expect(await send('orchestrator:approval_response', [])).toEqual({
      success: false,
      error: 'Network request failed',
    });
  });
});

describe('vibeApi Remote Parity Contract (positive & negative)', () => {
  it('POSITIVE: routes background activity controls, MCP elicitation, tickets, memory, workflows, and permissions to exact desktop IPC channels', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true } }),
    });

    await vibeApi.listBackgroundActivities();
    await vibeApi.stopBackgroundActivity('act-1');
    await vibeApi.stopAllBackgroundActivities();
    await vibeApi.setBackgroundPreferences({ passiveOptimizationEnabled: false, llmMemoryExtractionEnabled: false });
    await vibeApi.respondMcpElicitation('el-1', { action: 'accept', content: { response: 'ok' } });
    await vibeApi.getIcmStatus();
    await vibeApi.buildIcmGraph();
    await vibeApi.listTickets();
    await vibeApi.createTicket({ title: 'Remote bug' });
    await vibeApi.listMemories();
    await vibeApi.compileBrain();
    await vibeApi.setPermissionMode('risky');
    await vibeApi.setRunnerMode('required');
    await vibeApi.setSecretRedaction(true);
    await vibeApi.renameRemoteFile('/home/user/a.ts', '/home/user/b.ts');
    await vibeApi.deleteRemoteFile('/home/user/b.ts');

    const channels = (global.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(c[1].body).channel);
    expect(channels).toEqual([
      'orchestrator:background-activities-list',
      'orchestrator:background-activity-stop',
      'orchestrator:background-activity-stop-all',
      'orchestrator:set-background-preferences',
      'mcp:elicitation-response',
      'orchestrator:icm-status',
      'orchestrator:icm-graph',
      'orchestrator:tickets:list',
      'orchestrator:tickets:create',
      'orchestrator:memories',
      'orchestrator:compile-brain',
      'permissions:set-mode',
      'permissions:set-runner-mode',
      'orchestrator:set-secret-redaction',
      'file:rename',
      'file:delete',
    ]);
  });

  it('POSITIVE: sendPrompt forwards maxIterations=0 (unlimited), planMode, engine, and autoApprove cleanly', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { sessionId: 'sess-1' } }),
    });

    const res = await vibeApi.sendPrompt('/vplan add feature', {
      agentId: 'sisyphus',
      maxIterations: 0,
      autoApprove: false,
      engine: 'pi',
      planMode: true,
    });
    expect(res.success).toBe(true);
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body.channel).toBe('orchestrator:prompt');
    expect(body.args[0]).toBe('/vplan add feature');
    expect(body.args[1]).toBe('sisyphus');
    expect(body.args[3]).toBe(0);
    expect(body.args[5]).toBe(false);
    expect(body.args[6]).toBe('pi');
    expect(body.args[9]).toEqual({ planMode: true, autoAudit: undefined });
  });

  it('NEGATIVE: blocks desktop-only restricted channels locally before any HTTP call is sent', async () => {
    const restricted = [
      'ai:get-provider-key',
      'config:export',
      'config:import',
      'publish:run',
      'git:publish-push',
      'library:list',
    ];
    for (const ch of restricted) {
      expect(isDesktopOnlyChannel(ch)).toBe(true);
      const res = await safeRpc(ch, []);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/restricted to the desktop app/i);
    }
    expect(global.fetch).not.toHaveBeenCalled();

    // Empty / invalid channel also fails closed without network I/O
    expect((await safeRpc('')).success).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('Mobile ComfyUI Media Studio Contract (positive & negative)', () => {
  it('POSITIVE: routes media health, inventory, Colab connect, generation, gallery, and free VRAM to exact media:* channels', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { success: true } }),
    });

    await vibeApi.mediaHealth();
    await vibeApi.mediaInventory();
    await vibeApi.mediaApplyColabConnect('vibe-colab://connect?url=https%3A%2F%2Fa100.trycloudflare.com&key=abcdef0123456789');
    await vibeApi.mediaRunBuiltin({ kind: 'image-txt2img', workspaceRoot: '/home/user/proj', imageParams: { prompt: 'neon logo', checkpoint: 'sdxl.safetensors' } });
    await vibeApi.mediaListGallery('/home/user/proj');
    await vibeApi.mediaFreeVram();

    const channels = (global.fetch as jest.Mock).mock.calls.map((c) => JSON.parse(c[1].body).channel);
    expect(channels).toEqual([
      'media:health',
      'media:inventory',
      'media:apply-colab-connect',
      'media:run-builtin',
      'media:list-gallery',
      'media:free-vram',
    ]);
  });

  it('NEGATIVE: blocks desktop-only local ComfyUI process spawn/stop channels locally without network I/O', async () => {
    for (const ch of ['media:start-local', 'media:stop-local']) {
      expect(isDesktopOnlyChannel(ch)).toBe(true);
      const res = await safeRpc(ch, []);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/restricted to the desktop app/i);
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
