/**
 * Tests for agent-loop.ts — pure function testing (extractConfidence, regex patterns)
 *
 * Note: AgentLoop class itself requires full Electron context. We test the exported
 * pure functions and verify the regex patterns used for completion detection,
 * bash read-only classification, and tool call extraction.
 */
import { describe, it, expect } from 'vitest';
import { extractConfidence, DEFAULT_CONFIDENCE_GATE, AgentLoop, isBashReadOnlyCommand } from './agent-loop';

// ─── extractConfidence ──────────────────────────────────────────────────────

describe('extractConfidence', () => {
  it('should parse numeric confidence: 0.85', () => {
    expect(extractConfidence('confidence: 0.85')).toBe(0.85);
  });

  it('should parse numeric confidence:0.9 (no space)', () => {
    expect(extractConfidence('confidence:0.9')).toBe(0.9);
  });

  it('should parse percentage as decimal (confidence: 85)', () => {
    expect(extractConfidence('confidence: 85')).toBe(0.85);
  });

  it('should cap at 1.0', () => {
    expect(extractConfidence('confidence: 150')).toBe(1);
  });

  it('should parse bracket percentage [confidence: 85%]', () => {
    expect(extractConfidence('[confidence: 85%]')).toBe(0.85);
  });

  it('should parse word: high', () => {
    expect(extractConfidence('Confidence: high')).toBe(0.9);
  });

  it('should parse word: medium', () => {
    expect(extractConfidence('Confidence: medium')).toBe(0.6);
  });

  it('should parse word: low', () => {
    expect(extractConfidence('Confidence: low')).toBe(0.3);
  });

  it('should default to 0.7 when no marker found', () => {
    expect(extractConfidence('no confidence info here')).toBe(0.7);
  });

  it('should handle case insensitivity', () => {
    expect(extractConfidence('CONFIDENCE: HIGH')).toBe(0.9);
    expect(extractConfidence('CONFIDENCE: 0.95')).toBe(0.95);
  });

  it('should find confidence in multi-line text', () => {
    const text = 'The analysis is complete.\nconfidence: 0.92\nHere are the results.';
    expect(extractConfidence(text)).toBe(0.92);
  });
});

// ─── DEFAULT_CONFIDENCE_GATE ────────────────────────────────────────────────

describe('DEFAULT_CONFIDENCE_GATE', () => {
  it('should have reasonable thresholds', () => {
    expect(DEFAULT_CONFIDENCE_GATE.autoExecuteThreshold).toBeGreaterThan(0);
    expect(DEFAULT_CONFIDENCE_GATE.autoExecuteThreshold).toBeLessThan(1);
  });

  it('should be disabled by default (user opt-in)', () => {
    expect(DEFAULT_CONFIDENCE_GATE.enabled).toBe(false);
  });

  it('should always confirm bash and write_file', () => {
    expect(DEFAULT_CONFIDENCE_GATE.alwaysConfirmTools).toContain('bash');
    expect(DEFAULT_CONFIDENCE_GATE.alwaysConfirmTools).toContain('write_file');
  });
});

// ─── Completion Signal Patterns ─────────────────────────────────────────────
// These test the exact patterns used in agent-loop.ts completion detection

describe('Completion signal patterns', () => {
  const completionSignals = [
    'all tasks completed',
    'all tasks are complete',
    'i have completed the task',
    'i have completed all',
    'i\'ve completed the task',
    'i\'ve completed all',
    'implementation is complete',
    'all changes are complete',
    'all requested changes',
  ];

  it('each signal should match when present in text', () => {
    for (const signal of completionSignals) {
      const text = `Some preceding text. ${signal}. Some following text.`;
      const lowerText = text.toLowerCase();
      const matched = completionSignals.filter(s => lowerText.includes(s));
      expect(matched.length, `Signal "${signal}" should match`).toBeGreaterThanOrEqual(1);
    }
  });

  it('should NOT match partial/operation-level signals', () => {
    const falsePositives = [
      'the search has been completed',
      'file read completed',
      'grep completed successfully',
    ];
    for (const fp of falsePositives) {
      const matched = completionSignals.filter(s => fp.toLowerCase().includes(s));
      expect(matched.length, `"${fp}" should NOT match any completion signal`).toBe(0);
    }
  });
});

// ─── isBashReadOnly Pattern ─────────────────────────────────────────────────
// Replicating the exact regex from agent-loop.ts for testing

