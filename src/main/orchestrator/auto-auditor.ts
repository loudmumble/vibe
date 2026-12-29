/**
 * auto-auditor.ts — Cross-Model Autonomous Code Auditor & Remediation Engine.
 *
 * Strictly zero Electron imports so main process, CLI, tests, and evals can
 * run the auditor loop directly.
 */

import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import {
  DEFAULT_AUTO_AUDITOR_CONFIG,
  SEVERITY_RANK,
  type AuditCategory,
  type AuditDiffStats,
  type AuditDisposition,
  type AuditDispositionRecord,
  type AuditFinding,
  type AuditorRunSummary,
  type AuditorSlotConfig,
  type AuditRoundReport,
  type AuditSeverity,
  type AuditSummaryReport,
  type AutoAuditorConfig,
  type VerifyGateResult,
} from './auditor-types';

const execFileAsync = promisify(execFile);

const VALID_SEVERITIES: readonly AuditSeverity[] = ['critical', 'high', 'medium', 'low'];
const VALID_CATEGORIES: readonly AuditCategory[] = [
  'security',
  'bug',
  'error',
  'logic',
  'performance',
  'maintainability',
];
const VALID_DISPOSITIONS: readonly AuditDisposition[] = ['FIX', 'OVERRIDE', 'DEFER'];

const DIFF_EXCLUDE_ARGS = [
  '--',
  '.',
  ':(exclude)*lock*',
  ':(exclude)*.png',
  ':(exclude)*.jpg',
  ':(exclude)*.pdf',
];

/**
 * JSON Schema for structured auditor output `{ findings: AuditFinding[] }`,
 * compatible with Vibe's cross-provider `responseSchema`.
 */
export const AUDITOR_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      description:
        'Actionable security, correctness, and reliability defects found in the diff. Empty array if none.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'severity', 'category', 'file', 'title', 'description', 'confidence'],
        properties: {
          id: {
            type: 'string',
            description: 'Short unique finding identifier (e.g. AUD-1, AUD-2)',
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low'],
          },
          category: {
            type: 'string',
            enum: ['security', 'bug', 'error', 'logic', 'performance', 'maintainability'],
          },
          file: {
            type: 'string',
            description: 'Relative file path from repository root',
          },
          lineStart: {
            type: 'integer',
            description: '1-based starting line number in the modified file',
          },
          lineEnd: {
            type: 'integer',
            description: '1-based ending line number in the modified file',
          },
          title: {
            type: 'string',
            description: 'Concise one-line summary of the defect',
          },
          description: {
            type: 'string',
            description: 'Concrete explanation of the defect, trigger condition, and impact',
          },
          suggestedFix: {
            type: 'string',
            description: 'Specific, minimal remediation guidance',
          },
          confidence: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'Confidence score between 0.0 and 1.0',
          },
        },
      },
    },
  },
};

/**
 * Adversarial, concise senior security & correctness reviewer system prompt.
 */
export const AUDITOR_SYSTEM_PROMPT = [
  'You are an adversarial senior security and correctness code auditor reviewing a git diff.',
  'Your job is to catch real defects before merge — NOT to nitpick style, formatting, naming, or personal preferences.',
  '',
  'Focus strictly on:',
  '- Security vulnerabilities (injection, auth/authz bypass, path traversal, SSRF, secret leaks, unsafe deserialization, XSS)',
  '- Correctness bugs, broken invariants, off-by-one errors, null/undefined dereferences, type/contract mismatches',
  '- Concurrency, async/await, and race conditions (unhandled rejections, stale state, missing locks/guards)',
  '- Missing or broken error handling, silent failures, resource leaks, and data-loss edge cases',
  '- Severe performance regressions (unbounded memory, O(n^2) hot paths, N+1 queries)',
  '',
  'Rules:',
  '- Only report issues grounded directly in the provided diff. Do not speculate about unseen code.',
  '- Skip formatting, comments, minor naming, or speculative refactors.',
  '- Assign severity honestly: critical (exploitable security / data loss / crash), high (likely bug or significant security gap), medium (edge-case bug or meaningful reliability risk), low (minor defect).',
  '- Return ONLY valid JSON matching the schema `{ "findings": [...] }`. If there are no real issues, return `{ "findings": [] }`.',
].join('\n');

/**
 * Normalize and clamp partial AutoAuditorConfig values against defaults.
 */
