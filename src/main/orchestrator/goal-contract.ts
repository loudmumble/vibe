/**
 * goal-contract.ts — Compaction-Pinned `/goal` Contract & Deterministic Context Enrichment.
 *
 * Pure Node/TypeScript (zero Electron imports) so all orchestrator engines,
 * ContextCompactor, SessionManager, IPC handlers, CLI, and tests share one source of truth.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './secret-redactor';
import { inspectIcmWorkspace } from './tools/icm-tools';
import { getPinnedContextFolders } from './pinned-context';
import type {
  GeometricReasonerVerdict,
  GoalChecklistItem,
  GoalContract,
  GoalCriterion,
  GoalGateStrictness,
  GoalPhase,
  GoalWorkflowConfig,
} from './goal-types';

export type {
  GeometricReasonerVerdict,
  GoalChecklistItem,
  GoalContract,
  GoalCriterion,
  GoalGateStrictness,
  GoalPhase,
  GoalWorkflowConfig,
};

export const DEFAULT_GOAL_WORKFLOW_CONFIG: GoalWorkflowConfig = {
  pinGoalInCompaction: true,
  autoEnrichContext: true,
  icmKickoffEnabled: false,
  strictDeterministicTools: true,
  geometricGateEnabled: true,
  deterministicVerifyFirst: true,
  maxRemediationRetries: 2,
  gateStrictness: 'balanced',
  verifyCommand: '',
};

const VALID_STRICTNESS: readonly GoalGateStrictness[] = ['strict', 'balanced', 'advisory'];
const MAX_PINNED_GOAL_BYTES = 1800;
const MAX_ENRICHMENT_BYTES = 4096;
const MAX_MANIFEST_READ_BYTES = 64 * 1024;

// ─── Normalization ───────────────────────────────────────────────────────────

export function normalizeGoalWorkflowConfig(
  raw?: Partial<GoalWorkflowConfig> | null,
): GoalWorkflowConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawRetries = typeof src.maxRemediationRetries === 'number' && Number.isFinite(src.maxRemediationRetries)
    ? Math.floor(src.maxRemediationRetries)
    : DEFAULT_GOAL_WORKFLOW_CONFIG.maxRemediationRetries;
  const maxRemediationRetries = Math.max(0, Math.min(5, rawRetries));

  const gateStrictness: GoalGateStrictness =
    typeof src.gateStrictness === 'string' &&
    (VALID_STRICTNESS as readonly string[]).includes(src.gateStrictness)
      ? (src.gateStrictness as GoalGateStrictness)
      : DEFAULT_GOAL_WORKFLOW_CONFIG.gateStrictness;

  const verifyCommand =
    typeof src.verifyCommand === 'string'
      ? src.verifyCommand.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300)
      : '';

  return {
    pinGoalInCompaction:
      typeof src.pinGoalInCompaction === 'boolean'
        ? src.pinGoalInCompaction
        : DEFAULT_GOAL_WORKFLOW_CONFIG.pinGoalInCompaction,
    autoEnrichContext:
      typeof src.autoEnrichContext === 'boolean'
        ? src.autoEnrichContext
        : DEFAULT_GOAL_WORKFLOW_CONFIG.autoEnrichContext,
    icmKickoffEnabled:
      typeof src.icmKickoffEnabled === 'boolean'
        ? src.icmKickoffEnabled
        : DEFAULT_GOAL_WORKFLOW_CONFIG.icmKickoffEnabled,
    strictDeterministicTools:
      typeof src.strictDeterministicTools === 'boolean'
        ? src.strictDeterministicTools
        : DEFAULT_GOAL_WORKFLOW_CONFIG.strictDeterministicTools,
    geometricGateEnabled:
      typeof src.geometricGateEnabled === 'boolean'
        ? src.geometricGateEnabled
        : DEFAULT_GOAL_WORKFLOW_CONFIG.geometricGateEnabled,
    deterministicVerifyFirst:
      typeof src.deterministicVerifyFirst === 'boolean'
        ? src.deterministicVerifyFirst
        : DEFAULT_GOAL_WORKFLOW_CONFIG.deterministicVerifyFirst,
    maxRemediationRetries,
    gateStrictness,
    verifyCommand,
  };
}

// ─── Slash Command Parsing (`/goal`) ─────────────────────────────────────────

export type ParsedGoalCommand =
  | { matched: false }
  | { matched: true; action: 'clear' }
  | { matched: true; action: 'status' }
  | { matched: true; action: 'help'; message: string }
  | { matched: true; action: 'start'; contract: GoalContract; rawArgs: string };

const GOAL_CMD_RE = /^\/goal(?:\s+([\s\S]*))?$/i;

function sanitizeLine(text: string, maxLen = 280): string {
  const cleaned = text.replace(/[\0\r]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

function splitListItems(raw: string): string[] {
  return raw
    .split(/(?:\n|;|\|)/)
    .map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((s) => s.length >= 3)
    .map((s) => sanitizeLine(s, 200));
}

/**
 * Parse a leading `/goal ...` user message into an explicit action or structured GoalContract.
 *
 * Supported forms:
 *   - `/goal clear`
 *   - `/goal status`
 *   - `/goal [--icm] <objective>`
 *   - Multi-line or inline sections: `Criteria: ...`, `Constraints: ...`, `Non-goals: ...`
 */
