/**
 * POSIX single-quote helper for safe shell argument interpolation.
 * Wraps the value in single quotes and escapes any embedded single quotes.
 */
export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * Validates a process ID as a strict positive base-10 integer string.
 */
export function parseValidPid(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Validates a hexadecimal (or 0x-prefixed) memory address and returns its
 * safe base-10 string representation for use with `dd skip=`.
 */
export function parseValidHexAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^(?:0[xX])?[0-9a-fA-F]+$/.test(trimmed)) return null;
  const hex = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed : `0x${trimmed}`;
  try {
    return BigInt(hex).toString(10);
  } catch {
    return null;
  }
}

/**
 * Validates and clamps a positive integer count/offset.
 */
export function clampSafeInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