export function normalizeAutoAuditorConfig(
  raw?: Partial<AutoAuditorConfig>,
): AutoAuditorConfig {
  const input = raw && typeof raw === 'object' ? raw : {};

  const enabled =
    typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_AUTO_AUDITOR_CONFIG.enabled;

  const autoRemediate =
    typeof input.autoRemediate === 'boolean'
      ? input.autoRemediate
      : DEFAULT_AUTO_AUDITOR_CONFIG.autoRemediate;

  const minSeverity: AuditSeverity =
    typeof input.minSeverity === 'string' &&
    (VALID_SEVERITIES as readonly string[]).includes(input.minSeverity)
      ? (input.minSeverity as AuditSeverity)
      : DEFAULT_AUTO_AUDITOR_CONFIG.minSeverity;

  const rawMaxRounds =
    typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)
      ? Math.round(input.maxRounds)
      : DEFAULT_AUTO_AUDITOR_CONFIG.maxRounds;
  const maxRounds = Math.min(5, Math.max(1, rawMaxRounds));

  const auditorProvider =
    typeof input.auditorProvider === 'string' && input.auditorProvider.trim().length > 0
      ? input.auditorProvider.trim()
      : undefined;

  const auditorModel =
    typeof input.auditorModel === 'string' && input.auditorModel.trim().length > 0
      ? input.auditorModel.trim()
      : undefined;

  const verifyGateEnabled =
    typeof input.verifyGateEnabled === 'boolean'
      ? input.verifyGateEnabled
      : (DEFAULT_AUTO_AUDITOR_CONFIG.verifyGateEnabled ?? true);

  const verifyCommand =
    typeof input.verifyCommand === 'string' && input.verifyCommand.trim().length > 0
      ? input.verifyCommand.trim()
      : undefined;

  const normalized: AutoAuditorConfig = {
    enabled,
    minSeverity,
    maxRounds,
    autoRemediate,
    verifyGateEnabled,
  };

  if (auditorProvider !== undefined) {
    normalized.auditorProvider = auditorProvider;
  }
  if (auditorModel !== undefined) {
    normalized.auditorModel = auditorModel;
  }
  if (Array.isArray(input.auditors)) {
    const seen = new Set<string>();
    const cleanAuditors: AuditorSlotConfig[] = [];
    for (let i = 0; i < input.auditors.length; i++) {
      const raw = input.auditors[i];
      if (!raw || typeof raw !== 'object') continue;
      const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
      const model = typeof raw.model === 'string' ? raw.model.trim() : '';
      if (!provider || !model) continue;
      const key = `${provider}::${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `aud-${i + 1}`;
      const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined;
      cleanAuditors.push({
        id,
        provider,
        model,
        ...(label ? { label } : {}),
        enabled: raw.enabled !== false,
      });
    }
    normalized.auditors = cleanAuditors;
  }
  if (verifyCommand !== undefined) {
    normalized.verifyCommand = verifyCommand;
  }

  return normalized;
}

export interface ResolvedAuditorTarget {
  provider: string;
  model: string;
  label: string;
  isDistinct: boolean;
}

/**
 * Resolve all auditor targets for a round.
 * If `config.auditors` has 1+ enabled entries, all of them run in parallel across their
 * endpoints. Otherwise falls back to `selectDistinctAuditorModel` (single auditor).
 */
export function resolveAuditorTargets(
  authorProvider: string,
  authorModel: string,
  config: AutoAuditorConfig,
  candidates: Array<{ provider: string; model: string }>,
): ResolvedAuditorTarget[] {
  const configured = (config.auditors ?? []).filter(
    (a) => a.enabled && a.provider.trim().length > 0 && a.model.trim().length > 0,
  );
  if (configured.length > 0) {
    const seen = new Set<string>();
    const targets: ResolvedAuditorTarget[] = [];
    for (const slot of configured) {
      const provider = slot.provider.trim();
      const model = slot.model.trim();
      const key = `${provider}::${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({
        provider,
        model,
        label: slot.label?.trim() || `${provider}/${model}`,
        isDistinct: model !== authorModel || provider !== authorProvider,
      });
    }
    if (targets.length > 0) return targets;
  }

  const single = selectDistinctAuditorModel(authorProvider, authorModel, config, candidates);
  return [
    {
      provider: single.provider,
      model: single.model,
      label: `${single.provider}/${single.model}`,
      isDistinct: single.isDistinct,
    },
  ];
}

/**
 * Merge and deduplicate findings produced concurrently by multiple auditor models.
 * Overlapping defects (same file + category + line proximity within ±3 lines or identical
 * normalized title) combine their `reportedBy` provenance and retain the higher severity
 * and confidence so multi-model consensus is preserved without duplicate noise.
 */
export function mergeParallelAuditFindings(
  batches: Array<{ label: string; findings: AuditFinding[] }>,
): AuditFinding[] {
  if (batches.length === 1) {
    const only = batches[0];
    return only.findings.map((f) => ({
      ...f,
      reportedBy: f.reportedBy && f.reportedBy.length > 0 ? f.reportedBy : [only.label],
    }));
  }

  const merged: AuditFinding[] = [];
  for (const batch of batches) {
    for (const finding of batch.findings) {
      const fileNorm = finding.file.trim().toLowerCase();
      const titleNorm = finding.title.trim().toLowerCase();
      const existing = merged.find((m) => {
        if (m.file.trim().toLowerCase() !== fileNorm) return false;
        if (m.category !== finding.category) return false;
        if (m.title.trim().toLowerCase() === titleNorm) return true;
        if (m.lineStart !== undefined && finding.lineStart !== undefined) {
          return Math.abs(m.lineStart - finding.lineStart) <= 3;
        }
        return false;
      });

      if (!existing) {
        merged.push({
          ...finding,
          reportedBy: [batch.label],
        });
      } else {
        const reporters = new Set(existing.reportedBy ?? []);
        reporters.add(batch.label);
        existing.reportedBy = [...reporters];
        if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[existing.severity]) {
          existing.severity = finding.severity;
        }
        if (finding.confidence > existing.confidence) {
          existing.confidence = finding.confidence;
        }
        if (finding.description.length > existing.description.length) {
          existing.description = finding.description;
        }
        if (
          finding.suggestedFix &&
          (!existing.suggestedFix || finding.suggestedFix.length > existing.suggestedFix.length)
        ) {
          existing.suggestedFix = finding.suggestedFix;
        }
      }
    }
  }

  // Sort by severity desc, consensus count desc, confidence desc, and assign clean IDs
  merged.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const repDiff = (b.reportedBy?.length ?? 1) - (a.reportedBy?.length ?? 1);
    if (repDiff !== 0) return repDiff;
    return b.confidence - a.confidence;
  });

  return merged.map((f, idx) => ({
    ...f,
    id: `AUD-${idx + 1}`,
  }));
}

/**
 * Select a distinct auditor model to avoid same-model blind spots.
 *
 * Priority:
 * 1. Explicit `config.auditorModel` override (with `config.auditorProvider || authorProvider`).
 * 2. Candidate with a different provider AND different model.
 * 3. Candidate with a different model on the same provider.
 * 4. Candidate with a different provider (even if model ID matches).
 * 5. Fallback to the author model (`isDistinct: false`) if no second candidate exists.
 */