export function parseGoalCommand(
  input: string,
  config: GoalWorkflowConfig = DEFAULT_GOAL_WORKFLOW_CONFIG,
): ParsedGoalCommand {
  if (!input) return { matched: false };
  const trimmed = input.trim();
  const match = GOAL_CMD_RE.exec(trimmed);
  if (!match) return { matched: false };

  const rawArgs = (match[1] ?? '').trim();
  if (!rawArgs) {
    return {
      matched: true,
      action: 'help',
      message:
        'Usage: `/goal <objective>` (optional `--icm`, `Criteria: ...`, `Constraints: ...`, `Non-goals: ...`), `/goal status`, or `/goal clear`.',
    };
  }

  const lower = rawArgs.toLowerCase();
  if (lower === 'clear' || lower === 'reset' || lower === 'off') {
    return { matched: true, action: 'clear' };
  }
  if (lower === 'status' || lower === 'show') {
    return { matched: true, action: 'status' };
  }

  let body = rawArgs;
  let icmKickoff = config.icmKickoffEnabled;
  if (/^--icm(?:\s+|$)/i.test(body)) {
    icmKickoff = true;
    body = body.replace(/^--icm\s*/i, '').trim();
  }

  if (!body) {
    return {
      matched: true,
      action: 'help',
      message: 'Please provide a clear objective after `/goal` (for example: `/goal Refactor auth token refresh and add regression tests`).',
    };
  }

  // Extract optional labeled sections (Criteria / Constraints / Non-goals)
  const criteriaRaw: string[] = [];
  const constraintsRaw: string[] = [];
  const nonGoalsRaw: string[] = [];
  const objectiveLines: string[] = [];

  type Bucket = 'objective' | 'criteria' | 'constraints' | 'nongoals';
  let bucket: Bucket = 'objective';

  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    const critMatch = /^(?:success\s+criteria|criteria|acceptance\s+criteria)\s*:\s*(.*)$/i.exec(line);
    if (critMatch) {
      bucket = 'criteria';
      if (critMatch[1].trim()) criteriaRaw.push(critMatch[1].trim());
      continue;
    }
    const consMatch = /^(?:constraints|rules|guardrails)\s*:\s*(.*)$/i.exec(line);
    if (consMatch) {
      bucket = 'constraints';
      if (consMatch[1].trim()) constraintsRaw.push(consMatch[1].trim());
      continue;
    }
    const ngMatch = /^(?:non-?goals|out\s+of\s+scope|do\s+not)\s*:\s*(.*)$/i.exec(line);
    if (ngMatch) {
      bucket = 'nongoals';
      if (ngMatch[1].trim()) nonGoalsRaw.push(ngMatch[1].trim());
      continue;
    }

    if (bucket === 'criteria') criteriaRaw.push(line);
    else if (bucket === 'constraints') constraintsRaw.push(line);
    else if (bucket === 'nongoals') nonGoalsRaw.push(line);
    else objectiveLines.push(line);
  }

  const objective = sanitizeLine(objectiveLines.join(' ') || body, 360);
  const parsedCriteria = splitListItems(criteriaRaw.join('\n')).slice(0, 8);
  const constraints = splitListItems(constraintsRaw.join('\n')).slice(0, 6);
  const nonGoals = splitListItems(nonGoalsRaw.join('\n')).slice(0, 6);

  // Seed default verifiable criteria if the user didn't list explicit criteria
  const finalCriteriaTexts =
    parsedCriteria.length > 0
      ? parsedCriteria
      : [
          `Deliver the stated objective completely: ${sanitizeLine(objective, 140)}`,
          'All relevant build, typecheck, and automated test checks pass cleanly',
          'Changes stay minimal, strictly within scope, and free of regressions',
        ];

  const now = Date.now();
  const contract: GoalContract = {
    id: `goal-${crypto.randomUUID().slice(0, 8)}`,
    objective,
    successCriteria: finalCriteriaTexts.map((text, idx) => ({
      id: `C${idx + 1}`,
      text,
      met: false,
    })),
    constraints,
    nonGoals,
    phase: icmKickoff ? 'kickoff' : 'research',
    checklist: [
      ...(icmKickoff ? [{ id: 'S0', text: 'ICM kickoff / workspace structure check', status: 'in_progress' as const }] : []),
      { id: 'S1', text: 'Research & inspect affected files and tests', status: icmKickoff ? 'pending' : 'in_progress' },
      { id: 'S2', text: 'Plan minimal, scoped changes', status: 'pending' },
      { id: 'S3', text: 'Execute changes via deterministic tools & bash runner', status: 'pending' },
      { id: 'S4', text: 'Verify build/tests and pass Geometric Reasoner gate', status: 'pending' },
    ],
    icmKickoff,
    createdAt: now,
    updatedAt: now,
  };

  return { matched: true, action: 'start', contract, rawArgs };
}

