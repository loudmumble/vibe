import { describe, expect, it, vi } from 'vitest';
import {
  detectTailscaleStatus,
  ensureTailscaleServe,
  isPortServedInTailscaleJson,
  parseTailscaleStatusJson,
} from './tailscale-serve';

describe('tailscale-serve', () => {
  it('parses running Tailscale status JSON cleanly', () => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({
        BackendState: 'Running',
        Self: {
          DNSName: 'devbox.tail1234.ts.net.',
          TailscaleIPs: ['100.88.10.5', 'fd7a:115c:a1e0::1'],
        },
      }),
    );
    expect(parsed).toEqual({
      running: true,
      dnsName: 'devbox.tail1234.ts.net',
      httpsUrl: 'https://devbox.tail1234.ts.net',
      tailscaleIp: '100.88.10.5',
    });
  });

  it('gracefully reports not installed when tailscale binary is unavailable', async () => {
    const exec = vi.fn().mockRejectedValue(new Error('ENOENT'));
    const status = await detectTailscaleStatus(3101, exec);
    expect(status.installed).toBe(false);
    expect(status.running).toBe(false);
    expect(status.httpsUrl).toBeNull();
  });

  it('auto-configures tailscale serve --bg when Tailscale is running and port is not yet served', async () => {
    const exec = vi.fn(async (args: string[]) => {
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: 'rig.tail9.ts.net.', TailscaleIPs: ['100.70.1.2'] },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === 'status') {
        return { stdout: '{}', stderr: '' };
      }
      if (args[0] === 'serve' && args[1] === '--bg') {
        return { stdout: 'Available within your tailnet: https://rig.tail9.ts.net/', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await ensureTailscaleServe(3101, exec);
    expect(result.serveActive).toBe(true);
    expect(result.httpsUrl).toBe('https://rig.tail9.ts.net');
    expect(exec).toHaveBeenCalledWith(['serve', '--bg', 'http://127.0.0.1:3101'], 8_000);
  });

  it('surfaces one-click tailnet admin consent URL when Tailscale Serve is not enabled on tailnet', async () => {
    const exec = vi.fn(async (args: string[]) => {
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: 'rig.tail9.ts.net.', TailscaleIPs: ['100.70.1.2'] },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === 'status') return { stdout: '{}', stderr: '' };
      throw new Error('Serve is not enabled on your tailnet. Visit https://login.tailscale.com/f/serve?node=abc');
    });

    const result = await ensureTailscaleServe(3101, exec);
    expect(result.serveActive).toBe(false);
    expect(result.setupHint).toContain('https://login.tailscale.com/f/serve?node=abc');
    expect(isPortServedInTailscaleJson('{"Web":{"rig:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3101"}}}}}', 3101)).toBe(true);
    expect(isPortServedInTailscaleJson('{}', 3101)).toBe(false);
  });
});