export function selectDistinctAuditorModel(
  authorProvider: string,
  authorModel: string,
  config: AutoAuditorConfig,
  candidates: Array<{ provider: string; model: string }>,
): { provider: string; model: string; isDistinct: boolean } {
  const configuredModel =
    typeof config.auditorModel === 'string' ? config.auditorModel.trim() : '';
  if (configuredModel.length > 0) {
    const configuredProvider =
      typeof config.auditorProvider === 'string' && config.auditorProvider.trim().length > 0
        ? config.auditorProvider.trim()
        : authorProvider;
    const isDistinct =
      configuredModel !== authorModel || configuredProvider !== authorProvider;
    return {
      provider: configuredProvider,
      model: configuredModel,
      isDistinct,
    };
  }

  const validCandidates = (candidates ?? [])
    .map((c) => ({
      provider: typeof c?.provider === 'string' ? c.provider.trim() : '',
      model: typeof c?.model === 'string' ? c.model.trim() : '',
    }))
    .filter((c) => c.provider.length > 0 && c.model.length > 0);

  const diffProviderAndModel = validCandidates.find(
    (c) => c.provider !== authorProvider && c.model !== authorModel,
  );
  if (diffProviderAndModel) {
    return {
      provider: diffProviderAndModel.provider,
      model: diffProviderAndModel.model,
      isDistinct: true,
    };
  }

  const diffModelSameProvider = validCandidates.find((c) => c.model !== authorModel);
  if (diffModelSameProvider) {
    return {
      provider: diffModelSameProvider.provider,
      model: diffModelSameProvider.model,
      isDistinct: true,
    };
  }

  const diffProviderOnly = validCandidates.find((c) => c.provider !== authorProvider);
  if (diffProviderOnly) {
    return {
      provider: diffProviderOnly.provider,
      model: diffProviderOnly.model,
      isDistinct: true,
    };
  }

  return {
    provider: authorProvider,
    model: authorModel,
    isDistinct: false,
  };
}

/** Compute diff stats from a unified git diff string. */
function computeDiffStats(diff: string): AuditDiffStats {
  if (!diff) {
    return { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
  }

  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  const lines = diff.split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      filesChanged++;
    } else if (line.startsWith('+') && !line.startsWith('+++ ')) {
      linesAdded++;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      linesRemoved++;
    }
  }

  return { filesChanged, linesAdded, linesRemoved };
}

/**
 * Safely extract a scoped git diff without invoking a shell.
 * Excludes lockfiles and binary assets (png, jpg, pdf) and truncates cleanly
 * at `maxChars` with a marker if oversized.
 */
export async function extractScopedDiff(
  cwd: string,
  baselineTreeHash?: string,
  maxChars = 60_000,
): Promise<{ diff: string; stats: AuditDiffStats }> {
  const tmpIndex = path.join(
    os.tmpdir(),
    `vibe-audit-idx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  const execOpts = { cwd, env, maxBuffer: 20 * 1024 * 1024 };
  let rawDiff = '';

  const baseline = baselineTreeHash?.trim();
  try {
    // Stage working tree (including newly created untracked files) into an isolated temp index (D-28)
    await execFileAsync('git', ['add', '-A'], execOpts);
    if (baseline) {
      const { stdout } = await execFileAsync(
        'git',
        ['diff', '--cached', baseline, ...DIFF_EXCLUDE_ARGS],
        execOpts,
      );
      rawDiff = stdout;
    } else {
      try {
        const { stdout } = await execFileAsync(
          'git',
          ['diff', '--cached', 'HEAD', ...DIFF_EXCLUDE_ARGS],
          execOpts,
        );
        rawDiff = stdout;
      } catch {
        // Fallback when repository has no HEAD commit yet
        const { stdout } = await execFileAsync(
          'git',
          ['diff', '--cached', ...DIFF_EXCLUDE_ARGS],
          execOpts,
        );
        rawDiff = stdout;
      }
    }
  } catch {
    // Fallback to plain git diff if temp-index staging fails
    const plainOpts = { cwd, maxBuffer: 20 * 1024 * 1024 };
    if (baseline) {
      const { stdout } = await execFileAsync('git', ['diff', baseline, ...DIFF_EXCLUDE_ARGS], plainOpts);
      rawDiff = stdout;
    } else {
      try {
        const { stdout } = await execFileAsync('git', ['diff', 'HEAD', ...DIFF_EXCLUDE_ARGS], plainOpts);
        rawDiff = stdout;
      } catch {
        const { stdout } = await execFileAsync('git', ['diff', ...DIFF_EXCLUDE_ARGS], plainOpts);
        rawDiff = stdout;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
    } catch {
      // Best-effort cleanup
    }
  }

  return formatExtractedDiff(rawDiff, maxChars);
}

const VALID_GIT_REF_REGEX = /^[A-Za-z0-9._/@~^-]+$/;

function formatExtractedDiff(
  rawDiff: string,
  maxChars: number,
): { diff: string; stats: AuditDiffStats } {
  const stats = computeDiffStats(rawDiff);

  if (maxChars > 0 && rawDiff.length > maxChars) {
    let cutIndex = maxChars;
    const lastNewline = rawDiff.lastIndexOf('\n', maxChars);
    if (lastNewline > Math.floor(maxChars * 0.8)) {
      cutIndex = lastNewline;
    }
    const truncated =
      rawDiff.slice(0, cutIndex) +
      `\n\n[... diff truncated at ${maxChars} chars (${rawDiff.length} total) ...]`;
    return { diff: truncated, stats };
  }

  return { diff: rawDiff, stats };
}

/**
 * Extract a diff for a GitHub PR, a git base branch ref (`<baseRef>...HEAD`),
 * or the local working tree, strictly without invoking a shell.
 */
export async function extractBranchOrPrDiff(
  cwd: string,
  options: { baseRef?: string; prNumber?: number; maxChars?: number } = {},
): Promise<{
  diff: string;
  stats: AuditDiffStats;
  target: { mode: 'working_tree' | 'branch' | 'pr'; baseRef?: string; prNumber?: number };
}> {
  const maxChars = options.maxChars ?? 60_000;
  const execOpts = { cwd, maxBuffer: 20 * 1024 * 1024 };

  if (options.prNumber !== undefined) {
    if (
      typeof options.prNumber !== 'number' ||
      !Number.isInteger(options.prNumber) ||
      options.prNumber <= 0
    ) {
      throw new Error(`Invalid PR number: ${String(options.prNumber)}`);
    }
    const { stdout } = await execFileAsync(
      'gh',
      ['pr', 'diff', String(options.prNumber)],
      execOpts,
    );
    const { diff, stats } = formatExtractedDiff(stdout, maxChars);
    return {
      diff,
      stats,
      target: { mode: 'pr', prNumber: options.prNumber },
    };
  }

  if (options.baseRef !== undefined) {
    const baseRef = typeof options.baseRef === 'string' ? options.baseRef.trim() : '';
    if (!baseRef || baseRef.startsWith('-') || !VALID_GIT_REF_REGEX.test(baseRef)) {
      throw new Error(`Invalid git base ref: ${String(options.baseRef)}`);
    }
    const { stdout } = await execFileAsync(
      'git',
      ['diff', `${baseRef}...HEAD`, ...DIFF_EXCLUDE_ARGS],
      execOpts,
    );
    const { diff, stats } = formatExtractedDiff(stdout, maxChars);
    return {
      diff,
      stats,
      target: { mode: 'branch', baseRef },
    };
  }

  const { diff, stats } = await extractScopedDiff(cwd, undefined, maxChars);
  return {
    diff,
    stats,
    target: { mode: 'working_tree' },
  };
}

/** Attempt to parse JSON from raw text, fenced code blocks, or embedded JSON substrings. */
function tryExtractJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // 1. Direct JSON parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` blocks
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try next block
    }
  }

  // 3. Outermost JSON object or array
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      // continue
    }
  }

  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      return JSON.parse(trimmed.slice(firstBracket, lastBracket + 1));
    } catch {
      // continue
    }
  }

  return null;
}

