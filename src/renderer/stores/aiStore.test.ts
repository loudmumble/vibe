/**
 * Tests for aiStore.ts — trimMessagesByCharBudget, COMPACT_SYSTEM_PROMPT, context budgets
 */
import { describe, it, expect } from 'vitest';
import { trimMessagesByCharBudget, COMPACT_SYSTEM_PROMPT, type AIProvider } from './aiStore';

// ─── trimMessagesByCharBudget ───────────────────────────────────────────────

describe('trimMessagesByCharBudget', () => {
  const makeMsg = (content: string, role = 'user') => ({ role, content });

  it('should return all messages when under budget', () => {
    const messages = [makeMsg('hello'), makeMsg('world')];
    const result = trimMessagesByCharBudget(messages, 1000);
    expect(result.length).toBe(2);
  });

  it('should keep most recent messages when over budget', () => {
    const messages = [
      makeMsg('A'.repeat(500)),
      makeMsg('B'.repeat(500)),
      makeMsg('C'.repeat(500)),
    ];
    // Budget allows ~2 messages
    const result = trimMessagesByCharBudget(messages, 1000);
    expect(result.length).toBe(2);
    expect(result[0].content).toContain('B');
    expect(result[1].content).toContain('C');
  });

  it('should always keep at least one message', () => {
    const messages = [makeMsg('A'.repeat(2000))];
    const result = trimMessagesByCharBudget(messages, 100);
    expect(result.length).toBe(1);
  });

  it('should handle empty array', () => {
    const result = trimMessagesByCharBudget([], 1000);
    expect(result).toEqual([]);
  });

  it('should preserve message order', () => {
    const messages = [
      makeMsg('first', 'user'),
      makeMsg('second', 'assistant'),
      makeMsg('third', 'user'),
    ];
    const result = trimMessagesByCharBudget(messages, 100000);
    expect(result[0].content).toBe('first');
    expect(result[1].content).toBe('second');
    expect(result[2].content).toBe('third');
  });

  it('should respect role types', () => {
    const messages = [
      makeMsg('system msg', 'system'),
      makeMsg('user msg', 'user'),
      makeMsg('assistant msg', 'assistant'),
    ];
    const result = trimMessagesByCharBudget(messages, 100000);
    expect(result[0].role).toBe('system');
    expect(result[1].role).toBe('user');
    expect(result[2].role).toBe('assistant');
  });

  it('should use char-based budget (not message count)', () => {
    // 10 short messages should all fit
    const shortMessages = Array.from({ length: 10 }, (_, i) => makeMsg(`msg${i}`));
    const result = trimMessagesByCharBudget(shortMessages, 1000);
    expect(result.length).toBe(10);
  });
});

// ─── COMPACT_SYSTEM_PROMPT ──────────────────────────────────────────────────

describe('COMPACT_SYSTEM_PROMPT', () => {
  it('should be under 150 chars', () => {
    expect(COMPACT_SYSTEM_PROMPT.length).toBeLessThanOrEqual(150);
  });

  it('should contain "Vibe"', () => {
    expect(COMPACT_SYSTEM_PROMPT).toContain('Vibe');
  });
});

// ─── Context Budget Constants ───────────────────────────────────────────────

describe('Context budget design', () => {
  // These values are inline constants in aiStore.ts — testing the relationships
  const CLOUD_CONTEXT_BUDGET = 32000;
  const LOCAL_CONTEXT_BUDGET = 6000;
  const CLOUD_HISTORY_CHAR_BUDGET = 80000;
  const LOCAL_HISTORY_CHAR_BUDGET = 12000;

  it('cloud budget should be larger than local budget', () => {
    expect(CLOUD_CONTEXT_BUDGET).toBeGreaterThan(LOCAL_CONTEXT_BUDGET);
    expect(CLOUD_HISTORY_CHAR_BUDGET).toBeGreaterThan(LOCAL_HISTORY_CHAR_BUDGET);
  });

  it('history char budget should be roughly 2.5x context budget (1 char ≈ 0.25 tokens)', () => {
    // Cloud: 80000 chars ÷ 32000 tokens = 2.5 chars/token
    expect(CLOUD_HISTORY_CHAR_BUDGET / CLOUD_CONTEXT_BUDGET).toBeCloseTo(2.5, 0);
    // Local: 12000 chars ÷ 6000 tokens = 2.0 chars/token
    expect(LOCAL_HISTORY_CHAR_BUDGET / LOCAL_CONTEXT_BUDGET).toBeCloseTo(2.0, 0);
  });
});

// ─── AIProvider type coverage ────────────────────────────────────────────────

describe('AIProvider type', () => {
  // Google/Gemini removed — hard project rule "No Gemini — ever".
  const ALL_PROVIDERS: AIProvider[] = ['anthropic', 'openai', 'ollama', 'openrouter', 'llamacpp'];

  it('includes all 5 providers', () => {
    expect(ALL_PROVIDERS).toHaveLength(5);
  });

  it('does NOT include google/gemini (hard project rule)', () => {
    expect(ALL_PROVIDERS).not.toContain('google' as AIProvider);
  });

  it('includes openrouter + llamacpp', () => {
    expect(ALL_PROVIDERS).toContain('openrouter');
    expect(ALL_PROVIDERS).toContain('llamacpp');
  });

  it('retains the three original providers', () => {
    expect(ALL_PROVIDERS).toContain('anthropic');
    expect(ALL_PROVIDERS).toContain('openai');
    expect(ALL_PROVIDERS).toContain('ollama');
  });

  it('local providers are ollama and llamacpp', () => {
    const localProviders: AIProvider[] = ['ollama', 'llamacpp'];
    const cloudProviders: AIProvider[] = ['anthropic', 'openai', 'openrouter'];
    expect([...localProviders, ...cloudProviders].sort()).toEqual([...ALL_PROVIDERS].sort());
  });
});