describe('isBashReadOnly pattern', () => {
  const isBashReadOnly = isBashReadOnlyCommand;

  it('should classify cat as read-only', () => {
    expect(isBashReadOnly('cat /etc/hostname')).toBe(true);
  });

  it('should classify ls as read-only', () => {
    expect(isBashReadOnly('ls -la /tmp')).toBe(true);
  });

  it('should classify piped read-only commands', () => {
    expect(isBashReadOnly('cat file.txt | head -10')).toBe(true);
    expect(isBashReadOnly('ls -la | wc -l')).toBe(true);
  });

  it('should preserve /dev/null and fd-duplication exemptions', () => {
    expect(isBashReadOnly('ls -la 2>/dev/null')).toBe(true);
    expect(isBashReadOnly('printf x>/dev/null')).toBe(true);
    expect(isBashReadOnly('cat file.txt 2>&1 | head -5')).toBe(true);
  });

  it('should NOT classify file redirections or heredocs as read-only', () => {
    expect(isBashReadOnly('printf x>>notes.txt')).toBe(false);
    expect(isBashReadOnly('echo hi > out.txt')).toBe(false);
    expect(isBashReadOnly("cat << 'EOF' > foo.ts\nconst x = 1;\nEOF")).toBe(false);
  });

  it('should NOT classify rm as read-only', () => {
    expect(isBashReadOnly('rm -rf /tmp/foo')).toBe(false);
  });

  it('should NOT classify commands with && chaining', () => {
    expect(isBashReadOnly('cat file.txt && rm file.txt')).toBe(false);
  });

  it('should NOT classify commands with || chaining', () => {
    expect(isBashReadOnly('cat file.txt || echo failed')).toBe(false);
  });

  it('should NOT classify commands with ; chaining', () => {
    expect(isBashReadOnly('cat file.txt; rm file.txt')).toBe(false);
  });

  it('should NOT classify commands with subshells', () => {
    expect(isBashReadOnly('cat $(find /tmp -name "*.txt")')).toBe(false);
  });

  it('should NOT classify commands with backticks', () => {
    expect(isBashReadOnly('cat `find /tmp`')).toBe(false);
  });

  it('should classify sha256sum as read-only', () => {
    expect(isBashReadOnly('sha256sum /tmp/file.bin')).toBe(true);
  });

  it('should classify echo as read-only', () => {
    expect(isBashReadOnly('echo hello world')).toBe(true);
  });

  it('should NOT classify npm/npx as read-only', () => {
    expect(isBashReadOnly('npm run build')).toBe(false);
    expect(isBashReadOnly('npx tsc --noEmit')).toBe(false);
  });
});

// ─── Tool Call Extraction Patterns ──────────────────────────────────────────
// Testing the regex patterns used in extractToolCallsFromText

describe('Tool call extraction patterns', () => {
  it('should match JSON tool call in code fence', () => {
    const text = '```json\n{"tool": "read_file", "args": {"path": "/tmp/test.txt"}}\n```';
    const codeFenceRegex = /```(?:json)?\s*\n?([\s\S]*?)```/g;
    const match = codeFenceRegex.exec(text);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1].trim());
    expect(parsed.tool).toBe('read_file');
    expect(parsed.args.path).toBe('/tmp/test.txt');
  });

  it('should match Qwen3-Coder XML format', () => {
    const text = '<tool_call><function=read_file><parameter=path>/tmp/test.txt</parameter></function></tool_call>';
    const qwenXmlRegex = /<tool_call>\s*<function=(\w+)>([\s\S]*?)<\/function>\s*<\/tool_call>/g;
    const match = qwenXmlRegex.exec(text);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('read_file');
    const paramsBlock = match![2];
    const paramRegex = /<parameter=(\w+)>([\s\S]*?)<\/parameter>/g;
    const paramMatch = paramRegex.exec(paramsBlock);
    expect(paramMatch).not.toBeNull();
    expect(paramMatch![1]).toBe('path');
    expect(paramMatch![2].trim()).toBe('/tmp/test.txt');
  });

  it('should match generic XML tool_call format', () => {
    const text = '<tool_call>\n{"tool": "bash", "args": {"command": "ls"}}\n</tool_call>';
    const xmlRegex = /<(?:tool_call|tool)>\s*([\s\S]*?)\s*<\/(?:tool_call|tool)>/g;
    const match = xmlRegex.exec(text);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![1].trim());
    expect(parsed.tool).toBe('bash');
  });

  it('should match raw JSON with {"tool":...} pattern', () => {
    const text = 'I will read the file. {"tool": "read_file", "args": {"path": "src/main.ts"}} Done.';
    const toolJsonPattern = /\{\s*"tool"\s*:/g;
    const match = toolJsonPattern.exec(text);
    expect(match).not.toBeNull();
    expect(match!.index).toBeGreaterThan(0);
  });

  it('balanced JSON extraction should handle nested objects', () => {
    // Replicate extractBalancedJson logic
    function extractBalancedJson(text: string, startIdx: number): string | null {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = startIdx; i < text.length; i++) {
        const ch = text[i];
        if (escaped) { escaped = false; continue; }
        if (ch === '\\' && inString) { escaped = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') depth++;
        if (ch === '}') { depth--; if (depth === 0) return text.slice(startIdx, i + 1); }
      }
      return null;
    }

    const text = 'prefix {"tool": "edit_file", "args": {"path": "x.ts", "content": "const a = {b: 1};"}} suffix';
    const idx = text.indexOf('{"tool"');
    const result = extractBalancedJson(text, idx);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result!);
    expect(parsed.tool).toBe('edit_file');
  });
});

