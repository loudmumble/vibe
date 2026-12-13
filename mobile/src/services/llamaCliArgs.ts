/**
 * llama.cpp CLI argument parser, formatter, and Qwen4 Engram helpers (Mobile).
 *
 * Mirrors src/renderer/utils/llamaCliArgs.ts so Mobile Remote Settings can
 * inspect and update Desktop's binary-mode llama.cpp CLI arguments and Engram
 * flags over RPC.
 */

export const QWEN4_ENGRAM_OFFLOAD_ARGS = [
  '--load-mode',
  'mmap',
  '--lazy-mode',
  'on',
  '-ot',
  'per_layer_token_embd=CPU',
] as const;

export const MAX_LLAMA_CLI_ARGS = 128;
export const MAX_LLAMA_CLI_ARG_LENGTH = 4096;

export type ParseLlamaCliArgsResult =
  | { ok: true; args: string[] }
  | { ok: false; error: string };

export function parseLlamaCliArgs(raw: string): ParseLlamaCliArgsResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Extra CLI arguments must be a string' };
  }
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: 'Extra CLI arguments cannot contain newlines or control characters' };
  }

  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[i + 1];
        i++;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        if (current.length > MAX_LLAMA_CLI_ARG_LENGTH) {
          return { ok: false, error: `Argument exceeds maximum length (${MAX_LLAMA_CLI_ARG_LENGTH} chars)` };
        }
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= raw.length) {
        return { ok: false, error: 'Trailing backslash in extra CLI arguments' };
      }
      current += raw[i + 1];
      inToken = true;
      i++;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, error: `Unclosed ${quote === '"' ? 'double' : 'single'} quote in extra CLI arguments` };
  }

  if (inToken) {
    if (current.length > MAX_LLAMA_CLI_ARG_LENGTH) {
      return { ok: false, error: `Argument exceeds maximum length (${MAX_LLAMA_CLI_ARG_LENGTH} chars)` };
    }
    args.push(current);
  }

  if (args.length > MAX_LLAMA_CLI_ARGS) {
    return { ok: false, error: `Too many extra CLI arguments (max ${MAX_LLAMA_CLI_ARGS})` };
  }

  if (args.some((a) => a.length === 0)) {
    return { ok: false, error: 'Empty quoted arguments are not allowed' };
  }

  return { ok: true, args };
}

export function formatLlamaCliArgs(args?: readonly string[] | null): string {
  if (!Array.isArray(args) || args.length === 0) return '';
  return args
    .filter((a): a is string => typeof a === 'string' && a.length > 0)
    .map((arg) => {
      if (/[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(' ');
}

function hasFlagValue(args: readonly string[], flags: readonly string[], expectedValue: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    for (const flag of flags) {
      if (token === flag && i + 1 < args.length && args[i + 1] === expectedValue) {
        return true;
      }
      if (token === `${flag}=${expectedValue}`) {
        return true;
      }
    }
  }
  return false;
}

function removeFlagValue(args: readonly string[], flags: readonly string[], expectedValue: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    let matched = false;
    for (const flag of flags) {
      if (token === flag && i + 1 < args.length && args[i + 1] === expectedValue) {
        i++;
        matched = true;
        break;
      }
      if (token === `${flag}=${expectedValue}`) {
        matched = true;
        break;
      }
    }
    if (!matched) out.push(token);
  }
  return out;
}

export function hasQwen4EngramOffload(args: readonly string[]): boolean {
  return (
    hasFlagValue(args, ['--load-mode'], 'mmap') &&
    hasFlagValue(args, ['--lazy-mode'], 'on') &&
    hasFlagValue(args, ['-ot', '--override-tensor'], 'per_layer_token_embd=CPU')
  );
}

export function toggleQwen4EngramOffload(args: readonly string[], enable: boolean): string[] {
  if (!enable) {
    let next = removeFlagValue(args, ['--load-mode'], 'mmap');
    next = removeFlagValue(next, ['--lazy-mode'], 'on');
    next = removeFlagValue(next, ['-ot', '--override-tensor'], 'per_layer_token_embd=CPU');
    return next;
  }

  const next = [...args];
  if (!hasFlagValue(next, ['--load-mode'], 'mmap')) {
    next.push('--load-mode', 'mmap');
  }
  if (!hasFlagValue(next, ['--lazy-mode'], 'on')) {
    next.push('--lazy-mode', 'on');
  }
  if (!hasFlagValue(next, ['-ot', '--override-tensor'], 'per_layer_token_embd=CPU')) {
    next.push('-ot', 'per_layer_token_embd=CPU');
  }
  return next;
}

export function getEngramPlePath(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--ple' && i + 1 < args.length) {
      return args[i + 1];
    }
    if (token.startsWith('--ple=')) {
      return token.slice('--ple='.length);
    }
  }
  return '';
}

export function setEngramPlePath(args: readonly string[], plePath: string): string[] {
  const next: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--ple') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }
    if (token.startsWith('--ple=')) {
      continue;
    }
    next.push(token);
  }
  if (plePath.trim()) {
    next.push('--ple', plePath);
  }
  return next;
}
