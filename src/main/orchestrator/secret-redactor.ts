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
  // Authorization: Bearer / Basic headers
  {
    name: 'auth_header',
    regex: /((?:authorization|proxy-authorization)\s*[:=]\s*(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (_m, prefix) => `${prefix}***[REDACTED]`,
  },
  // Explicit env / JSON secret assignments (AWS_SECRET_ACCESS_KEY=..., api_key: "...")
  {
    name: 'env_secret_assignment',
    regex: /(\b(?:AWS_SECRET_ACCESS_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY|OPENROUTER_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GITHUB_TOKEN|GH_TOKEN|DATABASE_PASSWORD|PGPASSWORD|STRIPE_SECRET_KEY|PRIVATE_KEY)\s*[:=]\s*["']?)([^\s"'`]{12,})(["']?)/gi,
    replace: (_m, prefix, _val, suffix) => `${prefix}***[REDACTED]${suffix}`,
  },
];

let globalRedactionEnabled = true;
const registeredRuntimeSecrets = new Set<string>();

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
export function setRuntimeSecretValues(secrets: Iterable<string>): void {
  registeredRuntimeSecrets.clear();
  for (const s of secrets) {
    if (typeof s === 'string') {
      const trimmed = s.trim();
      if (trimmed.length >= 12) {
        registeredRuntimeSecrets.add(trimmed);
      }
    }
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  const literals = new Set<string>(registeredRuntimeSecrets);
  if (options.extraSecrets) {
    for (const s of options.extraSecrets) {
      if (typeof s === 'string' && s.trim().length >= 12) {
        literals.add(s.trim());
      }
    }
  }
  if (literals.size > 0) {
    const sorted = [...literals].sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (out.includes(secret)) {
        const hint = secret.length >= 6 ? secret.slice(0, 4) : '';
        out = out.replace(new RegExp(escapeRegExp(secret), 'g'), `${hint}***[REDACTED]`);
      }
    }
  }

  // 2. Pattern-based secret masking
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat.regex, pat.replace);
  }

  return out;
}

/** Recursively redact strings inside a plain object/array (for approval previews & exports). */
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
      copy[k] = redactSecretsInValue(v, options);
    }
    return copy as T;
  }
  return value;
}

/**
 * Redact secrets from streamed orchestrator events before they reach the UI
 * or event listeners. Cheap pass-through for non-text events or when disabled.
 */
export function redactStreamEvent<T extends { type: string; delta?: string; accumulated?: string }>(
  event: T,
): T {
  if (!globalRedactionEnabled) return event;
  const ev = event as Record<string, unknown>;
  if (event.type === 'thinking' || event.type === 'text') {
    const nextDelta = typeof event.delta === 'string' ? redactSecrets(event.delta) : event.delta;
    const nextAcc = typeof event.accumulated === 'string' ? redactSecrets(event.accumulated) : event.accumulated;
    if (nextDelta === event.delta && nextAcc === event.accumulated) return event;
    return { ...event, delta: nextDelta, accumulated: nextAcc };
  }
  if (event.type === 'tool_call_end' && ev.result && typeof ev.result === 'object') {
    const res = ev.result as Record<string, unknown>;
    const nextOut = typeof res.output === 'string' ? redactSecrets(res.output) : res.output;
    const nextErr = typeof res.error === 'string' ? redactSecrets(res.error) : res.error;
    if (nextOut === res.output && nextErr === res.error) return event;
    return { ...event, result: { ...res, output: nextOut, error: nextErr } };
  }
  if (event.type === 'tool_call_start' && ev.toolCall && typeof ev.toolCall === 'object') {
    const tc = ev.toolCall as Record<string, unknown>;
    if (tc.input !== undefined) {
      return { ...event, toolCall: { ...tc, input: redactSecretsInValue(tc.input) } };
    }
  }
  if (event.type === 'error' && typeof ev.error === 'string') {
    const nextErr = redactSecrets(ev.error);
    if (nextErr !== ev.error) return { ...event, error: nextErr };
  }
  return event;
}
