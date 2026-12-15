/**
 * icm-stage-runner.ts — Deterministic ICM Architect runtime engine:
 *  - Phase 1: Stage contract parser, `check.md` Stop-and-Check gate & runner
 *  - Phase 2: Stage-scoped context bundle ("prevent, don't compress") & tool narrowing
 *  - Phase 4: Catalog-drift lint & safe `_templates/` instantiation
 *  - Phase 5: Pre-human-edit output snapshots & "Debug the Context" diff-to-rule prompts
 *
 * Strictly zero Electron imports so main process, CLI, tests, and all four
 * orchestrator engines share the exact same logic.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  IcmCheckKind,
  IcmCheckStatus,
  IcmLintWarning,
  IcmStageBudget,
  IcmStageRunContext,
  IcmStageSummary,
  IcmTemplateEntry,
} from './icm-types';
import { isPathWithinRoot } from './bundled-skills-loader';
import { UNTRUSTED_WORKSPACE_RULES_BANNER } from './project-rules';
import {
  MAX_SCAN_FILE_BYTES,
  checkWriteAgainstKeepOut,
  loadKeepOutTerms,
  scanFilesForKeepOut,
} from './icm-keepout';
import { redactSecrets } from './secret-redactor';
import { unifiedDiff } from './tools/diff-utils';
import { runUnifiedCommand } from '../sandbox/unified-bash-runner';
import { permissionStore } from './permission-store';
import { toolRunnerClient } from './tool-runner-client';
import { bashTool } from './tools/bash';

const DEFAULT_STAGE_BUDGET_TOKENS = 8_000;
const MIN_STAGE_BUDGET_TOKENS = 1_000;
const MAX_STAGE_BUDGET_TOKENS = 128_000;
const MAX_SINGLE_FILE_CHARS = 120_000;
const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_TEMPLATE_FILES = 100;
const MAX_TEMPLATE_TOTAL_BYTES = 5 * 1024 * 1024;
const AGENTS_MD_MAX_LINES = 60;
const AGENTS_MD_MAX_TOKENS = 800;

const RESERVED_TEMPLATE_DEST_ROOTS = new Set(['.git', '_meta', '_tools', '_templates', '.vibe']);
const SUBSTITUTABLE_TEMPLATE_EXTS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml']);

export interface ParsedIcmStageContract {
  id: string;
  name: string;
  order: number | null;
  stageDir: string;
  contextFile: string;
  rawContent: string;
  frontmatter: {
    tools: string[] | null;
    maxContextTokens: number;
    checkMode: IcmCheckKind | null;
    checkCommand: string | null;
    consumes: string[];
    produces: string[];
  };
  inputs: string[];
  processSteps: string[];
  outputs: string[];
  checkRaw: string;
  checkKind: IcmCheckKind;
  checkSummary: string;
  checkCommand: string | null;
}

interface StageSnapshotFile {
  relPath: string;
  content: string;
  sha256: string;
}

interface StageSnapshotRecord {
  stageId: string;
  contextFile: string;
  capturedAt: string;
  files: StageSnapshotFile[];
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function estimateTokensFromChars(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

/**
 * Resolve a relative path strictly inside `realCwd` without following symlinks
 * that escape `realCwd`. Returns null if missing, non-regular, or outside root.
 */
function resolveContainedRegularFile(realCwd: string, relOrAbs: string): string | null {
  try {
    const candidate = path.isAbsolute(relOrAbs)
      ? path.resolve(relOrAbs)
      : path.resolve(realCwd, relOrAbs);
    if (!fs.existsSync(candidate)) return null;
    const real = fs.realpathSync(candidate);
    if (!isPathWithinRoot(real, realCwd)) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Safely read a UTF-8 file contained within `realCwd` up to `maxChars`.
 */
function readContainedText(realCwd: string, relOrAbs: string, maxChars = MAX_SINGLE_FILE_CHARS): string | null {
  const real = resolveContainedRegularFile(realCwd, relOrAbs);
  if (!real) return null;
  try {
    const stat = fs.statSync(real);
    if (stat.size > maxChars * 4) {
      // Read bounded slice so giant files cannot OOM the main process
      const fd = fs.openSync(real, 'r');
      try {
        const buf = Buffer.alloc(Math.min(stat.size, maxChars * 4));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, bytesRead).toString('utf-8').slice(0, maxChars);
      } finally {
        fs.closeSync(fd);
      }
    }
    const raw = fs.readFileSync(real, 'utf-8');
    return raw.length > maxChars ? raw.slice(0, maxChars) : raw;
  } catch {
    return null;
  }
}

/**
 * Verify every existing directory component between `realCwd` and `targetAbs`
 * is a real directory (not a symlink) and that `targetAbs` itself is not a symlink.
 * Creates missing parent directories safely when `createParents` is true.
 */
function ensureSafeContainedWriteTarget(
  realCwd: string,
  targetAbs: string,
  createParents = true,
): { ok: true; canonicalPath: string } | { ok: false; error: string } {
  const resolved = path.resolve(targetAbs);
  if (!isPathWithinRoot(resolved, realCwd)) {
    return { ok: false, error: `Refusing write outside workspace: ${targetAbs}` };
  }

  const parentDir = path.dirname(resolved);
  const relParent = path.relative(realCwd, parentDir);
  if (relParent.startsWith('..') || path.isAbsolute(relParent)) {
    return { ok: false, error: `Refusing write parent outside workspace: ${parentDir}` };
  }

  let cursor = realCwd;
  for (const seg of relParent.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    try {
      const lstat = fs.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        return { ok: false, error: `Refusing to write through symlinked directory: ${cursor}` };
      }
      if (!lstat.isDirectory()) {
        return { ok: false, error: `Expected directory at ${cursor}` };
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      return { ok: false, error: `Cannot inspect parent directory: ${cursor}` };
    }
  }

  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: `Refusing to overwrite symlink: ${resolved}` };
    }
    if (!lstat.isFile()) {
      return { ok: false, error: `Refusing to overwrite non-regular path: ${resolved}` };
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, error: `Cannot inspect destination path: ${resolved}` };
    }
  }

  if (createParents) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  let realParent: string;
  try {
    realParent = fs.realpathSync(parentDir);
  } catch {
    return { ok: false, error: `Failed to resolve parent directory: ${parentDir}` };
  }
  if (!isPathWithinRoot(realParent, realCwd)) {
    return { ok: false, error: `Parent directory escapes workspace root: ${parentDir}` };
  }

  const canonicalPath = path.join(realParent, path.basename(resolved));
  if (!isPathWithinRoot(canonicalPath, realCwd)) {
    return { ok: false, error: `Destination escapes workspace root: ${canonicalPath}` };
  }
  return { ok: true, canonicalPath };
}

// ─── Frontmatter & Markdown Contract Parsing ─────────────────────────────────

