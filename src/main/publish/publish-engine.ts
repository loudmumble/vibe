/**
 * publish-engine — repo-agnostic, deterministic GitLab→GitHub sanitization publish.
 *
 * Reuses the exact methodology proven in scripts/publish/: ALLOWLIST (include/exclude)
 * + FORBIDDEN-MARKER gate + DECOUPLED orphan publish + mandatory dry-run preview.
 *
 * Honesty contract (mirrored in the UI):
 *   - Deterministic guarantee = allowlist + marker gate + preview. Same inputs → same output.
 *   - detect() only PROPOSES a config (fixed ruleset) and emits review-only secret WARNINGS;
 *     it never decides safety and never auto-includes unknowns (they come back `uncategorized`).
 *   - The GitHub token is passed per-call and NEVER persisted — a human must supply it for
 *     every public push (human-in-the-loop by construction).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync,
  copyFileSync, readdirSync, statSync, lstatSync, realpathSync,
} from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import type {
  PublishConfig, PreviewResult, DetectResult, PublishRunResult,
  MarkerViolation, SecretWarning, RegistryEntry,
} from './publish-types';

const execFileAsync = promisify(execFile);
const CONFIG_REL = '.vibe/publish.json';
const REGISTRY_PATH = join(homedir(), '.vibe', 'publish-registry.json');

// ── Explicit pipeline registry (deterministic opt-in scoping) ────────────────
// A repo must be imported before publish() will run on it. This is the genuine
// "Layer 2" — explicit enrollment, no .git renaming theatre.
export function listRegistry(): RegistryEntry[] {
  if (!existsSync(REGISTRY_PATH)) return [];
  try { return (JSON.parse(readFileSync(REGISTRY_PATH, 'utf8')).repos ?? []) as RegistryEntry[]; }
  catch { return []; }
}
function writeRegistry(repos: RegistryEntry[]): void {
  const dir = join(homedir(), '.vibe');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(REGISTRY_PATH, JSON.stringify({ repos }, null, 2) + '\n', 'utf8');
}
export function isImported(repo: string): boolean {
  const r = resolve(repo);
  return listRegistry().some((e) => resolve(e.path) === r);
}
export function importRepo(repo: string, githubRepo = ''): RegistryEntry[] {
  const r = resolve(repo);
  const repos = listRegistry().filter((e) => resolve(e.path) !== r);
  repos.push({ path: r, githubRepo, importedAt: new Date().toISOString() });
  writeRegistry(repos);
  return repos;
}
export function ejectRepo(repo: string): RegistryEntry[] {
  const r = resolve(repo);
  const repos = listRegistry().filter((e) => resolve(e.path) !== r);
  writeRegistry(repos);
  return repos;
}

// ── Deterministic detection ruleset ──────────────────────────────────────────
const INCLUDE_EXACT = new Set([
  'README.md', 'README', 'LICENSE', 'LICENSE.md', 'LICENSE.txt', '.gitignore',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'Makefile', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
  'pyproject.toml', 'requirements.txt', 'tsconfig.json',
]);
const INCLUDE_PREFIX = ['src/', 'public/', 'app/', 'lib/', 'resources/', 'assets/', 'static/', 'cmd/', 'pkg/'];
const INCLUDE_CONFIG_SUFFIX = ['.config.js', '.config.cjs', '.config.mjs', '.config.ts'];
const isConfigFile = (f: string) =>
  !f.includes('/') && (INCLUDE_CONFIG_SUFFIX.some((s) => f.endsWith(s)) || /^tsconfig\..*\.json$/.test(f));

const EXCLUDE_PREFIX = [
  'node_modules/', 'dist/', 'build/', 'out/', 'coverage/', '.git/',
  '.vibe/', 'brain/', '.gstack-reference/', '.claude/',
];
const EXCLUDE_EXACT = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'LOCKED-DESIGN-DECISIONS.md']);
const EXCLUDE_MATCH = (f: string): boolean => {
  const base = f.split('/').pop() ?? f;
  if (EXCLUDE_EXACT.has(f)) return true;
  if (/(^|\.)env(\.|$)/.test(base)) return true;          // .env, .env.local, env.*
  if (/\.local\.[A-Za-z0-9]+$/.test(base)) return true;   // *.local.json etc.
  if (/\.(key|pem|p12|pfx)$/.test(base)) return true;
  if (/secret|credential/i.test(base)) return true;
  if (base === 'id_rsa' || base === 'id_ed25519') return true;
  return false;
};

const SECRET_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { kind: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/ },
  { kind: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{36,}/ },
  { kind: 'gitlab-token', re: /glpat-[A-Za-z0-9_-]{20,}/ },
  { kind: 'slack-token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: 'openai-style-key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
];

// ── helpers ──────────────────────────────────────────────────────────────────
async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}
async function trackedFiles(repo: string): Promise<string[]> {
  return (await git(repo, ['ls-files'])).split('\n').filter(Boolean);
}
const matches = (f: string, rules: string[]): boolean =>
  rules.some((r) => (r.endsWith('/') ? f.startsWith(r) : f === r));

function readTextOrNull(abs: string): string | null {
  let buf: Buffer;
  try { buf = readFileSync(abs); } catch { return null; }
  if (buf.includes(0)) return null; // binary
  return buf.toString('utf8');
}

async function resolveVersionTag(repo: string): Promise<{ version: string; tag: string }> {
  const pkgPath = join(repo, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const v = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
      if (v) return { version: String(v), tag: `v${v}` };
    } catch { /* fall through */ }
  }
  try {
    const t = await git(repo, ['describe', '--tags', '--abbrev=0']);
    if (t) return { version: t.replace(/^v/, ''), tag: t };
  } catch { /* no tags */ }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  return { version: `0.0.0-snapshot.${stamp}`, tag: `snapshot-${stamp}` };
}

