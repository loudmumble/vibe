/**
 * icm-keepout.ts — Deterministic `_meta/keep-out.txt` leak guard matching
 * RinDig/icm-architect's `_tools/quotes.py` whole-word semantics.
 *
 * Pure Node.js (zero Electron imports) so write_file, edit_file, stage checks,
 * template instantiation, `/land` pre-push verification, and tests all share
 * one authoritative fail-closed guard.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isPathWithinRoot } from './bundled-skills-loader';

export const MAX_KEEPOUT_FILE_BYTES = 256 * 1024;
export const MAX_KEEPOUT_TERMS = 1_000;
export const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

/** Directories exempt from keep-out checks, matching `_tools/quotes.py`. */
const KEEP_OUT_EXEMPT_DIRS = new Set([
  '_meta',
  '_tools',
  '_templates',
  '.git',
  '.vibe',
  'node_modules',
]);

/** Publishable text extensions scanned automatically at write/stage/publish time. */
const PUBLISHABLE_TEXT_EXTS = new Set(['.md', '.markdown', '.txt']);

export interface KeepOutTerm {
  /** 1-based rule index (non-comment, non-empty rule number in _meta/keep-out.txt). */
  ruleIndex: number;
  /** Raw term text (never echoed into external logs unless caller explicitly asks). */
  term: string;
  /** Compiled whole-word case-insensitive Unicode regex. */
  regex: RegExp;
}

export interface KeepOutLoadResult {
  exists: boolean;
  terms: KeepOutTerm[];
  error?: string;
}

export interface KeepOutHit {
  ruleIndex: number;
  lineNumber: number;
}

export interface KeepOutFileViolation {
  relPath: string;
  hits: KeepOutHit[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePosixRel(relPath: string): string {
  return relPath.split(path.sep).join('/').replace(/^\/+/, '');
}

/**
 * Compile raw `_meta/keep-out.txt` content into whole-word Unicode-aware patterns.
 * Mirrors `_tools/quotes.py`: strips UTF-8 BOM, skips blanks and `#` comments,
 * matches `(?<!\w)term(?!\w)` case-insensitively with Unicode word boundaries.
 * Throws if rule count exceeds `MAX_KEEPOUT_TERMS` so callers fail closed rather
 * than silently enforcing only a prefix of the keep-out list.
 */
export function parseKeepOutContent(raw: string): KeepOutTerm[] {
  const cleaned = raw.replace(/^\uFEFF/, '');
  const terms: KeepOutTerm[] = [];
  let ruleIndex = 0;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    ruleIndex += 1;
    if (ruleIndex > MAX_KEEPOUT_TERMS) {
      throw new Error(
        `_meta/keep-out.txt exceeds maximum supported rule count (${MAX_KEEPOUT_TERMS}); refusing incomplete policy evaluation`,
      );
    }
    const escaped = escapeRegExp(line);
    // Unicode word boundary equivalent to Python's `(?<!\w)...(?!\w)` with `re.I`
    const regex = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    terms.push({ ruleIndex, term: line, regex });
  }

  return terms;
}

/**
 * Safely load `_meta/keep-out.txt` from a workspace root.
 * Enforces canonical containment inside `realCwd`, refuses symlink escapes,
 * and fails closed when file size or rule count exceeds safety caps.
 */
export function loadKeepOutTerms(cwd: string): KeepOutLoadResult {
  if (!cwd) return { exists: false, terms: [] };

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
    if (!fs.statSync(realCwd).isDirectory()) return { exists: false, terms: [] };
  } catch {
    return { exists: false, terms: [] };
  }

  const metaDir = path.join(realCwd, '_meta');
  const keepOutPath = path.join(metaDir, 'keep-out.txt');
  if (!fs.existsSync(keepOutPath)) {
    return { exists: false, terms: [] };
  }

