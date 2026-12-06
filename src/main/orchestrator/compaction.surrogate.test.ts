import { describe, it, expect } from 'vitest';
import { stripLoneSurrogates } from './compaction';

// Matches any unpaired surrogate — the exact condition llama.cpp/nlohmann rejects.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('stripLoneSurrogates', () => {
  it('leaves plain ASCII untouched', () => {
    const s = '- [ ] build the dashboard';
    expect(stripLoneSurrogates(s)).toBe(s);
  });

  it('preserves a valid surrogate pair (📦 emoji)', () => {
    const s = '- [ ] 📦 package widget';
    expect(stripLoneSurrogates(s)).toBe(s);
    expect(LONE_SURROGATE.test(stripLoneSurrogates(s))).toBe(false);
  });

  it('replaces an orphaned LOW surrogate (the reported \\udce6 crash)', () => {
    // Tail half of 📦 (U+1F4E6 = 📦) left behind by a .slice() cut.
    const broken = '- [ ] \uDCE6';
    const fixed = stripLoneSurrogates(broken);
    expect(LONE_SURROGATE.test(fixed)).toBe(false);
    expect(fixed).toBe('- [ ] �');
  });

  it('replaces an orphaned HIGH surrogate (head-slice case)', () => {
    const broken = 'output \uD83D'; // leading half of an emoji left at the end
    const fixed = stripLoneSurrogates(broken);
    expect(LONE_SURROGATE.test(fixed)).toBe(false);
  });

  it('reproduces the real failure: slicing the history tail mid-emoji', () => {
    // A history blob whose last char before the cut is the high half of 📦.
    const history = 'x'.repeat(50) + '📦';
    // Cut so the kept tail starts on the LOW surrogate — exactly compaction.ts:261.
    const splitTail = history.slice(-1); // '\uDCE6', a lone low surrogate
    expect(LONE_SURROGATE.test(splitTail)).toBe(true); // confirms the bug exists pre-fix

    const safe = stripLoneSurrogates(splitTail);
    expect(LONE_SURROGATE.test(safe)).toBe(false);

    // And the sanitized string survives a strict round-trip (no lone surrogate remains).
    expect(() => JSON.parse(JSON.stringify({ content: safe }))).not.toThrow();
    expect(LONE_SURROGATE.test(JSON.stringify({ content: safe }))).toBe(false);
  });
});
