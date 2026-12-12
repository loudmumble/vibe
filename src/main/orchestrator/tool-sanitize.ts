/**
 * tool-sanitize.ts — strict tool argument validation, typo suggestion for
 * unknown tool names, and invisible-Unicode scrubbing for all tool outputs.
 */

import type { ToolDefinition } from './tool-registry';

/**
 * Invisible / zero-width / bidirectional-override / Unicode-tag characters that
 * can hide prompt injections or Trojan Source payloads inside tool output.
 *
 * Intentionally preserves standard whitespace (\t, \n, \r, space), U+200C
 * (ZWNJ, required by Persian/Indic scripts like `می‌روم`), and U+200D (ZWJ,
 * required by joined emoji sequences like `👨‍👩‍👧‍👦`), while stripping ZWSP,
 * bidi marks/overrides/isolates, BOM, soft hyphen, and Unicode tag ranges.
 */
const INVISIBLE_UNICODE_RE =
  /[\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD\u034F\u061C\u180E]|\uDB40[\uDC00-\uDC7F]/g;

/**
 * Strip invisible, zero-width, bidi-override, and Unicode tag characters from
 * tool output before returning it to the model.
 */
export function stripInvisibleUnicode(text: string): string {
  if (!text || typeof text !== 'string') return text;
  return text.replace(INVISIBLE_UNICODE_RE, '');
}

export interface ArgValidationResult {
  valid: boolean;
  error?: string;
  missingRequired?: string[];
  unknownKeys?: string[];
}

/**
 * Validate tool call arguments against a ToolDefinition's parameter schema:
 *  - Rejects missing required parameters (undefined, null, or empty string for required string params).
 *  - Rejects unknown / misspelled parameter names when the tool declares a non-empty parameter schema,
 *    listing the exact valid parameter names so models can immediately self-correct.
 */
export function validateToolArgs(
  toolDef: ToolDefinition,
  args: Record<string, unknown>,
  rawToolName?: string,
): ArgValidationResult {
  const params = Array.isArray(toolDef.parameters) ? toolDef.parameters : [];
  const label = rawToolName || toolDef.id;

  // 1. Check required parameters
  const missingRequired: string[] = [];
  for (const p of params) {
    if (!p.required) continue;
    const val = args[p.name];
    if (val === undefined || val === null) {
      missingRequired.push(p.name);
    } else if (p.type === 'string' && typeof val === 'string' && val.length === 0) {
      // Allow empty string for newText/content/oldText if explicitly provided as ""?
      // Only treat empty string as missing for identifier/path/command/query fields.
      if (p.name !== 'newText' && p.name !== 'content' && p.name !== 'oldText' && p.name !== 'text') {
        missingRequired.push(p.name);
      }
    }
  }

  // 2. Check unknown keys (only when schema declares known parameter names)
  const knownNames = new Set(params.map((p) => p.name));
  const unknownKeys: string[] = [];
  if (knownNames.size > 0) {
    for (const key of Object.keys(args)) {
      if (!knownNames.has(key)) {
        unknownKeys.push(key);
      }
    }
  }

  if (missingRequired.length === 0 && unknownKeys.length === 0) {
    return { valid: true };
  }

  const validList = params.map((p) => (p.required ? `${p.name} (required)` : p.name)).join(', ');
  const parts: string[] = [];
  if (missingRequired.length > 0) {
    parts.push(`Missing required parameter(s): ${missingRequired.join(', ')}`);
  }
  if (unknownKeys.length > 0) {
    parts.push(`Unknown parameter(s): ${unknownKeys.join(', ')}`);
  }

  return {
    valid: false,
    missingRequired,
    unknownKeys,
    error: `Error calling \`${label}\`: ${parts.join('; ')}. Valid parameters: ${validList || '(none)'}.`,
  };
}

/** Simple Levenshtein edit distance for suggesting closest valid tool names on typos. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/**
 * Return up to `limit` closest known tool names for a mistyped tool call so the
 * model gets actionable feedback while never silently dispatching another tool.
 */
export function suggestSimilarToolNames(
  requested: string,
  knownToolIds: Iterable<string>,
  limit = 3,
): string[] {
  const needle = requested.trim().toLowerCase();
  if (!needle) return [];
  const scored: Array<{ id: string; dist: number }> = [];
  for (const id of knownToolIds) {
    const lower = id.toLowerCase();
    const dist = editDistance(needle, lower);
    const maxDist = Math.max(2, Math.floor(Math.max(needle.length, lower.length) * 0.45));
    if (dist <= maxDist || lower.includes(needle) || needle.includes(lower)) {
      scored.push({ id, dist });
    }
  }
  scored.sort((a, b) => a.dist - b.dist || a.id.localeCompare(b.id));
  return scored.slice(0, limit).map((s) => s.id);
}

/**
 * Compact verbose tool/parameter descriptions to keep tool schemas lean in
 * provider prompts without altering short, already-concise descriptions.
 */
export function trimToolDescription(description: string, maxChars = 600): string {
  if (!description || description.length <= 240) return description;
  const collapsed = description.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…';
}

