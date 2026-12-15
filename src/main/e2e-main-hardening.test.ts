import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  startApiServer,
  stopApiServer,
  apiServerStatus,
  broadcastStreamEvent,
  isBlockedRpcChannel,
  validateRpcFilePath,
} from './api-server';
import {
  ComfyUIClient,
  extractPngMetadata,
  extractPngMetadataFromBuffer,
  isSafeComfyArtifactComponent,
} from './media/comfyui-client';
import { checkAgentSensitivePath } from './ipc/files';
import { clearLspCaches, LspManager } from './lsp-manager';
import {
  upsertMcpServer,
  setMcpToolPins,
  setMcpToolDisabled,
  isMcpToolEnabledInConfig,
  getMcpServer,
  removeMcpServer,
} from './mcp/mcp-config';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); // parser reads length/type/data and skips 4-byte CRC
  return Buffer.concat([len, typeBuf, data, crc]);
}

function buildSyntheticPng(chunks: Array<{ type: string; data: Buffer }>): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, ...chunks.map((c) => buildPngChunk(c.type, c.data))]);
}

describe('Main Process Hardening — Positive & Negative E2E Evals', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await stopApiServer();
    clearLspCaches();
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore cleanup
      }
    }
  });

  // ── 1. Live API Server: auth enforcement, SSE broadcast, zero-client fast path, clean shutdown ──

  describe('Live API Server HTTP + SSE + Shutdown', () => {
    it('POSITIVE & NEGATIVE: enforces Bearer auth, streams SSE events to connected clients, and shuts down cleanly', async () => {
      const apiPort = await getFreePort();
      const wsPort = await getFreePort();
      const token = 'e2e-hardening-secret-token-9988';

      startApiServer({
        host: '127.0.0.1',
        apiPort,
        wsPort,
        token,
      });

      // Give server a tick to bind
      await new Promise((r) => setTimeout(r, 120));
      const status = apiServerStatus();
      expect(status.running).toBe(true);
      expect(status.apiPort).toBe(apiPort);

      // NEGATIVE: Unauthenticated GET /api/health must be rejected (401)
      const unauthRes = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
      expect(unauthRes.status).toBe(401);

      // NEGATIVE: Wrong Bearer token must be rejected (401)
      const wrongTokenRes = await fetch(`http://127.0.0.1:${apiPort}/api/health`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(wrongTokenRes.status).toBe(401);

      // POSITIVE: Valid Bearer token succeeds (200)
      const okRes = await fetch(`http://127.0.0.1:${apiPort}/api/health`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(okRes.status).toBe(200);
      const healthBody = (await okRes.json()) as { status?: string };
      expect(healthBody.status).toBe('ok');

      // NEGATIVE: broadcastStreamEvent with zero SSE clients does not throw
      expect(() =>
        broadcastStreamEvent({
          type: 'text',
          requestId: 'zero-client-req',
          delta: 'ignored safely',
        }),
      ).not.toThrow();

      // POSITIVE: Connected SSE client on /api/orchestrator/stream receives broadcasted stream events
      const sseReceived = await new Promise<string>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${apiPort}/api/orchestrator/stream`,
          { headers: { Authorization: `Bearer ${token}` } },
          (res) => {
            expect(res.statusCode).toBe(200);
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              buf += chunk;
              if (buf.includes('SSE_MARKER_4242')) {
                req.destroy();
                resolve(buf);
              }
            });
            setTimeout(() => {
              broadcastStreamEvent({
                type: 'text',
                requestId: 'live-sse-req',
                delta: 'SSE_MARKER_4242',
              });
            }, 60);
          },
        );
        req.on('error', (err) => {
          if (!String(err.message).includes('socket hang up')) reject(err);
        });
        setTimeout(() => {
          req.destroy();
          reject(new Error('Timed out waiting for SSE event'));
        }, 3000);
      });
      expect(sseReceived).toContain('SSE_MARKER_4242');

      // POSITIVE: stopApiServer shuts down cleanly and marks server stopped
      await stopApiServer();
      expect(apiServerStatus().running).toBe(false);
    });

    it('NEGATIVE: blocks dangerous RPC channels and traversal paths outside home', () => {
      // Dangerous/privileged channels must be blocked over remote RPC
      expect(isBlockedRpcChannel('media:stop-local')).toBe(true);
      expect(isBlockedRpcChannel('media:embed-approve-origin')).toBe(true);
      expect(isBlockedRpcChannel('publish:github')).toBe(true);
      expect(isBlockedRpcChannel('git:publish-branch')).toBe(true);
      // Safe read channel is permitted
      expect(isBlockedRpcChannel('orchestrator:list-sessions')).toBe(false);

      // Path traversal / outside-home paths rejected with descriptive error string
      expect(validateRpcFilePath('/etc/passwd')).not.toBeNull();
      expect(validateRpcFilePath('/root/.ssh/id_rsa')).not.toBeNull();
      // POSITIVE: normal path inside user home is allowed (returns null)
      expect(validateRpcFilePath(path.join(os.homedir(), 'allowed-project', 'src', 'index.ts'))).toBeNull();
    });
  });

  // ── 2. PNG Chunk-Stepping Metadata Parser (IDAT skip + corrupt/truncated negative) ──

  describe('PNG chunk-stepping metadata extractor', () => {
    it('POSITIVE: skips large IDAT payloads with decoy tEXt bytes and parses genuine prompt/workflow chunks', () => {
      const decoyInsideIdat = Buffer.concat([
        Buffer.alloc(16 * 1024, 0xaa),
        Buffer.from('tEXtprompt\0{"fake":true}', 'latin1'),
        Buffer.alloc(16 * 1024, 0xbb),
      ]);
      const realPrompt = Buffer.from('prompt\0{"1":{"class_type":"KSampler","inputs":{"seed":777}}}', 'latin1');
      const realWorkflow = Buffer.from('workflow\0{"nodes":[{"id":1,"type":"KSampler"}]}', 'latin1');

      const pngBuf = buildSyntheticPng([
        { type: 'IHDR', data: Buffer.alloc(13, 0) },
        { type: 'IDAT', data: decoyInsideIdat },
        { type: 'tEXt', data: realPrompt },
        { type: 'tEXt', data: realWorkflow },
        { type: 'IEND', data: Buffer.alloc(0) },
      ]);

      const parsed = extractPngMetadataFromBuffer(pngBuf);
      expect(parsed.prompt).toEqual({ '1': { class_type: 'KSampler', inputs: { seed: 777 } } });
      expect(parsed.workflow).toEqual({ nodes: [{ id: 1, type: 'KSampler' }] });

      // Also verify file-based wrapper works on disk
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-png-meta-'));
      tempDirs.push(tmp);
      const filePath = path.join(tmp, 'sample.png');
      fs.writeFileSync(filePath, pngBuf);
      expect(extractPngMetadata(filePath).prompt).toEqual(parsed.prompt);
    });

    it('NEGATIVE: fails closed on non-PNG headers, truncated chunk lengths, malformed JSON, and unsafe artifact names', () => {
      // Non-PNG bytes
      expect(extractPngMetadataFromBuffer(Buffer.from('not a png file at all'))).toEqual({});

      // Valid PNG header but truncated chunk claiming 999999 bytes
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const badLen = Buffer.alloc(8);
      badLen.writeUInt32BE(999999, 0);
      badLen.write('tEXt', 4, 'ascii');
      expect(extractPngMetadataFromBuffer(Buffer.concat([sig, badLen, Buffer.from('prompt\0{}')]))).toEqual({});

      // Valid chunk structure but corrupt JSON inside tEXt
      const badJsonPng = buildSyntheticPng([
        { type: 'IHDR', data: Buffer.alloc(13, 0) },
        { type: 'tEXt', data: Buffer.from('prompt\0{invalid-json', 'latin1') },
        { type: 'IEND', data: Buffer.alloc(0) },
      ]);
      expect(extractPngMetadataFromBuffer(badJsonPng)).toEqual({});

      // Missing file returns empty metadata without throwing
      expect(extractPngMetadata('/tmp/definitely-does-not-exist-vibe-test.png')).toEqual({});

      // Artifact path traversal / absolute path / null-byte safety
      expect(isSafeComfyArtifactComponent('out_0001.png')).toBe(true);
      expect(isSafeComfyArtifactComponent('../secret.png')).toBe(false);
      expect(isSafeComfyArtifactComponent('/etc/passwd')).toBe(false);
      expect(isSafeComfyArtifactComponent('file\0.png')).toBe(false);
    });
  });

  // ── 3. ComfyUIClient runWorkflow: no leaked poller after completion or abort ──

  describe('ComfyUIClient runWorkflow cancellation & zero poller leaks', () => {
    it('NEGATIVE & POSITIVE: cancels fallback history poller immediately on AbortSignal and stops polling after completion', async () => {
      let historyHits = 0;
      let shouldComplete = false;
      let nextPromptId = 'prompt-abort';
      const tinyPng = buildSyntheticPng([
        { type: 'IHDR', data: Buffer.alloc(13, 0) },
        { type: 'IEND', data: Buffer.alloc(0) },
      ]);

      const server = http.createServer((req, res) => {
        if (req.url === '/prompt' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ prompt_id: nextPromptId }));
          return;
        }
        if (req.url?.startsWith('/history/')) {
          historyHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (shouldComplete) {
            res.end(
              JSON.stringify({
                [nextPromptId]: {
                  status: { completed: true, status_str: 'success' },
                  outputs: { '9': { images: [{ filename: 'done.png', subfolder: '', type: 'output' }] } },
                },
              }),
            );
          } else {
            res.end(JSON.stringify({}));
          }
          return;
        }
        if (req.url?.startsWith('/view')) {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(tinyPng);
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as net.AddressInfo).port;
      const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-e2e-'));
      tempDirs.push(wsDir);

      try {
        const cfg = {
          enabled: true,
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: '',
          authScheme: 'none' as const,
          outputDir: '.vibe/media',
          autoFreeVram: false,
          allowLanHttp: false,
          timeoutMs: 10000,
          defaultImageSteps: 20,
          defaultImageWidth: 512,
          defaultImageHeight: 512,
          defaultVideoFrames: 16,
          defaultVideoFps: 8,
          autoStartLocal: false,
          localComfyDir: '',
          localPythonPath: '',
        };
        const client = new ComfyUIClient();

        // NEGATIVE: Aborting mid-wait returns ok:false promptly and stops background polling
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 120);
        const aborted = await client.runWorkflow(
          { '1': { class_type: 'TestNode', inputs: {} } },
          { workspaceRoot: wsDir, timeoutMs: 10000, signal: ac.signal, configOverride: cfg },
        );
        expect(aborted.ok).toBe(false);

        const hitsRightAfterAbort = historyHits;
        await new Promise((r) => setTimeout(r, 300));
        expect(historyHits).toBe(hitsRightAfterAbort);

        // POSITIVE: Completing via /history downloads output asynchronously and leaves no leaked poller
        nextPromptId = 'prompt-ok';
        shouldComplete = true;
        const okRes = await client.runWorkflow(
          { '1': { class_type: 'TestNode', inputs: {} } },
          { workspaceRoot: wsDir, timeoutMs: 10000, configOverride: cfg },
        );
        expect(okRes.ok).toBe(true);
        if (okRes.ok) {
          expect(okRes.outputs.length).toBe(1);
          expect(fs.existsSync(okRes.outputs[0].filePath)).toBe(true);
        }
        const hitsAfterDone = historyHits;
        await new Promise((r) => setTimeout(r, 300));
        expect(historyHits).toBe(hitsAfterDone);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  // ── 4. MCP Config batched pins & decryption-free cached tool-disable check ──

  describe('MCP config batched pins and cached disable checks', () => {
    const testServerId = `e2e-hardening-mcp-${Date.now()}`;
    let tmpHome = '';
    let origHome: string | undefined;
    let origUserProfile: string | undefined;

    beforeEach(() => {
      origHome = process.env.HOME;
      origUserProfile = process.env.USERPROFILE;
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-mcp-home-'));
      fs.chmodSync(tmpHome, 0o700);
      process.env.HOME = tmpHome;
      process.env.USERPROFILE = tmpHome;
    });

    afterEach(() => {
      try {
        removeMcpServer(testServerId);
      } catch {
        // ignore
      }
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
      if (tmpHome) {
        try {
          fs.rmSync(tmpHome, { recursive: true, force: true });
        } catch {
          // ignore
        }
        tmpHome = '';
      }
    });

    it('POSITIVE & NEGATIVE: batches pinned tool hashes, reflects live disabledTools toggles, and enforces current POSIX trust on cache hits', () => {
      upsertMcpServer({
        id: testServerId,
        name: 'E2E Hardening Test Server',
        transport: 'stdio',
        enabled: true,
        command: 'echo',
        args: ['ok'],
      });

      // POSITIVE: Batched pins persist all hashes at once
      setMcpToolPins(testServerId, {
        tool_alpha: 'sha256:aaa111',
        tool_beta: 'sha256:bbb222',
      });
      const afterPin = getMcpServer(testServerId);
      expect(afterPin?.pinnedToolHashes).toEqual({
        tool_alpha: 'sha256:aaa111',
        tool_beta: 'sha256:bbb222',
      });

      // POSITIVE: Tool is enabled by default
      expect(isMcpToolEnabledInConfig(testServerId, 'tool_alpha')).toBe(true);

      // NEGATIVE: Disabling tool_alpha immediately flips isMcpToolEnabledInConfig to false (cache invalidated!)
      setMcpToolDisabled(testServerId, 'tool_alpha', true);
      expect(isMcpToolEnabledInConfig(testServerId, 'tool_alpha')).toBe(false);
      expect(isMcpToolEnabledInConfig(testServerId, 'tool_beta')).toBe(true);

      // POSITIVE: Re-enabling restores true
      setMcpToolDisabled(testServerId, 'tool_alpha', false);
      expect(isMcpToolEnabledInConfig(testServerId, 'tool_alpha')).toBe(true);

      // NEGATIVE & POSITIVE: External POSIX permission tampering fails closed even on cache hit, and recovers after repair
      if (process.platform !== 'win32') {
        const cfgFile = path.join(tmpHome, '.vibe', 'mcp-servers.json');
        fs.chmodSync(cfgFile, 0o666);
        expect(isMcpToolEnabledInConfig(testServerId, 'tool_alpha')).toBe(false);
        fs.chmodSync(cfgFile, 0o600);
        expect(isMcpToolEnabledInConfig(testServerId, 'tool_alpha')).toBe(true);
      }
    });
  });

  // ── 5. Sensitive Path Protection & LSP Cache Lifecycle & Lazy node-pty ──

  describe('Sensitive path protection, LSP cache reset, and lazy node-pty import', () => {
    it('NEGATIVE & POSITIVE: blocks sensitive credential paths while allowing normal project files', () => {
      const home = os.homedir();
      expect(checkAgentSensitivePath(path.join(home, '.ssh', 'id_ed25519'))).not.toBeNull();
      expect(checkAgentSensitivePath(path.join(home, '.aws', 'credentials'))).not.toBeNull();
      expect(checkAgentSensitivePath(path.join(home, '.gnupg', 'private-keys-v1.d'))).not.toBeNull();
      expect(checkAgentSensitivePath(path.join(home, '.vibe', 'provider-settings.json'))).not.toBeNull();
      expect(checkAgentSensitivePath('/etc/shadow')).not.toBeNull();

      // POSITIVE: normal workspace path is permitted
      const workspaceFile = path.join(os.tmpdir(), 'my-project', 'src', 'index.ts');
      expect(checkAgentSensitivePath(workspaceFile)).toBeNull();
    });

    it('POSITIVE: LspManager disposes and clears caches cleanly without throwing', () => {
      const lsp = new LspManager();
      expect(() => clearLspCaches()).not.toThrow();
      expect(() => lsp.disposeAll()).not.toThrow();
    });

    it('POSITIVE: mux-manager imports cleanly in plain Node without requiring node-pty native addon at import time', async () => {
      const mod = await import('./mux-manager');
      expect(mod).toBeDefined();
    });
  });
});