// ─── Compaction-Pinned Formatting ────────────────────────────────────────────

function stripLoneSurrogates(s: string): string {
  return s.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '',
  );
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const suffix = '\n…[truncated]';
  const budget = Math.max(32, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > budget) break;
    out += ch;
    used += len;
  }
  return stripLoneSurrogates(out) + suffix;
}

const PINNED_GOAL_BLOCK_RE = /<pinned_goal_contract>[\s\S]*?<\/pinned_goal_contract>\s*/g;

/** Remove any previously embedded `<pinned_goal_contract>` block before re-prepending. */
export function stripPinnedGoalBlocks(text: string): string {
  if (!text) return text;
  return text.replace(PINNED_GOAL_BLOCK_RE, '').trimStart();
}

/**
 * Format a compact, deterministic, force-redacted `<pinned_goal_contract>` block
 * strictly bounded to `<= 1800` UTF-8 bytes (~450 tokens) for verbatim injection
 * into system prompts and every compaction summary.
 */
export function formatPinnedGoalBlock(contract: GoalContract): string {
  const safeObjective = redactSecrets(sanitizeLine(contract.objective, 320), { force: true });
  const lines: string[] = [
    '<pinned_goal_contract>',
    `Goal ID: ${contract.id} | Phase: ${contract.phase}`,
    `Objective: ${safeObjective}`,
  ];

  if (contract.successCriteria.length > 0) {
    lines.push('Success Criteria:');
    for (const c of contract.successCriteria.slice(0, 8)) {
      const mark = c.met ? '[x]' : '[ ]';
      lines.push(`- ${mark} ${c.id}: ${redactSecrets(sanitizeLine(c.text, 160), { force: true })}`);
    }
  }

  if (contract.constraints.length > 0) {
    lines.push('Constraints:');
    for (const c of contract.constraints.slice(0, 6)) {
      lines.push(`- ${redactSecrets(sanitizeLine(c, 150), { force: true })}`);
    }
  }

  if (contract.nonGoals.length > 0) {
    lines.push('Non-Goals (DO NOT DO):');
    for (const ng of contract.nonGoals.slice(0, 6)) {
      lines.push(`- ${redactSecrets(sanitizeLine(ng, 150), { force: true })}`);
    }
  }

  if (contract.lastVerdict) {
    const v = contract.lastVerdict;
    lines.push(
      `Last Geometric Gate: ${v.status.toUpperCase()} (overall=${v.overallScore.toFixed(2)}, coverage=${v.coverageScore.toFixed(2)}, constraints=${v.constraintScore.toFixed(2)}, coherence=${v.coherenceScore.toFixed(2)})`,
    );
  }

  const closing = '\n</pinned_goal_contract>';
  const body = lines.join('\n');
  const maxBodyBytes = MAX_PINNED_GOAL_BYTES - Buffer.byteLength(closing, 'utf8');
  return truncateUtf8Bytes(body, maxBodyBytes) + closing;
}

