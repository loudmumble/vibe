import { describe, expect, it } from 'vitest';
import type { ToolDefinition } from './tool-registry';
import {
  stripInvisibleUnicode,
  suggestSimilarToolNames,
  trimToolDescription,
  validateToolArgs,
} from './tool-sanitize';

const SAMPLE_TOOL: ToolDefinition = {
  id: 'read_file',
  description: 'Read a file',
  parameters: [
    { name: 'path', type: 'string', description: 'File path', required: true },
    { name: 'offset', type: 'number', description: 'Start line', required: false },
    { name: 'limit', type: 'number', description: 'Line count', required: false },
  ],
  execute: async () => ({ success: true, output: '' }),
};

describe('tool-sanitize', () => {
  it('strips zero-width, bidi override, and Unicode tag characters while preserving normal text', () => {
    const poisoned = 'hello\u200Bworld\u202Eevil\uFEFF\uDB40\uDC20ok\n\t日本語';
    expect(stripInvisibleUnicode(poisoned)).toBe('helloworldevilok\n\t日本語');
  });

  it('preserves U+200C (ZWNJ), U+200D (ZWJ), and math operators U+2061-U+2064 while stripping isolates/tags', () => {
    const persian = 'می\u200Cروم';
    const familyEmoji = '👨\u200D👩\u200D👧\u200D👦';
    const mathOps = 'f\u2061(x) 2\u2062x a\u2063b 1\u20642';
    expect(stripInvisibleUnicode(persian)).toBe(persian);
    expect(stripInvisibleUnicode(familyEmoji)).toBe(familyEmoji);
    expect(stripInvisibleUnicode(mathOps)).toBe(mathOps);
    expect(stripInvisibleUnicode(`${persian}\u202E ${familyEmoji}\u2060\u2066\u2069\uDB40\uDC20`)).toBe(`${persian} ${familyEmoji}`);
  });

  it('rejects missing required parameters and unknown parameter names with valid-param list', () => {
    const missing = validateToolArgs(SAMPLE_TOOL, {});
    expect(missing.valid).toBe(false);
    expect(missing.missingRequired).toEqual(['path']);
    expect(missing.error).toContain('path (required)');

    const unknown = validateToolArgs(SAMPLE_TOOL, { path: 'a.ts', file_path: 'b.ts' });
    expect(unknown.valid).toBe(false);
    expect(unknown.unknownKeys).toEqual(['file_path']);
    expect(unknown.error).toContain('Unknown parameter(s): file_path');
    expect(unknown.error).toContain('Valid parameters: path (required), offset, limit');

    const ok = validateToolArgs(SAMPLE_TOOL, { path: 'a.ts', offset: 1 });
    expect(ok.valid).toBe(true);
  });

  it('suggests closest tool names on typos', () => {
    const known = ['read_file', 'write_file', 'edit_file', 'bash', 'search_files'];
    expect(suggestSimilarToolNames('read_flie', known)).toContain('read_file');
    expect(suggestSimilarToolNames('edti_file', known)).toContain('edit_file');
    expect(suggestSimilarToolNames('completely_unrelated_zzz_tool', known)).toEqual([]);
  });

  it('compacts overly verbose descriptions while leaving short ones untouched', () => {
    const short = 'Read a file from disk.';
    expect(trimToolDescription(short)).toBe(short);

    const verbose = 'Read   a\n\nfile   '.repeat(80);
    const trimmed = trimToolDescription(verbose, 300);
    expect(trimmed.length).toBeLessThanOrEqual(300);
    expect(trimmed.endsWith('…')).toBe(true);
  });
});