function parseYamlStringList(rawValue: string): string[] {
  const trimmed = rawValue.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  }
  return [trimmed.replace(/^["']|["']$/g, '')].filter(Boolean);
}

function parseSimpleFrontmatter(raw: string): {
  body: string;
  tools: string[] | null;
  maxContextTokens: number;
  checkMode: IcmCheckKind | null;
  checkCommand: string | null;
  consumes: string[];
  produces: string[];
} {
  const defaults = {
    body: raw,
    tools: null as string[] | null,
    maxContextTokens: DEFAULT_STAGE_BUDGET_TOKENS,
    checkMode: null as IcmCheckKind | null,
    checkCommand: null as string | null,
    consumes: [] as string[],
    produces: [] as string[],
  };

  if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) {
    return defaults;
  }
  const endMatch = /\r?\n---(?:\r?\n|$)/.exec(raw.slice(3));
  if (!endMatch) return defaults;

  const fmText = raw.slice(3, 3 + endMatch.index);
  const body = raw.slice(3 + endMatch.index + endMatch[0].length);
  const lines = fmText.split(/\r?\n/);

  let activeListKey: 'tools' | 'consumes' | 'produces' | null = null;
  let tools: string[] | null = null;
  const consumes: string[] = [];
  const produces: string[] = [];
  let maxContextTokens = DEFAULT_STAGE_BUDGET_TOKENS;
  let checkMode: IcmCheckKind | null = null;
  let checkCommand: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // YAML indented list item under active key
    const itemMatch = /^\s*-\s+(.+)$/.exec(line);
    if (itemMatch && activeListKey) {
      const val = itemMatch[1].trim().replace(/^["']|["']$/g, '');
      if (!val) continue;
      if (activeListKey === 'tools') {
        tools = tools ?? [];
        tools.push(val);
      } else if (activeListKey === 'consumes') {
        consumes.push(val);
      } else if (activeListKey === 'produces') {
        produces.push(val);
      }
      continue;
    }

    activeListKey = null;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();

    if (key === 'tools') {
      if (!value) {
        tools = [];
        activeListKey = 'tools';
      } else {
        tools = parseYamlStringList(value);
      }
    } else if (key === 'consumes') {
      if (!value) {
        activeListKey = 'consumes';
      } else {
        consumes.push(...parseYamlStringList(value));
      }
    } else if (key === 'produces') {
      if (!value) {
        activeListKey = 'produces';
      } else {
        produces.push(...parseYamlStringList(value));
      }
    } else if (key === 'max_context_tokens' || key === 'context_budget') {
      const n = Number(value.replace(/[_,\s]/g, ''));
      if (Number.isFinite(n) && n > 0) {
        maxContextTokens = Math.min(
          MAX_STAGE_BUDGET_TOKENS,
          Math.max(MIN_STAGE_BUDGET_TOKENS, Math.round(n)),
        );
      }
    } else if (key === 'check_mode') {
      const norm = value.toLowerCase().replace(/^["']|["']$/g, '');
      if (norm === 'human' || norm === 'script' || norm === 'model') {
        checkMode = norm;
      }
    } else if (key === 'check_command') {
      const cleaned = value.replace(/^["']|["']$/g, '').trim();
      if (cleaned) checkCommand = cleaned;
    }
  }

  return {
    body,
    tools: tools && tools.length > 0 ? Array.from(new Set(tools)) : null,
    maxContextTokens,
    checkMode,
    checkCommand,
    consumes: Array.from(new Set(consumes)),
    produces: Array.from(new Set(produces)),
  };
}

function extractSections(markdownBody: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = markdownBody.split(/\r?\n/);
  let currentKey: string | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (currentKey !== null) {
      sections.set(currentKey, buffer.join('\n').trim());
    }
  };

  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      currentKey = heading[1].trim().toLowerCase();
      buffer = [];
    } else if (currentKey !== null) {
      buffer.push(line);
    }
  }
  flush();
  return sections;
}

function extractBacktickedTokens(line: string): string[] {
  const out: string[] = [];
  const re = /`([^`\r\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const val = m[1].trim();
    if (val) out.push(val);
  }
  return out;
}

function resolveStageRefToWorkspaceRel(
  realCwd: string,
  stageDirRel: string,
  refPath: string,
): string | null {
  const cleaned = refPath.trim().replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('*') || cleaned.startsWith('http://') || cleaned.startsWith('https://')) {
    return null;
  }
  // Resolve relative to stage directory first (ICM standard: ../01_research/output/x.md, references/y.md)
  const stageAbs = path.resolve(realCwd, stageDirRel);
  const fromStage = path.resolve(stageAbs, cleaned);
  if (isPathWithinRoot(fromStage, realCwd)) {
    const rel = toPosix(path.relative(realCwd, fromStage));
    if (fs.existsSync(fromStage)) return rel;
    // Fallback: if path looks workspace-root-relative (e.g. "_shared/voice.md") and exists there, use it
    const fromRoot = path.resolve(realCwd, cleaned);
    if (isPathWithinRoot(fromRoot, realCwd) && fs.existsSync(fromRoot)) {
      return toPosix(path.relative(realCwd, fromRoot));
    }
    return rel;
  }
  return null;
}

function parseOutputsSection(realCwd: string, stageDirRel: string, outputsRaw: string): string[] {
  const outputs: string[] = [];
  if (!outputsRaw) return outputs;

  for (const line of outputsRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Pattern: "`script_draft.md` -> `output/`" or "`script_draft.md` → `output/`"
    const arrowMatch = /`([^`\r\n]+)`\s*(?:->|→)\s*`([^`\r\n]+)`/.exec(trimmed);
    if (arrowMatch) {
      const filePart = arrowMatch[1].trim();
      const dirPart = arrowMatch[2].trim();
      const combined = dirPart.endsWith('/') || !path.extname(dirPart)
        ? path.posix.join(dirPart, filePart)
        : dirPart;
      const rel = resolveStageRefToWorkspaceRel(realCwd, stageDirRel, combined);
      if (rel) outputs.push(rel);
      continue;
    }
    for (const token of extractBacktickedTokens(trimmed)) {
      // Skip bare directory names without a file extension unless they end with /
      if (token.endsWith('/')) continue;
      const rel = resolveStageRefToWorkspaceRel(realCwd, stageDirRel, token);
      if (rel) outputs.push(rel);
    }
  }

  return Array.from(new Set(outputs));
}

const SCRIPT_CMD_RE = /^(?:python3?|node|npm|npx|sh|bash|pytest|vitest|cargo|go|make)\b/i;

function classifyCheck(
  checkRaw: string,
  fmMode: IcmCheckKind | null,
  fmCommand: string | null,
): { kind: IcmCheckKind; summary: string; command: string | null } {
  const firstLine = checkRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => Boolean(l)) ?? '';

  if (fmCommand) {
    return {
      kind: fmMode ?? 'script',
      summary: firstLine || `Run script: ${fmCommand}`,
      command: fmCommand,
    };
  }

  // Look for a runnable command inside backticks under ## Check
  for (const token of extractBacktickedTokens(checkRaw)) {
    if (SCRIPT_CMD_RE.test(token)) {
      return {
        kind: fmMode ?? 'script',
        summary: firstLine || `Run script: ${token}`,
        command: token,
      };
    }
  }

  if (fmMode) {
    return { kind: fmMode, summary: firstLine || `Check (${fmMode})`, command: null };
  }

  if (/\b(small model|haiku|flash|llm check|model checks?)\b/i.test(checkRaw)) {
    return { kind: 'model', summary: firstLine || 'Small-model verification check', command: null };
  }

  return {
    kind: 'human',
    summary: firstLine || 'Human review and edit in place',
    command: null,
  };
}

/**
 * Parse a single stage `CONTEXT.md` contract inside `cwd`.
 */
export function parseIcmStageContract(
  cwd: string,
  contextRelPath: string,
): ParsedIcmStageContract | null {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return null;
  }

  const normalizedRel = toPosix(contextRelPath).replace(/^\/+/, '');
  const rawContent = readContainedText(realCwd, normalizedRel);
  if (rawContent === null) return null;

  const stageDirRel = toPosix(path.dirname(normalizedRel));
  const folderName = path.basename(stageDirRel);
  const orderMatch = /^(\d+)[_-]/.exec(folderName);
  const order = orderMatch ? Number.parseInt(orderMatch[1], 10) : null;

  const fm = parseSimpleFrontmatter(rawContent);
  const sections = extractSections(fm.body);

  const headingMatch = /^#\s+(.+?)\s*$/m.exec(fm.body);
  const name = headingMatch ? headingMatch[1].trim() : folderName;

  // Parse ## Inputs (ignoring "Do NOT load" directives!)
  const inputsRaw = sections.get('inputs') ?? '';
  const inputs: string[] = [];
  for (const line of inputsRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^do\s+not\s+load\b/i.test(trimmed)) continue;
    for (const token of extractBacktickedTokens(trimmed)) {
      const resolved = resolveStageRefToWorkspaceRel(realCwd, stageDirRel, token);
      if (resolved) inputs.push(resolved);
    }
  }
  for (const c of fm.consumes) {
    const resolved = resolveStageRefToWorkspaceRel(realCwd, stageDirRel, c);
    if (resolved) inputs.push(resolved);
  }

  const processRaw = sections.get('process') ?? '';
  const processSteps = processRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d+\.\s+/.test(l) || /^[-*]\s+/.test(l));

  const outputsRaw = sections.get('outputs') ?? sections.get('output') ?? '';
  const outputs = parseOutputsSection(realCwd, stageDirRel, outputsRaw);
  for (const p of fm.produces) {
    const resolved = resolveStageRefToWorkspaceRel(realCwd, stageDirRel, p);
    if (resolved && !outputs.includes(resolved)) outputs.push(resolved);
  }

  const checkRaw = sections.get('check') ?? '';
  const check = classifyCheck(checkRaw, fm.checkMode, fm.checkCommand);

  return {
    id: stageDirRel,
    name,
    order,
    stageDir: stageDirRel,
    contextFile: normalizedRel,
    rawContent,
    frontmatter: {
      tools: fm.tools,
      maxContextTokens: fm.maxContextTokens,
      checkMode: fm.checkMode,
      checkCommand: fm.checkCommand,
      consumes: fm.consumes,
      produces: fm.produces,
    },
    inputs: Array.from(new Set(inputs)),
    processSteps,
    outputs,
    checkRaw,
    checkKind: check.kind,
    checkSummary: check.summary,
    checkCommand: check.command,
  };
}

