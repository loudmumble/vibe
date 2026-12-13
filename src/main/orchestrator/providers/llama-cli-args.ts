/**
 * Main-process validation for llama.cpp binary-mode extra CLI arguments.
 *
 * Because LlamaCppProvider spawns llama-cli directly (shell: false), argv tokens
 * are never shell-interpolated; this validator enforces array shape, bounds,
 * and rejects ASCII control characters before persisting or executing.
 */

export const MAX_LLAMA_CLI_ARGS = 128;
export const MAX_LLAMA_CLI_ARG_LENGTH = 4096;

export type SanitizeLlamaCliArgsResult =
  | { ok: true; args: string[] | undefined }
  | { ok: false; error: string };

export function sanitizeLlamaCliArgs(raw: unknown): SanitizeLlamaCliArgsResult {
  if (raw === undefined) {
    return { ok: true, args: undefined };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'llama.cpp extra CLI args must be an array of strings' };
  }
  if (raw.length > MAX_LLAMA_CLI_ARGS) {
    return { ok: false, error: `Too many llama.cpp extra CLI args (max ${MAX_LLAMA_CLI_ARGS})` };
  }

  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'Each llama.cpp extra CLI arg must be a string' };
    }
    if (item.length === 0) {
      return { ok: false, error: 'Empty llama.cpp extra CLI args are not allowed' };
    }
    if (item.length > MAX_LLAMA_CLI_ARG_LENGTH) {
      return { ok: false, error: `llama.cpp extra CLI arg exceeds maximum length (${MAX_LLAMA_CLI_ARG_LENGTH} chars)` };
    }
    if (/[\x00-\x1f\x7f]/.test(item)) {
      return { ok: false, error: 'llama.cpp extra CLI args cannot contain control characters or newlines' };
    }
    cleaned.push(item);
  }

  return { ok: true, args: cleaned };
}
