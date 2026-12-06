/**
 * claudecode-optimizer.ts
 *
 * Core optimization engine for ClaudeCode modes.
 * Runs in the main process. Handles:
 *   - gstack prompt transformation
 *   - CPEV classify / verify (direct Anthropic API calls)
 *   - System prompt temp-file lifecycle
 *   - VIBE marker parsing from result text
 *   - Ralph-loop retry message construction
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import log from 'electron-log';

// ─── Constants ────────────────────────────────────────────────────────────────

const ANTHROPIC_API_URL     = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_API_VERSION = '2023-06-01';
const VIBE_MARKER_RE        = /<!--\s*VIBE:([\w-]+):([\w-]+)(?::([\w-]+))?\s*-->/g;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CpevClassifyResult {
  category: 'code-edit' | 'analysis' | 'research' | 'build' | 'test' | 'quick' | 'other';
  complexity: 'low' | 'medium' | 'high';
  model: string;
  suggestedTools: string[];
  plan: string;
  successCriteria: string;
}

export interface ParsedMarker {
  type: string;     // 'suggest' | 'phase' | 'done'
  tool: string;     // tool name or phase name
  reason: string;   // human-readable reason
}

// ─── gstack Transform ─────────────────────────────────────────────────────────

/**
 * Wraps a user message in gstack XML layers for improved model reasoning.
 * Applied before the message reaches the claude CLI.
 */
export function gstackTransform(message: string, context: string = '', allowedTools: string[] = []): string {
  const contextBlock  = context  ? `<context>${context}</context>\n`         : '';
  const constraintStr = allowedTools.length > 0 ? `tools: ${allowedTools.join(', ')}` : 'tools: default';
  return `${contextBlock}<task>${message}</task>\n<constraints>${constraintStr}</constraints>`;
}

// ─── System Prompt File ────────────────────────────────────────────────────────

const PROMPT_FILES: Record<string, string> = {
  passive:        path.join(__dirname, 'system-prompts', 'cc-passive.md'),
  'hybrid-deep':  path.join(__dirname, 'system-prompts', 'cc-hybrid.md'),
  orchestrated:   path.join(__dirname, 'system-prompts', 'cc-orchestrated.md'),
};

/**
 * Writes the appropriate system prompt to a temp file.
 * Returns the temp file path to be passed as --system-prompt-file.
 * Returns null if mode is vanilla or file write fails.
 */
export function writeSystemPromptFile(mode: string, planHint?: string): string | null {
  const srcPath = PROMPT_FILES[mode];
  if (!srcPath) return null;

  try {
    let content = fs.readFileSync(srcPath, 'utf-8');
    if (planHint) {
      content = `${content}\n\n${planHint}`;
    }
    const tmpPath = path.join(os.tmpdir(), `vibe-cc-sysprompt-${crypto.randomUUID()}.md`);
    fs.writeFileSync(tmpPath, content, 'utf-8');
    return tmpPath;
  } catch (err: unknown) {
    log.warn('[optimizer] Failed to write system prompt temp file:', err);
    return null;
  }
}

/**
 * Deletes the temp system prompt file. Errors are logged, not thrown.
 */
export function deleteSystemPromptFile(tmpPath: string | null): void {
  if (!tmpPath) return;
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch (err: unknown) {
    log.warn('[optimizer] Failed to delete system prompt temp file:', err);
  }
}

// ─── CPEV: Classify ───────────────────────────────────────────────────────────

const CLASSIFY_SYSTEM = `You are a task classifier for an AI coding assistant.
Classify the user's request and return ONLY valid JSON matching this schema exactly:
{
  "category": "code-edit"|"analysis"|"research"|"build"|"test"|"quick"|"other",
  "complexity": "low"|"medium"|"high",
  "model": string (recommended model id, e.g. "claude-haiku-4-5-20251001" or "claude-sonnet-4-6"),
  "suggestedTools": string[] (from: ["batch","dispatch-agents","ralph-loop","verification-pass"]),
  "plan": string (one sentence approach),
  "successCriteria": string (one sentence definition of done)
}
No markdown. No explanation. JSON only.`;