/**
 * Parse and validate auditor findings from raw or fenced JSON output.
 * Deduplicates by `(file, lineStart, title)` and never throws.
 */
export function parseAuditFindings(rawText: string): AuditFinding[] {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return [];
  }

  const parsed = tryExtractJson(rawText);
  if (!parsed) return [];

  let rawList: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as { findings?: unknown }).findings)
  ) {
    rawList = (parsed as { findings: unknown[] }).findings;
  } else {
    return [];
  }

  const results: AuditFinding[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;

    const rawTitle = typeof rec.title === 'string' ? rec.title.trim() : '';
    const rawDesc = typeof rec.description === 'string' ? rec.description.trim() : '';
    if (!rawTitle && !rawDesc) continue;

    const title = rawTitle || rawDesc.slice(0, 120);
    const description = rawDesc || title;

    const file =
      typeof rec.file === 'string' && rec.file.trim().length > 0
        ? rec.file.trim()
        : 'unknown';

    const lineStart =
      typeof rec.lineStart === 'number' && Number.isFinite(rec.lineStart) && rec.lineStart > 0
        ? Math.floor(rec.lineStart)
        : undefined;

    const lineEnd =
      typeof rec.lineEnd === 'number' &&
      Number.isFinite(rec.lineEnd) &&
      rec.lineEnd > 0 &&
      (lineStart === undefined || Math.floor(rec.lineEnd) >= lineStart)
        ? Math.floor(rec.lineEnd)
        : undefined;

    const dedupeKey = `${file.toLowerCase()}::${lineStart ?? 0}::${title.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const id =
      typeof rec.id === 'string' && rec.id.trim().length > 0
        ? rec.id.trim()
        : `AUD-${results.length + 1}`;

    const sevCandidate = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : '';
    const severity: AuditSeverity = (VALID_SEVERITIES as readonly string[]).includes(sevCandidate)
      ? (sevCandidate as AuditSeverity)
      : 'medium';

    const catCandidate = typeof rec.category === 'string' ? rec.category.trim().toLowerCase() : '';
    const category: AuditCategory = (VALID_CATEGORIES as readonly string[]).includes(catCandidate)
      ? (catCandidate as AuditCategory)
      : 'bug';

    const rawConfidence =
      typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)
        ? rec.confidence
        : 0.7;
    const confidence = Math.min(1, Math.max(0, rawConfidence));

    const suggestedFix =
      typeof rec.suggestedFix === 'string' && rec.suggestedFix.trim().length > 0
        ? rec.suggestedFix.trim()
        : undefined;

    const finding: AuditFinding = {
      id,
      severity,
      category,
      file,
      title,
      description,
      confidence,
    };
    if (lineStart !== undefined) finding.lineStart = lineStart;
    if (lineEnd !== undefined) finding.lineEnd = lineEnd;
    if (suggestedFix !== undefined) finding.suggestedFix = suggestedFix;

    results.push(finding);
  }

  return results;
}

/** Filter findings to those at or above `minSeverity` using `SEVERITY_RANK`. */
export function filterActionableFindings(
  findings: AuditFinding[],
  minSeverity: AuditSeverity,
): AuditFinding[] {
  const threshold = SEVERITY_RANK[minSeverity] ?? SEVERITY_RANK.high;
  return findings.filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= threshold);
}

/**
 * Build the remediation prompt sent back to the Author model with actionable
 * audit findings and structured disposition instructions.
 */
export function buildAuthorRemediationPrompt(
  findings: AuditFinding[],
  round: number,
  maxRounds: number,
): string {
  const lines: string[] = [
    `## Autonomous Code Audit — Remediation Round ${round} of ${maxRounds}`,
    '',
    'An independent code auditor reviewed your working-tree diff and reported the following actionable findings:',
    '',
  ];

  for (const f of findings) {
    const loc = f.lineStart
      ? f.lineEnd && f.lineEnd !== f.lineStart
        ? `${f.file}:${f.lineStart}-${f.lineEnd}`
        : `${f.file}:${f.lineStart}`
      : f.file;
    lines.push(`- [${f.id}] (${f.severity}/${f.category}) ${loc} — ${f.title}`);
    lines.push(`  Description: ${f.description}`);
    if (f.suggestedFix) {
      lines.push(`  Suggested fix: ${f.suggestedFix}`);
    }
  }

  lines.push(
    '',
    'For EACH finding above, choose one disposition:',
    '- **FIX**: Fix the defect directly in the codebase using your file tools.',
    '- **OVERRIDE**: Keep the current code ONLY if an intentional architectural/product decision or verified invariant overrides the auditor, and explain your concrete justification.',
    '- **DEFER**: Defer for human review if resolving it requires out-of-scope changes or human clarification.',
    '',
    'After making any code edits, you MUST conclude with a structured JSON block inside `<audit_dispositions>` tags covering every finding ID:',
    '<audit_dispositions>[{"findingId":"AUD-1","disposition":"FIX"|"OVERRIDE"|"DEFER","rationale":"..."}]</audit_dispositions>',
  );

  return lines.join('\n');
}

