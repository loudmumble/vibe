/**
 * Mona exploit development tools — implements core algorithms from
 * Corelan's mona.py for use as AI agent tools.
 *
 * Provides: cyclic pattern generation/lookup, bad character set generation,
 * and exploit payload formatting helpers.
 *
 * Reference: mona.py (GDB/mona port)
 */

import type { ToolDefinition, ToolResult } from '../tool-registry';

// ─── Cyclic Pattern Algorithm ─────────────────────────────────────────────────
// De Bruijn sequence-based pattern (same algorithm as mona.py / pattern_create)

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';

/**
 * Generate a cyclic (De Bruijn-like) pattern of the given length.
 * Each 4-byte subsequence is unique, enabling precise EIP/RIP offset detection.
 */
function generatePattern(length: number): string {
  if (length <= 0 || length > 100000) {
    return '';
  }
  const chars: string[] = [];
  for (let u = 0; u < UPPER.length && chars.length < length; u++) {
    for (let l = 0; l < LOWER.length && chars.length < length; l++) {
      for (let d = 0; d < DIGITS.length && chars.length < length; d++) {
        chars.push(UPPER[u], LOWER[l], DIGITS[d]);
      }
    }
  }
  return chars.slice(0, length).join('');
}

/**
 * Find the offset of a 4-byte value within a cyclic pattern.
 * Accepts hex (0x41326241), ASCII string, or decimal register value.
 */
function findPatternOffset(value: string, patternLength: number): { offset: number; representation: string } | null {
  const pattern = generatePattern(patternLength);
  if (pattern.length === 0) return null;

  // Try as hex: 0x41326241 → convert to ASCII string
  let search = '';
  if (value.startsWith('0x') || value.startsWith('0X')) {
    const hex = value.slice(2).padStart(8, '0');
    // Convert hex to little-endian ASCII
    const bytes: string[] = [];
    for (let i = hex.length - 2; i >= 0; i -= 2) {
      const byte = parseInt(hex.slice(i, i + 2), 16);
      if (byte >= 32 && byte <= 126) {
        bytes.push(String.fromCharCode(byte));
      }
    }
    search = bytes.join('');
  } else if (/^\d+$/.test(value)) {
    // Decimal → hex → little-endian ASCII
    const num = parseInt(value, 10);
    const hex = num.toString(16).padStart(8, '0');
    const bytes: string[] = [];
    for (let i = hex.length - 2; i >= 0; i -= 2) {
      const byte = parseInt(hex.slice(i, i + 2), 16);
      if (byte >= 32 && byte <= 126) {
        bytes.push(String.fromCharCode(byte));
      }
    }
    search = bytes.join('');
  } else {
    // Direct ASCII
    search = value;
  }

  if (search.length === 0) return null;

  const offset = pattern.indexOf(search);
  if (offset === -1) return null;

  return { offset, representation: search };
}

// ─── Bad Characters ───────────────────────────────────────────────────────────

/**
 * Generate a bad character test string, excluding specified bytes.
 * Output formats: python (\\x00\\x01...), c (0x00,0x01,...), raw hex.
 */
function generateBadChars(exclude: number[], format: 'python' | 'c' | 'hex'): string {
  const chars: number[] = [];
  for (let i = 0; i < 256; i++) {
    if (!exclude.includes(i)) {
      chars.push(i);
    }
  }

  switch (format) {
    case 'python': {
      const lines: string[] = [];
      for (let i = 0; i < chars.length; i += 16) {
        const chunk = chars.slice(i, i + 16);
        lines.push('"' + chunk.map(c => `\\x${c.toString(16).padStart(2, '0')}`).join('') + '"');
      }
      return `badchars = (\n  ${lines.join(' +\n  ')}\n)`;
    }
    case 'c': {
      const hexes = chars.map(c => `0x${c.toString(16).padStart(2, '0')}`);
      const lines: string[] = [];
      for (let i = 0; i < hexes.length; i += 16) {
        lines.push('  ' + hexes.slice(i, i + 16).join(', '));
      }
      return `unsigned char badchars[] = {\n${lines.join(',\n')}\n};`;
    }
    case 'hex':
    default:
      return chars.map(c => c.toString(16).padStart(2, '0')).join('');
  }
}

// ─── Shellcode Encoder ────────────────────────────────────────────────────────

/**
 * Simple XOR encoder for shellcode that avoids specified bad characters.
 * Returns encoded shellcode + decoder stub.
 */
function xorEncodeShellcode(hexShellcode: string, badChars: number[]): { key: number; encoded: string; decoderStub: string } | null {
  // Parse hex shellcode
  const clean = hexShellcode.replace(/[\\x\s,0x]/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i += 2) {
    bytes.push(parseInt(clean.slice(i, i + 2), 16));
  }

  if (bytes.length === 0) return null;

  // Find a XOR key that doesn't produce any bad characters
  for (let key = 1; key < 256; key++) {
    if (badChars.includes(key)) continue;
    const encoded = bytes.map(b => b ^ key);
    const hasBadChar = encoded.some(b => badChars.includes(b));
    if (!hasBadChar) {
      const encodedHex = encoded.map(b => `\\x${b.toString(16).padStart(2, '0')}`).join('');
      return {
        key,
        encoded: encodedHex,
        decoderStub: [
          `; XOR decoder stub (key: 0x${key.toString(16).padStart(2, '0')})`,
          `; Shellcode length: ${bytes.length} bytes`,
          `jmp short call_decoder`,
          `decoder:`,
          `  pop esi`,
          `  xor ecx, ecx`,
          `  mov cl, ${bytes.length}`,
          `decode_loop:`,
          `  xor byte [esi], 0x${key.toString(16).padStart(2, '0')}`,
          `  inc esi`,
          `  loop decode_loop`,
          `  jmp short encoded_shellcode`,
          `call_decoder:`,
          `  call decoder`,
          `encoded_shellcode:`,
          `  db ${encodedHex}`,
        ].join('\n'),
      };
    }
  }

  return null; // No single-byte XOR key avoids all bad chars
}