/**
 * Calls the Anthropic API to classify a task for CPEV routing.
 * Returns null on any failure (caller proceeds without CPEV).
 */
export async function classifyCpev(
  message: string,
  model: string,
  apiKey: string
): Promise<CpevClassifyResult | null> {
  if (!apiKey) {
    log.warn('[optimizer] classifyCpev: no API key available');
    return null;
  }

  try {
    const res = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: 512,
        system: CLASSIFY_SYSTEM,
        messages: [{ role: 'user', content: message }],
      }),
    });

    if (!res.ok) {
      log.warn(`[optimizer] classifyCpev HTTP ${res.status}`);
      return null;
    }

    const data = await res.json() as { content?: Array<{ type: string; text?: string }> };
    const text = data.content?.find(b => b.type === 'text')?.text ?? '';
    return JSON.parse(text.trim()) as CpevClassifyResult;
  } catch (err: unknown) {
    log.warn('[optimizer] classifyCpev error:', err);
    return null;
  }
}

// ─── CPEV: Verify ─────────────────────────────────────────────────────────────

export interface VerifyResult {
  pass: boolean;
  reason: string;
}

const VERIFY_SYSTEM = `You are a task verifier. Given an output and a success criterion, reply ONLY with:
PASS
or
FAIL: <brief reason>
No other text.`;

/**
 * Calls the Anthropic API to verify whether the task output meets the success criteria.
 * Returns { pass: true } on any failure to avoid blocking the pipeline.
 */
export async function verifyCpev(
  successCriteria: string,
  output: string,
  model: string,
  apiKey: string
): Promise<VerifyResult> {
  if (!apiKey) return { pass: true, reason: 'no api key — skipped' };

  const truncated = output.slice(0, 3000);
  try {
    const res = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: 128,
        system: VERIFY_SYSTEM,
        messages: [{
          role: 'user',
          content: `Success criteria: ${successCriteria}\n\nOutput:\n${truncated}`,
        }],
      }),
    });

    if (!res.ok) return { pass: true, reason: `http ${res.status} — skipped` };

    const data = await res.json() as { content?: Array<{ type: string; text?: string }> };
    const text = (data.content?.find(b => b.type === 'text')?.text ?? '').trim();
    if (text.startsWith('PASS')) return { pass: true, reason: '' };
    const reason = text.replace(/^FAIL:?\s*/i, '').trim();
    return { pass: false, reason };
  } catch (err: unknown) {
    log.warn('[optimizer] verifyCpev error:', err);
    return { pass: true, reason: 'exception — skipped' };
  }
}

// ─── VIBE Marker Parser ────────────────────────────────────────────────────────

/**
 * Scans the full result text for VIBE markers.
 * Returns parsed markers and the text with markers stripped.
 */
export function parseVibeMarkers(text: string): { markers: ParsedMarker[]; cleaned: string } {
  const markers: ParsedMarker[] = [];
  const cleaned = text.replace(VIBE_MARKER_RE, (_match, type: string, tool: string, reason: string) => {
    markers.push({ type, tool, reason: reason ?? tool });
    return '';
  });
  return { markers, cleaned };
}

// ─── Ralph-Loop Retry ─────────────────────────────────────────────────────────

/**
 * Builds the retry message prepended to --print for ralph-loop re-entries.
 */
export function buildRalphRetryMessage(
  taskText: string,
  failReason: string,
  attempt: number,
  maxAttempts: number
): string {
  return `[VIBE-RETRY] Attempt ${attempt}/${maxAttempts}. Previous attempt failed.\nReason: ${failReason}\nOriginal task: ${taskText}\nPlease retry, directly addressing the failure reason above.\n\n${taskText}`;
}

// ─── Plan Hint Builder ────────────────────────────────────────────────────────

/**
 * Builds the [VIBE-PLAN] prefix injected into the --print message (used on --resume sessions
 * where --system-prompt-file is omitted, and as part of the system prompt in fresh sessions).
 */
export function buildPlanHint(classify: CpevClassifyResult): string {
  return `[VIBE-PLAN]: ${classify.plan} | success: ${classify.successCriteria} | tools: ${classify.suggestedTools.join(', ') || 'none'}`;
}