/**
 * Parse Author remediation dispositions from `<audit_dispositions>...</audit_dispositions>`
 * (or fallback JSON block). Defaults any omitted finding to `DEFER`.
 */
export function parseAuthorDispositions(
  authorText: string,
  findings: AuditFinding[],
  round?: number,
): AuditDispositionRecord[] {
  if (!findings || findings.length === 0) return [];

  let parsed: unknown = null;
  if (typeof authorText === 'string' && authorText.trim().length > 0) {
    // Prefer the last <audit_dispositions>...</audit_dispositions> block
    const tagRegex = /<audit_dispositions>([\s\S]*?)<\/audit_dispositions>/gi;
    let lastMatchContent: string | null = null;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(authorText)) !== null) {
      lastMatchContent = m[1];
    }

    if (lastMatchContent !== null) {
      parsed = tryExtractJson(lastMatchContent);
    } else {
      parsed = tryExtractJson(authorText);
    }
  }

  let rawEntries: unknown[] = [];
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { dispositions?: unknown }).dispositions)
  ) {
    rawEntries = (parsed as { dispositions: unknown[] }).dispositions;
  }

  const byId = new Map<string, { disposition: AuditDisposition; rationale: string }>();
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawId = typeof rec.findingId === 'string' ? rec.findingId.trim() : '';
    if (!rawId) continue;

    const rawDisp =
      typeof rec.disposition === 'string' ? rec.disposition.trim().toUpperCase() : '';
    const disposition: AuditDisposition = (VALID_DISPOSITIONS as readonly string[]).includes(
      rawDisp,
    )
      ? (rawDisp as AuditDisposition)
      : 'DEFER';

    const rationale =
      typeof rec.rationale === 'string' && rec.rationale.trim().length > 0
        ? rec.rationale.trim()
        : disposition === 'FIX'
          ? 'Fixed by author.'
          : disposition === 'OVERRIDE'
            ? 'Overridden by author.'
            : 'Deferred for human review.';

    byId.set(rawId.toLowerCase(), { disposition, rationale });
  }

  return findings.map((f) => {
    const matched = byId.get(f.id.toLowerCase());
    const record: AuditDispositionRecord = matched
      ? {
          findingId: f.id,
          disposition: matched.disposition,
          rationale: matched.rationale,
        }
      : {
          findingId: f.id,
          disposition: 'DEFER',
          rationale: 'Omitted from author disposition report; deferred for human review.',
        };
    if (round !== undefined) {
      record.resolvedInRound = round;
    }
    return record;
  });
}

export interface AuditorCallInput {
  provider: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  responseSchema: Record<string, unknown>;
  round: number;
  signal?: AbortSignal;
}

export interface AuditorCallResult {
  text: string;
  costUsd?: number;
}

export interface AuthorTurnResult {
  text: string;
  costUsd?: number;
}

export interface RunAuditLoopParams {
  cwd: string;
  baselineTreeHash?: string;
  config: Partial<AutoAuditorConfig>;
  authorProvider: string;
  authorModel: string;
  candidateModels?: Array<{ provider: string; model: string }>;
  callAuditor: (input: AuditorCallInput) => Promise<AuditorCallResult | string>;
  runAuthorTurn?: (prompt: string, round: number) => Promise<AuthorTurnResult | string>;
  getDiff?: (
    cwd: string,
    baselineTreeHash?: string,
  ) => Promise<{ diff: string; stats: AuditDiffStats }>;
  verifyGate?: () => Promise<VerifyGateResult>;
  diffTarget?: AuditSummaryReport['diffTarget'];
  projectRules?: string;
  signal?: AbortSignal;
  onRoundComplete?: (report: AuditRoundReport) => void | Promise<void>;
}

/** Stable signature for deduplicating overridden findings across rounds. */
function findingSignature(finding: Pick<AuditFinding, 'file' | 'title'>): string {
  return `${finding.file.trim().toLowerCase()}::${finding.title.trim().toLowerCase()}`;
}

function buildAuditorUserPrompt(
  diff: string,
  stats: AuditDiffStats,
  round: number,
  maxRounds: number,
  projectRules?: string,
  overriddenNotes?: string[],
  verification?: VerifyGateResult,
): string {
  const sections: string[] = [
    `Audit Round: ${round} of ${maxRounds}`,
    `Diff Stats: ${stats.filesChanged} file(s), +${stats.linesAdded} / -${stats.linesRemoved}`,
  ];

  if (projectRules && projectRules.trim().length > 0) {
    sections.push('', 'Project Rules / Invariants:', projectRules.trim());
  }

  if (verification && !verification.passed) {
    sections.push(
      '',
      'Deterministic Verification Gate FAILED:',
      `Command: ${verification.command || '(verification gate)'} (exit code ${verification.exitCode})`,
      'Output:',
      verification.summary || '(no output)',
    );
  }

  if (overriddenNotes && overriddenNotes.length > 0) {
    sections.push(
      '',
      'Previously Overridden Findings (do NOT re-report unless a new defect was introduced):',
      ...overriddenNotes.map((n) => `- ${n}`),
    );
  }

  sections.push('', 'Unified Diff:', '```diff', diff, '```');
  return sections.join('\n');
}