// ── Config persistence (committed → replicable/auditable) ────────────────────
export function loadConfig(repo: string): PublishConfig | null {
  const p = join(repo, CONFIG_REL);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')) as PublishConfig; } catch { return null; }
}
export function saveConfig(repo: string, cfg: PublishConfig): void {
  const dir = join(repo, '.vibe');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, CONFIG_REL), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

// ── detect: PROPOSE a config (deterministic rules) + warnings (heuristic) ────
export async function detect(repo: string): Promise<DetectResult> {
  const files = await trackedFiles(repo);
  const includeRules = new Set<string>();
  const excludeRules = new Set<string>();
  const uncategorized: string[] = [];

  for (const f of files) {
    // Exclude precedence.
    const exPrefix = EXCLUDE_PREFIX.find((p) => f.startsWith(p));
    if (exPrefix) { excludeRules.add(exPrefix); continue; }
    if (EXCLUDE_MATCH(f)) { excludeRules.add(f); continue; }

    if (INCLUDE_EXACT.has(f) || isConfigFile(f)) { includeRules.add(f); continue; }
    const inPrefix = INCLUDE_PREFIX.find((p) => f.startsWith(p));
    if (inPrefix) { includeRules.add(inPrefix); continue; }

    uncategorized.push(f);
  }

  // Propose the GitLab origin host as a forbidden marker (it must never leak publicly).
  const markers = new Set<string>();
  try {
    const origin = await git(repo, ['remote', 'get-url', 'origin']);
    const host = origin.replace(/^[a-z]+:\/\//i, '').replace(/^[^@]+@/, '').split(/[:/]/)[0];
    if (host && !/github\.com$/i.test(host)) markers.add(host);
  } catch { /* no origin */ }

  // Heuristic secret scan over the would-be-published set (include − exclude).
  const incl = [...includeRules]; const excl = [...excludeRules];
  const candidate = files.filter((f) => matches(f, incl) && !matches(f, excl));
  const secretWarnings = scanSecrets(repo, candidate);

  return {
    proposed: {
      githubRepo: '',
      include: [...includeRules].sort(),
      exclude: [...excludeRules].sort(),
      forbiddenMarkers: [...markers],
    },
    secretWarnings,
    uncategorized: uncategorized.sort(),
  };
}

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function isValidGitHubRepo(githubRepo: string): boolean {
  if (typeof githubRepo !== 'string' || !GITHUB_REPO_RE.test(githubRepo)) return false;
  const [owner, name] = githubRepo.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return false;
  return true;
}

/**
 * Resolves a repo-relative path and returns its real path ONLY if it stays inside `realRepo`.
 * Returns null if the file is missing, is a broken symlink, or is a symlink escaping `realRepo`.
 */
export function resolveSafeRepoFile(realRepo: string, relFile: string): string | null {
  const abs = join(realRepo, relFile);
  let lst: ReturnType<typeof lstatSync>;
  try { lst = lstatSync(abs); } catch { return null; }
  let target: string;
  try { target = realpathSync(abs); } catch { return null; }
  if (target !== realRepo && !target.startsWith(realRepo + sep)) {
    return null;
  }
  if (!lst.isFile() && !lst.isSymbolicLink()) return null;
  return target;
}

function scanSecrets(repo: string, files: string[]): SecretWarning[] {
  const out: SecretWarning[] = [];
  let realRepo: string;
  try { realRepo = realpathSync(repo); } catch { realRepo = resolve(repo); }
  for (const f of files) {
    const safeAbs = resolveSafeRepoFile(realRepo, f);
    if (!safeAbs) continue;
    const text = readTextOrNull(safeAbs);
    if (text === null) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const { kind, re } of SECRET_PATTERNS) {
        if (re.test(lines[i])) { out.push({ file: f, line: i + 1, kind }); break; }
      }
    }
  }
  return out;
}