// ─── Tool Definitions ─────────────────────────────────────────────────────────

export const monaPatternCreateTool: ToolDefinition = {
  id: 'mona_pattern_create',
  description: 'Generate a cyclic (De Bruijn) pattern for buffer overflow offset detection. Used like mona.py pattern_create.',
  parameters: [
    { name: 'length', type: 'number', description: 'Pattern length in bytes (max 100000)', required: true },
  ],
  execute: async (args: Record<string, unknown>) => {
    const length = Number(args.length) || 0;
    if (length <= 0 || length > 100000) {
      return { success: false, output: 'Length must be between 1 and 100000' };
    }
    const pattern = generatePattern(length);
    return {
      success: true,
      output: `Cyclic pattern (${pattern.length} bytes):\n${pattern}`,
      metadata: { length: pattern.length },
    };
  },
};

export const monaPatternOffsetTool: ToolDefinition = {
  id: 'mona_pattern_offset',
  description: 'Find the offset of a value within a cyclic pattern. Accepts hex (0x41326241), decimal, or ASCII. Used like mona.py pattern_offset.',
  parameters: [
    { name: 'value', type: 'string', description: 'Value to search for (hex 0x..., decimal, or ASCII)', required: true },
    { name: 'length', type: 'number', description: 'Pattern length to generate (default 20000)', required: false, default: 20000 },
  ],
  execute: async (args: Record<string, unknown>) => {
    const value = String(args.value || '');
    const length = Number(args.length) || 20000;

    if (!value) {
      return { success: false, output: 'Value is required' };
    }

    const result = findPatternOffset(value, length);
    if (!result) {
      return {
        success: false,
        output: `Value "${value}" not found in pattern of length ${length}`,
      };
    }

    return {
      success: true,
      output: [
        `Pattern offset found!`,
        `  Value:  ${value}`,
        `  ASCII:  ${result.representation}`,
        `  Offset: ${result.offset}`,
        ``,
        `Buffer layout:`,
        `  [padding: ${result.offset} bytes] [EIP/RIP: 4 bytes] [rest of buffer]`,
        ``,
        `Python exploit snippet:`,
        `  offset = ${result.offset}`,
        `  eip = b"\\xef\\xbe\\xad\\xde"  # Replace with target address`,
        `  payload = b"A" * offset + eip`,
      ].join('\n'),
      metadata: { offset: result.offset },
    };
  },
};

export const monaBadCharsTool: ToolDefinition = {
  id: 'mona_badchars',
  description: 'Generate a bad character test string (\\x01-\\xff), excluding specified bytes. Used like mona.py bytearray.',
  parameters: [
    { name: 'exclude', type: 'string', description: 'Comma-separated hex bytes to exclude (e.g. "00,0a,0d")', required: false, default: '00' },
    { name: 'format', type: 'string', description: 'Output format: python, c, or hex (default: python)', required: false, default: 'python' },
  ],
  execute: async (args: Record<string, unknown>) => {
    const excludeStr = String(args.exclude || '00');
    const format = (String(args.format || 'python')) as 'python' | 'c' | 'hex';

    const exclude = excludeStr.split(',').map(s => parseInt(s.trim(), 16)).filter(n => !isNaN(n) && n >= 0 && n <= 255);
    const result = generateBadChars(exclude, format);

    return {
      success: true,
      output: [
        `Bad characters (excluding: ${exclude.map(b => `0x${b.toString(16).padStart(2, '0')}`).join(', ')}):`,
        `Total bytes: ${256 - exclude.length}`,
        '',
        result,
      ].join('\n'),
      metadata: { excludeCount: exclude.length, totalChars: 256 - exclude.length },
    };
  },
};

export const monaXorEncodeTool: ToolDefinition = {
  id: 'mona_xor_encode',
  description: 'XOR-encode shellcode to avoid bad characters. Returns encoded payload + NASM decoder stub.',
  parameters: [
    { name: 'shellcode', type: 'string', description: 'Shellcode as hex string (e.g. "\\x31\\xc0\\x50...")', required: true },
    { name: 'badchars', type: 'string', description: 'Bad chars to avoid, comma-separated hex (e.g. "00,0a,0d")', required: false, default: '00' },
  ],
  execute: async (args: Record<string, unknown>) => {
    const shellcode = String(args.shellcode || '');
    const badStr = String(args.badchars || '00');
    const badChars = badStr.split(',').map(s => parseInt(s.trim(), 16)).filter(n => !isNaN(n) && n >= 0 && n <= 255);

    const result = xorEncodeShellcode(shellcode, badChars);
    if (!result) {
      return {
        success: false,
        output: 'Could not find a single-byte XOR key that avoids all bad characters. Try a multi-byte encoder or different bad char set.',
      };
    }

    return {
      success: true,
      output: [
        `XOR Encoder Result:`,
        `  Key:     0x${result.key.toString(16).padStart(2, '0')}`,
        `  Bad chars avoided: ${badChars.map(b => `0x${b.toString(16).padStart(2, '0')}`).join(', ')}`,
        '',
        '--- Encoded Shellcode ---',
        result.encoded,
        '',
        '--- NASM Decoder Stub ---',
        result.decoderStub,
      ].join('\n'),
      metadata: { xorKey: result.key },
    };
  },
};

/** All mona exploit development tools */
export const monaTools: ToolDefinition[] = [
  monaPatternCreateTool,
  monaPatternOffsetTool,
  monaBadCharsTool,
  monaXorEncodeTool,
];