  try {
    const realMeta = fs.realpathSync(metaDir);
    if (!isPathWithinRoot(realMeta, realCwd)) {
      return { exists: true, terms: [], error: '_meta/ escapes workspace root' };
    }
    const realKeepOut = fs.realpathSync(keepOutPath);
    if (!isPathWithinRoot(realKeepOut, realCwd)) {
      return { exists: true, terms: [], error: '_meta/keep-out.txt escapes workspace root' };
    }
    const stat = fs.statSync(realKeepOut);
    if (!stat.isFile()) {
      return { exists: false, terms: [] };
    }
    if (stat.size > MAX_KEEPOUT_FILE_BYTES) {
      return {
        exists: true,
        terms: [],
        error: `_meta/keep-out.txt exceeds maximum supported size (${MAX_KEEPOUT_FILE_BYTES} bytes)`,
      };
    }
    const raw = fs.readFileSync(realKeepOut, 'utf-8');
    return { exists: true, terms: parseKeepOutContent(raw) };
  } catch (err: unknown) {
    return {
      exists: true,
      terms: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Returns true if `relPath` (relative to workspace root) is exempt from keep-out scanning
 * (i.e. inside `_meta/`, `_tools/`, `_templates/`, `.git/`, `.vibe/`, `node_modules/`,
 * or `sources/raw/`).
 */
export function isKeepOutExemptRelPath(relPath: string): boolean {
  const posix = normalizePosixRel(relPath);
  if (!posix || posix.startsWith('..')) return true;
  const parts = posix.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.some((p) => KEEP_OUT_EXEMPT_DIRS.has(p))) return true;
  if (parts.length >= 2 && parts[0] === 'sources' && parts[1] === 'raw') return true;
  return false;
}

/**
 * Returns true if the filename is a publishable text/markdown artifact subject
 * to automatic keep-out scanning.
 */
export function isPublishableKeepOutFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return PUBLISHABLE_TEXT_EXTS.has(ext);
}

/**
 * Scan text content line-by-line against compiled keep-out rules.
 * Returns at most `maxHits` hits (default 20) with 1-based line numbers and rule indices.
 */
export function scanTextForKeepOut(
  text: string,
  terms: readonly KeepOutTerm[],
  maxHits = 20,
): KeepOutHit[] {
  if (!text || terms.length === 0) return [];
  const hits: KeepOutHit[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    for (const entry of terms) {
      if (entry.regex.test(line)) {
        hits.push({ ruleIndex: entry.ruleIndex, lineNumber: i + 1 });
        if (hits.length >= maxHits) return hits;
      }
    }
  }
  return hits;
}

/**
 * Write-time keep-out guard for `write_file`, `edit_file`, and template instantiation.
 *
 * Returns `{ allowed: true }` when:
 * - No `_meta/keep-out.txt` exists in `cwd`, OR
 * - Target file is outside `cwd`, exempt (`sources/raw/`, `_meta/`, `_tools/`, `_templates/`, etc.),
 *   or not a publishable `.md`/`.txt` file, OR
 * - No keep-out phrase appears in `proposedContent`.
 *
 * Returns `{ allowed: false, reason }` (without echoing forbidden phrases into transcripts)
 * when a violation is detected OR when `_meta/keep-out.txt` exists but cannot be safely loaded
 * (fail closed).
 */
export function checkWriteAgainstKeepOut(
  cwd: string,
  targetAbsPath: string,
  proposedContent: string,
): { allowed: true } | { allowed: false; reason: string; hits: KeepOutHit[] } {
  if (!cwd || !targetAbsPath) return { allowed: true };

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { allowed: true };
  }

  const loaded = loadKeepOutTerms(realCwd);
  if (!loaded.exists) return { allowed: true };