// ── preview: assemble + marker gate (the dry-run; no side effects) ───────────
export async function preview(repo: string, cfg: PublishConfig): Promise<PreviewResult> {
  const files = await trackedFiles(repo);
  const selected = files.filter((f) => matches(f, cfg.include) && !matches(f, cfg.exclude));
  const markers = cfg.forbiddenMarkers.map((m) => m.toLowerCase()).filter(Boolean);
  let realRepo: string;
  try { realRepo = realpathSync(repo); } catch { realRepo = resolve(repo); }

  const violations: MarkerViolation[] = [];
  let totalBytes = 0;
  const byDir = new Map<string, { count: number; bytes: number }>();
  for (const f of selected) {
    const safeAbs = resolveSafeRepoFile(realRepo, f);
    if (!safeAbs) {
      // Detect symlink escaping the repository root as a gate violation.
      try {
        if (lstatSync(join(realRepo, f)).isSymbolicLink()) {
          violations.push({ file: f, marker: 'symlink-escape' });
        }
      } catch { /* missing file */ }
      continue;
    }
    let bytes = 0;
    try { bytes = statSync(safeAbs).size; } catch { /* ignore */ }
    totalBytes += bytes;
    const top = f.includes('/') ? f.split('/').slice(0, 2).join('/') : f;
    const cur = byDir.get(top) ?? { count: 0, bytes: 0 };
    byDir.set(top, { count: cur.count + 1, bytes: cur.bytes + bytes });

    const text = readTextOrNull(safeAbs);
    if (text !== null && markers.length) {
      const lc = text.toLowerCase();
      for (const m of markers) if (lc.includes(m)) violations.push({ file: f, marker: m });
    }
  }

  const { version, tag } = await resolveVersionTag(repo);
  return {
    version, tag,
    fileCount: selected.length,
    totalBytes,
    byTopDir: [...byDir.entries()].map(([dir, v]) => ({ dir, ...v })).sort((a, b) => b.count - a.count),
    gatePassed: violations.length === 0,
    violations,
    secretWarnings: scanSecrets(repo, selected),
  };
}