// ─── check.md Stop-and-Check Gate ────────────────────────────────────────────

export interface StageCheckReadResult {
  status: IcmCheckStatus;
  reason: string | null;
  checkFile: string | null;
}

/**
 * Compute a deterministic SHA-256 fingerprint over a stage's `CONTEXT.md` contract
 * and all of its current on-disk outputs so a `pass` decision in `check.md` is
 * cryptographically bound to the exact contract and outputs it approved.
 * Fails closed if any output escapes the workspace, is unreadable, or exceeds `MAX_SCAN_FILE_BYTES`.
 */
export function computeStageFingerprint(
  cwd: string,
  contract: ParsedIcmStageContract,
  existingOutputs?: readonly string[],
): { ok: true; fingerprint: string; outputs: string[] } | { ok: false; error: string } {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace root does not exist: ${cwd}` };
  }

  const outputs = existingOutputs
    ? [...existingOutputs].sort()
    : evaluateStageBudget(realCwd, contract).existingOutputs;

  const hasher = crypto.createHash('sha256');
  hasher.update('icm-stage-v1\0');
  hasher.update(contract.contextFile);
  hasher.update('\0');
  hasher.update(contract.rawContent);

  for (const rel of outputs) {
    const candidate = path.resolve(realCwd, rel);
    try {
      const realFile = fs.realpathSync(candidate);
      if (!isPathWithinRoot(realFile, realCwd)) {
        return { ok: false, error: `Stage output "${rel}" escapes workspace root` };
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) {
        return { ok: false, error: `Stage output "${rel}" is not a regular file` };
      }
      if (stat.size > MAX_SCAN_FILE_BYTES) {
        return {
          ok: false,
          error: `Stage output "${rel}" (${stat.size} bytes) exceeds ${MAX_SCAN_FILE_BYTES}-byte verification limit`,
        };
      }
      const buf = fs.readFileSync(realFile);
      hasher.update('\0file:');
      hasher.update(rel);
      hasher.update('\0');
      hasher.update(crypto.createHash('sha256').update(buf).digest('hex'));
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Cannot hash stage output "${rel}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true, fingerprint: hasher.digest('hex'), outputs };
}

/**
 * Parse a `check.md` file strictly per ICM spec:
 * first non-empty line must be `pass` or `fail: <why>`.
 * Also extracts optional `fingerprint: <sha256>` binding metadata when present.
 */
export function parseCheckMdContent(
  raw: string,
): { status: IcmCheckStatus; reason: string | null; fingerprint: string | null } {
  const cleaned = raw.replace(/^\uFEFF/, '');
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim());
  const firstLine = lines.find((l) => Boolean(l));
  const fpLine = lines.find((l) => /^fingerprint:\s*[0-9a-f]{32,128}$/i.test(l));
  const fingerprint = fpLine ? fpLine.split(':')[1].trim().toLowerCase() : null;

  if (!firstLine) return { status: 'unknown', reason: null, fingerprint };
  if (/^pass(?:\b|:|\s|$)/i.test(firstLine)) {
    const note = firstLine.replace(/^pass\s*:?\s*/i, '').trim();
    return { status: 'pass', reason: note || null, fingerprint };
  }
  if (/^fail(?:\b|:|\s|$)/i.test(firstLine)) {
    const why = firstLine.replace(/^fail\s*:?\s*/i, '').trim();
    return { status: 'fail', reason: why || 'Stage check failed', fingerprint };
  }
  return { status: 'unknown', reason: firstLine.slice(0, 160), fingerprint };
}

export function resolveStageCheckFilePath(realCwd: string, stageDirRel: string): string {
  const stageAbs = path.resolve(realCwd, stageDirRel);
  const outputDir = path.join(stageAbs, 'output');
  try {
    if (fs.existsSync(outputDir) && fs.statSync(outputDir).isDirectory()) {
      const realOut = fs.realpathSync(outputDir);
      if (isPathWithinRoot(realOut, realCwd)) {
        return path.join(realOut, 'check.md');
      }
    }
  } catch {
    // Fall back to stageDir/check.md
  }
  return path.join(stageAbs, 'check.md');
}

export function readStageCheckStatus(
  cwd: string,
  stageDirRel: string,
  expectedFingerprint?: string | null,
): StageCheckReadResult {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { status: 'pending', reason: null, checkFile: null };
  }

  const candidates = [
    path.posix.join(stageDirRel, 'output', 'check.md'),
    path.posix.join(stageDirRel, 'check.md'),
  ];

  for (const rel of candidates) {
    const text = readContainedText(realCwd, rel, 16_384);
    if (text !== null) {
      const parsed = parseCheckMdContent(text);
      if (
        parsed.status === 'pass' &&
        expectedFingerprint &&
        parsed.fingerprint &&
        parsed.fingerprint !== expectedFingerprint
      ) {
        return {
          status: 'pending',
          reason: 'Stage contract or outputs changed since check.md passed (re-check required)',
          checkFile: rel,
        };
      }
      return {
        status: parsed.status,
        reason: parsed.reason,
        checkFile: rel,
      };
    }
  }

  return { status: 'pending', reason: null, checkFile: null };
}

export function writeStageCheckResult(
  cwd: string,
  stageDirRel: string,
  outcome: 'pass' | 'fail',
  reason?: string,
  details?: string,
  fingerprint?: string | null,
): { ok: true; checkFile: string } | { ok: false; error: string } {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace root does not exist: ${cwd}` };
  }

  const targetAbs = resolveStageCheckFilePath(realCwd, stageDirRel);
  const safe = ensureSafeContainedWriteTarget(realCwd, targetAbs, true);
  if (!safe.ok) return safe;

  const cleanReason = (reason ?? '').replace(/[\r\n]+/g, ' ').trim();
  const headerLine =
    outcome === 'pass'
      ? cleanReason
        ? `pass: ${cleanReason}`
        : 'pass'
      : `fail: ${cleanReason || 'Stage check failed'}`;

  const bodyLines = [
    headerLine,
    '',
    `checked_at: ${new Date().toISOString()}`,
  ];
  if (fingerprint) {
    bodyLines.push(`fingerprint: ${fingerprint}`);
  }
  if (details && details.trim()) {
    bodyLines.push('', '```', redactSecrets(details.trim().slice(0, 8_000), { force: true }), '```');
  }
  bodyLines.push('');

  const tmpPath = path.join(
    path.dirname(safe.canonicalPath),
    `.check.${crypto.randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, bodyLines.join('\n'), { encoding: 'utf-8', flag: 'wx' });
    // Re-check destination is not a symlink immediately before atomic replace
    try {
      if (fs.lstatSync(safe.canonicalPath).isSymbolicLink()) {
        fs.unlinkSync(tmpPath);
        return { ok: false, error: `Refusing to overwrite symlink: ${safe.canonicalPath}` };
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        return { ok: false, error: `Cannot inspect destination path: ${safe.canonicalPath}` };
      }
    }
    fs.renameSync(tmpPath, safe.canonicalPath);
    return { ok: true, checkFile: toPosix(path.relative(realCwd, safe.canonicalPath)) };
  } catch (err: unknown) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    return {
      ok: false,
      error: `Failed to write check.md: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Collect sibling stage contracts in the same parent directory as `targetContextFile`
 * merged with any already-discovered stages so `/icm.run` ALWAYS enforces prior-stage
 * Stop-and-Check gating even when a deep or >60th stage wasn't in the shallow scan.
 */
export function collectStageSummariesForGate(
  cwd: string,
  discoveredStages: readonly IcmStageSummary[],
  targetContextFile: string,
): IcmStageSummary[] {
  const normTarget = toPosix(targetContextFile).replace(/^\/+/, '');
  const stageDir = toPosix(path.posix.dirname(normTarget));
  const parentRel = toPosix(path.posix.dirname(stageDir));

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return discoveredStages.filter((s) => toPosix(path.posix.dirname(s.stageDir)) === parentRel);
  }

  const contextFiles = new Set<string>(
    discoveredStages
      .filter((s) => toPosix(path.posix.dirname(s.stageDir)) === parentRel)
      .map((s) => s.contextFile),
  );
  contextFiles.add(normTarget);

  const parentAbs = parentRel === '.' ? realCwd : path.resolve(realCwd, parentRel);
  try {
    const realParent = fs.realpathSync(parentAbs);
    if (isPathWithinRoot(realParent, realCwd) && fs.statSync(realParent).isDirectory()) {
      for (const entry of fs.readdirSync(realParent, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
        const childAbs = path.join(realParent, entry.name);
        try {
          const realChild = fs.realpathSync(childAbs);
          if (!isPathWithinRoot(realChild, realCwd) || !fs.statSync(realChild).isDirectory()) continue;
          const ctxAbs = path.join(realChild, 'CONTEXT.md');
          if (fs.existsSync(ctxAbs) && fs.statSync(ctxAbs).isFile()) {
            const realCtx = fs.realpathSync(ctxAbs);
            if (isPathWithinRoot(realCtx, realCwd)) {
              contextFiles.add(toPosix(path.relative(realCwd, realCtx)));
            }
          }
        } catch {
          // ignore unreadable sibling
        }
      }
    }
  } catch {
    // ignore unreadable parent
  }

  return buildIcmStageSummaries(realCwd, Array.from(contextFiles));
}

/**
 * Enforce the ICM Stop-and-Check invariant:
 * a numbered stage cannot advance if any earlier numbered stage has `fail` (or hasn't passed).
 */
export function checkPriorStagesGate(
  stages: readonly IcmStageSummary[],
  targetContextFile: string,
): { allowed: true } | { allowed: false; blockedBy: IcmStageSummary; reason: string } {
  const normTarget = toPosix(targetContextFile).replace(/^\/+/, '');
  const idx = stages.findIndex((s) => s.contextFile === normTarget);
  if (idx <= 0) return { allowed: true };

  for (let i = 0; i < idx; i++) {
    const prev = stages[i];
    if (prev.checkStatus === 'fail') {
      return {
        allowed: false,
        blockedBy: prev,
        reason: `Hard-stopped by prior stage "${prev.stageDir}": check.md starts with "fail${prev.checkReason ? `: ${prev.checkReason}` : ''}". Fix and pass "${prev.stageDir}" before continuing.`,
      };
    }
    if (prev.checkStatus !== 'pass') {
      return {
        allowed: false,
        blockedBy: prev,
        reason: `Prior stage "${prev.stageDir}" has not passed its check yet (status: ${prev.checkStatus}). Complete its ## Check and record "pass" in check.md before advancing.`,
      };
    }
  }
  return { allowed: true };
}

// ─── Stage Context Budget & Scoped Prompt Bundle (Phase 2) ───────────────────

export interface StageBudgetEvaluation {
  budget: IcmStageBudget;
  missingInputs: string[];
  existingOutputs: string[];
  l0Content: string | null;
  l1Content: string | null;
  loadedInputs: Array<{ relPath: string; content: string }>;
}

export function evaluateStageBudget(
  cwd: string,
  contract: ParsedIcmStageContract,
): StageBudgetEvaluation {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return {
      budget: {
        l0Tokens: 0,
        l1Tokens: 0,
        l2Tokens: estimateTokensFromChars(contract.rawContent.length),
        l3l4Tokens: 0,
        estimatedTokens: estimateTokensFromChars(contract.rawContent.length),
        budgetTokens: contract.frontmatter.maxContextTokens,
        overBudget: false,
      },
      missingInputs: [...contract.inputs],
      existingOutputs: [],
      l0Content: null,
      l1Content: null,
      loadedInputs: [],
    };
  }

  const l0Content = readContainedText(realCwd, 'AGENTS.md', 32_000);
  const l1Content = readContainedText(realCwd, 'CONTEXT.md', 32_000);
  const l0Tokens = estimateTokensFromChars(l0Content?.length ?? 0);
  const l1Tokens = estimateTokensFromChars(l1Content?.length ?? 0);
  const l2Tokens = estimateTokensFromChars(contract.rawContent.length);

  const missingInputs: string[] = [];
  const loadedInputs: Array<{ relPath: string; content: string }> = [];
  let l3l4Chars = 0;

  for (const rel of contract.inputs) {
    const text = readContainedText(realCwd, rel, MAX_SINGLE_FILE_CHARS);
    if (text === null) {
      missingInputs.push(rel);
    } else {
      l3l4Chars += text.length;
      loadedInputs.push({ relPath: rel, content: text });
    }
  }

  const existingOutputs: string[] = [];
  for (const outRel of contract.outputs) {
    if (resolveContainedRegularFile(realCwd, outRel)) {
      existingOutputs.push(outRel);
    }
  }
  // Also discover existing non-check files in <stageDir>/output/ if outputs wasn't explicit
  if (existingOutputs.length === 0) {
    const outDirAbs = path.resolve(realCwd, contract.stageDir, 'output');
    try {
      if (fs.existsSync(outDirAbs) && fs.statSync(outDirAbs).isDirectory()) {
        const realOutDir = fs.realpathSync(outDirAbs);
        if (isPathWithinRoot(realOutDir, realCwd)) {
          for (const entry of fs.readdirSync(realOutDir, { withFileTypes: true })) {
            if (!entry.isFile() || entry.name === 'check.md' || entry.name.startsWith('.')) continue;
            const full = path.join(realOutDir, entry.name);
            const realFile = fs.realpathSync(full);
            if (isPathWithinRoot(realFile, realCwd)) {
              existingOutputs.push(toPosix(path.relative(realCwd, realFile)));
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const l3l4Tokens = estimateTokensFromChars(l3l4Chars);
  const estimatedTokens = l0Tokens + l1Tokens + l2Tokens + l3l4Tokens;
  const budgetTokens = contract.frontmatter.maxContextTokens;

  return {
    budget: {
      l0Tokens,
      l1Tokens,
      l2Tokens,
      l3l4Tokens,
      estimatedTokens,
      budgetTokens,
      overBudget: estimatedTokens > budgetTokens,
    },
    missingInputs,
    existingOutputs: Array.from(new Set(existingOutputs)).sort(),
    l0Content,
    l1Content,
    loadedInputs,
  };
}

/**
 * Build a tightly scoped ICM stage context bundle ("prevent, don't compress").
 * Loads ONLY L0 + L1 + L2 + declared Inputs and optionally declares stage-scoped tools.
 */
export function buildIcmStageContextBundle(
  cwd: string,
  contextRelPath: string,
): { ok: true; context: IcmStageRunContext; contract: ParsedIcmStageContract } | { ok: false; error: string } {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
  }

  const contract = parseIcmStageContract(realCwd, contextRelPath);
  if (!contract) {
    return { ok: false, error: `Stage contract not found or outside workspace: ${contextRelPath}` };
  }

  const evalRes = evaluateStageBudget(realCwd, contract);
  const parts: string[] = [
    '<icm_stage_context>',
    UNTRUSTED_WORKSPACE_RULES_BANNER,
    `Active ICM Stage: ${contract.name} (${contract.contextFile})`,
    `Stage Context Budget: ~${evalRes.budget.estimatedTokens.toLocaleString()} / ${evalRes.budget.budgetTokens.toLocaleString()} tokens (L0=${evalRes.budget.l0Tokens}, L1=${evalRes.budget.l1Tokens}, L2=${evalRes.budget.l2Tokens}, Inputs=${evalRes.budget.l3l4Tokens})`,
  ];

  if (evalRes.budget.overBudget) {
    parts.push(
      `WARNING: Stage context exceeds its ${evalRes.budget.budgetTokens.toLocaleString()}-token target. Stay strictly within declared Inputs and consider splitting this stage.`,
    );
  }

  parts.push(
    'SCOPE RULES: Work ONLY on this stage. Do NOT load other stages, unrelated folders, or full _shared/ directories unless explicitly listed in ## Inputs. Write outputs ONLY to the declared Outputs paths, then stop at the ## Check boundary.',
  );

  if (evalRes.l0Content) {
    parts.push(`### L0: AGENTS.md\n${evalRes.l0Content.trim()}`);
  }
  if (evalRes.l1Content) {
    parts.push(`### L1: CONTEXT.md\n${evalRes.l1Content.trim()}`);
  }
  parts.push(`### L2: ${contract.contextFile}\n${contract.rawContent.trim()}`);

  // Inline declared inputs while respecting stage character budget
  const maxInlineChars = Math.max(8_000, evalRes.budget.budgetTokens * 4);
  let usedChars = parts.reduce((acc, s) => acc + s.length, 0);

  for (const inp of evalRes.loadedInputs) {
    const remaining = maxInlineChars - usedChars;
    if (remaining <= 256) {
      parts.push(`### Declared Input (read on demand — stage budget reached): ${inp.relPath}`);
      continue;
    }
    const snippet =
      inp.content.length > remaining
        ? `${inp.content.slice(0, remaining)}\n[...truncated to stage budget; use read_file on ${inp.relPath} if needed]`
        : inp.content;
    const section = `### Declared Input: ${inp.relPath}\n${snippet}`;
    parts.push(section);
    usedChars += section.length;
  }

  if (evalRes.missingInputs.length > 0) {
    parts.push(
      `### Missing Declared Inputs\nThe following declared inputs do not exist yet (stop and report if required by ## Process): ${evalRes.missingInputs.join(', ')}`,
    );
  }

  parts.push('</icm_stage_context>');

  return {
    ok: true,
    contract,
    context: {
      cwd: realCwd,
      contextFile: contract.contextFile,
      stageDir: contract.stageDir,
      stageName: contract.name,
      promptBlock: parts.join('\n\n'),
      allowedTools: contract.frontmatter.tools,
      budget: evalRes.budget,
      declaredOutputs: contract.outputs,
    },
  };
}

// ─── Phase 1: Stage Check Execution (Human / Script + Keep-Out) ──────────────

export interface RunStageCheckParams {
  cwd: string;
  contextRelPath: string;
  mode?: 'auto' | 'pass' | 'fail';
  reason?: string;
  signal?: AbortSignal;
}

export interface RunStageCheckResult {
  success: boolean;
  status: IcmCheckStatus;
  reason: string;
  checkFile?: string;
  output: string;
  keepOutViolations?: string[];
  error?: string;
}

// Per-stage serialization & generation tracking so an older check attempt can
// never race with or supersede a newer decision for the same stage.
const stageCheckGeneration = new Map<string, number>();
const stageCheckQueues = new Map<string, Promise<unknown>>();

function runSerializedStageCheck<T>(key: string, fn: (gen: number) => Promise<T>): Promise<T> {
  const nextGen = (stageCheckGeneration.get(key) ?? 0) + 1;
  stageCheckGeneration.set(key, nextGen);

  const prev = stageCheckQueues.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => fn(nextGen));
  stageCheckQueues.set(key, run);
  run.finally(() => {
    if (stageCheckQueues.get(key) === run) {
      stageCheckQueues.delete(key);
    }
  });
  return run;
}

/**
 * Execute a stage's Stop-and-Check gate:
 * 1. Serializes per `(realCwd, stageDir)` so older attempts never supersede newer decisions.
 * 2. Scans stage outputs against `_meta/keep-out.txt` (fail-closed).
 * 3. For `mode === 'pass' | 'fail'`, binds `pass` to the exact contract + outputs SHA-256
 *    fingerprint and writes `check.md` atomically.
 * 4. For `mode === 'auto'` on a `script` stage, invalidates any prior `pass` before
 *    execution, persists `fail:` on runner refusal, executes offline via the sandboxed
 *    runner, then re-scans post-script outputs and verifies output stability before
 *    writing the fingerprint-bound `pass`.
 */
export async function runIcmStageCheck(params: RunStageCheckParams): Promise<RunStageCheckResult> {
  const { cwd, contextRelPath, mode = 'auto', reason, signal } = params;

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return {
      success: false,
      status: 'fail',
      reason: `Workspace directory does not exist: ${cwd}`,
      output: '',
      error: 'Workspace not found',
    };
  }

  const initialContract = parseIcmStageContract(realCwd, contextRelPath);
  if (!initialContract) {
    return {
      success: false,
      status: 'fail',
      reason: `Stage contract not found: ${contextRelPath}`,
      output: '',
      error: 'Stage contract not found',
    };
  }

  const stageKey = `${realCwd}::${initialContract.stageDir}`;
  return runSerializedStageCheck(stageKey, async (myGen): Promise<RunStageCheckResult> => {
    const isSuperseded = () => (stageCheckGeneration.get(stageKey) ?? 0) !== myGen;

    const contract = parseIcmStageContract(realCwd, contextRelPath);
    if (!contract) {
      return {
        success: false,
        status: 'fail',
        reason: `Stage contract not found: ${contextRelPath}`,
        output: '',
        error: 'Stage contract not found',
      };
    }

    const evalRes = evaluateStageBudget(realCwd, contract);

    // Automatic Phase 3 keep-out guard on stage outputs (fail-closed!)
    const keepOutScan = scanFilesForKeepOut(realCwd, evalRes.existingOutputs);
    if (!keepOutScan.ok) {
      const failMsg = `keep-out guard error: ${keepOutScan.error}`;
      const written = isSuperseded()
        ? { ok: false as const, error: 'Superseded by newer stage check' }
        : writeStageCheckResult(realCwd, contract.stageDir, 'fail', failMsg);
      return {
        success: false,
        status: 'fail',
        reason: failMsg,
        checkFile: written.ok ? written.checkFile : undefined,
        output: failMsg,
        error: failMsg,
      };
    }

    if (keepOutScan.violations.length > 0 && mode !== 'fail') {
      const violationSummaries = keepOutScan.violations.map(
        (v) => `${v.relPath} (lines ${v.hits.map((h) => h.lineNumber).slice(0, 5).join(', ')})`,
      );
      const failMsg = `_meta/keep-out.txt violation in stage output: ${violationSummaries.join('; ')}`;
      const written = isSuperseded()
        ? { ok: false as const, error: 'Superseded by newer stage check' }
        : writeStageCheckResult(realCwd, contract.stageDir, 'fail', failMsg);
      return {
        success: false,
        status: 'fail',
        reason: failMsg,
        checkFile: written.ok ? written.checkFile : undefined,
        output: failMsg,
        keepOutViolations: violationSummaries,
        error: 'Keep-out violation',
      };
    }

    // Compute pre-decision fingerprint so pass is bound to exact scanned outputs & contract
    const preFp = computeStageFingerprint(realCwd, contract, evalRes.existingOutputs);
    if (!preFp.ok && mode !== 'fail') {
      const failMsg = `Stage verification error: ${preFp.error}`;
      const written = isSuperseded()
        ? { ok: false as const, error: 'Superseded by newer stage check' }
        : writeStageCheckResult(realCwd, contract.stageDir, 'fail', failMsg);
      return {
        success: false,
        status: 'fail',
        reason: failMsg,
        checkFile: written.ok ? written.checkFile : undefined,
        output: failMsg,
        error: failMsg,
      };
    }

    // Explicit pass / fail decision
    if (mode === 'pass' || mode === 'fail') {
      if (isSuperseded()) {
        return {
          success: false,
          status: 'fail',
          reason: 'Stage check superseded by a newer check request.',
          output: 'Stage check superseded by a newer check request.',
          error: 'Superseded',
        };
      }
      const finalReason =
        mode === 'pass'
          ? (reason?.trim() || 'Human check passed')
          : (reason?.trim() || 'Human check rejected');
      const written = writeStageCheckResult(
        realCwd,
        contract.stageDir,
        mode,
        finalReason,
        undefined,
        mode === 'pass' && preFp.ok ? preFp.fingerprint : null,
      );
      if (!written.ok) {
        return {
          success: false,
          status: 'fail',
          reason: written.error,
          output: written.error,
          error: written.error,
        };
      }
      return {
        success: mode === 'pass',
        status: mode,
        reason: finalReason,
        checkFile: written.checkFile,
        output: `Recorded "${mode}" in ${written.checkFile}${finalReason ? `: ${finalReason}` : ''}.`,
      };
    }

    // Automatic mode: run declared script check if present, otherwise report human checkpoint needed
    if (contract.checkKind !== 'script' || !contract.checkCommand) {
      return {
        success: true,
        status: 'pending',
        reason: `Stage "${contract.stageDir}" uses a ${contract.checkKind} check (${contract.checkSummary}). Inspect outputs and record pass or fail.`,
        output: `Awaiting ${contract.checkKind} check for ${contract.stageDir}: ${contract.checkSummary}`,
      };
    }

    // Invalidate any prior pass immediately before routing/executing the script check
    // so an older pass is never visible during execution or after a runner refusal.
    if (!isSuperseded()) {
      writeStageCheckResult(
        realCwd,
        contract.stageDir,
        'fail',
        `Script check in progress (${contract.checkCommand})`,
      );
    }

    // Execute script check offline through Vibe's sandboxed runner / Tool Runner
    const runnerMode = permissionStore.getRunnerMode();
    const route = await toolRunnerClient.route('bash', runnerMode);
    if (typeof route === 'string') {
      const errMsg = `Tool runner (${runnerMode}) refused stage check command: ${route}`;
      const written = isSuperseded()
        ? { ok: false as const, error: 'Superseded' }
        : writeStageCheckResult(realCwd, contract.stageDir, 'fail', errMsg);
      return {
        success: false,
        status: 'fail',
        reason: errMsg,
        checkFile: written.ok ? written.checkFile : undefined,
        output: errMsg,
        error: errMsg,
      };
    }

    let exitCode = 1;
    let combinedOutput = '';

    if (route === true) {
      const res = await toolRunnerClient.execute(
        bashTool,
        { command: contract.checkCommand },
        {
          cwd: realCwd,
          agentId: 'build',
          sessionId: 'icm-stage-check',
          messageId: `icm-stage-check-${Date.now()}`,
          abort: signal ?? new AbortController().signal,
        },
      );
      exitCode = res.success ? 0 : 1;
      combinedOutput = res.output || res.error || '';
    } else {
      const res = await runUnifiedCommand('/bin/bash', ['-lc', contract.checkCommand], {
        toolId: 'icm_stage_check',
        cwd: realCwd,
        allowNetwork: false,
        timeoutMs: 60_000,
        maxBuffer: 256 * 1024,
        signal,
      });
      exitCode = res.aborted || res.timedOut || res.error ? 1 : (res.exitCode ?? 1);
      combinedOutput = [res.stdout.trim(), res.stderr.trim(), res.error?.message ?? '']
        .filter(Boolean)
        .join('\n');
    }

    if (isSuperseded()) {
      return {
        success: false,
        status: 'fail',
        reason: 'Stage check superseded by a newer check request; result not recorded.',
        output: combinedOutput,
        error: 'Superseded',
      };
    }

    // Re-verify outputs & contract AFTER script execution before recording pass!
    let outcome: 'pass' | 'fail' = exitCode === 0 ? 'pass' : 'fail';
    let summaryReason =
      outcome === 'pass'
        ? `Script check passed (${contract.checkCommand})`
        : `Script check exited with code ${exitCode} (${contract.checkCommand})`;
    let passFingerprint: string | null = null;
    let keepOutViolations: string[] | undefined;

    if (outcome === 'pass') {
      const postContract = parseIcmStageContract(realCwd, contextRelPath);
      if (!postContract || postContract.rawContent !== contract.rawContent) {
        outcome = 'fail';
        summaryReason = 'Stage CONTEXT.md changed during script check execution; re-run check.';
      } else {
        const postEval = evaluateStageBudget(realCwd, postContract);
        const postFp = computeStageFingerprint(realCwd, postContract, postEval.existingOutputs);
        if (!postFp.ok) {
          outcome = 'fail';
          summaryReason = `Post-check verification error: ${postFp.error}`;
        } else if (preFp.ok && postFp.fingerprint !== preFp.fingerprint) {
          outcome = 'fail';
          summaryReason = 'Stage outputs changed during script check execution; re-run check to verify final outputs.';
        } else {
          const postKeepOut = scanFilesForKeepOut(realCwd, postEval.existingOutputs);
          if (!postKeepOut.ok) {
            outcome = 'fail';
            summaryReason = `keep-out guard error: ${postKeepOut.error}`;
          } else if (postKeepOut.violations.length > 0) {
            keepOutViolations = postKeepOut.violations.map(
              (v) => `${v.relPath} (lines ${v.hits.map((h) => h.lineNumber).slice(0, 5).join(', ')})`,
            );
            outcome = 'fail';
            summaryReason = `_meta/keep-out.txt violation in stage output: ${keepOutViolations.join('; ')}`;
          } else {
            passFingerprint = postFp.fingerprint;
          }
        }
      }
    }

    const written = writeStageCheckResult(
      realCwd,
      contract.stageDir,
      outcome,
      summaryReason,
      combinedOutput,
      outcome === 'pass' ? passFingerprint : null,
    );
    if (!written.ok) {
      return {
        success: false,
        status: 'fail',
        reason: written.error,
        output: combinedOutput || written.error,
        error: written.error,
      };
    }

    return {
      success: outcome === 'pass',
      status: outcome,
      reason: summaryReason,
      checkFile: written.checkFile,
      output: combinedOutput || summaryReason,
      keepOutViolations,
      error: outcome === 'fail' ? summaryReason : undefined,
    };
  });
}

// ─── Phase 4: Catalog-Drift Lint & `_templates/` Discovery / Instantiation ───

export function discoverIcmTemplates(cwd: string): IcmTemplateEntry[] {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return [];
  }

  const templatesDir = path.join(realCwd, '_templates');
  try {
    if (!fs.existsSync(templatesDir) || !fs.statSync(templatesDir).isDirectory()) return [];
    const realTemplatesDir = fs.realpathSync(templatesDir);
    if (!isPathWithinRoot(realTemplatesDir, realCwd)) return [];

    const entries = fs.readdirSync(realTemplatesDir, { withFileTypes: true });
    const result: IcmTemplateEntry[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(realTemplatesDir, entry.name);
      try {
        const lstat = fs.lstatSync(full);
        if (lstat.isSymbolicLink()) continue;
        if (lstat.isFile()) {
          result.push({
            name: entry.name,
            relPath: `_templates/${entry.name}`,
            kind: 'file',
          });
        } else if (lstat.isDirectory()) {
          result.push({
            name: entry.name,
            relPath: `_templates/${entry.name}`,
            kind: 'directory',
          });
        }
      } catch {
        // ignore unreadable entries
      }
    }

    return result.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function lintIcmWorkspace(
  cwd: string,
  stages: readonly IcmStageSummary[],
): IcmLintWarning[] {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return [];
  }

  const warnings: IcmLintWarning[] = [];

  // 1. Check AGENTS.md catalog size (<= 60 non-empty lines and <= 800 tokens)
  const agentsText = readContainedText(realCwd, 'AGENTS.md', 64_000);
  if (agentsText !== null) {
    const nonEmptyLines = agentsText.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    const estTokens = estimateTokensFromChars(agentsText.length);
    if (nonEmptyLines > AGENTS_MD_MAX_LINES || estTokens > AGENTS_MD_MAX_TOKENS) {
      warnings.push({
        code: 'agents_md_too_long',
        severity: 'warn',
        file: 'AGENTS.md',
        message: `AGENTS.md has ${nonEmptyLines} non-empty lines (~${estTokens} tokens). Keep L0 <= ${AGENTS_MD_MAX_LINES} lines / ~${AGENTS_MD_MAX_TOKENS} tokens — move reference content to L3 (references/ or _shared/).`,
      });
    }

    // 2. Check CLAUDE.md and GEMINI.md are one-line pointers rather than duplicated copies
    for (const altName of ['CLAUDE.md', 'GEMINI.md'] as const) {
      const altText = readContainedText(realCwd, altName, 64_000);
      if (altText === null) continue;
      const altLines = altText.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const looksLikePointer =
        altLines.length <= 5 && /@?\.?\/?AGENTS\.md/i.test(altText);
      if (!looksLikePointer) {
        warnings.push({
          code: 'pointer_duplicated',
          severity: 'warn',
          file: altName,
          message: `${altName} duplicates content alongside AGENTS.md (${altLines.length} lines). Replace with a one-line pointer (e.g. "${altName === 'CLAUDE.md' ? '@AGENTS.md' : '@./AGENTS.md'}") so rules never drift.`,
        });
      }
    }
  }

  // 3. Stage contract checks (missing ## Check, over 8k token budget)
  for (const stage of stages) {
    const parsed = parseIcmStageContract(realCwd, stage.contextFile);
    if (parsed && !parsed.checkRaw.trim()) {
      warnings.push({
        code: 'stage_missing_check',
        severity: 'warn',
        file: stage.contextFile,
        message: `Stage "${stage.stageDir}" has no ## Check section. Every ICM stage should end at one concrete human, script, or small-model check.`,
      });
    }
    if (stage.budget.overBudget) {
      warnings.push({
        code: 'stage_over_budget',
        severity: 'warn',
        file: stage.contextFile,
        message: `Stage "${stage.stageDir}" loads ~${stage.budget.estimatedTokens.toLocaleString()} tokens (budget: ${stage.budget.budgetTokens.toLocaleString()}). Split the stage or tighten ## Inputs instead of relying on compaction.`,
      });
    }
  }

  return warnings;
}

export interface InstantiateTemplateOptions {
  cwd: string;
  /** Template name inside `_templates/` (e.g. "stage-CONTEXT.md" or "pilot-run"). */
  templateName: string;
  /** Destination path relative to workspace root (e.g. "03_review/CONTEXT.md" or "runs/2026-12-15-pilot"). */
  destinationRelPath: string;
  /** Optional display name used for safe `{{name}}` placeholder substitution. */
  instanceName?: string;
}

export function instantiateIcmTemplate(
  options: InstantiateTemplateOptions,
): { ok: true; createdPaths: string[]; primaryFile: string } | { ok: false; error: string } {
  const { cwd, templateName, destinationRelPath, instanceName } = options;

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(realCwd).isDirectory()) {
      return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
    }
  } catch {
    return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
  }

  const cleanTemplate = toPosix(templateName ?? '').trim().replace(/^\/+/, '');
  if (!cleanTemplate || cleanTemplate.includes('..') || cleanTemplate.startsWith('.')) {
    return { ok: false, error: `Invalid template name: "${templateName}"` };
  }

  const templatesRoot = path.join(realCwd, '_templates');
  let realTemplatesRoot: string;
  try {
    realTemplatesRoot = fs.realpathSync(templatesRoot);
    if (!isPathWithinRoot(realTemplatesRoot, realCwd)) {
      return { ok: false, error: '_templates/ escapes workspace root' };
    }
  } catch {
    return { ok: false, error: 'Workspace has no _templates/ directory.' };
  }

  const srcAbs = path.resolve(realTemplatesRoot, cleanTemplate);
  if (!isPathWithinRoot(srcAbs, realTemplatesRoot) || srcAbs === realTemplatesRoot) {
    return { ok: false, error: `Template path escapes _templates/: ${templateName}` };
  }

  // Reject any symlink along intermediate components of `cleanTemplate` as well as the leaf
  let srcCursor = realTemplatesRoot;
  for (const seg of cleanTemplate.split('/').filter(Boolean)) {
    srcCursor = path.join(srcCursor, seg);
    try {
      const segStat = fs.lstatSync(srcCursor);
      if (segStat.isSymbolicLink()) {
        return { ok: false, error: `Refusing symlink component in template path: ${cleanTemplate}` };
      }
    } catch {
      return { ok: false, error: `Template not found: _templates/${cleanTemplate}` };
    }
  }

  let realSrcAbs: string;
  let srcLstat: fs.Stats;
  try {
    srcLstat = fs.lstatSync(srcAbs);
    if (srcLstat.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlink template: ${cleanTemplate}` };
    }
    realSrcAbs = fs.realpathSync(srcAbs);
    if (!isPathWithinRoot(realSrcAbs, realTemplatesRoot) || realSrcAbs === realTemplatesRoot) {
      return { ok: false, error: `Canonical template path escapes _templates/: ${cleanTemplate}` };
    }
  } catch {
    return { ok: false, error: `Template not found: _templates/${cleanTemplate}` };
  }

  const cleanDest = toPosix(destinationRelPath ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleanDest || cleanDest.includes('..') || path.isAbsolute(destinationRelPath)) {
    return { ok: false, error: `Invalid destination relative path: "${destinationRelPath}"` };
  }
  const firstSegment = cleanDest.split('/')[0];
  if (RESERVED_TEMPLATE_DEST_ROOTS.has(firstSegment)) {
    return { ok: false, error: `Refusing to instantiate into reserved folder "${firstSegment}/".` };
  }

  const destAbs = path.resolve(realCwd, cleanDest);
  if (!isPathWithinRoot(destAbs, realCwd) || destAbs === realCwd) {
    return { ok: false, error: `Destination escapes workspace root: ${destinationRelPath}` };
  }

  // Never overwrite an existing file or directory
  try {
    fs.lstatSync(destAbs);
    return { ok: false, error: `Destination already exists: ${cleanDest} (choose a new path).` };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, error: `Cannot inspect destination: ${cleanDest}` };
    }
  }

  // Validate destination parent components BEFORE creating any directories or files
  const preParentCheck = ensureSafeContainedWriteTarget(realCwd, destAbs, false);
  if (!preParentCheck.ok) {
    // Allow ENOENT parent dirs (they will be created safely), but fail on symlink/escape errors
    if (!preParentCheck.error.startsWith('Failed to resolve parent directory:')) {
      return preParentCheck;
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const safeName = (instanceName?.trim() || path.basename(cleanDest, path.extname(cleanDest)));

  const substituteIfText = (filePath: string, rawBuf: Buffer): { buf: Buffer; textForKeepOut: string | null } => {
    const ext = path.extname(filePath).toLowerCase();
    if (!SUBSTITUTABLE_TEMPLATE_EXTS.has(ext)) {
      return { buf: rawBuf, textForKeepOut: null };
    }
    const text = rawBuf
      .toString('utf-8')
      .replace(/\{\{\s*name\s*\}\}/gi, safeName)
      .replace(/\{\{\s*date\s*\}\}/gi, today);
    return { buf: Buffer.from(text, 'utf-8'), textForKeepOut: text };
  };

  // Phase A: Pre-build and validate the ENTIRE write plan in memory (size caps, file caps,
  // symlink rejection, and `_meta/keep-out.txt` write-time guard) BEFORE modifying disk!
  interface PlannedFile {
    destFileAbs: string;
    buf: Buffer;
  }
  const plannedDirs: string[] = [];
  const plannedFiles: PlannedFile[] = [];
  let totalBytes = 0;

  if (srcLstat.isFile()) {
    const buf = fs.readFileSync(realSrcAbs);
    if (buf.length > MAX_TEMPLATE_TOTAL_BYTES) {
      return { ok: false, error: 'Template file exceeds 5 MiB safety cap.' };
    }
    const { buf: outBuf, textForKeepOut } = substituteIfText(destAbs, buf);
    if (textForKeepOut !== null) {
      const keepOutCheck = checkWriteAgainstKeepOut(realCwd, destAbs, textForKeepOut);
      if (!keepOutCheck.allowed) {
        return { ok: false, error: keepOutCheck.reason };
      }
    }
    plannedFiles.push({ destFileAbs: destAbs, buf: outBuf });
  } else if (srcLstat.isDirectory()) {
    plannedDirs.push(destAbs);

    const planTree = (srcDir: string, dstDir: string): string | null => {
      const entries = fs.readdirSync(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        if (plannedFiles.length >= MAX_TEMPLATE_FILES) {
          return `Template exceeds maximum ${MAX_TEMPLATE_FILES} files.`;
        }
        const s = path.join(srcDir, entry.name);
        const d = path.join(dstDir, entry.name);
        const st = fs.lstatSync(s);
        if (st.isSymbolicLink()) continue; // never copy symlinks out of templates
        const realS = fs.realpathSync(s);
        if (!isPathWithinRoot(realS, realTemplatesRoot)) {
          return `Template entry escapes _templates/: ${entry.name}`;
        }
        if (st.isDirectory()) {
          plannedDirs.push(d);
          const err = planTree(realS, d);
          if (err) return err;
        } else if (st.isFile()) {
          const buf = fs.readFileSync(realS);
          totalBytes += buf.length;
          if (totalBytes > MAX_TEMPLATE_TOTAL_BYTES) {
            return 'Template directory exceeds 5 MiB total size cap.';
          }
          const { buf: outBuf, textForKeepOut } = substituteIfText(d, buf);
          if (textForKeepOut !== null) {
            const keepOutCheck = checkWriteAgainstKeepOut(realCwd, d, textForKeepOut);
            if (!keepOutCheck.allowed) {
              return keepOutCheck.reason;
            }
          }
          plannedFiles.push({ destFileAbs: d, buf: outBuf });
        }
      }
      return null;
    };

    const planErr = planTree(realSrcAbs, destAbs);
    if (planErr) return { ok: false, error: planErr };
  } else {
    return { ok: false, error: `Unsupported template entry type: ${cleanTemplate}` };
  }

  // Phase B: Commit planned directories & files with rollback on unexpected I/O error so
  // failed instantiation never leaves a partial tree behind.
  const createdPaths: string[] = [];
  let createdDestRoot = false;
  try {
    for (const dirPath of plannedDirs) {
      const dirSafe = ensureSafeContainedWriteTarget(realCwd, dirPath, true);
      if (!dirSafe.ok) throw new Error(dirSafe.error);
      fs.mkdirSync(dirPath, { recursive: true });
      if (dirPath === destAbs) createdDestRoot = true;
    }
    for (const item of plannedFiles) {
      const fileSafe = ensureSafeContainedWriteTarget(realCwd, item.destFileAbs, true);
      if (!fileSafe.ok) throw new Error(fileSafe.error);
      fs.writeFileSync(fileSafe.canonicalPath, item.buf, { flag: 'wx' });
      if (item.destFileAbs === destAbs) createdDestRoot = true;
      createdPaths.push(toPosix(path.relative(realCwd, fileSafe.canonicalPath)));
    }
  } catch (err: unknown) {
    if (createdDestRoot) {
      try {
        fs.rmSync(destAbs, { recursive: true, force: true });
      } catch {
        // best-effort rollback
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const primaryFile =
    createdPaths.find((p) => p.endsWith('/CONTEXT.md') || p === 'CONTEXT.md') ??
    createdPaths[0] ??
    cleanDest;
  return { ok: true, createdPaths, primaryFile };
}

// ─── Phase 5: Human-Checkpoint Snapshot & "Debug the Context" Diff Helper ────

function snapshotFilePath(realCwd: string, stageId: string): string {
  const hash = crypto.createHash('sha256').update(stageId).digest('hex').slice(0, 16);
  const slug = stageId.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'stage';
  return path.join(realCwd, '.vibe', 'icm-stage-snapshots', `${slug}-${hash}.json`);
}

export function hasStageSnapshot(cwd: string, stageId: string): boolean {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return false;
  }
  return resolveContainedRegularFile(realCwd, snapshotFilePath(realCwd, stageId)) !== null;
}

/**
 * Snapshot a stage's current output files before the human edits them at a Stop-and-Check
 * boundary so Vibe can later compute the exact human-edit diff for "Debug the Context".
 */
export function captureStageOutputSnapshot(
  cwd: string,
  contextRelPath: string,
): { ok: true; fileCount: number } | { ok: false; error: string } {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace root does not exist: ${cwd}` };
  }

  const contract = parseIcmStageContract(realCwd, contextRelPath);
  if (!contract) {
    return { ok: false, error: `Stage contract not found: ${contextRelPath}` };
  }

  const evalRes = evaluateStageBudget(realCwd, contract);
  const files: StageSnapshotFile[] = [];

  for (const rel of evalRes.existingOutputs) {
    const realFile = resolveContainedRegularFile(realCwd, rel);
    if (!realFile) continue;
    try {
      const stat = fs.statSync(realFile);
      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) continue;
      const content = fs.readFileSync(realFile, 'utf-8');
      const sha256 = crypto.createHash('sha256').update(content).digest('hex');
      files.push({ relPath: rel, content, sha256 });
    } catch {
      // ignore unreadable file
    }
  }

  const dest = snapshotFilePath(realCwd, contract.id);
  const safe = ensureSafeContainedWriteTarget(realCwd, dest, true);
  if (!safe.ok) return safe;

  const record: StageSnapshotRecord = {
    stageId: contract.id,
    contextFile: contract.contextFile,
    capturedAt: new Date().toISOString(),
    files,
  };

  try {
    fs.writeFileSync(safe.canonicalPath, JSON.stringify(record, null, 2), 'utf-8');
    return { ok: true, fileCount: files.length };
  } catch (err: unknown) {
    return {
      ok: false,
      error: `Failed to save stage snapshot: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Compare current on-disk stage outputs against the saved pre-human-edit snapshot and
 * produce a secret-redacted "Debug the Context" prompt targeting ONLY L2/L3 rules.
 */
export function computeStageHumanEditDiff(
  cwd: string,
  contextRelPath: string,
): {
  ok: true;
  hasEdits: boolean;
  editedFiles: string[];
  unifiedDiff: string;
  suggestedPrompt: string;
} | { ok: false; error: string } {
  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace root does not exist: ${cwd}` };
  }

  const contract = parseIcmStageContract(realCwd, contextRelPath);
  if (!contract) {
    return { ok: false, error: `Stage contract not found: ${contextRelPath}` };
  }

  const snapPath = snapshotFilePath(realCwd, contract.id);
  const rawSnap = readContainedText(realCwd, snapPath, 2 * 1024 * 1024);
  if (rawSnap === null) {
    return {
      ok: true,
      hasEdits: false,
      editedFiles: [],
      unifiedDiff: '',
      suggestedPrompt: '',
    };
  }

  let snapshot: StageSnapshotRecord;
  try {
    snapshot = JSON.parse(rawSnap) as StageSnapshotRecord;
  } catch {
    return { ok: false, error: 'Corrupt stage snapshot file.' };
  }

  const evalRes = evaluateStageBudget(realCwd, contract);
  const byPath = new Map(snapshot.files.map((f) => [f.relPath, f]));
  const allPaths = Array.from(new Set([...byPath.keys(), ...evalRes.existingOutputs])).sort();

  const editedFiles: string[] = [];
  const diffChunks: string[] = [];

  for (const rel of allPaths) {
    const before = byPath.get(rel)?.content ?? '';
    const after = readContainedText(realCwd, rel, MAX_SNAPSHOT_FILE_BYTES) ?? '';
    if (before === after) continue;
    editedFiles.push(rel);
    const d = unifiedDiff(before, after, `agent-draft/${rel}`, `human-edited/${rel}`);
    if (d) diffChunks.push(d);
  }

  if (editedFiles.length === 0) {
    return {
      ok: true,
      hasEdits: false,
      editedFiles: [],
      unifiedDiff: '',
      suggestedPrompt: '',
    };
  }

  const redactedDiff = redactSecrets(diffChunks.join('\n\n'), { force: true }).slice(0, 16_000);
  const l3Candidates = contract.inputs.filter((p) => !p.includes('/output/'));

  const suggestedPrompt = [
    `Debug the ICM context for stage \`${contract.stageDir}\` (\`${contract.contextFile}\`) based on the human edits made at the Stop-and-Check boundary.`,
    '',
    'Goal: Update the **factory** (stage L2 contract or L3 references) — NOT the product output — so future runs match the human edits on the first try.',
    '',
    `Editable L2/L3 targets:`,
    `- \`${contract.contextFile}\``,
    ...(l3Candidates.length > 0 ? l3Candidates.map((r) => `- \`${r}\``) : []),
    '',
    'Rules:',
    '1. Identify recurring style, structure, or accuracy gaps implied by the diff below.',
    '2. Propose minimal, surgical edits to the L2/L3 file(s) while keeping the stage under its ~8,000-token budget.',
    '3. Do NOT touch already-approved stage outputs.',
    '',
    'Human edits diff (agent draft -> human edited):',
    '```diff',
    redactedDiff,
    '```',
  ].join('\n');

  return {
    ok: true,
    hasEdits: true,
    editedFiles,
    unifiedDiff: redactedDiff,
    suggestedPrompt,
  };
}

