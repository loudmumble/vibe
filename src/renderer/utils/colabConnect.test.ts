import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { COLAB_NOTEBOOK_URL, parseColabConnectString } from './colabConnect';

const VALID_KEY = 'vibe_colab_test_secret_key_0123456789abcdef';

describe('parseColabConnectString — positive cases', () => {
  it('parses a standard https vibe-colab://connect URI emitted by the Colab notebook', () => {
    const raw =
      `vibe-colab://connect?url=${encodeURIComponent('https://happy-gpu-123.trycloudflare.com/')}` +
      `&key=${encodeURIComponent(VALID_KEY)}&ctx=131072&model=${encodeURIComponent('Qwen3.5-35B-A3B')}`;

    const res = parseColabConnectString(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({
      url: 'https://happy-gpu-123.trycloudflare.com',
      apiKey: VALID_KEY,
      contextSize: 131072,
      model: 'Qwen3.5-35B-A3B',
    });
  });

  it('parses a JSON connect payload and defaults contextSize to 65536 when omitted', () => {
    const raw = JSON.stringify({
      url: 'https://colab-a100.tailnet.ts.net',
      apiKey: VALID_KEY,
      model: 'Gemma-3-27B',
    });
    const res = parseColabConnectString(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({
      url: 'https://colab-a100.tailnet.ts.net',
      apiKey: VALID_KEY,
      contextSize: 65536,
      model: 'Gemma-3-27B',
    });
  });

  it('allows http:// strictly for Tailscale CGNAT (100.64.0.0/10), *.ts.net, and loopback hosts', () => {
    const allowedHosts = [
      'http://100.88.12.34:11435',
      'http://colab-h100.tail999.ts.net:11435',
      'http://127.0.0.1:11435',
      'http://localhost:11435',
    ];
    for (const url of allowedHosts) {
      const res = parseColabConnectString(
        `vibe-colab://connect?url=${encodeURIComponent(url)}&key=${VALID_KEY}&ctx=32768`,
      );
      expect(res.ok, `expected ${url} to be allowed`).toBe(true);
    }
  });

  it('clamps contextSize within [4096, 1048576] and caps model label length', () => {
    const low = parseColabConnectString(
      `vibe-colab://connect?url=${encodeURIComponent('https://x.trycloudflare.com')}&key=${VALID_KEY}&ctx=128`,
    );
    expect(low.ok && low.config.contextSize).toBe(4096);

    const high = parseColabConnectString(
      `vibe-colab://connect?url=${encodeURIComponent('https://x.trycloudflare.com')}&key=${VALID_KEY}&ctx=99999999&model=${'a'.repeat(500)}`,
    );
    expect(high.ok).toBe(true);
    if (high.ok) {
      expect(high.config.contextSize).toBe(1_048_576);
      expect(high.config.model?.length).toBe(200);
    }
  });
});

describe('parseColabConnectString — negative & security cases', () => {
  it('rejects empty, non-connect, malformed URI, and malformed JSON strings', () => {
    for (const bad of ['', '   ', 'https://example.com', 'vibe-colab://[broken', '{not json}']) {
      const res = parseColabConnectString(bad);
      expect(res.ok, `expected ${JSON.stringify(bad)} to be rejected`).toBe(false);
    }
  });

  it('rejects insecure plaintext http:// on public hosts, spoofed 127.* domains, embedded creds, and non-HTTP schemes', () => {
    const blockedUrls = [
      'http://public.example.com:11435',
      'http://8.8.8.8:11435',
      'http://192.168.1.50:11435',
      'http://127.evil.com:11435',
      'http://127.999.0.1:11435',
      'https://user:pass@ok.trycloudflare.com',
      'https://ok.trycloudflare.com?foo=bar',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/plain,hello',
    ];
    for (const url of blockedUrls) {
      const res = parseColabConnectString(
        `vibe-colab://connect?url=${encodeURIComponent(url)}&key=${VALID_KEY}`,
      );
      expect(res.ok, `expected ${url} to be blocked`).toBe(false);
    }
  });

  it('rejects cloud metadata endpoints even over https:// or CGNAT-overlapping IPs', () => {
    const metadataUrls = [
      'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254',
      'https://169.254.170.2',
      'http://100.100.100.200/latest/meta-data',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://[fd00:ec2::254]',
    ];
    for (const url of metadataUrls) {
      const res = parseColabConnectString(
        `vibe-colab://connect?url=${encodeURIComponent(url)}&key=${VALID_KEY}`,
      );
      expect(res.ok, `expected metadata endpoint ${url} to be blocked`).toBe(false);
    }
  });

  it('rejects missing, short (<16 chars), or whitespace-containing API keys', () => {
    const badKeys = ['', 'short', '123456789012345', 'valid_prefix_with space_123456', 'line1\nline2_1234567890'];
    for (const key of badKeys) {
      const res = parseColabConnectString(
        `vibe-colab://connect?url=${encodeURIComponent('https://ok.trycloudflare.com')}&key=${encodeURIComponent(key)}`,
      );
      expect(res.ok, `expected weak/invalid key ${JSON.stringify(key)} to be rejected`).toBe(false);
    }
  });
});

describe('colab/vibe-llm-server.ipynb artifact integrity & security', () => {
  const notebookPath = path.resolve(__dirname, '../../../colab/vibe-llm-server.ipynb');

  it('points COLAB_NOTEBOOK_URL at the repository notebook path', () => {
    expect(COLAB_NOTEBOOK_URL).toBe(
      'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-llm-server.ipynb',
    );
  });

  it('is valid nbformat 4 JSON with mandatory auth, tool-calling, guarded shutdown cell, tailscale serve, and zero hardcoded secrets', () => {
    const raw = fs.readFileSync(notebookPath, 'utf8');
    const nb = JSON.parse(raw) as { nbformat: number; cells: Array<{ cell_type: string; source: string[] }> };
    expect(nb.nbformat).toBe(4);
    expect(Array.isArray(nb.cells)).toBe(true);
    expect(nb.cells.length).toBeGreaterThanOrEqual(4);

    const allSource = nb.cells.map((c) => c.source.join('')).join('\n');
    expect(allSource).toContain('secrets.token_urlsafe');
    expect(allSource).toContain('--api-key');
    expect(allSource).toContain('--jinja');
    expect(allSource).toContain('127.0.0.1');
    expect(allSource).toContain('vibe-colab://connect?');
    expect(allSource).toContain('CONFIRM_SHUTDOWN = False');
    expect(allSource).toContain('runtime.unassign()');
    expect(allSource).toContain('tailscale", "serve"');
    expect(allSource).toContain('if not os.path.isdir(LLAMA_SRC_DIR):');
    expect(allSource).toContain('ENABLE_ENGRAM_SSD_OFFLOAD');
    expect(allSource).toContain('ENGRAM_PLE_PATH');
    expect(allSource).toContain('EXTRA_LLAMA_ARGS');
    expect(allSource).toContain('FORBIDDEN_OVERRIDE_FLAGS');
    expect(allSource).toContain('per_layer_token_embd=CPU');

    // Negative check: ensure no accidental hardcoded API keys or tokens were committed
    expect(allSource).not.toMatch(/\bsk-[A-Za-z0-9]{16,}\b/);
    expect(allSource).not.toMatch(/\bhf_[A-Za-z0-9]{16,}\b/);
    expect(allSource).not.toMatch(/\btskey-auth-[A-Za-z0-9]{10,}\b/);
    expect(allSource).not.toMatch(/\bghp_[A-Za-z0-9]{20,}\b/);
    expect(allSource).not.toMatch(/\bAIza[0-9A-Za-z_-]{20,}\b/);
  });
});