  // Resolve target relative to canonical workspace root (handling non-existent files via parent)
  const resolvedTarget = path.resolve(targetAbsPath);
  let canonicalTarget = resolvedTarget;
  try {
    if (fs.existsSync(resolvedTarget)) {
      canonicalTarget = fs.realpathSync(resolvedTarget);
    } else {
      const parent = path.dirname(resolvedTarget);
      if (fs.existsSync(parent)) {
        canonicalTarget = path.join(fs.realpathSync(parent), path.basename(resolvedTarget));
      }
    }
  } catch {
    canonicalTarget = resolvedTarget;
  }

  if (!isPathWithinRoot(canonicalTarget, realCwd)) {
    return { allowed: true };
  }

  const relPath = normalizePosixRel(path.relative(realCwd, canonicalTarget));
  if (isKeepOutExemptRelPath(relPath) || !isPublishableKeepOutFile(relPath)) {
    return { allowed: true };
  }

  if (loaded.error) {
    return {
      allowed: false,
      hits: [],
      reason: `Blocked by _meta/keep-out.txt guard (fail-closed): could not safely load _meta/keep-out.txt (${loaded.error}).`,
    };
  }

  if (loaded.terms.length === 0) return { allowed: true };

  const hits = scanTextForKeepOut(proposedContent, loaded.terms);
  if (hits.length === 0) return { allowed: true };

  const summary = hits
    .slice(0, 5)
    .map((h) => `line ${h.lineNumber} (rule #${h.ruleIndex})`)
    .join(', ');
  const extra = hits.length > 5 ? ` (+${hits.length - 5} more)` : '';
  return {
    allowed: false,
    hits,
    reason:
      `Blocked by _meta/keep-out.txt guard: "${relPath}" contains forbidden phrase(s) at ${summary}${extra}. ` +
      `Remove or redact the keep-out content before writing to publishable artifacts (raw sources belong under sources/raw/).`,
  };
}

/**
 * Scan specific relative paths against `_meta/keep-out.txt`.
 * Fails closed (`ok: false`) if any non-exempt publishable file escapes workspace,
 * cannot be read, or exceeds `MAX_SCAN_FILE_BYTES`, so incomplete policy evaluation
 * can never authorize a passing check.
 */
export function scanFilesForKeepOut(
  cwd: string,
  relPaths: string[],
): { ok: true; violations: KeepOutFileViolation[] } | { ok: false; error: string } {
  const loaded = loadKeepOutTerms(cwd);
  if (!loaded.exists) return { ok: true, violations: [] };
  if (loaded.error) return { ok: false, error: loaded.error };
  if (loaded.terms.length === 0) return { ok: true, violations: [] };

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(path.resolve(cwd));
  } catch {
    return { ok: false, error: `Workspace root does not exist: ${cwd}` };
  }

  const violations: KeepOutFileViolation[] = [];
  for (const rawRel of relPaths) {
    const rel = normalizePosixRel(rawRel);
    if (isKeepOutExemptRelPath(rel) || !isPublishableKeepOutFile(rel)) continue;
    const candidate = path.resolve(realCwd, rel);
    if (!fs.existsSync(candidate)) continue;
    try {
      const realFile = fs.realpathSync(candidate);
      if (!isPathWithinRoot(realFile, realCwd)) {
        return {
          ok: false,
          error: `Keep-out scan refused "${rel}": path escapes workspace root`,
        };
      }
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) {
        return {
          ok: false,
          error: `Keep-out scan refused "${rel}": expected regular file`,
        };
      }
      if (stat.size > MAX_SCAN_FILE_BYTES) {
        return {
          ok: false,
          error: `Keep-out scan refused "${rel}": file size (${stat.size} bytes) exceeds ${MAX_SCAN_FILE_BYTES}-byte scan limit`,
        };
      }
      const content = fs.readFileSync(realFile, 'utf-8');
      const hits = scanTextForKeepOut(content, loaded.terms);
      if (hits.length > 0) {
        violations.push({ relPath: rel, hits });
      }
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Keep-out scan failed to read "${rel}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true, violations };
}