/**
 * Build concise execution guidance for an active `/goal` run, reinforcing
 * phase discipline, deterministic tooling, and the completion verification gate.
 */
export function buildGoalExecutionProtocol(
  contract: GoalContract,
  config: GoalWorkflowConfig,
): string {
  const steps: string[] = [
    '<goal_execution_protocol>',
    'An explicit `/goal` contract is active for this session and is pinned verbatim across compactions.',
  ];
  if (contract.icmKickoff || config.icmKickoffEnabled) {
    steps.push(
      '1. Kickoff (ICM): Inspect workspace contracts/links (use `icm_validate` if an ICM workspace exists) before modifying multi-module structures.',
    );
  }
  steps.push(
    '- Research & Plan: Verify exact file paths, types, and existing tests before making edits. Never guess symbols or make unrequested refactors outside the objective.',
    '- Execute: Follow the Success Criteria strictly and obey every Constraint and Non-Goal.',
  );
  if (config.geometricGateEnabled) {
    steps.push(
      `- Verify Gate (${config.gateStrictness}): Before finishing, run deterministic checks (build/typecheck/tests). On completion, Vibe's Geometric Reasoner gate verifies coverage, constraints, and coherence against observed outputs.`,
    );
  }
  steps.push('</goal_execution_protocol>');
  return steps.join('\n');
}

// ─── Strict Tool Filtering for `/goal` Runs ──────────────────────────────────

/**
 * Deterministic structured IDE/file/diff/LSP/ICM tools plus the unified `bash` runner.
 * Kept intentionally clean so strict `/goal` runs stay focused and avoid off-plan tools.
 */
export const GOAL_STRICT_ALLOWED_TOOLS = new Set<string>([
  // Structured deterministic file & search tools
  'read_file',
  'write_file',
  'edit_file',
  'patch_file',
  'apply_patch',
  'multi_edit',
  'list_dir',
  'glob',
  'search_code',
  'grep_search',
  'find_files',
  // LSP & diagnostics
  'lsp_definition',
  'lsp_references',
  'lsp_diagnostics',
  'lsp_symbols',
  'lsp_hover',
  'lsp_rename',
  // Unified bash runner & structured git read/inspection
  'bash',
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_branch',
  // Deterministic planning, ICM, skill resources, memory/knowledge read & task tracking
  'icm_validate',
  'icm_install_tools',
  'read_skill_resource',
  'tool_search',
  'task_list',
  'task_create',
  'task_update',
  'task_complete',
  'compact_context',
  'memory_search',
  'wiki_search',
  'graph_query',
]);

export function isGoalStrictAllowedTool(toolId: string): boolean {
  return GOAL_STRICT_ALLOWED_TOOLS.has(toolId);
}

// ─── Deterministic Auto-Context Enrichment ───────────────────────────────────