async function runVerifyGateSafe(
  verifyGate: () => Promise<VerifyGateResult>,
  fallbackCommand?: string,
): Promise<VerifyGateResult> {
  try {
    return await verifyGate();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      command: fallbackCommand ?? '',
      exitCode: -1,
      summary: `Verification gate threw an error: ${msg}`,
      durationMs: 0,
    };
  }
}

/**
 * Run the cross-model autonomous code audit and remediation loop.
 */
export async function runAuditRemediationLoop(
  params: RunAuditLoopParams,
): Promise<AuditSummaryReport> {
  const startedAt = Date.now();
  const cfg = normalizeAutoAuditorConfig(params.config);
  const targets = resolveAuditorTargets(
    params.authorProvider,
    params.authorModel,
    cfg,
    params.candidateModels ?? [],
  );
  const primaryTarget = targets[0];
  const summaryAuditorProvider =
    targets.length > 1
      ? Array.from(new Set(targets.map((t) => t.provider))).join('+')
      : primaryTarget.provider;
  const summaryAuditorModel =
    targets.length > 1
      ? targets.map((t) => t.label).join(' + ')
      : primaryTarget.model;
  const anyDistinct = targets.some((t) => t.isDistinct);

  const rounds: AuditRoundReport[] = [];
  const overriddenSignatures = new Set<string>();
  const overriddenNotes: string[] = [];
  const seenFindingKeys = new Set<string>();

  let totalFixed = 0;
  let totalOverridden = 0;
  let totalDeferred = 0;
  let totalCostUsd = 0;
  let latestVerification: VerifyGateResult | undefined;

  const verifyEnabled = Boolean(params.verifyGate) && cfg.verifyGateEnabled !== false;

  const makeSummary = (
    status: AuditSummaryReport['status'],
    unresolved: number,
    reason?: string,
  ): AuditSummaryReport => {
    let effectiveStatus = status;
    let effectiveReason = reason;

    // Crucial gate invariant: never report clean, remediated, or overridden while verification is failing (D-28).
    if (
      latestVerification &&
      !latestVerification.passed &&
      (effectiveStatus === 'clean' || effectiveStatus === 'remediated' || effectiveStatus === 'overridden')
    ) {
      effectiveStatus = 'unresolved';
      const cmdLabel = latestVerification.command || 'verification';
      effectiveReason = `Verification gate failed (${cmdLabel}, exit code ${latestVerification.exitCode}): ${latestVerification.summary || 'command failed'}`;
    }

    const summary: AuditSummaryReport = {
      status: effectiveStatus,
      authorProvider: params.authorProvider,
      authorModel: params.authorModel,
      auditorProvider: summaryAuditorProvider,
      auditorModel: summaryAuditorModel,
      isDistinctModel: anyDistinct,
      rounds,
      totals: {
        findings: seenFindingKeys.size,
        fixed: totalFixed,
        overridden: totalOverridden,
        deferred: totalDeferred,
        unresolved,
      },
      totalDurationMs: Date.now() - startedAt,
      totalCostUsd,
    };
    if (params.diffTarget !== undefined) {
      summary.diffTarget = params.diffTarget;
    }
    if (latestVerification !== undefined) {
      summary.verification = latestVerification;
    }
    if (effectiveReason !== undefined) {
      summary.reason = effectiveReason;
    }
    return summary;
  };

  if (params.signal?.aborted) {
    return makeSummary('skipped', 0, 'Audit aborted before start');
  }

  const diffFn = params.getDiff ?? ((cwd, hash) => extractScopedDiff(cwd, hash));

  if (verifyEnabled && params.verifyGate) {
    latestVerification = await runVerifyGateSafe(params.verifyGate, cfg.verifyCommand);
  }

  for (let round = 1; round <= cfg.maxRounds; round++) {
    if (params.signal?.aborted) {
      return makeSummary(
        rounds.length === 0 ? 'skipped' : 'unresolved',
        0,
        'Audit aborted',
      );
    }

    const roundStart = Date.now();
    let diffResult: { diff: string; stats: AuditDiffStats };
    try {
      diffResult = await diffFn(params.cwd, params.baselineTreeHash);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return makeSummary('error', 0, `Failed to extract diff: ${msg}`);
    }

    if (!diffResult.diff || diffResult.diff.trim().length === 0) {
      if (round === 1) {
        return makeSummary('skipped', 0, 'No working-tree changes to audit');
      }
      const convergedStatus: AuditSummaryReport['status'] =
        totalFixed > 0 ? 'remediated' : totalOverridden > 0 ? 'overridden' : 'clean';
      return makeSummary(convergedStatus, 0);
    }

    const userPrompt = buildAuditorUserPrompt(
      diffResult.diff,
      diffResult.stats,
      round,
      cfg.maxRounds,
      params.projectRules,
      overriddenNotes,
      latestVerification,
    );

    let roundCostUsd = 0;
    const auditorRuns: AuditorRunSummary[] = [];
    const findingBatches: Array<{ label: string; findings: AuditFinding[] }> = [];
    const failureMessages: string[] = [];

    const settled = await Promise.allSettled(
      targets.map(async (target) => {
        const tStart = Date.now();
        const rawAuditorResult = await params.callAuditor({
          provider: target.provider,
          model: target.model,
          systemPrompt: AUDITOR_SYSTEM_PROMPT,
          userPrompt,
          responseSchema: AUDITOR_RESPONSE_SCHEMA,
          round,
          signal: params.signal,
        });
        const text =
          typeof rawAuditorResult === 'string'
            ? rawAuditorResult
            : (rawAuditorResult.text ?? '');
        const costUsd =
          typeof rawAuditorResult === 'object' &&
          rawAuditorResult !== null &&
          typeof rawAuditorResult.costUsd === 'number' &&
          Number.isFinite(rawAuditorResult.costUsd)
            ? rawAuditorResult.costUsd
            : 0;
        const parsed = parseAuditFindings(text);
        return {
          target,
          parsed,
          costUsd,
          durationMs: Date.now() - tStart,
        };
      }),
    );

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      const target = targets[i];
      if (outcome.status === 'fulfilled') {
        const { parsed, costUsd, durationMs } = outcome.value;
        roundCostUsd += costUsd;
        findingBatches.push({ label: target.label, findings: parsed });
        auditorRuns.push({
          provider: target.provider,
          model: target.model,
          label: target.label,
          durationMs,
          findingsCount: parsed.length,
          costUsd,
        });
      } else {
        const msg =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        failureMessages.push(targets.length > 1 ? `${target.label}: ${msg}` : msg);
        auditorRuns.push({
          provider: target.provider,
          model: target.model,
          label: target.label,
          durationMs: Date.now() - roundStart,
          findingsCount: 0,
          error: msg,
        });
      }
    }

    if (findingBatches.length === 0) {
      if (params.signal?.aborted) {
        return makeSummary(
          rounds.length === 0 ? 'skipped' : 'unresolved',
          0,
          'Audit aborted',
        );
      }
      return makeSummary(
        'error',
        0,
        `Auditor call failed: ${failureMessages.join('; ') || 'all auditors failed'}`,
      );
    }

    const findings =
      targets.length === 1
        ? findingBatches[0].findings
        : mergeParallelAuditFindings(findingBatches);
    for (const f of findings) {
      seenFindingKeys.add(findingSignature(f));
    }

    const actionable = filterActionableFindings(findings, cfg.minSeverity);
    const remainingActionable = actionable.filter(
      (f) => !overriddenSignatures.has(findingSignature(f)),
    );

    const verificationFailed = Boolean(latestVerification && !latestVerification.passed);
    const shouldRemediateVerifyOnly =
      remainingActionable.length === 0 &&
      verificationFailed &&
      cfg.autoRemediate &&
      Boolean(params.runAuthorTurn) &&
      round < cfg.maxRounds;

    if (remainingActionable.length === 0 && !shouldRemediateVerifyOnly) {
      totalCostUsd += roundCostUsd;
      const roundReport: AuditRoundReport = {
        round,
        auditorProvider: summaryAuditorProvider,
        auditorModel: summaryAuditorModel,
        authorProvider: params.authorProvider,
        authorModel: params.authorModel,
        isDistinctModel: anyDistinct,
        diffStats: diffResult.stats,
        findings,
        actionableFindings: [],
        dispositions: [],
        auditorRuns,
        ...(latestVerification !== undefined ? { verification: latestVerification } : {}),
        durationMs: Date.now() - roundStart,
        costUsd: roundCostUsd,
      };
      rounds.push(roundReport);
      await params.onRoundComplete?.(roundReport);

      const finalStatus: AuditSummaryReport['status'] =
        totalFixed > 0 ? 'remediated' : totalOverridden > 0 ? 'overridden' : 'clean';
      return makeSummary(finalStatus, 0);
    }

    if (!cfg.autoRemediate || !params.runAuthorTurn || round >= cfg.maxRounds) {
      totalCostUsd += roundCostUsd;
      const roundReport: AuditRoundReport = {
        round,
        auditorProvider: summaryAuditorProvider,
        auditorModel: summaryAuditorModel,
        authorProvider: params.authorProvider,
        authorModel: params.authorModel,
        isDistinctModel: anyDistinct,
        diffStats: diffResult.stats,
        findings,
        actionableFindings: remainingActionable,
        dispositions: [],
        auditorRuns,
        ...(latestVerification !== undefined ? { verification: latestVerification } : {}),
        durationMs: Date.now() - roundStart,
        costUsd: roundCostUsd,
      };
      rounds.push(roundReport);
      await params.onRoundComplete?.(roundReport);

      const reason = !cfg.autoRemediate
        ? 'Auto-remediation disabled'
        : !params.runAuthorTurn
          ? 'No author remediation handler configured'
          : `Reached max audit rounds (${cfg.maxRounds})`;
      return makeSummary('unresolved', remainingActionable.length, reason);
    }

    if (params.signal?.aborted) {
      return makeSummary('unresolved', remainingActionable.length, 'Audit aborted');
    }

    const remediationTargets: AuditFinding[] = shouldRemediateVerifyOnly
      ? [
          {
            id: `V-${round}`,
            severity: 'high',
            category: 'error',
            file: '(verification-gate)',
            title: `Verification gate failed (${latestVerification?.command || 'verification'}, exit code ${latestVerification?.exitCode ?? 1})`,
            description: latestVerification?.summary || 'Verification command failed.',
            suggestedFix: `Fix the failure reported by \`${latestVerification?.command || 'verification'}\` and ensure the verification gate passes.`,
            confidence: 1.0,
          },
        ]
      : remainingActionable;

    const remediationPrompt = buildAuthorRemediationPrompt(
      remediationTargets,
      round,
      cfg.maxRounds,
    );

    let authorText = '';
    try {
      const rawAuthorResult = await params.runAuthorTurn(remediationPrompt, round);
      if (typeof rawAuthorResult === 'string') {
        authorText = rawAuthorResult;
      } else {
        authorText = rawAuthorResult.text ?? '';
        if (typeof rawAuthorResult.costUsd === 'number' && Number.isFinite(rawAuthorResult.costUsd)) {
          roundCostUsd += rawAuthorResult.costUsd;
        }
      }
    } catch (err: unknown) {
      if (params.signal?.aborted) {
        return makeSummary('unresolved', remainingActionable.length, 'Audit aborted');
      }
      const msg = err instanceof Error ? err.message : String(err);
      return makeSummary('error', remainingActionable.length, `Author remediation failed: ${msg}`);
    }

    const dispositions = parseAuthorDispositions(authorText, remediationTargets, round);
    const findingById = new Map(remediationTargets.map((f) => [f.id.toLowerCase(), f]));

    let roundFixed = 0;
    let roundDeferred = 0;
    for (const disp of dispositions) {
      if (disp.disposition === 'FIX') {
        roundFixed++;
        totalFixed++;
      } else if (disp.disposition === 'OVERRIDE') {
        totalOverridden++;
        const matchedFinding = findingById.get(disp.findingId.toLowerCase());
        if (matchedFinding) {
          const sig = findingSignature(matchedFinding);
          if (!overriddenSignatures.has(sig)) {
            overriddenSignatures.add(sig);
            overriddenNotes.push(
              `${matchedFinding.file} — ${matchedFinding.title} (Author rationale: ${disp.rationale})`,
            );
          }
        }
      } else {
        roundDeferred++;
        totalDeferred++;
      }
    }

    if ((roundFixed > 0 || verificationFailed) && verifyEnabled && params.verifyGate) {
      latestVerification = await runVerifyGateSafe(params.verifyGate, cfg.verifyCommand);
    }

    totalCostUsd += roundCostUsd;
    const roundReport: AuditRoundReport = {
      round,
      auditorProvider: summaryAuditorProvider,
      auditorModel: summaryAuditorModel,
      authorProvider: params.authorProvider,
      authorModel: params.authorModel,
      isDistinctModel: anyDistinct,
      diffStats: diffResult.stats,
      findings,
      actionableFindings: remainingActionable,
      dispositions,
      auditorRuns,
      ...(latestVerification !== undefined ? { verification: latestVerification } : {}),
      durationMs: Date.now() - roundStart,
      costUsd: roundCostUsd,
    };
    rounds.push(roundReport);
    await params.onRoundComplete?.(roundReport);

    if (params.signal?.aborted) {
      return makeSummary('unresolved', roundDeferred, 'Audit aborted');
    }

    // If no findings were marked FIX (all were OVERRIDE or DEFER), exit without
    // wasting another audit round.
    if (roundFixed === 0) {
      if (roundDeferred > 0) {
        return makeSummary('unresolved', roundDeferred, 'Remaining findings deferred for human review');
      }
      const status: AuditSummaryReport['status'] = totalFixed > 0 ? 'remediated' : 'overridden';
      return makeSummary(status, 0);
    }
  }

  return makeSummary('unresolved', 0, `Reached max audit rounds (${cfg.maxRounds})`);
}

