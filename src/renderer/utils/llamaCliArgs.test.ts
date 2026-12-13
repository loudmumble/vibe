import { describe, expect, it } from 'vitest';
import {
  QWEN4_ENGRAM_OFFLOAD_ARGS,
  formatLlamaCliArgs,
  getEngramPlePath,
  hasQwen4EngramOffload,
  parseLlamaCliArgs,
  setEngramPlePath,
  toggleQwen4EngramOffload,
} from './llamaCliArgs';

describe('llamaCliArgs parser, formatter, and Qwen4 Engram helpers', () => {
  it('parses standard flags and quoted paths containing spaces', () => {
    const res = parseLlamaCliArgs(
      '-ngl 99 --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU --ple "/home/user/my models/Qwen4 engram.gguf"',
    );
    expect(res).toEqual({
      ok: true,
      args: [
        '-ngl',
        '99',
        '--load-mode',
        'mmap',
        '--lazy-mode',
        'on',
        '-ot',
        'per_layer_token_embd=CPU',
        '--ple',
        '/home/user/my models/Qwen4 engram.gguf',
      ],
    });

    if (res.ok) {
      const roundTripped = parseLlamaCliArgs(formatLlamaCliArgs(res.args));
      expect(roundTripped).toEqual(res);
    }
  });

  it('toggles Qwen4 Engram SSD offload flags without duplicating or clobbering unrelated args', () => {
    const base = ['-ngl', '99', '--ple', '/models/engram-Q8_0.gguf'];
    expect(hasQwen4EngramOffload(base)).toBe(false);

    const enabled = toggleQwen4EngramOffload(base, true);
    expect(hasQwen4EngramOffload(enabled)).toBe(true);
    expect(enabled).toEqual([...base, ...QWEN4_ENGRAM_OFFLOAD_ARGS]);

    // Toggling ON again is idempotent
    expect(toggleQwen4EngramOffload(enabled, true)).toEqual(enabled);

    // Toggling OFF removes only the Engram offload flags
    const disabled = toggleQwen4EngramOffload(enabled, false);
    expect(hasQwen4EngramOffload(disabled)).toBe(false);
    expect(disabled).toEqual(base);
  });

  it('recognizes = and --override-tensor variants when toggling Engram offload', () => {
    const alt = ['--load-mode=mmap', '--lazy-mode=on', '--override-tensor=per_layer_token_embd=CPU', '-ngl', '99'];
    expect(hasQwen4EngramOffload(alt)).toBe(true);
    expect(toggleQwen4EngramOffload(alt, false)).toEqual(['-ngl', '99']);
  });

  it('reads, updates, and clears --ple Engram table paths cleanly', () => {
    const initial = ['-ngl', '99'];
    expect(getEngramPlePath(initial)).toBe('');

    const withPle = setEngramPlePath(initial, '/mnt/ssd/engram Q8_0.gguf');
    expect(withPle).toEqual(['-ngl', '99', '--ple', '/mnt/ssd/engram Q8_0.gguf']);
    expect(getEngramPlePath(withPle)).toBe('/mnt/ssd/engram Q8_0.gguf');

    const replaced = setEngramPlePath(withPle, '/mnt/ssd/engram-BF16.gguf');
    expect(replaced).toEqual(['-ngl', '99', '--ple', '/mnt/ssd/engram-BF16.gguf']);

    const cleared = setEngramPlePath(replaced, '   ');
    expect(cleared).toEqual(['-ngl', '99']);
  });

  it('rejects unclosed quotes, trailing backslashes, control characters, empty tokens, and excessive arg counts', () => {
    expect(parseLlamaCliArgs('--ple "/unclosed/path.gguf').ok).toBe(false);
    expect(parseLlamaCliArgs("--ple '/unclosed/path.gguf").ok).toBe(false);
    expect(parseLlamaCliArgs('--ple /path\\').ok).toBe(false);
    expect(parseLlamaCliArgs('--load-mode mmap\n--lazy-mode on').ok).toBe(false);
    expect(parseLlamaCliArgs('--ple \u0000evil').ok).toBe(false);
    expect(parseLlamaCliArgs('--ple ""').ok).toBe(false);

    const tooMany = Array.from({ length: 129 }, (_, i) => `--arg${i}`).join(' ');
    expect(parseLlamaCliArgs(tooMany).ok).toBe(false);
  });
});
