/**
 * Error description that keeps the underlying cause.
 *
 * Node's fetch() rejects with a bare `TypeError: fetch failed` and puts the real
 * reason (ECONNREFUSED, ENOTFOUND, a header/body timeout, a TLS error) on
 * `err.cause`. Reading only `err.message` therefore surfaces "fetch failed" with
 * nothing to act on. `describeError` appends the cause chain so the UI and the log
 * say what actually went wrong, e.g.
 *
 *   fetch failed (connect ECONNREFUSED 127.0.0.1:11434)
 *
 * The original message is always kept as the prefix, so callers that match on it
 * (the retry checks look for "fetch failed") behave exactly as before.
 */

const MAX_CAUSE_DEPTH = 3;
const MAX_AGGREGATED = 2;

function readProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined;
  return Reflect.get(target, key);
}

function describeSingle(cause: unknown): string {
  if (typeof cause === 'string') return cause.trim();
  if (typeof cause !== 'object' || cause === null) return '';

  const rawMessage = readProp(cause, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  const rawCode = readProp(cause, 'code');
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';

  if (message && code && !message.includes(code)) return code + ': ' + message;
  if (message) return message;
  if (code) return code;

  const rawName = readProp(cause, 'name');
  return typeof rawName === 'string' && rawName !== 'Error' ? rawName : '';
}

function describeCause(cause: unknown): string {
  // Dual-stack connects reject with an AggregateError whose own message is empty;
  // the useful text is on the per-address errors.
  const nested = readProp(cause, 'errors');
  if (Array.isArray(nested) && nested.length > 0) {
    const inner: string[] = [];
    for (const item of nested) {
      const text = describeSingle(item);
      if (text && !inner.includes(text)) inner.push(text);
      if (inner.length >= MAX_AGGREGATED) break;
    }
    if (inner.length > 0) return inner.join('; ');
  }
  return describeSingle(cause);
}

export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);

  const base = err.message;
  const details: string[] = [];
  const seen = new Set<unknown>([err]);

  let cause = readProp(err, 'cause');
  while (cause !== undefined && cause !== null && !seen.has(cause) && seen.size <= MAX_CAUSE_DEPTH) {
    seen.add(cause);
    const text = describeCause(cause);
    if (text && !base.includes(text) && !details.includes(text)) details.push(text);
    cause = readProp(cause, 'cause');
  }

  return details.length > 0 ? base + ' (' + details.join(' <- ') + ')' : base;
}
