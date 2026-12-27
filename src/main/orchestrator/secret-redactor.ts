/**
 * secret-redactor.ts — pervasive secret masking across tool outputs, spill files,
 * reasoning traces, approval previews, and exported session transcripts.
 *
 * Defaults to enabled (`isSecretRedactionEnabled() === true`) and respects an
 * optional Settings opt-out for local security/RE sessions (`setSecretRedactionEnabled`).
 * Cloud-bound exports or explicitly forced calls can pass `{ force: true }`.
 */

export interface RedactOptions {
  /** Force redaction even when the user disabled local-session redaction (e.g. cloud prompts / exports). */
  force?: boolean;
  /** Additional literal secret values (e.g. active provider API keys) to mask. */
  extraSecrets?: readonly string[];
}

interface SecretPattern {
  name: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  // PEM private key blocks (multi-line)
  {
    name: 'pem_private_key',
    regex: /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
    replace: (_m, kind) => `-----BEGIN ${kind}-----\n[REDACTED]\n-----END ${kind}-----`,
  },
  // Anthropic keys (sk-ant-...)
  {
    name: 'anthropic_key',
    regex: /\bsk-ant-(?:api\d+-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => 'sk-ant-***[REDACTED]',
  },
  // OpenAI project/service/legacy keys (sk-proj-..., sk-svcacct-..., sk-...)
  {
    name: 'openai_key',
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g,
    replace: (m) => `${m.slice(0, m.startsWith('sk-proj-') ? 8 : 3)}***[REDACTED]`,
  },
  // GitHub tokens (classic + fine-grained)
  {
    name: 'github_token',
    regex: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replace: (m) => `${m.slice(0, m.startsWith('github_pat_') ? 11 : 4)}***[REDACTED]`,
  },
  // AWS access key IDs + paired secret assignments
  {
    name: 'aws_access_key',
    regex: /\b((?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16})\b/g,
    replace: (m) => `${m.slice(0, 4)}***[REDACTED]`,
  },
  // Google API keys
  {
    name: 'google_api_key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => 'AIza***[REDACTED]',
  },
  // Slack tokens
  {
    name: 'slack_token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
    replace: (m) => `${m.slice(0, 5)}***[REDACTED]`,
  },
  // Stripe live/test secret keys
  {
    name: 'stripe_key',
    regex: /\b(sk|rk)_(live|test)_[0-9A-Za-z]{20,}\b/g,
    replace: (_m, prefix, env) => `${prefix}_${env}_***[REDACTED]`,
  },
  // Hugging Face tokens
  {
    name: 'hf_token',
    regex: /\bhf_[A-Za-z0-9]{24,}\b/g,
    replace: () => 'hf_***[REDACTED]',
  },
  // OpenRouter keys
  {
    name: 'openrouter_key',
    regex: /\bsk-or-v1-[0-9a-fA-F]{32,}\b/g,
    replace: () => 'sk-or-v1-***[REDACTED]',
  },
  // Database / service connection strings with embedded password (scheme://user:password@host)
  {
    name: 'connection_string',
    regex: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|ftp|sftp):\/\/[^:/\s@]+:)([^@\s]+)(@[^\s'"]+)/gi,
    replace: (_m, prefix, _pass, suffix) => `${prefix}***[REDACTED]${suffix}`,
  },
  // Authorization: Bearer / Basic / Token headers (plain HTTP or JSON-quoted, any credential length)
  {
    name: 'auth_header',
    regex: /((?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]+)/gi,
    replace: (_m, prefix) => `${prefix}***[REDACTED]`,
  },
  // Explicit quoted env / JSON secret assignments (handles spaces & escaped quotes inside value)
  {
    name: 'env_secret_assignment_quoted',
    regex: /((?:^|(?<=[\s{,([;?&]))["']?(?!(?:max|min|bos|eos|pad|unk|cls|sep|mask|stop)[_-]?tokens?["']?\s*[:=])[A-Za-z0-9_-]*?(?:api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|password|passwd|secret|token)["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\]){8,})"|'((?:\\.|[^'\\]){8,})')/gi,
    replace: (_m, prefix, dqVal) => {
      const q = dqVal !== undefined ? '"' : "'";
      return `${prefix}${q}***[REDACTED]${q}`;
    },
  },
  // Explicit unquoted env secret assignments (MY_DB_PASSWD=..., API_KEY=...)
  {
    name: 'env_secret_assignment',
    regex: /((?:^|(?<=[\s{,([;?&]))["']?(?!(?:max|min|bos|eos|pad|unk|cls|sep|mask|stop)[_-]?tokens?["']?\s*[:=])[A-Za-z0-9_-]*?(?:api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|password|passwd|secret|token)["']?\s*[:=]\s*)([^\s"'`,}]{8,})/gi,
    replace: (_m, prefix) => `${prefix}***[REDACTED]`,
  },
];

/** Minimum secret length required before showing a 4-character prefix hint. */
const MIN_HINT_SECRET_LENGTH = 16;

/** Sensitive object property names whose string values should be masked in previews. */
const SENSITIVE_OBJECT_KEY_RE =
  /(?:^|[_-])(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|proxy[_-]?authorization|credential|private[_-]?key|access[_-]?key|client[_-]?secret|refresh[_-]?token|access[_-]?token|auth[_-]?token|cookie)$/i;

let globalRedactionEnabled = true;
const registeredRuntimeSecrets = new Set<string>();
let cachedSortedRuntimeSecrets: Array<[string, string]> = [];
let hasWhitespaceRuntimeSecret = false;

function formatLiteralMask(secret: string): string {
  const hint = secret.length >= MIN_HINT_SECRET_LENGTH ? secret.slice(0, 4) : '';
  return `${hint}***[REDACTED]`;
}

function rebuildRuntimeSecretCache(): void {
  cachedSortedRuntimeSecrets = [...registeredRuntimeSecrets]
    .sort((a, b) => b.length - a.length)
    .map((s) => [s, formatLiteralMask(s)]);
  hasWhitespaceRuntimeSecret = cachedSortedRuntimeSecrets.some(([s]) => /\s/.test(s));
}

/** Enable or disable local-session secret redaction (default: true). */
export function setSecretRedactionEnabled(enabled: boolean): void {
  globalRedactionEnabled = Boolean(enabled);
}

/** Whether secret redaction is currently enabled for local sessions. */
export function isSecretRedactionEnabled(): boolean {
  return globalRedactionEnabled;
}

/**
 * Register live runtime secret strings (e.g. configured provider API keys) so
 * exact occurrences are masked even if they don't match a well-known prefix.
 * Ignores short strings (< 12 chars) to prevent false positives.
 */
export function setRuntimeSecretValues(secrets: Iterable<string | null | undefined>): void {
  registeredRuntimeSecrets.clear();
  addRuntimeSecretValues(secrets);
}

/**
 * Add one or more live runtime secret strings (e.g. refreshed OAuth access tokens)
 * without clearing previously registered secrets.
 */
export function addRuntimeSecretValues(secrets: Iterable<string | null | undefined>): void {
  let changed = false;
  for (const s of secrets) {
    if (typeof s === 'string') {
      const trimmed = s.trim();
      if (trimmed.length >= 12 && !registeredRuntimeSecrets.has(trimmed)) {
        registeredRuntimeSecrets.add(trimmed);
        changed = true;
      }
    }
  }
  if (changed || cachedSortedRuntimeSecrets.length !== registeredRuntimeSecrets.size) {
    rebuildRuntimeSecretCache();
  }
}

function maskOpaqueSecret(val: string): string {
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (/^(?:.{4})?\*\*\*\[REDACTED\]$/.test(trimmed)) return val;
  const hint = trimmed.length >= MIN_HINT_SECRET_LENGTH ? trimmed.slice(0, 4) : '';
  return `${hint}***[REDACTED]`;
}

/**
 * Redact known secret patterns and registered runtime secrets from `text`.
 * Safe to call repeatedly (idempotent).
 */
export function redactSecrets(text: string, options: RedactOptions = {}): string {
  if (!text || typeof text !== 'string') return text;
  if (!options.force && !globalRedactionEnabled) return text;

  let out = text;

  // 1. Registered + ad-hoc literal runtime secrets first (exact match, longest first)
  if (!options.extraSecrets || options.extraSecrets.length === 0) {
    for (let i = 0; i < cachedSortedRuntimeSecrets.length; i++) {
      const [secret, masked] = cachedSortedRuntimeSecrets[i];
      if (out.includes(secret)) {
        out = out.split(secret).join(masked);
      }
    }
  } else {
    const literals = new Set<string>(registeredRuntimeSecrets);
    for (const s of options.extraSecrets) {
      if (typeof s === 'string' && s.trim().length >= 12) {
        literals.add(s.trim());
      }
    }
    if (literals.size > 0) {
      const sorted = [...literals].sort((a, b) => b.length - a.length);
      for (const secret of sorted) {
        if (out.includes(secret)) {
          out = out.split(secret).join(formatLiteralMask(secret));
        }
      }
    }
  }

  // 2. Pattern-based secret masking
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat.regex, pat.replace);
  }

  return out;
}

/**
 * Recursively redact strings inside a plain object/array (for approval previews,
 * tool_call_start/tool_calls copies, and exports). Returns a new copy without
 * mutating the input object. String values under sensitive keys (token, secret,
 * password, api_key, authorization, etc.) are masked even when opaque.
 */
export function redactSecretsInValue<T>(value: T, options: RedactOptions = {}): T {
  if (!options.force && !globalRedactionEnabled) return value;
  if (typeof value === 'string') {
    return redactSecrets(value, options) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsInValue(item, options)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_OBJECT_KEY_RE.test(k)) {
        if (typeof v === 'string') {
          copy[k] = maskOpaqueSecret(v);
        } else if (Array.isArray(v)) {
          copy[k] = v.map((item) =>
            typeof item === 'string' ? maskOpaqueSecret(item) : redactSecretsInValue(item, options),
          );
        } else {
          copy[k] = redactSecretsInValue(v, options);
        }
      } else {
        copy[k] = redactSecretsInValue(v, options);
      }
    }
    return copy as T;
  }
  return value;
}

/**
 * Redact secrets from streamed orchestrator events before they reach the UI
 * or event listeners. Always returns a new copy for mutated fields so IDs and
 * original execution arguments are never modified.
 */
export function redactStreamEvent<T extends { type: string; delta?: string; accumulated?: string }>(
  event: T,
): T {
  if (!globalRedactionEnabled) return event;
  const ev = event as Record<string, unknown>;

  if (event.type === 'thinking' || event.type === 'thought_delta' || event.type === 'text') {
    const nextDelta = typeof event.delta === 'string' ? redactSecrets(event.delta) : event.delta;
    const nextAcc = typeof event.accumulated === 'string' ? redactSecrets(event.accumulated) : event.accumulated;
    if (nextDelta === event.delta && nextAcc === event.accumulated) return event;
    return { ...event, delta: nextDelta, accumulated: nextAcc };
  }

  if (event.type === 'tool_call_start' && ev.toolCall && typeof ev.toolCall === 'object') {
    const tc = ev.toolCall as Record<string, unknown>;
    if (tc.input !== undefined) {
      return { ...event, toolCall: { ...tc, input: redactSecretsInValue(tc.input) } };
    }
  }

  if (event.type === 'tool_calls' && Array.isArray(ev.toolCalls)) {
    const nextCalls = ev.toolCalls.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const call = item as Record<string, unknown>;
      if (call.function && typeof call.function === 'object') {
        const fn = call.function as Record<string, unknown>;
        return {
          ...call,
          function: {
            ...fn,
            arguments: redactSecretsInValue(fn.arguments),
          },
        };
      }
      if (call.input !== undefined) {
        return { ...call, input: redactSecretsInValue(call.input) };
      }
      return call;
    });
    return { ...event, toolCalls: nextCalls };
  }

  if (event.type === 'tool_call_end' && ev.result && typeof ev.result === 'object') {
    const res = ev.result as Record<string, unknown>;
    const nextOut = typeof res.output === 'string' ? redactSecrets(res.output) : res.output;
    const nextErr = typeof res.error === 'string' ? redactSecrets(res.error) : res.error;
    if (nextOut === res.output && nextErr === res.error) return event;
    return { ...event, result: { ...res, output: nextOut, error: nextErr } };
  }

  if (event.type === 'tool_result') {
    const nextOut = typeof ev.output === 'string' ? redactSecrets(ev.output) : ev.output;
    const nextErr = typeof ev.error === 'string' ? redactSecrets(ev.error) : ev.error;
    if (nextOut === ev.output && nextErr === ev.error) return event;
    return { ...event, output: nextOut, error: nextErr };
  }

  if (event.type === 'task_update' && Array.isArray(ev.tasks)) {
    const nextTasks = ev.tasks.map((t) => {
      if (!t || typeof t !== 'object') return t;
      const task = t as Record<string, unknown>;
      return {
        ...task,
        ...(typeof task.content === 'string' ? { content: redactSecrets(task.content) } : {}),
        ...(typeof task.title === 'string' ? { title: redactSecrets(task.title) } : {}),
      };
    });
    return { ...event, tasks: nextTasks };
  }

  if (event.type === 'done' && typeof ev.question === 'string') {
    const nextQ = redactSecrets(ev.question);
    if (nextQ !== ev.question) return { ...event, question: nextQ };
  }

  if (event.type === 'error' && typeof ev.error === 'string') {
    const nextErr = redactSecrets(ev.error);
    if (nextErr !== ev.error) return { ...event, error: nextErr };
  }

  return event;
}

/**
 * Matches an open Authorization / Proxy-Authorization header at the end of a
 * whitespace-terminated prefix (e.g. `Authorization: `, `Authorization: Bearer `).
 */
const OPEN_AUTH_HEADER_RE =
  /(?:^|[\s{,([;?&"'])(?:[A-Za-z0-9_-]*-)?authorization["']?\s*(?:[:=]\s*(?:["']?(?:(?:Bearer|Basic|Token)\s+)?)?)?$/i;

/**
 * Matches an open secret key/value assignment at the end of a whitespace-terminated
 * prefix: either awaiting `:`/`=`, awaiting the value after `:`/`=`, or inside an
 * unclosed single/double-quoted value after `:`/`=`.
 */
const OPEN_SECRET_ASSIGNMENT_RE =
  /(?:^|[\s{,([;?&])["']?(?!(?:max|min|bos|eos|pad|unk|cls|sep|mask|stop)[_-]?tokens?["']?\s*[:=])[A-Za-z0-9_-]*?(?:api[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|password|passwd|secret|token)["']?\s*(?:[:=]\s*(?:"(?:\\.|[^"\\])*|'(?:\\.|[^'\\])*)?)?$/i;

/**
 * Stateful per-stream delta redactor for incremental `text` / `thought_delta`
 * chunks so secrets split across consecutive chunk boundaries cannot leak
 * before masking. Call `flush()` on stream completion, tool-call transition,
 * error, or abort to emit any buffered tail cleanly redacted.
 */
export class StreamDeltaRedactor {
  private buffer = '';

  private computeHoldChars(): number {
    let maxSecret = 128;
    for (const s of registeredRuntimeSecrets) {
      if (s.length + 16 > maxSecret) maxSecret = Math.min(1024, s.length + 16);
    }
    return maxSecret;
  }

  private redactForcedCut(hold: number): string {
    const redactedAll = redactSecrets(this.buffer);
    if (redactedAll.length <= hold) {
      this.buffer = redactedAll;
      return '';
    }
    const cut = redactedAll.length - hold;
    const head = redactedAll.slice(0, cut);
    this.buffer = redactedAll.slice(cut);
    return head;
  }

  push(delta: string): string {
    if (!delta) return '';
    if (!globalRedactionEnabled) {
      const out = this.buffer + delta;
      this.buffer = '';
      return out;
    }

    this.buffer += delta;

    // Hold open PEM blocks until the complete matching END footer (-----END ...-----) arrives (bounded at 8 KiB)
    const pemStart = this.buffer.lastIndexOf('-----BEGIN ');
    let pemCompleteEnd = -1;
    if (pemStart !== -1) {
      const pemEndMatch = /-----END [A-Z0-9 ]*-----/.exec(this.buffer.slice(pemStart));
      if (!pemEndMatch && this.buffer.length - pemStart < 8192) {
        if (pemStart > 0) {
          const beforePem = this.buffer.slice(0, pemStart);
          this.buffer = this.buffer.slice(pemStart);
          return redactSecrets(beforePem);
        }
        return '';
      }
      if (pemEndMatch) {
        pemCompleteEnd = pemStart + pemEndMatch.index + pemEndMatch[0].length;
      }
    }

    const hold = this.computeHoldChars();

    // Fast path when no registered runtime secret contains whitespace (the
    // common case for API keys / tokens): single-token secrets cannot span a
    // whitespace boundary, so we can flush immediately up to the last safe
    // whitespace boundary instead of stalling TTFT for 128–1,024 chars.
    if (!hasWhitespaceRuntimeSecret) {
      let lastWs = -1;
      for (let i = this.buffer.length - 1; i >= 0; i--) {
        const ch = this.buffer.charCodeAt(i);
        if (ch === 32 || ch === 10 || ch === 9 || ch === 13) {
          lastWs = i;
          break;
        }
      }

      let splitIdx = lastWs + 1;
      // Never split inside a completed PEM footer (e.g. between "PRIVATE" and "KEY-----")
      if (pemCompleteEnd > splitIdx) {
        splitIdx = pemCompleteEnd;
      }

      if (splitIdx === 0) {
        if (this.buffer.length > hold + 512) {
          return this.redactForcedCut(hold);
        }
        return '';
      }
      const retainedPrefix = this.buffer.slice(0, splitIdx);

      const authMatch = OPEN_AUTH_HEADER_RE.exec(retainedPrefix);
      const assignMatch = OPEN_SECRET_ASSIGNMENT_RE.exec(retainedPrefix);
      let openStart = splitIdx;
      if (authMatch && authMatch.index < openStart) {
        openStart = authMatch.index;
      }
      if (assignMatch && assignMatch.index < openStart) {
        openStart = assignMatch.index;
      }
      splitIdx = openStart;

      if (splitIdx === 0) {
        // Allow open authorization headers and quoted secret assignments up to 8 KiB
        // (matching PEM hold) so split header/value pairs stay intact until redaction.
        const maxHoldLimit = authMatch || assignMatch ? 8192 : hold + 512;
        if (this.buffer.length > maxHoldLimit) {
          return this.redactForcedCut(hold);
        }
        return '';
      }

      const head = this.buffer.slice(0, splitIdx);
      this.buffer = this.buffer.slice(splitIdx);
      return redactSecrets(head);
    }

    // Fallback path when a registered runtime secret itself contains whitespace:
    // retain a full `hold`-char tail so multi-word literal secrets cannot split.
    if (this.buffer.length <= hold) {
      return '';
    }

    const maxCut = this.buffer.length - hold;
    let splitIdx = 0;
    const lastNl = this.buffer.lastIndexOf('\n', maxCut - 1);
    if (lastNl >= 0) {
      splitIdx = lastNl + 1;
    } else {
      let candidate = maxCut;
      while (candidate > 0) {
        while (candidate > 0 && !/\s/.test(this.buffer[candidate - 1])) {
          candidate--;
        }
        if (candidate === 0) break;
        const prefix = this.buffer.slice(Math.max(0, candidate - 32), candidate);
        if (!/(?:[:=]|Bearer|Basic)\s*$/i.test(prefix)) {
          splitIdx = candidate;
          break;
        }
        candidate--;
      }
    }
    if (splitIdx === 0) {
      if (this.buffer.length > hold + 512) {
        return this.redactForcedCut(hold);
      } else {
        return '';
      }
    }

    const head = this.buffer.slice(0, splitIdx);
    this.buffer = this.buffer.slice(splitIdx);
    return redactSecrets(head);
  }

  /**
   * Drain held ordinary prose at a nonterminal boundary (e.g. before emitting
   * a `tool_calls` event) while retaining any open PEM block, authorization
   * header, secret assignment, or partial secret/credential token so text
   * arriving after the tool event still redacts cleanly.
   */
  drainSafeProse(): string {
    if (!this.buffer) return '';
    if (!globalRedactionEnabled) {
      const tail = this.buffer;
      this.buffer = '';
      return tail;
    }
    if (hasWhitespaceRuntimeSecret) {
      return '';
    }

    let safeEnd = this.buffer.length;

    // 1. Retain any incomplete PEM block
    const pemStart = this.buffer.lastIndexOf('-----BEGIN ');
    if (pemStart !== -1 && !/-----END [A-Z0-9 ]*-----/.test(this.buffer.slice(pemStart))) {
      safeEnd = Math.min(safeEnd, pemStart);
    }

    // 2. Retain any open authorization header or secret assignment in the buffer
    const prefix = this.buffer.slice(0, safeEnd);
    const authMatch = OPEN_AUTH_HEADER_RE.exec(prefix);
    if (authMatch && authMatch.index < safeEnd) {
      safeEnd = authMatch.index;
    }
    const assignMatch = OPEN_SECRET_ASSIGNMENT_RE.exec(prefix);
    if (assignMatch && assignMatch.index < safeEnd) {
      safeEnd = assignMatch.index;
    }

    // 3. Retain trailing non-whitespace token if it looks like a partial secret/credential
    // or prefix of a registered runtime secret.
    if (safeEnd > 0) {
      const candidate = this.buffer.slice(0, safeEnd);
      let wsIdx = -1;
      for (let i = candidate.length - 1; i >= 0; i--) {
        const ch = candidate.charCodeAt(i);
        if (ch === 32 || ch === 10 || ch === 9 || ch === 13) {
          wsIdx = i;
          break;
        }
      }
      const tailTokenStart = wsIdx + 1;
      const tailToken = candidate.slice(tailTokenStart);
      if (tailToken.length > 0) {
        const looksLikeSecretPrefix =
          /^(?:sk[-_]|rk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|hf_|AKIA|AIza|eyJ|-----)|:\/\/|[:=]|^(?:Bearer|Basic|Token)$/i.test(tailToken) ||
          /^[A-Za-z0-9._~+/=-]{16,}$/.test(tailToken) ||
          cachedSortedRuntimeSecrets.some(([sec]) => sec.startsWith(tailToken) || tailToken.startsWith(sec.slice(0, Math.min(4, sec.length))));
        if (looksLikeSecretPrefix) {
          safeEnd = Math.min(safeEnd, tailTokenStart);
        }
      }
    }

    if (safeEnd <= 0) return '';
    const head = this.buffer.slice(0, safeEnd);
    this.buffer = this.buffer.slice(safeEnd);
    return redactSecrets(head);
  }

  flush(): string {
    if (!this.buffer) return '';
    const tail = this.buffer;
    this.buffer = '';
    return globalRedactionEnabled ? redactSecrets(tail) : tail;
  }
}