// ── publish: gate-guarded, decoupled orphan snapshot to GitHub ───────────────
export async function publish(repo: string, cfg: PublishConfig, token: string): Promise<PublishRunResult> {
  if (!isImported(repo)) return { success: false, error: 'Repo is not imported into the publish pipeline. Import it first (explicit opt-in).' };
  if (!cfg.githubRepo) return { success: false, error: 'No target GitHub repo configured (owner/name).' };
  if (!isValidGitHubRepo(cfg.githubRepo)) {
    return { success: false, error: `Invalid GitHub repository "${cfg.githubRepo}" — expected "owner/name".` };
  }
  if (!token) return { success: false, error: 'A GitHub token is required for every publish (not persisted).' };

  const pv = await preview(repo, cfg);
  if (!pv.gatePassed) {
    return { success: false, error: `Forbidden-marker gate FAILED (${pv.violations.length} violation(s)) — publish aborted.`, preview: pv };
  }
  if (pv.fileCount === 0) return { success: false, error: 'Allowlist selected 0 files — refusing to publish.', preview: pv };

  const files = (await trackedFiles(repo)).filter((f) => matches(f, cfg.include) && !matches(f, cfg.exclude));
  const realRepo = realpathSync(repo);

  // Pre-verify no selected file is a symlink escaping the repository root before touching the remote.
  for (const f of files) {
    const safeAbs = resolveSafeRepoFile(realRepo, f);
    if (!safeAbs) {
      return { success: false, error: `Refusing to publish "${f}": symlink escapes repository root or file is unreadable.`, preview: pv };
    }
  }

  // Auth is supplied per-invocation via GIT_CONFIG_* ENV, NOT the URL and NOT argv.
  // → the token is never written to disk (the temp clone's .git/config holds a
  //   token-free https URL) and never appears in `ps`/argv. It lives only in this
  //   process's memory for the duration of the publish, then is gone.
  const plainUrl = `https://github.com/${cfg.githubRepo}.git`;
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  const authEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${b64}`,
    GIT_TERMINAL_PROMPT: '0',
  };
  const gitAuth = (args: string[]) => execFileAsync('git', args, { env: authEnv, maxBuffer: 64 * 1024 * 1024 });
  const work = mkdtempSync(join(tmpdir(), 'vibe-ghpub-'));
  try {
    let hasRepo = true;
    try { await gitAuth(['clone', '--depth', '1', plainUrl, work]); }
    catch { hasRepo = false; await execFileAsync('git', ['init', work]); await git(work, ['remote', 'add', 'origin', plainUrl]); }

    // Idempotent: skip if the tag already exists on the remote.
    try {
      const { stdout: remoteTag } = await gitAuth(['-C', work, 'ls-remote', '--tags', 'origin', pv.tag]);
      if (remoteTag.includes(`refs/tags/${pv.tag}`)) return { success: true, skipped: true, tag: pv.tag, pushedTo: cfg.githubRepo, preview: pv };
    } catch { /* new repo */ }

    // Replace working tree with the assembled allow-listed snapshot.
    if (hasRepo) {
      for (const e of readdirSync(work)) { if (e !== '.git') rmSync(join(work, e), { recursive: true, force: true }); }
    }
    for (const f of files) {
      const safeAbs = resolveSafeRepoFile(realRepo, f);
      if (!safeAbs) {
        throw new Error(`Refusing to copy "${f}": symlink escapes repository root.`);
      }
      const dest = join(work, f);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(safeAbs, dest);
    }

    await git(work, ['config', 'user.name', 'vibe-publish']);
    await git(work, ['config', 'user.email', 'noreply@localhost']);
    await git(work, ['add', '-A']);
    const status = await git(work, ['status', '--porcelain']);
    if (status) await git(work, ['commit', '-m', `Release ${pv.tag}`]);
    await git(work, ['tag', pv.tag]);
    await gitAuth(['-C', work, 'push', 'origin', 'HEAD:main', '--tags']);

    await createGitHubRelease(cfg.githubRepo, token, pv.tag);
    return { success: true, tag: pv.tag, pushedTo: cfg.githubRepo, preview: pv };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : String(err), preview: pv };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function createGitHubRelease(repo: string, token: string, tag: string): Promise<void> {
  if (!isValidGitHubRepo(repo)) {
    throw new Error(`Invalid GitHub repository "${repo}" — expected "owner/name".`);
  }
  const api = `https://api.github.com/repos/${repo}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'vibe-publish',
  };
  const exists = await fetch(`${api}/releases/tags/${encodeURIComponent(tag)}`, { headers });
  if (exists.ok) return;
  if (exists.status !== 404) {
    const detail = await exists.text().catch(() => '');
    throw new Error(`GitHub release lookup failed (${exists.status} ${exists.statusText})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
  const created = await fetch(`${api}/releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag, name: tag,
      body: `${tag}\n\nScrubbed public source snapshot for this release.`,
      draft: false, prerelease: /-(rc|alpha|beta)\./i.test(tag),
    }),
  });
  if (!created.ok) {
    const detail = await created.text().catch(() => '');
    throw new Error(`GitHub release creation failed (${created.status} ${created.statusText})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
}