// ─── Doom Loop Detection Pattern ────────────────────────────────────────────

describe('Doom loop detection', () => {
  const DOOM_LOOP_THRESHOLD = 3;

  it('should detect 3 identical signatures in a row', () => {
    const signatures = ['read_file:/tmp/a', 'read_file:/tmp/a', 'read_file:/tmp/a'];
    const last3 = signatures.slice(-DOOM_LOOP_THRESHOLD);
    const allSame = last3.every(s => s === last3[0]);
    expect(allSame).toBe(true);
  });

  it('should NOT trigger with different signatures', () => {
    const signatures = ['read_file:/tmp/a', 'read_file:/tmp/b', 'read_file:/tmp/a'];
    const last3 = signatures.slice(-DOOM_LOOP_THRESHOLD);
    const allSame = last3.every(s => s === last3[0]);
    expect(allSame).toBe(false);
  });
});

// ─── extractToolCallsFromText: robustness (Finding 1) ────────────────────────
describe('extractToolCallsFromText — XML robustness', () => {
  const TOOLS = ['read_file', 'write_file', 'edit_file', 'bash', 'list_dir'];

  it('extracts write_file even when the closing </write_file> tag is MISSING', () => {
    // The exact transcript failure: large content body, model omits </write_file>.
    const text = '<write_file> <path>/tmp/config.example.json</path> <content>hello world\nsecond line</content>';
    const calls = AgentLoop.extractToolCallsFromText(text, TOOLS);
    expect(calls.length).toBe(1);
    expect(calls[0].function.name).toBe('write_file');
    const args = calls[0].function.arguments as Record<string, unknown>;
    expect(args.path).toBe('/tmp/config.example.json');
    expect(args.content).toBe('hello world\nsecond line');
  });

  it('keeps JSON-valued <content> as a STRING (no object coercion / file corruption)', () => {
    const text = '<write_file><path>/tmp/c.json</path><content>{"a": 1, "b": [2, 3]}</content></write_file>';
    const calls = AgentLoop.extractToolCallsFromText(text, TOOLS);
    expect(calls.length).toBe(1);
    const args = calls[0].function.arguments as Record<string, unknown>;
    expect(typeof args.content).toBe('string');
    expect(args.content).toBe('{"a": 1, "b": [2, 3]}');
  });

  it('still extracts a well-formed nested-XML write_file (no regression)', () => {
    const text = '<write_file><path>/tmp/a.txt</path><content>data</content></write_file>';
    const calls = AgentLoop.extractToolCallsFromText(text, TOOLS);
    expect(calls.length).toBe(1);
    expect(calls[0].function.name).toBe('write_file');
    expect((calls[0].function.arguments as Record<string, unknown>).content).toBe('data');
  });

  it('does NOT treat prose with unclosed non-tool tags as a tool call', () => {
    const text = 'Here is some <thinking> analysis and a <div> note without close tags.';
    const calls = AgentLoop.extractToolCallsFromText(text, TOOLS);
    expect(calls.length).toBe(0);
  });

  it('lenient pass requires a known tool name (gated by validToolNames)', () => {
    const text = '<not_a_tool> <path>/tmp/x</path> <content>y</content>';
    const calls = AgentLoop.extractToolCallsFromText(text, TOOLS);
    expect(calls.length).toBe(0);
  });
});