function safeReadSmallTextFile(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_READ_BYTES) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function safeGitCommand(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd,
      timeout: 2500,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Assemble a deterministic, bounded (`<= 4096` UTF-8 bytes), force-redacted planning
 * context bundle from local workspace metadata (git state, scripts/manifests, ICM layout,
 * pinned folder index) so the model starts grounded before its first edit.
 */
export function buildAutoEnrichmentBundle(
  cwd: string,
  contract: GoalContract,
  config: GoalWorkflowConfig,
): string | null {
  if (!cwd || !config.autoEnrichContext) return null;

  const sections: string[] = ['<goal_context_enrichment>'];

  // 1. Git repository state (non-mutating, deterministic)
  const branch = safeGitCommand(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const shortStatus = safeGitCommand(cwd, ['status', '--short', '--untracked-files=no']);
  const recentCommits = safeGitCommand(cwd, ['log', '-n', '3', '--oneline']);
  if (branch) {
    sections.push(`Git Branch: ${branch}`);
  }
  if (shortStatus) {
    const statusLines = shortStatus.split('\n').slice(0, 12);
    sections.push(`Modified Tracked Files:\n${statusLines.map((l) => `  ${l}`).join('\n')}`);
  }
  if (recentCommits) {
    sections.push(`Recent Commits:\n${recentCommits.split('\n').map((l) => `  ${l}`).join('\n')}`);
  }

  // 2. Project manifest & verification scripts
  const pkgRaw = safeReadSmallTextFile(path.join(cwd, 'package.json'));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { name?: string; scripts?: Record<string, string> };
      const scriptKeys = pkg.scripts ? Object.keys(pkg.scripts).slice(0, 14) : [];
      if (pkg.name || scriptKeys.length > 0) {
        sections.push(
          `Node Manifest (${pkg.name || 'package.json'}): scripts=[${scriptKeys.join(', ')}]`,
        );
      }
    } catch {
      // Malformed package.json — skip cleanly
    }
  }
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
    sections.push('Rust Manifest: Cargo.toml detected (cargo check / cargo test available)');
  }
  if (fs.existsSync(path.join(cwd, 'pyproject.toml')) || fs.existsSync(path.join(cwd, 'pytest.ini'))) {
    sections.push('Python Manifest: pyproject.toml / pytest detected');
  }
  if (fs.existsSync(path.join(cwd, 'go.mod'))) {
    sections.push('Go Manifest: go.mod detected (go test ./... available)');
  }

  // 3. ICM Architect workspace metadata (if present or kickoff requested)
  try {
    const icm = inspectIcmWorkspace(cwd);
    if (icm.isIcmWorkspace) {
      sections.push(
        `ICM Workspace: detected (AGENTS.md=${icm.hasAgentsMd}, CONTEXT.md=${icm.hasContextMd}, stages=${icm.stageContextFiles.length}, scripts=${icm.installedScripts.join(',') || 'none'})`,
      );
    } else if (contract.icmKickoff || config.icmKickoffEnabled) {
      sections.push(
        'ICM Kickoff Note: Workspace does not yet have an ICM structure; keep planning modular with explicit file contracts.',
      );
    }
  } catch {
    // Non-fatal
  }

  // 4. Active pinned context folders (reference names only; full content is injected by buildPinnedContextBlock)
  try {
    const pinned = getPinnedContextFolders(cwd);
    if (pinned.length > 0) {
      const names = pinned.map((p) => path.basename(p) || p).slice(0, 10);
      sections.push(`Pinned Context Folders: ${names.join(', ')}`);
    }
  } catch {
    // Non-fatal
  }

  if (sections.length <= 1) return null;

  const closing = '\n</goal_context_enrichment>';
  const redacted = redactSecrets(sections.join('\n'), { force: true });
  const maxBodyBytes = MAX_ENRICHMENT_BYTES - Buffer.byteLength(closing, 'utf8');
  return truncateUtf8Bytes(redacted, maxBodyBytes) + closing;
}