/**
 * Inspect all discovered stage CONTEXT.md files into structured summaries with budgets,
 * check.md statuses, and snapshot indicators.
 */
export function buildIcmStageSummaries(
  cwd: string,
  stageContextFiles: readonly string[],
): IcmStageSummary[] {
  const summaries: IcmStageSummary[] = [];

  for (const ctxRel of stageContextFiles) {
    const contract = parseIcmStageContract(cwd, ctxRel);
    if (!contract) continue;
    const evalRes = evaluateStageBudget(cwd, contract);
    const fp = computeStageFingerprint(cwd, contract, evalRes.existingOutputs);
    const check = fp.ok
      ? readStageCheckStatus(cwd, contract.stageDir, fp.fingerprint)
      : {
          status: 'fail' as const,
          reason: `Stage verification error: ${fp.error}`,
          checkFile: null,
        };

    summaries.push({
      id: contract.id,
      name: contract.name,
      order: contract.order,
      stageDir: contract.stageDir,
      contextFile: contract.contextFile,
      checkKind: contract.checkKind,
      checkSummary: contract.checkSummary,
      checkCommand: contract.checkCommand,
      checkStatus: check.status,
      checkReason: check.reason,
      checkFile: check.checkFile,
      declaredOutputs: contract.outputs,
      existingOutputs: evalRes.existingOutputs,
      declaredTools: contract.frontmatter.tools,
      missingInputs: evalRes.missingInputs,
      budget: evalRes.budget,
      hasSnapshot: hasStageSnapshot(cwd, contract.id),
    });
  }

  return summaries.sort((a, b) => {
    if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
    if (a.order !== null && b.order === null) return -1;
    if (a.order === null && b.order !== null) return 1;
    return a.stageDir.localeCompare(b.stageDir);
  });
}

/**
 * Inspect `_meta/keep-out.txt` presence and rule count for workspace status display.
 */
export function inspectKeepOutStatus(cwd: string): { hasKeepOutFile: boolean; keepOutTermCount: number } {
  const res = loadKeepOutTerms(cwd);
  return {
    hasKeepOutFile: res.exists,
    keepOutTermCount: res.terms.length,
  };
}