export type AuditReport = AuditSummaryReport;

function mapSeverityToSarifLevel(severity: AuditSeverity): 'error' | 'warning' | 'note' {
  if (severity === 'critical' || severity === 'high') return 'error';
  if (severity === 'medium') return 'warning';
  return 'note';
}

/**
 * Format an AuditReport (AuditSummaryReport) as a valid SARIF 2.1.0 JSON string.
 */
export function formatAuditSarif(report: AuditReport): string {
  const rulesMap = new Map<
    string,
    {
      id: string;
      name: string;
      shortDescription: { text: string };
      defaultConfiguration: { level: 'error' | 'warning' | 'note' };
    }
  >();

  const results: Array<{
    ruleId: string;
    level: 'error' | 'warning' | 'note';
    message: { text: string };
    locations: Array<{
      physicalLocation: {
        artifactLocation: { uri: string };
        region?: { startLine: number; endLine?: number };
      };
    }>;
    properties?: Record<string, unknown>;
  }> = [];

  const seenFindings = new Set<string>();
  const rounds = Array.isArray(report?.rounds) ? report.rounds : [];

  for (const round of rounds) {
    const findings = Array.isArray(round?.findings) ? round.findings : [];
    for (const finding of findings) {
      if (!finding || typeof finding !== 'object') continue;
      const file = typeof finding.file === 'string' && finding.file.trim().length > 0
        ? finding.file.trim().replace(/\\/g, '/')
        : 'unknown';
      const title = typeof finding.title === 'string' ? finding.title.trim() : '';
      const description = typeof finding.description === 'string' ? finding.description.trim() : '';
      const lineStart =
        typeof finding.lineStart === 'number' &&
        Number.isFinite(finding.lineStart) &&
        finding.lineStart > 0
          ? Math.floor(finding.lineStart)
          : undefined;
      const lineEnd =
        typeof finding.lineEnd === 'number' &&
        Number.isFinite(finding.lineEnd) &&
        lineStart !== undefined &&
        Math.floor(finding.lineEnd) >= lineStart
          ? Math.floor(finding.lineEnd)
          : undefined;

      const dedupeKey = `${file.toLowerCase()}::${lineStart ?? 0}::${title.toLowerCase()}`;
      if (seenFindings.has(dedupeKey)) continue;
      seenFindings.add(dedupeKey);

      const category =
        typeof finding.category === 'string' && finding.category.trim().length > 0
          ? finding.category.trim().toLowerCase()
          : 'bug';
      const ruleId = `vibe-audit/${category}`;
      const level = mapSeverityToSarifLevel(finding.severity);

      if (!rulesMap.has(ruleId)) {
        const capCategory = category.charAt(0).toUpperCase() + category.slice(1);
        rulesMap.set(ruleId, {
          id: ruleId,
          name: `VibeAudit${capCategory}`,
          shortDescription: {
            text: `Vibe Autonomous Code Auditor (${category})`,
          },
          defaultConfiguration: { level },
        });
      }

      const messageText =
        title && description && description !== title
          ? `${title}: ${description}`
          : title || description || 'Audit finding';

      const physicalLocation: {
        artifactLocation: { uri: string };
        region?: { startLine: number; endLine?: number };
      } = {
        artifactLocation: { uri: file },
      };
      if (lineStart !== undefined) {
        physicalLocation.region =
          lineEnd !== undefined ? { startLine: lineStart, endLine: lineEnd } : { startLine: lineStart };
      }

      results.push({
        ruleId,
        level,
        message: { text: messageText },
        locations: [{ physicalLocation }],
        properties: {
          findingId: finding.id,
          severity: finding.severity,
          category,
          confidence: finding.confidence,
          ...(finding.suggestedFix ? { suggestedFix: finding.suggestedFix } : {}),
        },
      });
    }
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Vibe Autonomous Code Auditor',
            version: '1.3.0',
            rules: Array.from(rulesMap.values()),
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

