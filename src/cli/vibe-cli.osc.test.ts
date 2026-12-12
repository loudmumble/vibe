import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitAgentOsc, formatOsc7501, formatOsc7577 } from './vibe-cli';

describe('vibe-cli OSC 7501 / 7577 telemetry', () => {
  const origEnv = process.env.VIBE_NO_OSC_STATUS;

  afterEach(() => {
    if (origEnv === undefined) delete process.env.VIBE_NO_OSC_STATUS;
    else process.env.VIBE_NO_OSC_STATUS = origEnv;
  });

  it('formats OSC 7501 state sequences and sanitizes control chars / semicolons', () => {
    expect(formatOsc7501('working')).toBe('\x1b]7501;working\x07');
    expect(formatOsc7501('blocked', 'approval:bash;rm\n')).toBe('\x1b]7501;blocked;approval:bash rm\x07');
  });

  it('formats OSC 7577 session metadata sequences', () => {
    expect(formatOsc7577('sess-123', 'build', '/home/user/repo')).toBe(
      '\x1b]7577;sess-123;build;/home/user/repo\x07',
    );
    expect(formatOsc7577('')).toBe('');
  });

  it('emits only on TTY and respects VIBE_NO_OSC_STATUS=1', () => {
    const writes: string[] = [];
    const ttyStream = { isTTY: true, write: vi.fn((s: string) => { writes.push(s); return true; }) };
    const pipeStream = { isTTY: false, write: vi.fn() };

    delete process.env.VIBE_NO_OSC_STATUS;
    expect(emitAgentOsc(formatOsc7501('idle'), ttyStream)).toBe(true);
    expect(writes).toEqual(['\x1b]7501;idle\x07']);
    expect(emitAgentOsc(formatOsc7501('idle'), pipeStream)).toBe(false);
    expect(pipeStream.write).not.toHaveBeenCalled();

    process.env.VIBE_NO_OSC_STATUS = '1';
    expect(emitAgentOsc(formatOsc7501('working'), ttyStream)).toBe(false);
    expect(writes).toHaveLength(1);
  });
});
